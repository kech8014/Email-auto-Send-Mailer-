'use strict';

const secrets = require('./_crypto');

/**
 * Sending through Microsoft 365 with Microsoft Graph instead of SMTP.
 *
 * Microsoft is switching off password ("basic") authentication for SMTP in
 * Exchange Online. This path never sees a password: the mailbox owner signs in
 * on Microsoft's own page (with their usual second factor), Microsoft hands back
 * a refresh token scoped to Mail.Send on that one mailbox, and the worker turns
 * it into short-lived access tokens as it sends.
 *
 * The worker already compiles every message to raw MIME before sending, and
 * Graph's sendMail accepts raw MIME, so a Graph send delivers byte-for-byte the
 * message an SMTP send would: same headers (List-Unsubscribe included), same
 * attachments. Exchange files the copy in Sent Items itself.
 *
 * Configuration (Vercel environment):
 *   MS_CLIENT_ID      Application (client) ID of the Entra app registration
 *   MS_CLIENT_SECRET  a client secret's Value
 *   MS_TENANT_ID      Directory (tenant) ID; falls back to the address's domain
 *   MS_REDIRECT_URI   optional; defaults to <origin>/api/oauth/microsoft/callback
 * MS_LOGIN_BASE / MS_GRAPH_BASE exist only so tests can point at a fake server.
 */

// New sign-ins also ask to read mail, so replies to campaigns can be shown in
// the console. Sign-ins made before that only granted sending; refreshing one of
// those with Mail.Read would be refused, so each refresh asks for exactly what
// that sign-in was granted.
const SEND_SCOPES = 'offline_access User.Read Mail.Send';
const SCOPES = 'offline_access User.Read Mail.Send Mail.Read';
const KIND = 'microsoft-graph';
const MAX_REQUEST_BYTES = 4 * 1024 * 1024; // Graph rejects larger request bodies

function loginBase() { return (process.env.MS_LOGIN_BASE || 'https://login.microsoftonline.com').replace(/\/$/, ''); }
function graphBase() { return (process.env.MS_GRAPH_BASE || 'https://graph.microsoft.com/v1.0').replace(/\/$/, ''); }

function config() {
  return {
    clientId: process.env.MS_CLIENT_ID || '',
    clientSecret: process.env.MS_CLIENT_SECRET || '',
    tenant: process.env.MS_TENANT_ID || ''
  };
}

function configured() {
  const c = config();
  return Boolean(c.clientId && c.clientSecret);
}

/** Which Entra tenant to sign in against: the configured one, else the address's domain. */
function tenantFor(email) {
  const c = config();
  if (c.tenant) return c.tenant;
  const domain = String(email || '').split('@')[1];
  return domain || 'organizations';
}

function isGraph(conn) {
  return Boolean(conn && conn.kind === KIND);
}

/** An error that already knows how the worker should treat it. */
class GraphError extends Error {
  constructor(message, info) {
    super(message);
    this.name = 'GraphError';
    Object.assign(this, info || {});
  }
}

function authorizeUrl({ state, redirectUri, loginHint, tenant }) {
  const c = config();
  const q = new URLSearchParams({
    client_id: c.clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    response_mode: 'query',
    scope: SCOPES,
    state,
    prompt: 'select_account'
  });
  if (loginHint) q.set('login_hint', loginHint);
  return loginBase() + '/' + encodeURIComponent(tenant) + '/oauth2/v2.0/authorize?' + q.toString();
}

async function tokenRequest(tenant, params, scope) {
  const c = config();
  const body = new URLSearchParams(Object.assign({
    client_id: c.clientId,
    client_secret: c.clientSecret,
    scope: scope || SCOPES
  }, params));
  let res;
  try {
    res = await fetch(loginBase() + '/' + encodeURIComponent(tenant) + '/oauth2/v2.0/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(15000)
    });
  } catch (err) {
    throw new GraphError('Could not reach Microsoft sign-in: ' + (err.message || err), { kind: 'temporary' });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    const code = data.error || 'http_' + res.status;
    const description = String(data.error_description || '').split('\r\n')[0].split('\n')[0];
    // invalid_grant: the sign-in was revoked, expired (90 days unused) or the
    // password changed. invalid_client: the app secret is wrong or expired.
    const kind = /invalid_grant|interaction_required|consent_required|invalid_client|unauthorized_client/.test(code) ? 'auth' : 'temporary';
    throw new GraphError('Microsoft sign-in failed (' + code + ')' + (description ? ': ' + description : ''), { kind, code, status: res.status });
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || null,
    // What Microsoft actually granted. Missing on some fake servers; assume the request.
    scope: String(data.scope || scope || SCOPES),
    expiresAt: Date.now() + Math.max(60, Number(data.expires_in) || 3600) * 1000
  };
}

