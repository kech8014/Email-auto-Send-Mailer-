'use strict';

const http = require('./_http');
const engine = require('./_engine');
const inbox = require('./_inbox');
const ai = require('./_ai');
const graph = require('./_graph');
const providers = require('./_providers');
const sent = require('./_sent');
const worker = require('./_worker');

/**
 * Replies to campaigns: check the mailboxes, draft answers with Claude, and send
 * an answer once a person has approved it. Nothing is ever sent without that
 * approval: drafting only stores a draft.
 */

const wsOf = (session) => (session && session.ws) || 'default';

/** What the list shows: enough to scan, not the whole thread. */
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
    sentAt: r.sentAt || null
  };
}

async function overview(ws) {
  const settings = await engine.getSettings(ws);
  const replies = await inbox.listReplies(ws);
  const counts = { toAnswer: 0, sent: 0, dismissed: 0, all: replies.length };
  for (const r of replies) {
    if (r.status === 'sent') counts.sent += 1;
    else if (r.status === 'dismissed') counts.dismissed += 1;
    else counts.toAnswer += 1;
  }
  return {
    replies: replies.map(brief),
    counts,
    mailboxes: await inbox.mailboxStatus(ws),
    ai: { configured: Boolean(ai.apiKey(settings)), source: ai.keySource(settings), model: ai.MODEL }
  };
}

/** The email that person received from the campaign, as plain text. */
async function originalFor(reply) {
  const meta = await engine.getMeta(reply.campaignId);
  if (!meta) return { subject: '', text: '(The campaign was deleted, so the original email is not available.)' };
  const row = (await engine.readRecipients(meta.id, reply.recipientIndex, 1))[0];
  if (!row) return { subject: meta.subject || '', text: '' };
  const content = worker.renderContent(meta, row);
  return { subject: content.subject, text: content.text };
}

function replySubject(subject) {
  const s = String(subject || '').trim();
  return /^(re|aw|sv|rv)\s*:/i.test(s) ? s : 'Re: ' + s;
}

