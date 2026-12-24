'use strict';

/**
 * Replies test.
 *
 * Run with:  node scripts/replies.js
 *
 * Sends a campaign through a local SMTP sink, drops replies into a local IMAP
 * server's inbox, and checks the whole Replies flow against a fake Anthropic API
 * and a fake Microsoft 365:
 *   - only replies from people a campaign emailed are kept, once each;
 *   - Claude gets the original email and the reply, and the draft carries the
 *     signature; nothing is sent until a person approves it;
 *   - the approved answer goes out in the same thread and is filed in Sent;
 *   - the saved API key never reaches the browser;
 *   - Microsoft 365 mailboxes are read through Graph only with read permission,
 *     and older sign-ins keep refreshing with exactly what they were granted.
 */

process.env.SECRET_KEY = 'replies-test-key';
process.env.ACCESS_CODE = 'owner-code';
delete process.env.PUBLIC_BASE_URL;
delete process.env.ANTHROPIC_API_KEY;

const http = require('http');
const hoodiecrow = require('hoodiecrow-imap');
const { ImapFlow } = require('imapflow');
const { createSink } = require('./smtp-sink');
const store = require('../api/_store');
const secrets = require('../api/_crypto');
const engine = require('../api/_engine');
const worker = require('../api/_worker');
const users = require('../api/_users');
const campaignApi = require('../api/campaign');
const repliesApi = require('../api/replies');
const settingsApi = require('../api/settings');

let passed = 0;
function check(label, condition, detail) {
  if (condition) { passed += 1; console.log('  PASS  ' + label); }
  else { console.log('  FAIL  ' + label + (detail ? '  -> ' + detail : '')); process.exitCode = 1; }
}

async function call(handler, session, body) {
  const headers = { cookie: 'kech_session=' + encodeURIComponent(secrets.issueSession(session)) };
  const req = { method: 'POST', headers, body, url: '/api/x', socket: { remoteAddress: '127.0.0.1' } };
  const out = { status: 0, json: null };
  const res = {
    statusCode: 200, writableEnded: false,
    setHeader() {},
    end(text) { this.writableEnded = true; out.status = this.statusCode; try { out.json = JSON.parse(text); } catch (_) { out.json = text; } }
  };
  await handler(req, res);
  return out;
}

const owner = { ws: 'default', name: 'Owner', admin: true };
const pacing = { minDelayMs: 1000, maxDelayMs: 1100, randomize: false, hourlyCap: 100, dailyCap: 500 };

async function runToEnd(id) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    const r = await worker.runTick(id);
    const m = await engine.getMeta(id);
    if (m.status !== 'running') return m;
    if (r.skipped) await new Promise((x) => setTimeout(x, 150));
  }
  return engine.getMeta(id);
}

/** A fake Anthropic Messages API that answers by what the reply says. */
function fakeAnthropic() {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      requests.push({ headers: req.headers, body });
      const prompt = body.messages[0].content;
      const theirs = prompt.split('<their_reply>')[1] || '';
      let out = { category: 'interested', summary: 'Wants to talk.', should_reply: true, reason: '', suggest_suppress: false, reply_body: 'Hi Kyle,\n\nGreat, what day suits you?' };
      if (/retired/i.test(theirs)) out = { category: 'retired', summary: 'Retired.', should_reply: true, reason: '', suggest_suppress: false, reply_body: 'Hi Michael,\n\nCongratulations on your retirement!' };
      if (/unsubscribe/i.test(theirs)) out = { category: 'unsubscribe', summary: 'Asked to be removed.', should_reply: false, reason: 'Asked not to be contacted.', suggest_suppress: true, reply_body: '' };
      if (/shorter/i.test(prompt)) out.reply_body = 'Hi Kyle,\n\nWhen works?';
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        id: 'msg_' + requests.length, type: 'message', role: 'assistant', model: body.model, stop_reason: 'end_turn',
        usage: { input_tokens: 100, output_tokens: 20 },
        content: [{ type: 'text', text: JSON.stringify(out) }]
      }));
    });
  });
  return { server, requests };
}

