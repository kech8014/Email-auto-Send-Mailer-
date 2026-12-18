'use strict';

/**
 * Microsoft 365 (Graph) sending, end to end, against a fake Microsoft.
 *
 * Run with:  node scripts/microsoft.js
 *
 * A local HTTP server plays both Microsoft sign-in (the OAuth token endpoint)
 * and Microsoft Graph (/me and /me/sendMail). The test signs a mailbox in through
 * the real /api/oauth handler, then runs real campaigns through the worker:
 * delivery as raw MIME, a throttled send that backs off and goes through, a bad
 * recipient that fails permanently, a revoked sign-in that pauses the campaign,
 * an oversized message, and the rule that no token ever reaches the browser.
 */

process.env.SECRET_KEY = 'ms-test-key';
process.env.ACCESS_CODE = 'kech';
process.env.MS_CLIENT_ID = 'client-123';
process.env.MS_CLIENT_SECRET = 'secret-xyz';
process.env.MS_TENANT_ID = 'tenant-abc';
process.env.PUBLIC_BASE_URL = 'https://kech.test';

const http = require('http');

const sentMime = [];
const calls = { token: [], send: 0 };
let throttledOnce = false;

const fake = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    const reply = (status, body, headers) => {
      res.writeHead(status, Object.assign({ 'Content-Type': 'application/json' }, headers || {}));
      res.end(body === undefined ? '' : JSON.stringify(body));
    };

    if (req.method === 'POST' && url.pathname === '/tenant-abc/oauth2/v2.0/token') {
      const f = Object.fromEntries(new URLSearchParams(raw));
      calls.token.push(f);
      if (f.client_id !== 'client-123' || f.client_secret !== 'secret-xyz') return reply(401, { error: 'invalid_client' });
      if (f.grant_type === 'authorization_code') {
        if (f.code !== 'good-code' || f.redirect_uri !== 'https://kech.test/api/oauth/microsoft/callback') {
          return reply(400, { error: 'invalid_grant', error_description: 'AADSTS70008: bad code' });
        }
        return reply(200, { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600, token_type: 'Bearer' });
      }
      if (f.grant_type === 'refresh_token') {
        if (f.refresh_token === 'rt-1' || f.refresh_token === 'rt-2') {
          return reply(200, { access_token: 'at-2', refresh_token: 'rt-2', expires_in: 3600, token_type: 'Bearer' });
        }
        return reply(400, { error: 'invalid_grant', error_description: 'AADSTS50173: The provided grant has expired due to it being revoked.' });
      }
      return reply(400, { error: 'unsupported_grant_type' });
    }

    const bearer = (req.headers.authorization || '').replace(/^Bearer /, '');
    if (!/^at-[12]$/.test(bearer)) return reply(401, { error: { code: 'InvalidAuthenticationToken', message: 'Access token is empty.' } });

    if (req.method === 'GET' && url.pathname === '/v1.0/me') {
      return reply(200, { mail: 'Leo@ApexRev.test', userPrincipalName: 'leo@apexrev.test', displayName: 'Leo Apex' });
    }
    if (req.method === 'POST' && url.pathname === '/v1.0/me/sendMail') {
      calls.send += 1;
      if (!/text\/plain/.test(req.headers['content-type'] || '')) return reply(400, { error: { code: 'ErrorInvalidRequest', message: 'expected base64 MIME' } });
      const mime = Buffer.from(raw, 'base64').toString('utf8');
      const to = (mime.match(/^To:\s*(.*)$/im) || [])[1] || '';
      if (/throttle@/.test(to) && !throttledOnce) {
        throttledOnce = true;
        return reply(429, { error: { code: 'ApplicationThrottled', message: 'Application is over its MailboxConcurrency limit.' } }, { 'Retry-After': '1' });
      }
      if (/bad@/.test(to)) return reply(400, { error: { code: 'ErrorInvalidRecipients', message: 'At least one recipient is not valid.' } });
      sentMime.push(mime);
      res.writeHead(202); return res.end();
    }
    return reply(404, { error: { code: 'NotFound' } });
  });
});

let passed = 0;
function check(label, condition, detail) {
  if (condition) { passed += 1; console.log('  PASS  ' + label); }
  else { console.log('  FAIL  ' + label + (detail ? '  -> ' + detail : '')); process.exitCode = 1; }
}