/** Send an approved answer from the mailbox the reply came to, in the same thread. */
async function sendAnswer(ws, reply, subject, body) {
  const conn = await engine.getConnection(ws, reply.accountId);
  if (!conn || String(conn.email).toLowerCase() !== String(reply.mailbox).toLowerCase()) {
    throw new Error('The mailbox ' + reply.mailbox + ' is no longer connected. Connect it again to answer from it.');
  }
  const viaGraph = graph.isGraph(conn);
  const credentials = viaGraph ? null : engine.smtpCredentials(conn);
  if (!viaGraph && !credentials.pass) throw new Error('Stored credentials could not be decrypted. Reconnect the mailbox.');

  const message = {
    from: conn.fromName ? '"' + conn.fromName.replace(/"/g, '') + '" <' + conn.email + '>' : conn.email,
    to: reply.fromName ? { name: reply.fromName, address: reply.from } : reply.from,
    subject,
    text: body
  };
  if (reply.messageId) {
    message.inReplyTo = reply.messageId;
    message.references = [reply.references, reply.messageId].filter(Boolean).join(' ');
  }
  const MailComposer = require('nodemailer/lib/mail-composer');
  const raw = await new MailComposer(message).compile().build();
  const envelope = { from: conn.email, to: [reply.from] };

  let info;
  if (viaGraph) {
    const transport = graph.createTransport(conn, async (patch) => {
      const fresh = await engine.getConnection(ws, reply.accountId);
      if (fresh && graph.isGraph(fresh) && fresh.email === conn.email) {
        fresh.graph = Object.assign({}, fresh.graph, patch);
        await engine.setConnection(fresh, ws, reply.accountId);
      }
    });
    info = await transport.sendMail({ envelope, raw });
  } else {
    const transport = providers.transportFor(credentials);
    try {
      info = await transport.sendMail({ envelope, raw });
    } finally {
      transport.close();
    }
  }

  // File a copy in Sent, as a mail client would. Graph does this itself.
  let sentWarning = null;
  if (!viaGraph) {
    const saver = sent.createSentSaver(conn, credentials);
    if (saver.enabled) {
      sentWarning = await Promise.race([saver.save(raw), new Promise((r) => setTimeout(() => r('timed out'), 8000))]);
      saver.close().catch(() => {});
    }
  }
  const head = raw.subarray(0, 16384).toString('utf8');
  return {
    messageId: (info && info.messageId) || (head.match(/^Message-ID:\s*(<[^>\r\n]+>)/im) || [])[1] || null,
    sentWarning
  };
}

/** Record the answer in the campaign's activity feed. */
async function noteOnCampaign(reply, text) {
  const meta = await engine.getMeta(reply.campaignId);
  if (!meta) return;
  engine.pushEvent(meta, 'reply', text, reply.from);
  await engine.setMeta(meta);
}

module.exports = http.protect(async (req, res, session) => {
  const body = await http.readJson(req, 256 * 1024);
  const ws = wsOf(session);

  switch (body.action) {
    case 'list':
      return http.json(res, 200, await overview(ws));

    case 'sync': {
      const result = await inbox.sync(ws, 35000);
      return http.json(res, 200, Object.assign(await overview(ws), { sync: result }));
    }

    case 'get': {
      const reply = await inbox.getReply(ws, body.id);
      if (!reply) return http.json(res, 404, { error: 'Reply not found' });
      return http.json(res, 200, { reply, original: await originalFor(reply) });
    }

    case 'draft': {
      const reply = await inbox.getReply(ws, body.id);
      if (!reply) return http.json(res, 404, { error: 'Reply not found' });
      if (reply.status === 'sent') return http.json(res, 409, { error: 'This reply was already answered.' });
      const settings = await engine.getSettings(ws);
      let result;
      try {
        result = await ai.draftReply({ settings, reply, original: await originalFor(reply), extra: body.instruction });
      } catch (err) {
        reply.aiError = err.message;
        await inbox.saveReply(ws, reply);
        return http.json(res, err.kind === 'config' ? 400 : 502, { error: err.message, kind: err.kind || 'error' });
      }
      reply.ai = result;
      reply.aiError = null;
      reply.draft = result.shouldReply || body.instruction
        ? { subject: replySubject(reply.subject), body: ai.withSignature(result.body, settings) }
        : null;
      if (reply.status === 'new') reply.status = 'drafted';
      await inbox.saveReply(ws, reply);
      return http.json(res, 200, { reply, brief: brief(reply) });
    }

    case 'send': {
      const reply = await inbox.getReply(ws, body.id);
      if (!reply) return http.json(res, 404, { error: 'Reply not found' });
      if (reply.status === 'sent') return http.json(res, 409, { error: 'This reply was already answered.' });
      const subject = String(body.subject || '').trim() || replySubject(reply.subject);
      const text = String(body.body || '').trim();
      if (!text) return http.json(res, 400, { error: 'The answer is empty.' });
      if (text.length > 20000) return http.json(res, 400, { error: 'The answer is too long.' });
      let outcome;
      try {
        outcome = await sendAnswer(ws, reply, subject, text);
      } catch (err) {
        return http.json(res, 502, { error: 'Could not send: ' + (err.message || err) });
      }
      reply.status = 'sent';
      reply.sentAt = Date.now();
      reply.sent = { subject, body: text, messageId: outcome.messageId, edited: Boolean(reply.draft && reply.draft.body !== text) };
      await inbox.saveReply(ws, reply);
      await noteOnCampaign(reply, 'Answered a reply from ' + reply.from).catch(() => {});
      return http.json(res, 200, { reply, brief: brief(reply), warning: outcome.sentWarning ? 'Sent, but no copy was filed in Sent: ' + outcome.sentWarning : null });
    }

    case 'dismiss':
    case 'restore': {
      const reply = await inbox.getReply(ws, body.id);
      if (!reply) return http.json(res, 404, { error: 'Reply not found' });
      if (reply.status === 'sent') return http.json(res, 409, { error: 'This reply was already answered.' });
      reply.status = body.action === 'dismiss' ? 'dismissed' : (reply.ai ? 'drafted' : 'new');
      await inbox.saveReply(ws, reply);
      return http.json(res, 200, { reply, brief: brief(reply) });
    }

    case 'suppress': {
      const reply = await inbox.getReply(ws, body.id);
      if (!reply) return http.json(res, 404, { error: 'Reply not found' });
      await engine.addSuppression([reply.from], ws);
      reply.suppressed = true;
      if (reply.status !== 'sent') reply.status = 'dismissed';
      await inbox.saveReply(ws, reply);
      return http.json(res, 200, { reply, brief: brief(reply) });
    }

    case 'save-draft': {
      const reply = await inbox.getReply(ws, body.id);
      if (!reply) return http.json(res, 404, { error: 'Reply not found' });
      if (reply.status === 'sent') return http.json(res, 409, { error: 'This reply was already answered.' });
      reply.draft = { subject: String(body.subject || replySubject(reply.subject)).slice(0, 500), body: String(body.body || '').slice(0, 20000) };
      await inbox.saveReply(ws, reply);
      return http.json(res, 200, { reply, brief: brief(reply) });
    }

    default:
      return http.json(res, 400, { error: 'Unknown action' });
  }
});
