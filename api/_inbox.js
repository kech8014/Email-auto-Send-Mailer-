'use strict';

const store = require('./_store');
const engine = require('./_engine');
const graph = require('./_graph');

/**
 * Replies to campaigns.
 *
 * Reads each connected mailbox's inbox and keeps only messages from people a
 * campaign actually emailed. Everything else in the inbox is never downloaded:
 * for IMAP only the sender of each new message is read first, and the full
 * message is fetched only for a match. Nothing is marked read or moved.
 *
 * Storage, per workspace:
 *   replies/index        reply ids, newest first
 *   reply/<id>           one reply, with the AI's classification and draft
 *   inbox/<accountId>    where the last check of that mailbox stopped
 */

const MAX_REPLIES = 2000;
const LOOKBACK_MS = 30 * 86400000;
const MAX_TEXT = 20000;

const indexKey = (ws) => store.nsKey(ws, 'replies/index');
const replyKey = (ws, id) => store.nsKey(ws, 'reply/' + id);
const stateKey = (ws, accountId) => store.nsKey(ws, 'inbox/' + accountId);

async function listIds(ws) {
  return (await store.get(indexKey(ws))) || [];
}

async function getReply(ws, id) {
  if (!/^r_[a-z0-9]+$/.test(String(id || ''))) return null;
  return store.get(replyKey(ws, id));
}

async function saveReply(ws, reply) {
  reply.updatedAt = Date.now();
  await store.set(replyKey(ws, reply.id), reply);
  return reply;
}

async function listReplies(ws) {
  const out = [];
  for (const id of await listIds(ws)) {
    const r = await getReply(ws, id);
    if (r) out.push(r);
  }
  return out;
}

/**
 * Who each mailbox has emailed: { accountId: Map(email -> recipient info) }.
 * Only recipients a campaign really sent to count. When one address is in
 * several campaigns, the most recent send wins, since that is what they are
 * answering.
 */
async function sentRecipients(ws) {
  const accounts = await engine.listConnections(ws);
  const byAccount = {};
  const earliest = {};
  for (const id of await store.listCampaignIds(ws)) {
    const meta = await engine.getMeta(id);
    if (!meta || !meta.stats || !meta.stats.sent) continue;
    const picked = engine.pickAccount(meta, accounts);
    const accountId = picked.id;
    const map = byAccount[accountId] || (byAccount[accountId] = new Map());
    if (meta.startedAt) earliest[accountId] = Math.min(earliest[accountId] || Infinity, meta.startedAt);
    for (let chunk = 0; chunk < Math.max(1, meta.chunkCount || 0); chunk += 1) {
      const rows = await engine.getChunk(meta.id, chunk);
      rows.forEach((row, local) => {
        if (row.status !== 'sent' || !row.email) return;
        const email = String(row.email).toLowerCase();
        const prior = map.get(email);
        if (prior && prior.sentAt >= (row.sentAt || 0)) return;
        map.set(email, {
          campaignId: meta.id,
          campaignName: meta.name,
          index: chunk * engine.CHUNK_SIZE + local,
          sentAt: row.sentAt || 0,
          messageId: row.messageId || null
        });
      });
    }
  }
  return { accounts, byAccount, earliest };
}

/** The part of a reply the person wrote, without the quoted thread below it. */
function splitQuoted(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const markers = [
    /^\s*On .{3,200}wrote:\s*$/i,                 // Gmail, Apple Mail
    /^\s*El .{3,200}escribió:\s*$/i,
    /^\s*-{2,}\s*Original Message\s*-{2,}/i,      // Outlook (older)
    /^\s*_{5,}\s*$/,                              // Outlook separator line
    /^\s*From:\s.+$/i,                            // Outlook header block
    /^\s*De:\s.+$/i,
    /^\s*Sent from my (iPhone|iPad|Android|mobile)/i
  ];
  let cut = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    // "On ... wrote:" is sometimes wrapped over two lines.
    const joined = line + ' ' + (lines[i + 1] || '');
    if (markers.some((re) => re.test(line)) || /^\s*On .{3,200}wrote:\s*$/i.test(joined.trim()) && /^\s*On /i.test(line)) { cut = i; break; }
    if (/^\s*>/.test(line) && lines.slice(i).every((l) => /^\s*(>|$)/.test(l))) { cut = i; break; }
  }
  const own = lines.slice(0, cut).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  const quoted = lines.slice(cut).join('\n').trim();
  return { own: own || String(text || '').trim(), quoted: own ? quoted : '' };
}