async function main() {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const port = fake.address().port;
  process.env.MS_LOGIN_BASE = 'http://127.0.0.1:' + port;
  process.env.MS_GRAPH_BASE = 'http://127.0.0.1:' + port + '/v1.0';
  console.log('\nFake Microsoft listening on 127.0.0.1:' + port + '\n');

  const store = require('../api/_store');
  const secrets = require('../api/_crypto');
  const engine = require('../api/_engine');
  const worker = require('../api/_worker');
  const oauth = require('../api/oauth');
  const connectionApi = require('../api/connection');

  const owner = { ws: 'default', name: 'Owner', admin: true };
  const sessionToken = secrets.issueSession(owner);
  const sessionClaims = secrets.verifySession(sessionToken);
  const cookieFor = (token) => 'kech_session=' + encodeURIComponent(token);

  async function call(handler, { method, url, cookie, body }) {
    const req = { method, url, headers: { host: 'kech.test', cookie: cookie || '' }, body, socket: { remoteAddress: '127.0.0.1' } };
    const out = { status: 0, headers: {}, body: '' };
    const res = {
      statusCode: 200, writableEnded: false,
      setHeader(k, v) { out.headers[k.toLowerCase()] = v; },
      end(text) { this.writableEnded = true; out.status = this.statusCode; out.body = text || ''; }
    };
    await handler(req, res);
    try { out.json = JSON.parse(out.body); } catch (_) { out.json = null; }
    return out;
  }
  const outcome = (r) => Object.fromEntries(new URLSearchParams(((r.headers.location || '').split('#')[0].split('?')[1]) || ''));

  console.log('Sign in with Microsoft');
  const start = await call(oauth, { method: 'GET', url: '/api/oauth/microsoft/start?account=main&email=leo%40apexrev.test&name=Leo%20at%20Apex', cookie: cookieFor(sessionToken) });
  const loc = new URL(start.headers.location || 'http://none/');
  check('start redirects to Microsoft', start.status === 302 && loc.pathname === '/tenant-abc/oauth2/v2.0/authorize', start.headers.location);
  check('asks only for Mail.Send, Mail.Read, User.Read and offline_access', loc.searchParams.get('scope') === 'offline_access User.Read Mail.Send Mail.Read', loc.searchParams.get('scope'));
  check('sends the registered redirect URI', loc.searchParams.get('redirect_uri') === 'https://kech.test/api/oauth/microsoft/callback');
  check('pre-fills the mailbox address', loc.searchParams.get('login_hint') === 'leo@apexrev.test');
  const state = loc.searchParams.get('state');

  const noSession = await call(oauth, { method: 'GET', url: '/api/oauth/microsoft/start?account=main' });
  check('start without a console session is refused', outcome(noSession).microsoft === 'error');

  const relay = await call(oauth, { method: 'GET', url: '/api/oauth/microsoft/callback?code=good-code&state=' + encodeURIComponent(state) + '&x=%22%3E%3Cscript%3E' });
  check('callback relays to /finish on our own origin', relay.status === 200 && /action="\/api\/oauth\/microsoft\/finish"/.test(relay.body) && relay.body.includes('value="good-code"'));
  const evil = await call(oauth, { method: 'GET', url: '/api/oauth/microsoft/callback?code=%22%3E%3Cscript%3Ealert(1)%3C%2Fscript%3E&state=s' });
  check('relay page escapes what Microsoft sends back', !evil.body.includes('<script>alert(1)') && evil.body.includes('&quot;&gt;&lt;script&gt;'));

  const forged = await call(oauth, { method: 'POST', url: '/api/oauth/microsoft/finish', cookie: cookieFor(sessionToken), body: { code: 'good-code', state: state.slice(0, -2) + 'xx' } });
  check('a tampered state is refused', outcome(forged).microsoft === 'error' && /expired|not started/.test(outcome(forged).detail));
  const other = await call(oauth, { method: 'POST', url: '/api/oauth/microsoft/finish', cookie: cookieFor(secrets.issueSession(owner)), body: { code: 'good-code', state } });
  check('a different console session cannot finish this sign-in', outcome(other).microsoft === 'error' && /Sign in to the console first/.test(outcome(other).detail));
  const anon = await call(oauth, { method: 'POST', url: '/api/oauth/microsoft/finish', body: { code: 'good-code', state } });
  check('finishing without the session cookie is refused', outcome(anon).microsoft === 'error');
  const denied = await call(oauth, { method: 'POST', url: '/api/oauth/microsoft/finish', cookie: cookieFor(sessionToken), body: { error: 'access_denied', error_description: 'The user declined.' } });
  check('declining on Microsoft\'s page comes back as a clear message', /cancelled|not granted/.test(outcome(denied).detail || ''));

  const done = await call(oauth, { method: 'POST', url: '/api/oauth/microsoft/finish', cookie: cookieFor(sessionToken), body: { code: 'good-code', state } });
  check('finish connects the mailbox', outcome(done).microsoft === 'connected' && outcome(done).detail === 'leo@apexrev.test', done.headers.location);
  check('and returns to the Connection page', /#connection$/.test(done.headers.location || ''));
  check('the code was redeemed with the client secret', calls.token.some((t) => t.grant_type === 'authorization_code' && t.client_secret === 'secret-xyz'));

  const conn = await engine.getConnection('default', 'main');
  check('stored as a Microsoft Graph mailbox', conn && conn.kind === 'microsoft-graph' && conn.email === 'leo@apexrev.test');
  check('display name from the form is kept', conn.fromName === 'Leo at Apex', conn.fromName);
  check('refresh token is sealed at rest', conn.graph && secrets.open(conn.graph.refresh) === 'rt-1' && !JSON.stringify(conn).includes('rt-1'));
  check('no access token is stored', !JSON.stringify(conn).includes('at-1'));

  const got = await call(connectionApi, { method: 'POST', url: '/api/connection', cookie: cookieFor(sessionToken), body: { action: 'get' } });
  check('the browser sees the mailbox as Microsoft 365', got.json && got.json.connection.kind === 'microsoft-graph' && /Microsoft 365/.test(got.json.connection.provider.label));
  check('no token or sealed secret reaches the browser', !got.body.includes(conn.graph.refresh) && !/rt-1|at-1|refresh/.test(got.body));
  const prov = await call(connectionApi, { method: 'POST', url: '/api/connection', cookie: cookieFor(sessionToken), body: { action: 'providers' } });
  check('the form is told Microsoft sign-in is available', prov.json && prov.json.microsoft === true);

  const again = await call(oauth, { method: 'POST', url: '/api/oauth/microsoft/finish', cookie: cookieFor(sessionToken), body: { code: 'good-code', state: secrets.signToken('ms-oauth', { ws: 'default', sn: sessionClaims.n, account: 'new', name: '', hint: '' }) } });
  check('the same mailbox cannot be connected twice', outcome(again).microsoft === 'error' && /already connected/.test(outcome(again).detail));

  console.log('\nRe-test connection');
  const re = await call(connectionApi, { method: 'POST', url: '/api/connection', cookie: cookieFor(sessionToken), body: { action: 'recheck', accountId: 'main' } });
  check('re-test signs in and reports the mailbox', re.json && re.json.connection.health.state === 'connected' && /leo@apexrev.test/.test(re.json.connection.health.message), re.body);
  check('the rotated refresh token is kept', secrets.open((await engine.getConnection('default', 'main')).graph.refresh) === 'rt-2');

  console.log('\nSending through Microsoft Graph');
  async function runCampaign(name, rows, extra) {
    const c = await engine.createCampaign(Object.assign({
      name, rows, columns: ['Email', 'First'], emailField: 'Email',
      subject: 'Hello {{First}}', body: '<p>Hi {{First}},</p><p>About your billing.</p>', isHtml: true,
      pacing: { minDelayMs: 200, maxDelayMs: 300, randomize: true, hourlyCap: 100, dailyCap: 500 },
      retry: { maxAttempts: 3, baseBackoffMs: 250 },
      sender: { email: 'leo@apexrev.test', name: 'Leo at Apex', provider: 'Microsoft 365', domain: 'apexrev.test' }
    }, extra || {}));
    let meta = await engine.getMeta(c.id);
    meta.status = 'running'; meta.startedAt = Date.now(); meta.nextSendAt = Date.now();
    await engine.setMeta(meta);
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      const r = await worker.runTick(c.id);
      meta = await engine.getMeta(c.id);
      if (meta.status !== 'running') break;
      if (r.skipped) await new Promise((x) => setTimeout(x, 100));
    }
    return { meta, recipients: await engine.readRecipients(c.id, 0, 50) };
  }

  const first = await runCampaign('Graph outreach', [
    { Email: 'ana@clinic.test', First: 'Ana' },
    { Email: 'throttle@clinic.test', First: 'Theo' },
    { Email: 'bad@clinic.test', First: 'Bad' },
    { Email: 'ben@clinic.test', First: 'Ben' }
  ], { attachments: [{ name: 'apex-overview.pdf', size: 14, type: 'application/pdf', data: Buffer.from('%PDF-1.4 apex').toString('base64') }] });
  const byEmail = Object.fromEntries(first.recipients.map((r) => [r.email, r]));
  check('campaign completed', first.meta.status === 'completed', first.meta.status);
  check('3 delivered, 1 failed', first.meta.stats.sent === 3 && first.meta.stats.failed === 1, JSON.stringify(first.meta.stats));
  check('a throttled send backed off and then went through', throttledOnce && byEmail['throttle@clinic.test'].status === 'sent' && first.meta.events.some((e) => /rate limit/i.test(e.message || e.label || JSON.stringify(e))));
  check('an invalid recipient failed permanently, without retries', byEmail['bad@clinic.test'].status === 'failed' && byEmail['bad@clinic.test'].attempts === 1 && /ErrorInvalidRecipients/.test(byEmail['bad@clinic.test'].lastError));
  const ana = sentMime.find((m) => /^To:.*ana@clinic\.test/im.test(m)) || '';
  check('sent from the signed-in mailbox with its display name', /^From:\s*"?Leo at Apex"?\s*<leo@apexrev\.test>/im.test(ana), (ana.match(/^From:.*$/im) || [])[0]);
  check('merge fields filled in', /^Subject:\s*Hello Ana/im.test(ana));
  check('List-Unsubscribe header kept', /^List-Unsubscribe:\s*<mailto:leo@apexrev\.test\?subject=unsubscribe>/im.test(ana));
  check('attachment delivered', /apex-overview\.pdf/.test(ana));
  check('Message-ID recorded for each delivery', byEmail['ana@clinic.test'].messageId && ana.includes(byEmail['ana@clinic.test'].messageId), byEmail['ana@clinic.test'].messageId);

  console.log('\nOversized message');
  const big = await runCampaign('Too big', [{ Email: 'cara@clinic.test', First: 'Cara' }], {
    attachments: [{ name: 'huge.pdf', size: 3500000, type: 'application/pdf', data: Buffer.alloc(3500000, 1).toString('base64') }]
  });
  check('a message over Graph\'s 4 MB limit fails with a clear reason', big.meta.stats.failed === 1 && /4 MB/.test(big.recipients[0].lastError), big.recipients[0].lastError);

  console.log('\nRevoked sign-in');
  const revoked = await engine.getConnection('default', 'main');
  revoked.graph.refresh = secrets.seal('revoked-token');
  await engine.setConnection(revoked, 'default', 'main');
  const before = calls.send;
  const stopped = await runCampaign('After revocation', [{ Email: 'dan@clinic.test', First: 'Dan' }, { Email: 'eve@clinic.test', First: 'Eve' }]);
  check('campaign pauses instead of failing everyone', stopped.meta.status === 'blocked' && stopped.meta.stats.failed === 0, stopped.meta.status + ' ' + JSON.stringify(stopped.meta.stats));
  check('and says why', stopped.meta.events.some((e) => /invalid_grant/.test(JSON.stringify(e))));
  check('nothing was sent with the revoked sign-in', calls.send === before);
  const re2 = await call(connectionApi, { method: 'POST', url: '/api/connection', cookie: cookieFor(sessionToken), body: { action: 'recheck', accountId: 'main' } });
  check('re-test shows the sign-in needs redoing', re2.json.connection.health.state === 'invalid_credentials' && /Sign in with Microsoft again/.test(re2.json.connection.health.message), re2.json.connection.health.message);

  console.log('\n' + passed + ' checks passed' + (process.exitCode ? ', some FAILED' : '') + '\n');
  fake.close();
  if (store.driver === 'memory') process.exit(process.exitCode || 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
