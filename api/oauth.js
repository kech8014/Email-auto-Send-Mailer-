'use strict';

const http = require('./_http');
const secrets = require('./_crypto');
const engine = require('./_engine');
const graph = require('./_graph');
const connection = require('./connection');

/**
 * "Sign in with Microsoft" for a Microsoft 365 mailbox.
 *
 *   GET /api/oauth/microsoft/start?account=main|new|<id>&name=<display name>
 *       Signed-in console users only. Redirects to Microsoft's sign-in page.
 *   GET /api/oauth/microsoft/callback?code=...&state=...
 *       Where Microsoft sends the browser back. The console's session cookie is
 *       SameSite=Strict, so the browser leaves it off this cross-site redirect;
 *       the response is a tiny page that re-posts the code to /finish, and that
 *       same-site request carries the cookie.
 *   POST /api/oauth/microsoft/finish
 *       Exchanges the code, finds out which mailbox signed in, and saves it like
 *       any other mailbox.
 *
 * The `state` is signed, expires in 10 minutes, and is bound to the console
 * session that started the sign-in, so a sign-in started by someone else (or
 * replayed later) cannot attach a mailbox to this workspace.
 *
 * Both steps reach this one file: vercel.json rewrites /api/oauth/microsoft/:step
 * here, and the local dev server routes on the first path segment.
 */

const STATE_PURPOSE = 'ms-oauth';

function stepOf(req) {
  const url = new URL(req.url, 'http://localhost');
  const query = req.query || Object.fromEntries(url.searchParams);
  if (query.step) return { step: String(query.step), query };
  const m = url.pathname.match(/\/microsoft\/(start|callback|finish)\/?$/);
  return { step: m ? m[1] : '', query: Object.assign(Object.fromEntries(url.searchParams), query) };
}

/** Must match a Redirect URI on the Entra app registration exactly. */
function redirectUri(req) {
  if (process.env.MS_REDIRECT_URI) return process.env.MS_REDIRECT_URI;
  let origin = null;
  if (process.env.PUBLIC_BASE_URL) origin = process.env.PUBLIC_BASE_URL.replace(/\/$/, '');
  else if (process.env.VERCEL_PROJECT_PRODUCTION_URL) origin = 'https://' + process.env.VERCEL_PROJECT_PRODUCTION_URL;
  else {
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    const proto = req.headers['x-forwarded-proto'] || (/^(localhost|127\.)/.test(String(host)) ? 'http' : 'https');
    origin = proto + '://' + host;
  }
  return origin + '/api/oauth/microsoft/callback';
}

function redirect(res, location) {
  res.statusCode = 302;
  res.setHeader('Location', location);
  res.setHeader('Cache-Control', 'no-store');
  res.end();
}

/** Back to the console's Connection page with the outcome in the query string. */
function backToConsole(res, outcome, detail) {
  const q = new URLSearchParams({ microsoft: outcome });
  if (detail) q.set('detail', String(detail).slice(0, 400));
  redirect(res, '/?' + q.toString() + '#connection');
}

async function start(req, res, session, query) {
  if (!graph.configured()) {
    return backToConsole(res, 'error', 'Microsoft sign-in is not set up yet: MS_CLIENT_ID and MS_CLIENT_SECRET are missing from the server environment.');
  }
  const account = String(query.account || engine.MAIN_ACCOUNT).slice(0, 64);
  const hint = engine.normalizeEmail(query.email || '');
  const state = secrets.signToken(STATE_PURPOSE, {
    ws: session.ws || 'default',
    sn: session.n,
    account,
    name: String(query.name || '').trim().slice(0, 120),
    hint: engine.isValidEmail(hint) ? hint : ''
  }, 10 * 60 * 1000);
  return redirect(res, graph.authorizeUrl({
    state,
    redirectUri: redirectUri(req),
    loginHint: engine.isValidEmail(hint) ? hint : '',
    tenant: graph.tenantFor(hint)
  }));
}

function escapeHtml(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Hop back onto our own origin so the Strict session cookie is sent. */
function relay(res, query) {
  const fields = ['code', 'state', 'error', 'error_description']
    .filter((k) => query[k])
    .map((k) => '<input type="hidden" name="' + k + '" value="' + escapeHtml(query[k]) + '">')
    .join('');
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.end('<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex">' +
    '<title>Finishing Microsoft sign-in…</title>' +
    '<body style="font-family:system-ui,sans-serif;padding:40px;color:#333">' +
    '<form id="f" method="POST" action="/api/oauth/microsoft/finish">' + fields +
    '<p>Finishing Microsoft sign-in…</p><noscript><button type="submit">Continue</button></noscript></form>' +
    '<script>document.getElementById("f").submit()</script></body>');
}

function readForm(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; if (raw.length > 32768) req.destroy(); });
    req.on('end', () => resolve(Object.fromEntries(new URLSearchParams(raw))));
    req.on('error', () => resolve({}));
  });
}

