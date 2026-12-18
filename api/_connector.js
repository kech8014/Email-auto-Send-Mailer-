'use strict';

const crypto = require('crypto');
const store = require('./_store');

/**
 * The link between a workspace and one person's Claude Code.
 *
 * Claude Code reaches the connector (api/mcp.js) with a bearer token. Only a
 * keyed hash of the token is stored, so the store never holds anything that
 * could be used to sign in. One token per workspace: creating a new one, or
 * disconnecting, makes the previous one stop working at once.
 *
 *   mcp/tokens/<hash>   { ws, createdAt }            looks the token up
 *   mcp/link            { hash, createdAt, lastUsedAt } per workspace, the live one
 */

const PREFIX = 'kech_';

function hashOf(token) {
  const key = process.env.SECRET_KEY || 'kech-dev-secret';
  return crypto.createHmac('sha256', key).update('mcp-token:' + token).digest('hex');
}

const linkKey = (ws) => store.nsKey(ws, 'mcp/link');
const tokenKey = (hash) => 'mcp/tokens/' + hash;

async function status(ws) {
  return (await store.get(linkKey(ws))) || null;
}

/** A new token for this workspace. It is returned once and never again. */
async function create(ws) {
  const previous = await status(ws);
  const token = PREFIX + crypto.randomBytes(24).toString('base64url');
  const hash = hashOf(token);
  const now = Date.now();
  await store.set(tokenKey(hash), { ws: ws || store.DEFAULT_WS, createdAt: now });
  await store.set(linkKey(ws), { hash, createdAt: now, lastUsedAt: null });
  if (previous && previous.hash) await store.del(tokenKey(previous.hash)).catch(() => {});
  return token;
}

async function revoke(ws) {
  const link = await status(ws);
  if (link && link.hash) await store.del(tokenKey(link.hash)).catch(() => {});
  await store.del(linkKey(ws));
}

/** The workspace a token belongs to, or null when it is unknown, replaced or revoked. */
async function resolve(token) {
  if (typeof token !== 'string' || !token.startsWith(PREFIX) || token.length > 200) return null;
  const hash = hashOf(token);
  const entry = await store.get(tokenKey(hash));
  if (!entry || !entry.ws) return null;
  const ws = entry.ws;
  // The workspace's live link must still name this token (a replaced one is dead
  // even if deleting its lookup entry failed).
  const link = await status(ws);
  if (!link || link.hash !== hash) return null;
  if (ws !== store.DEFAULT_WS) {
    let active = true;
    try { active = await require('./_users').isActive(ws); } catch (_) { active = true; }
    if (!active) return null;
  }
  if (!link.lastUsedAt || Date.now() - link.lastUsedAt > 5 * 60000) {
    link.lastUsedAt = Date.now();
    await store.set(linkKey(ws), link).catch(() => {});
  }
  return ws;
}

module.exports = { create, revoke, resolve, status };