/** A fake Microsoft: token endpoint, an inbox and sendMail. */
function fakeMicrosoft() {
  const state = { tokenScopes: [], sent: [], inbox: [] };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url.includes('/oauth2/v2.0/token')) {
        const form = new URLSearchParams(raw);
        state.tokenScopes.push(form.get('scope'));
        return res.end(JSON.stringify({ access_token: 'at', refresh_token: 'rt2', expires_in: 3600, scope: form.get('scope').replace('offline_access ', '') }));
      }
      if (req.url.startsWith('/v1/me/sendMail')) {
        state.sent.push(Buffer.from(raw, 'base64').toString('utf8'));
        res.statusCode = 202;
        return res.end();
      }
      if (req.url.startsWith('/v1/me/mailFolders/inbox/messages')) {
        state.lastInboxPrefer = req.headers.prefer;
        return res.end(JSON.stringify({ value: state.inbox }));
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  return { server, state };
}

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

async function main() {
  // --- servers ---
  const sink = createSink({});
  const smtpPort = await sink.listen(0);
  const imap = hoodiecrow({
    plugins: ['ID', 'UIDPLUS', 'SPECIAL-USE', 'LITERALPLUS', 'ENABLE'],
    users: { 'sender@firm.test': { password: 'pw' } },
    storage: { INBOX: { messages: [] }, '': { separator: '/', folders: { Sent: { 'special-use': '\\Sent', messages: [] } } } }
  });
  const imapPort = await new Promise((resolve) => imap.listen(0, () => resolve(imap.server.address().port)));
  const anthropic = fakeAnthropic();
  process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:' + await listen(anthropic.server);
  const ms = fakeMicrosoft();
  const msPort = await listen(ms.server);
  process.env.MS_CLIENT_ID = 'client';
  process.env.MS_CLIENT_SECRET = 'secret';
  process.env.MS_LOGIN_BASE = 'http://127.0.0.1:' + msPort;
  process.env.MS_GRAPH_BASE = 'http://127.0.0.1:' + msPort + '/v1';

  const imapClient = async () => {
    const c = new ImapFlow({ host: '127.0.0.1', port: imapPort, secure: false, auth: { user: 'sender@firm.test', pass: 'pw' }, logger: false });
    await c.connect();
    return c;
  };
  const deliver = async (raw) => {
    const c = await imapClient();
    await c.append('INBOX', raw.replace(/\n/g, '\r\n'));
    await c.logout();
  };

  await store.set('connection', {
    email: 'sender@firm.test', fromName: 'Howard Jackson', domain: 'firm.test',
    provider: { id: 'custom', label: 'Custom SMTP', source: 'manual' }, dailyLimit: 500,
    smtp: { host: '127.0.0.1', port: smtpPort, secure: false, user: 'sender@firm.test', pass: secrets.seal('pw') },
    imap: { host: '127.0.0.1', port: imapPort, secure: false, user: 'sender@firm.test' },
    health: { state: 'connected', checkedAt: Date.now(), message: 'ok' }, verifiedAt: Date.now(), createdAt: Date.now()
  });

  console.log('\nA campaign goes out');
  const created = await call(campaignApi, owner, {
    action: 'create', name: 'UAD outreach', accountId: 'main',
    rows: [
      { Email: 'kyle@x.test', First: 'Kyle' },
      { Email: 'michael@x.test', First: 'Michael' },
      { Email: 'ann@x.test', First: 'Ann' }
    ],
    columns: ['Email', 'First'], emailField: 'Email',
    subject: 'Certified General Appraiser available for UAD 3.6 report writing',
    body: 'Hi {{First}},\n\nI can handle the report writing for your 3.6 orders.', isHtml: false, pacing
  });
  const id = created.json.campaign.id;
  await call(campaignApi, owner, { action: 'control', command: 'start', id });
  const done = await runToEnd(id);
  check('the campaign sent to all three', done.stats.sent === 3, done.status + '/' + done.stats.sent);
  const kyleRow = (await engine.readRecipients(id, 0, 1))[0];
  const sinkCountAfterCampaign = sink.received.length;

  console.log('\nBefore anything arrives');
  let list = await call(repliesApi, owner, { action: 'list' });
  check('the list is empty and the AI shows as not set up', list.status === 200 && list.json.replies.length === 0 && list.json.ai.configured === false, JSON.stringify(list.json).slice(0, 200));
  check('the mailbox shows as readable', list.json.mailboxes[0].canRead === true);

  const old = new Date(Date.now() - 3 * 86400000).toUTCString();
  const now = new Date().toUTCString();
  await deliver(`From: Kyle Reavis <kyle@x.test>\nTo: sender@firm.test\nSubject: Re: Certified General Appraiser available for UAD 3.6 report writing\nMessage-ID: <k1@x.test>\nIn-Reply-To: ${kyleRow.messageId}\nReferences: ${kyleRow.messageId}\nDate: ${now}\n\nYeah we can chat. Call me when you're ready.\n\nOn Thu, Dec 17, 2026 at 9:00 AM Howard Jackson <sender@firm.test> wrote:\n> Hi Kyle,\n> I can handle the report writing\n`);
  await deliver(`From: Michael <michael@x.test>\nTo: sender@firm.test\nSubject: Re: Certified General Appraiser available for UAD 3.6 report writing\nMessage-ID: <m1@x.test>\nDate: ${now}\n\nThanks, but I retired in March.\n`);
  await deliver(`From: Ann <ann@x.test>\nTo: sender@firm.test\nSubject: Re: Certified General Appraiser\nMessage-ID: <a1@x.test>\nDate: ${now}\n\nPlease unsubscribe me.\n`);
  await deliver(`From: Stranger <stranger@else.test>\nTo: sender@firm.test\nSubject: Invoice\nMessage-ID: <s1@else.test>\nDate: ${now}\n\nPrivate business that is none of the app's concern.\n`);
  await deliver(`From: Kyle Reavis <kyle@x.test>\nTo: sender@firm.test\nSubject: Old thread\nMessage-ID: <k0@x.test>\nDate: ${old}\n\nThis was written before the campaign.\n`);

  console.log('\nChecking the mailbox');
  let synced = await call(repliesApi, owner, { action: 'sync' });
  check('three replies from campaign recipients are found', synced.status === 200 && synced.json.sync.added === 3, JSON.stringify(synced.json.sync));
  const froms = synced.json.replies.map((r) => r.from).sort().join();
  check('mail from people the campaign never emailed is ignored', froms === 'ann@x.test,kyle@x.test,michael@x.test', froms);
  check('mail written before the campaign went out is ignored', !synced.json.replies.some((r) => /Old thread/.test(r.subject)));
  check('nothing was sent to Claude yet', anthropic.requests.length === 0);
  check('nothing was sent to anyone', sink.received.length === sinkCountAfterCampaign);
  const kyle = synced.json.replies.find((r) => r.from === 'kyle@x.test');
  const full = await call(repliesApi, owner, { action: 'get', id: kyle.id });
  check('only what Kyle wrote is kept as his message', full.json.reply.text === "Yeah we can chat. Call me when you're ready.", JSON.stringify(full.json.reply.text));
  check('the quoted thread is kept apart', /wrote:/.test(full.json.reply.quoted));
  check('the original email to Kyle is shown, personalised', /Hi Kyle,/.test(full.json.original.text) && /UAD 3.6/.test(full.json.original.subject), JSON.stringify(full.json.original));
  check('the reply is linked to its campaign', full.json.reply.campaignId === id && full.json.reply.campaignName === 'UAD outreach');

  synced = await call(repliesApi, owner, { action: 'sync' });
  check('checking again stores nothing twice', synced.json.sync.added === 0 && synced.json.replies.length === 3, JSON.stringify(synced.json.sync));
  await deliver(`From: Kyle Reavis <kyle@x.test>\nTo: sender@firm.test\nSubject: Re: Certified General Appraiser\nMessage-ID: <k2@x.test>\nDate: ${new Date().toUTCString()}\n\nAlso, Thursday is a holiday.\n`);
  synced = await call(repliesApi, owner, { action: 'sync' });
  check('a new message after the last check is picked up', synced.json.sync.added === 1 && synced.json.replies.length === 4, JSON.stringify(synced.json.sync));

  console.log('\nDrafting with Claude');
  let draft = await call(repliesApi, owner, { action: 'draft', id: kyle.id });
  check('without an API key, drafting says how to fix it', draft.status === 400 && /API key/.test(draft.json.error), JSON.stringify(draft.json));

  const saved = await call(settingsApi, owner, { action: 'save', ai: { key: 'sk-ant-test-1234', profile: 'Howard is an MAI appraiser who writes UAD 3.6 reports on a fee split.', signature: 'Howard Jackson, MAI\nAdvent Appraisals\n212-488-0004' } });
  check('the AI settings are saved', saved.status === 200 && saved.json.settings.ai.keySaved === true && saved.json.settings.ai.keyHint === '…1234', JSON.stringify(saved.json.settings.ai));
  const got = await call(settingsApi, owner, { action: 'get' });
  check('the saved API key never reaches the browser', !JSON.stringify(saved.json).includes('sk-ant-test') && !JSON.stringify(got.json).includes('sk-ant-test') && !JSON.stringify(got.json).includes(String((await engine.getSettings('default')).ai.key)));
  check('the key is stored encrypted', !JSON.stringify(await engine.getSettings('default')).includes('sk-ant-test'));

  draft = await call(repliesApi, owner, { action: 'draft', id: kyle.id });
  check('a draft is written', draft.status === 200 && draft.json.reply.ai.category === 'interested', JSON.stringify(draft.json).slice(0, 200));
  const req0 = anthropic.requests[0];
  check('Claude Opus 5.5 is asked for structured JSON', req0.body.model === 'claude-opus-5-5' && req0.body.output_config.format.type === 'json_schema', JSON.stringify(req0.body.output_config).slice(0, 100));
  check('the saved key is used', req0.headers.authorization === 'Bearer sk-ant-test-1234' || req0.headers['x-api-key'] === 'sk-ant-test-1234');
  const prompt = req0.body.messages[0].content;
  check('Claude sees the email that was sent and the reply', prompt.includes('Hi Kyle,') && prompt.includes("Yeah we can chat") && prompt.includes('fee split'));
  check('the draft ends with the sign-off and signature', /Great, what day suits you\?\n\nBest,\n\nHoward Jackson, MAI\nAdvent Appraisals/.test(draft.json.reply.draft.body), JSON.stringify(draft.json.reply.draft.body));
  check('the draft answers in the same thread', draft.json.reply.draft.subject === 'Re: Certified General Appraiser available for UAD 3.6 report writing', draft.json.reply.draft.subject);
  check('drafting sends nothing', sink.received.length === sinkCountAfterCampaign);

  const redo = await call(repliesApi, owner, { action: 'draft', id: kyle.id, instruction: 'make it shorter' });
  check('a draft can be redone with an instruction', redo.status === 200 && /When works\?/.test(redo.json.reply.draft.body), JSON.stringify(redo.json.reply && redo.json.reply.draft));

  const ann = synced.json.replies.find((r) => r.from === 'ann@x.test');
  const annDraft = await call(repliesApi, owner, { action: 'draft', id: ann.id });
  check('an unsubscribe request gets no draft and a suggestion to stop', annDraft.json.reply.draft === null && annDraft.json.reply.ai.suggestSuppress === true, JSON.stringify(annDraft.json.reply.ai));

  console.log('\nOne signature per mailbox');
  const bodyOf = async (id) => (await call(repliesApi, owner, { action: 'get', id })).json.reply.draft.body;
  const sign = (signatures) => call(settingsApi, owner, { action: 'save', ai: { signatures } });
  const own = await sign({ 'Sender@Firm.test': 'Leo Test\nOther Co' });
  check('a mailbox signature is saved', own.json.settings.ai.signatures['sender@firm.test'] === 'Leo Test\nOther Co', JSON.stringify(own.json.settings.ai));
  check('a waiting draft switches to it', /Best,\n\nLeo Test\nOther Co$/.test(await bodyOf(kyle.id)) && !/Howard/.test(await bodyOf(kyle.id)), await bodyOf(kyle.id));
  const again2 = await call(repliesApi, owner, { action: 'draft', id: kyle.id });
  check('new drafts use it', /Best,\n\nLeo Test\nOther Co$/.test(again2.json.reply.draft.body), again2.json.reply.draft.body);
  await sign({ 'sender@firm.test': '' });
  check('clearing it goes back to the general signature', /Howard Jackson, MAI\nAdvent Appraisals\n212-488-0004$/.test(await bodyOf(kyle.id)), await bodyOf(kyle.id));

  console.log('\nSending an approved answer');
  const answer = 'Hi Kyle,\n\nGreat. Does Monday at 10 work?\n\nBest,\n\nHoward';
  const sentRes = await call(repliesApi, owner, { action: 'send', id: kyle.id, subject: redo.json.reply.draft.subject, body: answer });
  check('the answer is sent', sentRes.status === 200 && sentRes.json.reply.status === 'sent', JSON.stringify(sentRes.json).slice(0, 200));
  const out = sink.received[sink.received.length - 1];
  check('it goes to Kyle only', out && out.to.join() === 'kyle@x.test', out && out.to.join());
  check('it is threaded under his message', out && /In-Reply-To: <k1@x\.test>/i.test(out.raw) && /References: .*<k1@x\.test>/i.test(out.raw.replace(/\r\n\s+/g, ' ')), out && out.raw.slice(0, 600));
  check('it carries the edited text', out && /Does Monday at 10 work\?/.test(out.raw));
  check('the edit is recorded', sentRes.json.reply.sent.edited === true);
  const again = await call(repliesApi, owner, { action: 'send', id: kyle.id, body: answer });
  check('the same reply cannot be answered twice', again.status === 409, String(again.status));
  const c = await imapClient();
  const box = await c.mailboxOpen('Sent');
  let filed = false;
  for await (const m of c.fetch('1:*', { source: true })) if (/Does Monday at 10 work/.test(m.source.toString())) filed = true;
  check('a copy of the answer is filed in Sent, after the 3 campaign emails', filed && box.exists === 4, String(box.exists));
  const inboxBox = await c.mailboxOpen('INBOX');
  let unseen = 0;
  for await (const m of c.fetch('1:*', { flags: true })) if (!m.flags.has('\\Seen')) unseen += 1;
  check('reading the inbox marked nothing as read', unseen === inboxBox.exists, unseen + '/' + inboxBox.exists);
  await c.logout();
  const meta = await engine.getMeta(id);
  check('the campaign activity notes the answer', (meta.events || []).some((e) => /Answered a reply from kyle@x\.test/.test(e.message)));

  console.log('\nOther actions');
  const sup = await call(repliesApi, owner, { action: 'suppress', id: ann.id });
  check('Ann is added to the do-not-contact list', sup.status === 200 && (await engine.getSuppression('default')).includes('ann@x.test'));
  const michael = synced.json.replies.find((r) => r.from === 'michael@x.test');
  const dis = await call(repliesApi, owner, { action: 'dismiss', id: michael.id });
  const res2 = await call(repliesApi, owner, { action: 'restore', id: michael.id });
  check('a reply can be set aside and brought back', dis.json.reply.status === 'dismissed' && res2.json.reply.status === 'new');
  list = await call(repliesApi, owner, { action: 'list' });
  check('the counts add up', list.json.counts.sent === 1 && list.json.counts.dismissed === 1 && list.json.counts.toAnswer === 2, JSON.stringify(list.json.counts));
  const added = await users.addUser('Stranger');
  const stranger = await users.authenticate(added.code);
  const peek = await call(repliesApi, stranger, { action: 'get', id: kyle.id });
  const theirs = await call(repliesApi, stranger, { action: 'list' });
  check('another person cannot see these replies', peek.status === 404 && theirs.json.replies.length === 0, peek.status + '/' + theirs.json.replies.length);

  console.log('\nMicrosoft 365 mailbox');
  const graphConn = {
    kind: 'microsoft-graph', email: 'howard@m365.test', fromName: 'Howard', domain: 'm365.test',
    provider: { id: 'microsoft-graph', label: 'Microsoft 365', source: 'oauth' }, dailyLimit: 10000,
    smtp: { host: 'graph.microsoft.com', port: 443, secure: true, user: 'howard@m365.test', pass: null }, imap: null,
    graph: { tenant: 'm365.test', refresh: secrets.seal('rt'), refreshedAt: Date.now(), connectedAt: Date.now() },
    health: { state: 'connected' }, verifiedAt: Date.now(), createdAt: Date.now()
  };
  await engine.setConnection(graphConn, 'default', 'm_graph');
  const gc = await call(campaignApi, owner, {
    action: 'create', name: 'M365 run', accountId: 'm_graph', rows: [{ Email: 'sandra@y.test', First: 'Sandra' }],
    columns: ['Email', 'First'], emailField: 'Email', subject: 'Hello {{First}}', body: 'Hi {{First}}', isHtml: false, pacing
  });
  await call(campaignApi, owner, { action: 'control', command: 'start', id: gc.json.campaign.id });
  const gdone = await runToEnd(gc.json.campaign.id);
  check('the Microsoft campaign sent', gdone.stats.sent === 1, gdone.status);
  check('an older sign-in still refreshes with send-only scopes', ms.state.tokenScopes.every((s) => s === 'offline_access User.Read Mail.Send'), ms.state.tokenScopes.join(' | '));

  ms.state.inbox = [{
    id: 'g1', subject: 'Re: Hello Sandra', receivedDateTime: new Date().toISOString(), internetMessageId: '<g1@y.test>',
    from: { emailAddress: { address: 'Sandra@y.test', name: 'Sandra K' } },
    uniqueBody: { content: 'I am open to hearing more.' }, body: { content: 'I am open to hearing more.\n\nFrom: Howard\nSent: Monday' },
    internetMessageHeaders: [{ name: 'References', value: '<orig@m365.test>' }]
  }];
  synced = await call(repliesApi, owner, { action: 'sync' });
  const gbox = synced.json.mailboxes.find((m) => m.email === 'howard@m365.test');
  check('an older Microsoft sign-in asks to sign in again to read replies', gbox && gbox.canRead === false && /Sign in with Microsoft again/.test(gbox.problem), JSON.stringify(gbox));
  check('and nothing is read from it', !synced.json.replies.some((r) => r.from === 'sandra@y.test'));

  const fresh = await engine.getConnection('default', 'm_graph');
  fresh.graph.canRead = true;
  await engine.setConnection(fresh, 'default', 'm_graph');
  ms.state.tokenScopes = [];
  synced = await call(repliesApi, owner, { action: 'sync' });
  check('with read permission, the Microsoft reply is found', synced.json.replies.some((r) => r.from === 'sandra@y.test'), JSON.stringify(synced.json.sync));
  check('the refresh asks for read access only for that sign-in', ms.state.tokenScopes.length && ms.state.tokenScopes.every((s) => s === 'offline_access User.Read Mail.Send Mail.Read'), ms.state.tokenScopes.join(' | '));
  check('message bodies are asked for as plain text', /text/.test(ms.state.lastInboxPrefer || ''), ms.state.lastInboxPrefer);
  const sandra = synced.json.replies.find((r) => r.from === 'sandra@y.test');
  const sDraft = await call(repliesApi, owner, { action: 'draft', id: sandra.id });
  const sSend = await call(repliesApi, owner, { action: 'send', id: sandra.id, subject: sDraft.json.reply.draft.subject, body: 'Hi Sandra,\n\nGreat, let us talk.' });
  const gMime = ms.state.sent[ms.state.sent.length - 1] || '';
  check('the answer goes out through Microsoft 365', sSend.status === 200 && /To: .*sandra@y\.test/i.test(gMime), JSON.stringify(sSend.json).slice(0, 200));
  check('threaded under her message', /In-Reply-To: <g1@y\.test>/i.test(gMime) && /<orig@m365\.test>/.test(gMime));

  await sink.close();
  imap.close();
  anthropic.server.close();
  ms.server.close();
  console.log('\n' + passed + ' checks passed' + (process.exitCode ? ' (with failures)' : ''));
  setTimeout(() => process.exit(process.exitCode || 0), 100);
}

main().catch((err) => { console.error(err); process.exit(1); });
