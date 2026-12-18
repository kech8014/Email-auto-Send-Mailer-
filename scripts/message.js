'use strict';

/**
 * "View message" test.
 *
 * Run with:  node scripts/message.js
 *
 * Sends a real campaign through a local SMTP sink, then asks the API for the
 * message each recipient got and checks it against what the sink received:
 * the subject and body shown must be the ones that were actually mailed.
 */

process.env.SECRET_KEY = 'message-test-key';
process.env.ACCESS_CODE = 'owner-code';

const { createSink } = require('./smtp-sink');
const store = require('../api/_store');
const secrets = require('../api/_crypto');
const engine = require('../api/_engine');
const worker = require('../api/_worker');
const campaignApi = require('../api/campaign');
const users = require('../api/_users');

let passed = 0;
function check(label, condition, detail) {
  if (condition) { passed += 1; console.log('  PASS  ' + label); }
  else { console.log('  FAIL  ' + label + (detail ? '  -> ' + detail : '')); process.exitCode = 1; }
}

async function call(session, body) {
  const headers = { cookie: 'kech_session=' + encodeURIComponent(secrets.issueSession(session)) };
  const req = { method: 'POST', headers, body, url: '/api/campaign', socket: { remoteAddress: '127.0.0.1' } };
  const out = { status: 0, json: null };
  const res = {
    statusCode: 200, writableEnded: false,
    setHeader() {},
    end(text) { this.writableEnded = true; out.status = this.statusCode; try { out.json = JSON.parse(text); } catch (_) { out.json = text; } }
  };
  await campaignApi(req, res);
  return out;
}

/** Undo quoted-printable so the sink's raw MIME can be searched as text. */
const unQP = (s) => s.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));

const owner = { ws: 'default', name: 'Owner', admin: true };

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

async function main() {
  const sink = createSink({});
  const port = await sink.listen(0);

  await store.set('connection', {
    email: 'sender@firm.test', fromName: 'Ana Sender', domain: 'firm.test',
    provider: { id: 'custom', label: 'Custom SMTP', source: 'manual' }, dailyLimit: 500,
    smtp: { host: '127.0.0.1', port, secure: false, user: 'sender@firm.test', pass: secrets.seal('pw') },
    imap: null, health: { state: 'connected', checkedAt: Date.now(), message: 'SMTP verified' }, verifiedAt: Date.now(), createdAt: Date.now()
  });

  const rows = [
    { Email: 'maria@x.test', First: 'Maria', Company: 'Smith & Sons' },
    { Email: 'juan@x.test', First: 'Juan', Company: '' },
    { Email: 'lucia@x.test', First: 'Lucia', Company: 'Acme' }
  ];
  const created = await call(owner, {
    action: 'create', name: 'ViewMessage', accountId: 'main',
    rows, columns: ['Email', 'First', 'Company'], emailField: 'Email',
    subject: 'Hola {{First}}', body: '<p>Hi {{First}}, about {{Company|your firm}}.</p>', isHtml: true,
    pacing: { minDelayMs: 1000, maxDelayMs: 1100, randomize: false, hourlyCap: 100, dailyCap: 500 }
  });
  const id = created.json.campaign.id;

  console.log('\nBefore sending');
  const before = await call(owner, { action: 'message', id, index: 0 });
  check('a queued recipient shows the message that will go out', before.status === 200 && before.json.message.status === 'queued' && before.json.message.subject === 'Hola Maria', JSON.stringify(before.json).slice(0, 200));

  await call(owner, { action: 'control', command: 'start', id });
  const done = await runToEnd(id);
  check('the campaign sent everything', done.status === 'completed' && done.stats.sent === 3, done.status + '/' + done.stats.sent);

  console.log('\nRecipients list');
  const list = await call(owner, { action: 'recipients', id, offset: 0, limit: 200, filter: 'all' });
  check('each recipient row carries its position', list.json.recipients.map((r) => r.index).join() === '0,1,2');
  const searched = await call(owner, { action: 'recipients', id, offset: 0, limit: 200, filter: 'all', search: 'lucia' });
  check('the position survives a search', searched.json.recipients.length === 1 && searched.json.recipients[0].index === 2, JSON.stringify(searched.json.recipients.map((r) => r.index)));

  console.log('\nThe message shown matches the message sent');
  for (let i = 0; i < rows.length; i += 1) {
    const r = await call(owner, { action: 'message', id, index: i });
    const msg = r.json.message;
    const got = sink.received.find((m) => m.to.includes(rows[i].Email));
    const raw = got ? unQP(got.raw) : '';
    check(rows[i].Email + ': subject matches', msg.subject === 'Hola ' + rows[i].First && raw.includes('Subject: ' + msg.subject), msg.subject);
    check(rows[i].Email + ': body matches', Boolean(msg.html) && raw.includes(msg.html), msg.html);
    check(rows[i].Email + ': shows sent, with time and sender', msg.status === 'sent' && msg.sentAt > 0 && msg.to === rows[i].Email && msg.from === 'Ana Sender <sender@firm.test>', JSON.stringify(msg).slice(0, 200));
  }
  const m0 = (await call(owner, { action: 'message', id, index: 0 })).json.message;
  check('values are escaped in HTML as they were sent', m0.html.includes('Smith &amp; Sons'), m0.html);
  const m1 = (await call(owner, { action: 'message', id, index: 1 })).json.message;
  check('the fallback used for an empty cell is shown', m1.html.includes('your firm'), m1.html);

  console.log('\nLimits');
  const outOfRange = await call(owner, { action: 'message', id, index: 99 });
  check('an index past the end is not found', outOfRange.status === 404, String(outOfRange.status));
  const bad = await call(owner, { action: 'message', id, index: 'x' });
  check('a non-number index is not found', bad.status === 404, String(bad.status));
  const added = await users.addUser('Stranger');
  const stranger = await users.authenticate(added.code);
  const other = await call(stranger, { action: 'message', id, index: 0 });
  check('another workspace cannot read the message', other.status === 404, String(other.status));

  await sink.close();
  console.log('\n' + passed + ' checks passed' + (process.exitCode ? ' (with failures)' : ''));
}

main().catch((err) => { console.error(err); process.exit(1); });
