'use strict';

/**
 * Three mailboxes, three campaigns, at the same time.
 *
 * Each campaign sends through its own local SMTP sink. The check that matters is
 * the overlap: every campaign must have started before any of them finished, and
 * each mailbox must have mailed only its own list.
 *
 *   node scripts/parallel.js
 */

process.env.SECRET_KEY = 'parallel-test-key';
process.env.ACCESS_CODE = 'owner-code';

const secrets = require('../api/_crypto');
const engine = require('../api/_engine');
const worker = require('../api/_worker');
const connectionApi = require('../api/connection');
const campaignApi = require('../api/campaign');
const { createSink } = require('./smtp-sink');

let passed = 0;
function check(label, condition, detail) {
  if (condition) { passed += 1; console.log('  PASS  ' + label); }
  else { console.log('  FAIL  ' + label + (detail ? '  -> ' + detail : '')); process.exitCode = 1; }
}

async function call(handler, body) {
  const headers = { cookie: 'kech_session=' + encodeURIComponent(secrets.issueSession({ ws: 'default', name: 'Owner', admin: true })) };
  const req = { method: 'POST', headers, body, url: '/api/x', socket: { remoteAddress: '127.0.0.1' } };
  const out = {};
  const res = { statusCode: 200, setHeader() {}, end(text) { this.writableEnded = true; out.status = this.statusCode; out.json = JSON.parse(text); } };
  await handler(req, res);
  return out;
}

async function main() {
  const emails = ['one@a.test', 'two@b.test', 'three@c.test'];
  const sinks = [];
  for (let i = 0; i < emails.length; i += 1) {
    const sink = createSink({});
    const port = await sink.listen(0);
    sinks.push(sink);
    const r = await call(connectionApi, {
      action: 'save', accountId: i ? 'new' : 'main', email: emails[i], password: 'pw', skipImap: true,
      fromName: 'Sender ' + (i + 1), smtp: { host: '127.0.0.1', port, secure: false }
    });
    check(emails[i] + ' connects', r.status === 200, JSON.stringify(r.json));
  }
  const boxes = (await call(connectionApi, { action: 'list' })).json.connections;
  check('all three mailboxes are listed', boxes.length === 3, String(boxes.length));

  const ids = [];
  for (const email of emails) {
    const r = await call(campaignApi, {
      action: 'create', name: 'From ' + email, accountId: boxes.find((b) => b.email === email).id,
      rows: [1, 2, 3].map((n) => ({ Email: 'r' + n + '-' + email })), columns: ['Email'], emailField: 'Email',
      subject: 'Hello', body: 'Hi', isHtml: false,
      pacing: { minDelayMs: 1000, maxDelayMs: 1000, randomize: false, hourlyCap: 100, dailyCap: 500 }
    });
    ids.push(r.json.campaign.id);
  }
  const starts = [];
  for (const id of ids) starts.push((await call(campaignApi, { action: 'control', id, command: 'start' })).status);
  check('all three start without a conflict', starts.every((s) => s === 200), starts.join());
  const listed = (await call(campaignApi, { action: 'list' })).json.campaigns;
  check('all three show as running together', listed.filter((c) => c.status === 'running').length === 3);

  await Promise.all(ids.map((id) => worker.runTick(id)));
  const metas = await Promise.all(ids.map((id) => engine.getMeta(id)));
  check('all three finish', metas.every((m) => m.status === 'completed' && m.stats.sent === 3), metas.map((m) => m.status + '/' + m.stats.sent).join());
  const lastFirstSend = Math.max(...metas.map((m) => Math.min(...m.sendLog)));
  const firstFinish = Math.min(...metas.map((m) => Math.max(...m.sendLog)));
  check('they really overlapped', lastFirstSend < firstFinish, lastFirstSend + ' vs ' + firstFinish);
  emails.forEach((email, i) => check(email + ' mailed only its own list, from its own address',
    sinks[i].received.length === 3 && sinks[i].received.every((m) => String(m.to).endsWith(email) && m.raw.includes('Sender ' + (i + 1)) && m.raw.includes('<' + email + '>')),
    JSON.stringify(sinks[i].received.map((m) => m.to))));

  const all = (await call(campaignApi, { action: 'analytics' })).json.totals;
  const one = (await call(campaignApi, { action: 'analytics', accountId: boxes[1].id })).json.totals;
  check('the dashboard counts every email together', all.campaigns === 3 && all.sent === 9, JSON.stringify(all));
  check('and one email on its own', one.campaigns === 1 && one.sent === 3, JSON.stringify(one));

  console.log('\n' + passed + ' checks passed');
  process.exit(process.exitCode || 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