async function finish(req, res, query, session) {
  if (query.error) {
    const why = query.error === 'access_denied'
      ? 'Microsoft sign-in was cancelled or permission was not granted.'
      : 'Microsoft returned an error: ' + String(query.error_description || query.error).split('\n')[0];
    return backToConsole(res, 'error', why);
  }

  const claims = secrets.verifyToken(STATE_PURPOSE, String(query.state || ''));
  if (!claims) return backToConsole(res, 'error', 'The sign-in link expired or was not started from this console. Try again.');

  // The browser coming back must be the same signed-in console session that left.
  if (!session || (session.ws || 'default') !== claims.ws || session.n !== claims.sn) {
    return backToConsole(res, 'error', 'Sign in to the console first, then use "Sign in with Microsoft" from the Connection page.');
  }
  if (!query.code) return backToConsole(res, 'error', 'Microsoft did not return a sign-in code. Try again.');

  const tenant = graph.tenantFor(claims.hint);
  let tokens;
  let who;
  try {
    tokens = await graph.redeemCode({ code: String(query.code), redirectUri: redirectUri(req), tenant });
    who = await graph.me(tokens.accessToken);
  } catch (err) {
    return backToConsole(res, 'error', err.message);
  }
  if (!tokens.refreshToken) {
    return backToConsole(res, 'error', 'Microsoft did not grant lasting access. Add the offline_access permission to the app registration and sign in again.');
  }
  if (!engine.isValidEmail(who.email)) {
    return backToConsole(res, 'error', 'Signed in, but Microsoft did not report a mailbox address for this account.');
  }

  const slot = await connection.slotFor(who.email, claims.ws, claims.account);
  if (slot.error) return backToConsole(res, 'error', slot.error);

  const previous = claims.account && claims.account !== 'new' ? await engine.getConnection(claims.ws, slot.accountId) : null;
  const conn = {
    kind: graph.KIND,
    email: who.email,
    fromName: claims.name || (previous && previous.email === who.email ? previous.fromName : null) || who.displayName || null,
    domain: who.email.split('@')[1],
    provider: graph.PROVIDER,
    // Exchange Online allows 10,000 recipients a day per mailbox. Cold outreach
    // should run far below that; the campaign caps in Settings do the pacing.
    dailyLimit: 10000,
    smtp: graph.placeholderSmtp(who.email),
    imap: null,
    graph: {
      tenant,
      refresh: secrets.seal(tokens.refreshToken),
      refreshedAt: Date.now(),
      connectedAt: Date.now(),
      // Whether this sign-in lets the console read replies (Mail.Read).
      canRead: graph.grantsRead(tokens.scope)
    },
    health: { state: 'connected', checkedAt: Date.now(), message: 'Signed in to Microsoft 365 as ' + who.email },
    verifiedAt: Date.now(),
    createdAt: (previous && previous.createdAt) || Date.now()
  };
  await engine.setConnection(conn, claims.ws, slot.accountId);
  return backToConsole(res, 'connected', who.email);
}

/** A session that is valid and whose person has not been removed. */
async function liveSession(req) {
  const session = http.sessionFrom(req);
  if (!session) return null;
  if (session.ws && session.ws !== 'default') {
    try { if (!(await require('./_users').isActive(session.ws))) return null; } catch (_) { /* treat as active */ }
  }
  return session;
}

module.exports = async (req, res) => {
  const { step, query } = stepOf(req);
  try {
    if (step === 'start' && req.method === 'GET') {
      const session = await liveSession(req);
      if (!session) return backToConsole(res, 'error', 'Your console session expired. Sign in again, then retry.');
      return await start(req, res, session, query);
    }
    if (step === 'callback' && req.method === 'GET') return relay(res, query);
    if (step === 'finish' && req.method === 'POST') {
      const form = req.body && typeof req.body === 'object' ? req.body : await readForm(req);
      return await finish(req, res, form, await liveSession(req));
    }
    if (!['start', 'callback', 'finish'].includes(step)) return http.json(res, 404, { error: 'Unknown sign-in step' });
    return http.json(res, 405, { error: 'Method not allowed' });
  } catch (err) {
    console.error('[oauth] ' + (err && err.stack || err));
    return backToConsole(res, 'error', 'Unexpected error during Microsoft sign-in. Try again.');
  }
};
