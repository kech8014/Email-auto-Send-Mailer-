'use strict';

const secrets = require('./_crypto');

/**
 * Reading a reply and drafting an answer with Claude.
 *
 * One request per reply: Claude classifies what the person said and writes a
 * short answer in the sender's voice. The answer is only a draft - a person
 * reviews and sends it from the Replies screen.
 *
 * The API key comes from ANTHROPIC_API_KEY in the environment, or from the key
 * saved (encrypted) in Settings. ANTHROPIC_BASE_URL is honoured by the SDK, which
 * is how the tests point it at a local fake.
 */

const MODEL = 'claude-opus-5-5';

const CATEGORIES = ['interested', 'question', 'not_now', 'not_interested', 'retired', 'out_of_office', 'unsubscribe', 'wrong_person', 'other'];

const SCHEMA = {
  type: 'object',
  properties: {
    category: { type: 'string', enum: CATEGORIES },
    summary: { type: 'string', description: 'One short sentence, in English, saying what the person replied.' },
    should_reply: { type: 'boolean' },
    reason: { type: 'string', description: 'When should_reply is false, why no answer is needed. Otherwise empty.' },
    suggest_suppress: { type: 'boolean', description: 'True when the person asked not to be contacted again.' },
    reply_body: { type: 'string', description: 'The answer as plain text, from the greeting to the last sentence, without a sign-off name or signature. Empty when should_reply is false.' }
  },
  required: ['category', 'summary', 'should_reply', 'reason', 'suggest_suppress', 'reply_body'],
  additionalProperties: false
};

const SYSTEM = [
  'You help a professional answer replies to an email they sent to people they do not know yet.',
  'You get the email they sent, the reply they received, and notes about who they are and what they offer.',
  'Decide what kind of reply it is and, when an answer is warranted, write that answer in their voice, in the first person.',
  '',
  'How to write the answer:',
  '- Write in the language the reply was written in.',
  '- Plain text only. Start with a greeting using the person\'s first name if it is known ("Hi Kyle,"), otherwise "Hi,".',
  '- Different emails can come from different senders. Write as the person who signed the email we sent, even if the notes are about someone else. Never assume who the sender is.',
  '- Keep it short: two to five sentences. Warm, professional, never pushy. Answer what they actually said.',
  '- End before the sign-off: no "Best," and no name or signature. Those are added automatically.',
  '- Only state facts found in the notes or in the original email. Never invent prices, dates, phone numbers, credentials or availability.',
  '',
  'By kind of reply:',
  '- interested or asking for a call: thank them and propose a call; ask what day and time suits them, or offer "whenever works best for you".',
  '- question: answer from the notes and the original email; if the answer is not there, say you would be glad to go over it on a quick call.',
  '- not_now (busy, enough work, maybe later): thank them, say it makes sense, and ask them to keep you in mind if things change. No pitch.',
  '- not_interested: thank them briefly and leave the door open. No pitch, no questions.',
  '- retired: congratulate them on their retirement; mention there may still be opportunities to work together for some additional income on their own terms, and offer to schedule a call if that sounds interesting.',
  '- wrong_person: thank them; if they named someone else, ask politely whether they could pass it along.',
  '- out_of_office (automatic replies, vacation notices): should_reply is false.',
  '- unsubscribe (asked to be removed, or hostile): should_reply is false and suggest_suppress is true.',
  '- other: use judgment; set should_reply to false when nothing needs answering.'
].join('\n');

class AiError extends Error {
  constructor(message, kind) {
    super(message);
    this.name = 'AiError';
    this.kind = kind || 'error';
  }
}

/** The API key to use, or null. The environment wins over the saved one. */
function apiKey(settings) {
  if (process.env.ANTHROPIC_API_KEY) return process.env.ANTHROPIC_API_KEY;
  const sealed = settings && settings.ai && settings.ai.key;
  return sealed ? secrets.open(sealed) || null : null;
}

function keySource(settings) {
  if (process.env.ANTHROPIC_API_KEY) return 'environment';
  return settings && settings.ai && settings.ai.key ? 'settings' : null;
}

function client(key) {
  const Anthropic = require('@anthropic-ai/sdk');
  const Ctor = Anthropic.default || Anthropic;
  // Serverless functions stop at 60 seconds; leave room to store the result.
  return new Ctor({ apiKey: key, timeout: 45000, maxRetries: 1 });
}

function profileText(settings) {
  const ai = (settings && settings.ai) || {};
  const parts = [];
  if (ai.profile && ai.profile.trim()) parts.push('About the sender and what they offer:\n' + ai.profile.trim());
  if (ai.instructions && ai.instructions.trim()) parts.push('Their own instructions for answers:\n' + ai.instructions.trim());
  return parts.length ? parts.join('\n\n') : 'No notes were given. Rely on the original email for what the sender offers.';
}

function clip(text, max) {
  const s = String(text || '');
  return s.length > max ? s.slice(0, max) + '\n[...]' : s;
}

/**
 * Classify one reply and draft an answer.
 * `original` is the email we sent that person: { subject, text }.
 * `extra` is an optional instruction from the person reviewing ("shorter").
 */