/** Out-of-office and other machine replies, by their headers or wording. */
function looksAutomatic(headers, subject) {
  const auto = String(headers.autoSubmitted || '').toLowerCase();
  if (auto && auto !== 'no') return true;
  return /^(automatic reply|auto(matic)?[- ]?reply|out of (the )?office|respuesta autom[aá]tica|fuera de la oficina)\b/i.test(String(subject || '').trim());
}

function newId() {
  return 'r_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/** Turn a raw message from either reader into a stored reply. */
function toReply(msg, account, match) {
  const own = msg.text && msg.text.trim() ? { own: msg.text.trim(), quoted: '' } : splitQuoted(msg.fullText);
  if (msg.text && msg.fullText && !own.quoted) {
    own.quoted = splitQuoted(msg.fullText).quoted;
  }
  return {
    id: newId(),
    accountId: account.id,
    mailbox: account.conn.email,
    campaignId: match.campaignId,
    campaignName: match.campaignName,
    recipientIndex: match.index,
    from: msg.from,
    fromName: msg.fromName || null,
    subject: msg.subject || '',
    text: own.own.slice(0, MAX_TEXT),
    quoted: own.quoted.slice(0, MAX_TEXT),
    receivedAt: msg.receivedAt || Date.now(),
    messageId: msg.messageId || null,
    inReplyTo: msg.inReplyTo || null,
    references: msg.references || null,
    automatic: looksAutomatic({ autoSubmitted: msg.autoSubmitted }, msg.subject),
    status: 'new',
    ai: null,
    draft: null,
    createdAt: Date.now()
  };
}

// ------------------------------------------------------------------ readers --

/** Can this mailbox be read, and if not, what should the person do? */
function readability(conn) {
  if (graph.isGraph(conn)) {
    return graph.canRead(conn)
      ? { ok: true }
      : { ok: false, reason: 'Sign in with Microsoft again (Connection page) to let the console read replies. Your earlier sign-in only allowed sending.' };
  }
  if (!conn.imap || !conn.imap.host) {
    return { ok: false, reason: 'This mailbox has no IMAP server set. Add it on the Connection page so replies can be read.' };
  }
  return { ok: true };
}

async function readImap(conn, state, sinceMs, deadline) {
  const { ImapFlow } = require('imapflow');
  const { simpleParser } = require('mailparser');
  const creds = engine.smtpCredentials(conn);
  if (!creds.pass) throw new Error('Stored password could not be decrypted. Reconnect the mailbox.');
  const client = new ImapFlow({
    host: conn.imap.host,
    port: conn.imap.port || 993,
    secure: conn.imap.secure !== false,
    auth: { user: conn.imap.user || conn.email, pass: creds.pass },
    logger: false,
    emitLogs: false,
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000
  });
  client.on('error', () => {});
  await client.connect();
  try {
    const box = await client.mailboxOpen('INBOX', { readOnly: true });
    const validity = String(box.uidValidity);
    let uids;
    if (state.uidValidity === validity && state.lastUid) {
      uids = box.exists ? await client.search({ uid: (state.lastUid + 1) + ':*' }, { uid: true }) : [];
      uids = (uids || []).filter((u) => u > state.lastUid);
    } else {
      uids = box.exists ? await client.search({ since: new Date(sinceMs) }, { uid: true }) : [];
    }
    uids = (uids || []).sort((a, b) => a - b);
    const next = { uidValidity: validity, lastUid: state.uidValidity === validity ? state.lastUid || 0 : 0 };
    const headers = [];
    if (uids.length) {
      for await (const m of client.fetch(uids.join(','), { uid: true, envelope: true, internalDate: true }, { uid: true })) {
        const from = (m.envelope && m.envelope.from && m.envelope.from[0]) || {};
        headers.push({ uid: m.uid, from: String(from.address || '').toLowerCase(), fromName: from.name || null, date: m.internalDate });
      }
    }
    return {
      next,
      headers,
      async full(uid) {
        const m = await client.fetchOne(String(uid), { source: true }, { uid: true });
        const parsed = await simpleParser(m.source);
        const header = (name) => {
          const v = parsed.headers.get(name);
          return v == null ? null : (typeof v === 'object' && v.text ? v.text : String(v));
        };
        const text = parsed.text || (parsed.html ? engine.textFromHtml(parsed.html) : '');
        return {
          subject: parsed.subject || '',
          receivedAt: (parsed.date && parsed.date.getTime()) || Date.now(),
          messageId: parsed.messageId || null,
          inReplyTo: parsed.inReplyTo || null,
          references: Array.isArray(parsed.references) ? parsed.references.join(' ') : (parsed.references || null),
          autoSubmitted: header('auto-submitted'),
          text: '',
          fullText: text
        };
      },
      close: () => client.logout().catch(() => {})
    };
  } catch (err) {
    await client.logout().catch(() => {});
    throw err;
  }
}

/**
 * Check one mailbox for new replies. Returns { added, error }.
 * Only senders in `recipients` are kept; the stop point is saved so the next
 * check starts where this one ended.
 */
async function syncAccount(ws, account, recipients, earliest, known, deadline) {
  const conn = account.conn;
  const can = readability(conn);
  const sKey = stateKey(ws, account.id);
  const state = (await store.get(sKey)) || {};
  if (!can.ok) {
    await store.set(sKey, Object.assign(state, { checkedAt: Date.now(), error: can.reason, needsAction: true }));
    return { added: [], error: can.reason };
  }
  const sinceMs = Math.max(Date.now() - LOOKBACK_MS, (earliest || Date.now()) - 86400000);
  const own = String(conn.email || '').toLowerCase();
  const added = [];

  try {
    if (graph.isGraph(conn)) {
      const reader = graph.createReader(conn, async (patch) => {
        const fresh = await engine.getConnection(ws, account.id);
        if (fresh && graph.isGraph(fresh) && fresh.email === conn.email) {
          fresh.graph = Object.assign({}, fresh.graph, patch);
          await engine.setConnection(fresh, ws, account.id);
        }
      });
      const from = Math.max(sinceMs, state.since || 0);
      const messages = await reader.listSince(from, 500);
      let newest = state.since || 0;
      for (const msg of messages) {
        newest = Math.max(newest, msg.receivedAt + 1000);
        const match = recipients.get(msg.from);
        if (!match || msg.from === own) continue;
        if (msg.messageId && known.has(msg.messageId)) continue;
        if (msg.receivedAt < match.sentAt - 60000) continue; // written before our email went out
        const reply = toReply(msg, account, match);
        added.push(reply);
        if (reply.messageId) known.add(reply.messageId);
      }
      await store.set(sKey, { since: newest || from, checkedAt: Date.now(), error: null });
    } else {
      const session = await readImap(conn, state, sinceMs, deadline);
      try {
        let lastUid = session.next.lastUid;
        for (const h of session.headers) {
          if (Date.now() > deadline) break;
          const match = recipients.get(h.from);
          if (match && h.from !== own) {
            const msg = Object.assign(await session.full(h.uid), { from: h.from, fromName: h.fromName });
            const fresh = !(msg.messageId && known.has(msg.messageId)) && msg.receivedAt >= match.sentAt - 60000;
            if (fresh) {
              const reply = toReply(msg, account, match);
              added.push(reply);
              if (reply.messageId) known.add(reply.messageId);
            }
          }
          lastUid = Math.max(lastUid, h.uid);
        }
        await store.set(sKey, { uidValidity: session.next.uidValidity, lastUid, checkedAt: Date.now(), error: null });
      } finally {
        await session.close();
      }
    }
  } catch (err) {
    const message = (err && (err.responseText || err.message)) || String(err);
    await store.set(sKey, Object.assign(state, { checkedAt: Date.now(), error: message }));
    return { added, error: message };
  }
  return { added, error: null };
}

/**
 * Check every mailbox of a workspace. One check at a time per workspace, so two
 * open tabs cannot store the same reply twice.
 */
async function sync(ws, budgetMs) {
  const lock = await store.acquireLock('inbox-sync:' + ws, 60000);
  if (!lock) return { busy: true, added: 0, mailboxes: [] };
  const deadline = Date.now() + (budgetMs || 40000);
  try {
    const { accounts, byAccount, earliest } = await sentRecipients(ws);
    const existing = await listReplies(ws);
    const known = new Set(existing.map((r) => r.messageId).filter(Boolean));
    const results = [];
    let ids = await listIds(ws);
    for (const account of accounts) {
      const recipients = byAccount[account.id];
      if (!recipients || !recipients.size) {
        results.push({ accountId: account.id, email: account.conn.email, added: 0, error: null, skipped: 'no campaign has sent from this mailbox yet' });
        continue;
      }
      if (Date.now() > deadline) {
        results.push({ accountId: account.id, email: account.conn.email, added: 0, error: null, skipped: 'out of time; checked next time' });
        continue;
      }
      const res = await syncAccount(ws, account, recipients, earliest[account.id], known, deadline);
      for (const reply of res.added) await saveReply(ws, reply);
      if (res.added.length) {
        ids = [...res.added.sort((a, b) => b.receivedAt - a.receivedAt).map((r) => r.id), ...ids].slice(0, MAX_REPLIES);
        await store.set(indexKey(ws), ids);
      }
      results.push({ accountId: account.id, email: account.conn.email, added: res.added.length, error: res.error });
    }
    return { busy: false, added: results.reduce((n, r) => n + r.added, 0), mailboxes: results };
  } finally {
    await store.releaseLock('inbox-sync:' + ws, lock);
  }
}

/** Where each mailbox stands: last check, problem to fix. */
async function mailboxStatus(ws) {
  const out = [];
  for (const account of await engine.listConnections(ws)) {
    const state = (await store.get(stateKey(ws, account.id))) || {};
    const can = readability(account.conn);
    out.push({
      accountId: account.id,
      email: account.conn.email,
      canRead: can.ok,
      problem: can.ok ? (state.error || null) : can.reason,
      checkedAt: state.checkedAt || null
    });
  }
  return out;
}


// ---- shared by the Replies screen (api/replies.js) and the Claude Code connector (api/mcp.js)

/** What a list shows: enough to scan, not the whole thread. */
function brief(r) {
  return {
    id: r.id,
    from: r.from,
    fromName: r.fromName,
    subject: r.subject,
    snippet: String(r.text || '').replace(/\s+/g, ' ').slice(0, 220),
    receivedAt: r.receivedAt,
    campaignId: r.campaignId,
    campaignName: r.campaignName,
    mailbox: r.mailbox,
    status: r.status,
    automatic: Boolean(r.automatic),
    category: r.ai ? r.ai.category : null,
    summary: r.ai ? r.ai.summary : null,
    shouldReply: r.ai ? r.ai.shouldReply : null,
    hasDraft: Boolean(r.draft && String(r.draft.body || '').trim()),
    draftedBy: r.ai ? (r.ai.model === 'claude-code' ? 'claude-code' : 'api') : null,
    sentAt: r.sentAt || null
  };
}

/** The email that person received from the campaign, as plain text. */
async function originalFor(reply) {
  const meta = await engine.getMeta(reply.campaignId);
  if (!meta) return { subject: '', text: '(The campaign was deleted, so the original email is not available.)' };
  const row = (await engine.readRecipients(meta.id, reply.recipientIndex, 1))[0];
  if (!row) return { subject: meta.subject || '', text: '' };
  const content = require('./_worker').renderContent(meta, row);
  return { subject: content.subject, text: content.text };
}

function replySubject(subject) {
  const s = String(subject || '').trim();
  return /^(re|aw|sv|rv)\s*:/i.test(s) ? s : 'Re: ' + s;
}

/**
 * Store a classification and draft on a reply. The draft gets the sign-off and
 * signature from Settings. Nothing is sent: a person sends it from the Replies screen.
 * `force` keeps a draft even when Claude advised not answering (a reviewer asked for one).
 */
async function applyDraft(ws, reply, result, settings, force) {
  reply.ai = result;
  reply.aiError = null;
  const keep = (result.shouldReply || force) && String(result.body || '').trim();
  reply.draft = keep
    ? { subject: replySubject(reply.subject), body: require('./_ai').withSignature(result.body, settings, reply.mailbox) }
    : null;
  if (reply.status === 'new') reply.status = 'drafted';
  return saveReply(ws, reply);
}

/**
 * After the sign-off or a signature changes, update unsent drafts that still end
 * with the old one. A draft whose ending was edited by hand is left alone.
 */
async function resignDrafts(ws, before, after) {
  const { withSignature } = require('./_ai');
  for (const reply of await listReplies(ws)) {
    if (reply.status === 'sent' || !reply.draft) continue;
    const oldEnd = withSignature('', before, reply.mailbox);
    const newEnd = withSignature('', after, reply.mailbox);
    const body = String(reply.draft.body || '');
    if (oldEnd === newEnd || !oldEnd || !body.endsWith('\n\n' + oldEnd)) continue;
    reply.draft.body = [body.slice(0, -oldEnd.length).trim(), newEnd].filter(Boolean).join('\n\n');
    await saveReply(ws, reply);
  }
}

module.exports = { resignDrafts, sync, listReplies, getReply, saveReply, mailboxStatus, splitQuoted, looksAutomatic, readability, brief, originalFor, replySubject, applyDraft };
