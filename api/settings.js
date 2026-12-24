'use strict';

const http = require('./_http');
const engine = require('./_engine');
const users = require('./_users');
const secrets = require('./_crypto');
const ai = require('./_ai');
const connector = require('./_connector');
const inbox = require('./_inbox');

/** Settings as the browser sees them: the saved API key never leaves the server. */
function publicSettings(settings) {
  const saved = settings.ai || {};
  return Object.assign({}, settings, {
    ai: {
      profile: saved.profile || '',
      instructions: saved.instructions || '',
      signoff: saved.signoff != null ? saved.signoff : 'Best,',
      signature: saved.signature || '',
      signatures: saved.signatures || {},
      keySaved: Boolean(saved.key),
      keySource: ai.keySource(settings),
      keyHint: saved.keyHint || null
    }
  });
}

function claudeCodeStatus(link) {
  return link ? { connected: true, createdAt: link.createdAt, lastUsedAt: link.lastUsedAt || null } : { connected: false };
}

function baseUrl(req) {
  if (process.env.PUBLIC_BASE_URL) return process.env.PUBLIC_BASE_URL.replace(/\/+$/, '');
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const proto = req.headers['x-forwarded-proto'] || (process.env.VERCEL ? 'https' : 'http');
  return proto + '://' + host;
}

/** Merge an AI settings change into what is saved. */
function nextAi(current, input) {
  const out = Object.assign({}, current || {});
  const text = (v, max) => String(v == null ? '' : v).slice(0, max);
  if (input.profile !== undefined) out.profile = text(input.profile, 4000);
  if (input.instructions !== undefined) out.instructions = text(input.instructions, 2000);
  if (input.signoff !== undefined) out.signoff = text(input.signoff, 100);
  if (input.signature !== undefined) out.signature = text(input.signature, 1000);
  if (input.signatures && typeof input.signatures === 'object') {
    const all = Object.assign({}, out.signatures);
    for (const [email, value] of Object.entries(input.signatures).slice(0, 50)) {
      if (!email.includes('@')) continue;
      const signature = text(value, 1000);
      if (signature.trim()) all[email.toLowerCase()] = signature;
      else delete all[email.toLowerCase()];
    }
    out.signatures = all;
  }
  if (input.clearKey) { delete out.key; delete out.keyHint; }
  const key = String(input.key || '').trim();
  if (key) {
    out.key = secrets.seal(key);
    out.keyHint = '…' + key.slice(-4);
  }
  return out;
}

/** Workspace defaults: pacing policy, retry policy, templates, retention. */

function sanitisePacing(input) {
  if (!input) return {};
  const out = {};
  if (input.minDelayMs != null) out.minDelayMs = clamp(Number(input.minDelayMs), 1000, 3600000);
  if (input.maxDelayMs != null) out.maxDelayMs = clamp(Number(input.maxDelayMs), 1000, 3600000);
  if (input.randomize != null) out.randomize = Boolean(input.randomize);
  if (input.hourlyCap != null) out.hourlyCap = clamp(Number(input.hourlyCap), 1, 10000);
  if (input.dailyCap != null) out.dailyCap = clamp(Number(input.dailyCap), 1, 100000);
  if (out.minDelayMs && out.maxDelayMs && out.maxDelayMs < out.minDelayMs) {
    out.maxDelayMs = out.minDelayMs;
  }
  return out;
}

function sanitiseRetry(input) {
  if (!input) return {};
  const out = {};
  if (input.maxAttempts != null) out.maxAttempts = clamp(Number(input.maxAttempts), 1, 10);
  if (input.baseBackoffMs != null) out.baseBackoffMs = clamp(Number(input.baseBackoffMs), 1000, 900000);
  return out;
}

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

module.exports = http.protect(async (req, res, session) => {
  const body = await http.readJson(req, 128 * 1024);
  // Settings and the suppression list belong to whoever is signed in.
  const ws = (session && session.ws) || 'default';
  const isOwner = Boolean(session && session.admin === true && ws === 'default');

  // ---- People (owner only) -------------------------------------------------
  if (typeof body.action === 'string' && body.action.startsWith('users-')) {
    if (!isOwner) return http.json(res, 403, { error: 'Only the owner can manage people' });
    if (body.action === 'users-list') {
      return http.json(res, 200, { users: await users.listUsers() });
    }
    if (body.action === 'users-add') {
      return http.json(res, 200, await users.addUser(body.name));
    }
    if (body.action === 'users-reset') {
      return http.json(res, 200, await users.resetCode(String(body.id || '')));
    }
    if (body.action === 'users-remove') {
      return http.json(res, 200, await users.removeUser(String(body.id || ''), engine));
    }
    return http.json(res, 400, { error: 'Unknown action' });
  }

  if (body.action === 'get') {
    return http.json(res, 200, {
      settings: publicSettings(await engine.getSettings(ws)),
      suppression: (await engine.getSuppression(ws)).length,
      claudeCode: claudeCodeStatus(await connector.status(ws))
    });
  }

  // ---- Claude Code connector: one token per person, shown once ---------------
  if (body.action === 'claude-code-connect') {
    const token = await connector.create(ws);
    const url = baseUrl(req) + '/api/mcp';
    return http.json(res, 200, {
      claudeCode: claudeCodeStatus(await connector.status(ws)),
      url,
      command: 'claude mcp add --transport http --scope user kech ' + url + ' --header "Authorization: Bearer ' + token + '"'
    });
  }
  if (body.action === 'claude-code-disconnect') {
    await connector.revoke(ws);
    return http.json(res, 200, { claudeCode: claudeCodeStatus(null) });
  }

  if (body.action === 'save') {
    const patch = {};
    if (body.pacing) patch.pacing = sanitisePacing(body.pacing);
    if (body.retry) patch.retry = sanitiseRetry(body.retry);
    for (const key of ['defaultSubject', 'defaultBody', 'timezone', 'unsubscribeMailto']) {
      if (body[key] !== undefined) patch[key] = body[key];
    }
    if (body.retentionDays !== undefined) patch.retentionDays = clamp(Number(body.retentionDays), 1, 3650);
    let before = null;
    if (body.ai && typeof body.ai === 'object') {
      before = await engine.getSettings(ws);
      patch.ai = nextAi(before.ai, body.ai);
    }
    const next = await engine.saveSettings(patch, ws);
    if (before) await inbox.resignDrafts(ws, before, next);
    return http.json(res, 200, { settings: publicSettings(next) });
  }

  if (body.action === 'suppression-list') {
    return http.json(res, 200, { emails: await engine.getSuppression(ws) });
  }

  if (body.action === 'suppression-add') {
    const list = await engine.addSuppression((body.emails || []).map(engine.normalizeEmail).filter(engine.isValidEmail), ws);
    return http.json(res, 200, { suppressed: list.length });
  }

  return http.json(res, 400, { error: 'Unknown action' });
});