function redeemCode({ code, redirectUri, tenant }) {
  return tokenRequest(tenant, { grant_type: 'authorization_code', code, redirect_uri: redirectUri });
}

/** Did this sign-in grant reading mail? Sign-ins from before replies existed did not. */
function canRead(conn) {
  return Boolean(conn && conn.graph && conn.graph.canRead);
}

/** Read access from the scopes Microsoft reported for a sign-in. */
function grantsRead(scope) {
  return /(^|[\s/])Mail\.Read(Write)?(\s|$)/i.test(String(scope || ''));
}

function refresh(conn) {
  const refreshToken = secrets.open(conn.graph && conn.graph.refresh);
  if (!refreshToken) {
    return Promise.reject(new GraphError('The stored Microsoft sign-in could not be read. Sign in with Microsoft again.', { kind: 'auth' }));
  }
  return tokenRequest(conn.graph.tenant || tenantFor(conn.email), { grant_type: 'refresh_token', refresh_token: refreshToken }, canRead(conn) ? SCOPES : SEND_SCOPES);
}

async function graphFetch(accessToken, path, init) {
  const opts = Object.assign({}, init || {});
  opts.headers = Object.assign({ Authorization: 'Bearer ' + accessToken }, opts.headers || {});
  opts.signal = AbortSignal.timeout(25000);
  let res;
  try {
    res = await fetch(graphBase() + path, opts);
  } catch (err) {
    throw new GraphError('Could not reach Microsoft Graph: ' + (err.message || err), { kind: 'temporary' });
  }
  return res;
}

/** The signed-in mailbox: its address and display name. */
async function me(accessToken) {
  const res = await graphFetch(accessToken, '/me?$select=mail,userPrincipalName,displayName');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw failureFrom(res, data);
  return {
    email: String(data.mail || data.userPrincipalName || '').toLowerCase(),
    displayName: data.displayName || null
  };
}

/** Map a Graph error response to retry / back off / pause / give up. */
function failureFrom(res, data) {
  const err = (data && data.error) || {};
  const code = err.code || 'http_' + res.status;
  const message = 'Microsoft Graph ' + res.status + ' ' + code + (err.message ? ': ' + String(err.message).slice(0, 240) : '');
  const retryAfter = Number(res.headers.get('retry-after')) || null;
  let kind = 'temporary';
  if (res.status === 429 || /Quota|Throttl|ExceededMessageLimit|TooManyRequests|MailboxConcurrency|SubmissionQuota/i.test(code)) {
    kind = 'rate_limited';
  } else if (res.status === 401 || /InvalidAuthenticationToken|AccessDenied|SendAsDenied|SubmissionBlocked|AccountDisabled|MailboxNotEnabled/i.test(code) || res.status === 403) {
    // 403 includes a mailbox Microsoft has restricted for sending: stop and say so
    // rather than keep knocking.
    kind = 'auth';
  } else if (/InvalidRecipients|InvalidMimeContent|MessageSizeExceeded|ErrorRecipient|InvalidInternetMessageHeader/i.test(code) || res.status === 400 || res.status === 413) {
    kind = 'permanent';
  }
  return new GraphError(message, { kind, code, status: res.status, retryAfter });
}

/** Send a compiled MIME message as the signed-in user. Resolves on 202. */
async function sendMime(accessToken, raw) {
  const body = Buffer.from(raw).toString('base64');
  if (body.length > MAX_REQUEST_BYTES) {
    throw new GraphError('Message is ' + Math.round(body.length / 1048576 * 10) / 10 + ' MB once encoded; Microsoft Graph accepts up to 4 MB per message. Use smaller or fewer attachments.', { kind: 'permanent', code: 'MessageTooLarge' });
  }
  const res = await graphFetch(accessToken, '/me/sendMail', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body
  });
  if (res.status === 202 || res.ok) return { status: res.status };
  const data = await res.json().catch(() => ({}));
  throw failureFrom(res, data);
}

/**
 * A transport with the shape the worker already uses for nodemailer:
 * sendMail({ envelope, raw }) and close(). It keeps one access token for the
 * life of the worker invocation and refreshes it when it nears expiry.
 *
 * `onRefresh(graphPatch)` is called when Microsoft rotates the refresh token, so
 * the caller can store the new one. Microsoft keeps a sign-in alive for 90 days
 * from its last use, so storing the rotated token keeps the mailbox connected for
 * as long as it keeps sending.
 */