/**
 * What Claude is given for one reply: the sender's notes, the email we sent, and
 * their reply. Claude Code reads the same text through the connector (api/mcp.js),
 * so a draft is written from the same facts whichever Claude writes it.
 */
function buildPrompt({ settings, reply, original, extra }) {
  return [
    profileText(settings),
    '',
    '<email_we_sent>',
    'Subject: ' + (original.subject || ''),
    '',
    clip(original.text, 8000),
    '</email_we_sent>',
    '',
    '<their_reply>',
    'From: ' + (reply.fromName ? reply.fromName + ' <' + reply.from + '>' : reply.from),
    'Subject: ' + (reply.subject || ''),
    'Received: ' + new Date(reply.receivedAt).toUTCString(),
    reply.automatic ? 'Headers mark this as an automatic reply.' : '',
    '',
    clip(reply.text, 8000),
    '</their_reply>',
    reply.quoted ? '\n<earlier_thread_quoted_in_their_reply>\n' + clip(reply.quoted, 4000) + '\n</earlier_thread_quoted_in_their_reply>' : '',
    '',
    'Today is ' + new Date().toUTCString().slice(0, 16) + '.',
    extra && String(extra).trim() ? '\nThe person reviewing the draft asks: ' + String(extra).trim().slice(0, 500) : ''
  ].filter((l) => l !== null).join('\n');
}

/** A classification and draft in the stored shape, from SCHEMA's snake_case fields. */
function normalizeResult(parsed, model, usage) {
  const category = CATEGORIES.includes(parsed.category) ? parsed.category : 'other';
  return {
    category,
    summary: String(parsed.summary || '').slice(0, 400),
    shouldReply: Boolean(parsed.should_reply),
    reason: String(parsed.reason || '').slice(0, 400),
    suggestSuppress: Boolean(parsed.suggest_suppress),
    body: String(parsed.reply_body || '').trim().slice(0, 20000),
    model: model || MODEL,
    usage: usage || null,
    at: Date.now()
  };
}

async function draftReply({ settings, reply, original, extra }) {
  const key = apiKey(settings);
  if (!key) throw new AiError('No Anthropic API key. Add one in Settings, under AI replies.', 'config');
  const content = buildPrompt({ settings, reply, original, extra });

  let response;
  try {
    response = await client(key).beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      // If a safety check declines on this model, the API retries on another
      // suitable model in the same call instead of returning nothing.
      fallbacks: 'default',
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
      system: SYSTEM,
      messages: [{ role: 'user', content }]
    });
  } catch (err) {
    throw friendly(err);
  }

  if (response.stop_reason === 'refusal') {
    throw new AiError('Claude declined to draft an answer to this reply. Write it by hand.', 'refusal');
  }
  if (response.stop_reason === 'max_tokens') {
    throw new AiError('The draft came back incomplete. Try again.', 'error');
  }
  const text = (response.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (_) {
    throw new AiError('Claude returned something that could not be read. Try again.', 'error');
  }
  return normalizeResult(parsed, response.model || MODEL,
    response.usage ? { input: response.usage.input_tokens, output: response.usage.output_tokens } : null);
}

/** Map SDK errors to something a person can act on. */
function friendly(err) {
  const A = require('@anthropic-ai/sdk');
  const Anthropic = A.default || A;
  if (err instanceof Anthropic.AuthenticationError) return new AiError('The Anthropic API key was rejected. Check it in Settings.', 'config');
  if (err instanceof Anthropic.PermissionDeniedError) return new AiError('This Anthropic API key is not allowed to use ' + MODEL + '.', 'config');
  if (err instanceof Anthropic.RateLimitError) return new AiError('Anthropic rate limit reached. Wait a minute and try again.', 'busy');
  if (err instanceof Anthropic.BadRequestError) return new AiError('Anthropic rejected the request: ' + String(err.message || '').slice(0, 200), 'error');
  if (err instanceof Anthropic.APIConnectionError) return new AiError('Could not reach Anthropic. Try again.', 'busy');
  if (err instanceof Anthropic.APIError) return new AiError('Anthropic error ' + (err.status || '') + ': ' + String(err.message || '').slice(0, 200), 'busy');
  return new AiError(String((err && err.message) || err), 'error');
}

/** The mailbox's own signature, or the general one when it has none. */
function signatureFor(settings, mailbox) {
  const ai = (settings && settings.ai) || {};
  const own = (ai.signatures || {})[String(mailbox || '').toLowerCase()];
  return String(own || ai.signature || '').trim();
}

/** The full answer as it will be sent: the draft, the sign-off, the signature. */
function withSignature(body, settings, mailbox) {
  const ai = (settings && settings.ai) || {};
  const signoff = ai.signoff != null ? String(ai.signoff) : 'Best,';
  return [String(body || '').trim(), signoff.trim(), signatureFor(settings, mailbox)].filter(Boolean).join('\n\n');
}

module.exports = { draftReply, buildPrompt, normalizeResult, withSignature, signatureFor, apiKey, keySource, AiError, CATEGORIES, MODEL, SYSTEM, SCHEMA };