function tokenKeeper(conn, onRefresh) {
  let token = null;
  async function accessToken() {
    if (token && token.expiresAt - Date.now() > 120000) return token.accessToken;
    token = await refresh(conn);
    if (token.refreshToken && onRefresh) {
      try { await onRefresh({ refresh: secrets.seal(token.refreshToken), refreshedAt: Date.now() }); } catch (_) { /* best effort */ }
    }
    return token.accessToken;
  }
  accessToken.reset = () => { token = null; };
  return accessToken;
}

function createTransport(conn, onRefresh) {
  const accessToken = tokenKeeper(conn, onRefresh);

  return {
    kind: KIND,
    async sendMail({ envelope, raw }) {
      const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw));
      let access = await accessToken();
      try {
        await sendMime(access, bytes);
      } catch (err) {
        // An access token can be revoked before it expires; try once with a fresh one.
        if (err.status === 401) {
          accessToken.reset();
          access = await accessToken();
          await sendMime(access, bytes);
        } else {
          throw err;
        }
      }
      const head = bytes.subarray(0, 16384).toString('utf8');
      const messageId = (head.match(/^Message-ID:\s*(<[^>\r\n]+>)/im) || [])[1] || null;
      return {
        messageId,
        accepted: (envelope && envelope.to) || [],
        rejected: [],
        response: '202 Accepted by Microsoft 365'
      };
    },
    close() {}
  };
}

/**
 * Inbox messages received since a moment, oldest first, for finding replies.
 * Only the new part of each message (uniqueBody) is fetched as plain text, plus
 * the headers a threaded reply needs. Nothing is marked read.
 */
function createReader(conn, onRefresh) {
  const accessToken = tokenKeeper(conn, onRefresh);
  return {
    async listSince(sinceMs, limit) {
      const since = new Date(sinceMs).toISOString();
      const select = 'id,from,subject,receivedDateTime,internetMessageId,conversationId,uniqueBody,body,internetMessageHeaders';
      let path = '/me/mailFolders/inbox/messages?$filter=' + encodeURIComponent('receivedDateTime ge ' + since) +
        '&$orderby=' + encodeURIComponent('receivedDateTime asc') + '&$top=50&$select=' + select;
      const out = [];
      while (path && out.length < (limit || 500)) {
        const res = await graphFetch(await accessToken(), path, { headers: { Prefer: 'outlook.body-content-type="text"' } });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw failureFrom(res, data);
        for (const m of data.value || []) {
          const headers = {};
          for (const h of m.internetMessageHeaders || []) headers[String(h.name).toLowerCase()] = h.value;
          out.push({
            id: m.id,
            from: String((m.from && m.from.emailAddress && m.from.emailAddress.address) || '').toLowerCase(),
            fromName: (m.from && m.from.emailAddress && m.from.emailAddress.name) || null,
            subject: m.subject || '',
            receivedAt: Date.parse(m.receivedDateTime) || Date.now(),
            messageId: m.internetMessageId || null,
            references: headers.references || null,
            inReplyTo: headers['in-reply-to'] || null,
            autoSubmitted: headers['auto-submitted'] || null,
            text: String((m.uniqueBody && m.uniqueBody.content) || ''),
            fullText: String((m.body && m.body.content) || '')
          });
        }
        const next = data['@odata.nextLink'];
        path = next ? next.slice(graphBase().length) : null;
      }
      return out;
    }
  };
}

/** Is the stored sign-in still good? Used by "Re-test connection". */
async function verify(conn) {
  try {
    const t = await refresh(conn);
    const who = await me(t.accessToken);
    return {
      ok: true,
      message: 'Signed in to Microsoft 365 as ' + who.email,
      email: who.email,
      rotated: t.refreshToken ? secrets.seal(t.refreshToken) : null
    };
  } catch (err) {
    return { ok: false, message: err.message, kind: err.kind || 'temporary' };
  }
}

/** Public provider label and placeholders that keep SMTP-shaped screens working. */
const PROVIDER = { id: KIND, label: 'Microsoft 365 (signed in with Microsoft)', note: null, source: 'oauth' };
function placeholderSmtp(email) {
  return { host: 'graph.microsoft.com', port: 443, secure: true, user: email, pass: null };
}

module.exports = {
  KIND,
  SCOPES,
  SEND_SCOPES,
  PROVIDER,
  GraphError,
  config,
  configured,
  tenantFor,
  isGraph,
  authorizeUrl,
  redeemCode,
  refresh,
  me,
  sendMime,
  createTransport,
  createReader,
  canRead,
  grantsRead,
  verify,
  placeholderSmtp
};
