'use strict';

const secrets = require('./_crypto');

/**
 * Sending text messages through Twilio.
 *
 * An SMS sender is stored in the same slots as a mailbox, so everything that
 * keeps two campaigns off one mailbox (and one person off another's) applies to
 * a phone number too. Its identity - `conn.email` on every other kind of sender -
 * is the sending number in E.164 form, or a Messaging Service SID (MG...).
 *
 * The Auth Token is sealed with AES-256-GCM the moment it arrives, exactly like a
 * mailbox password, and is only opened inside the worker and the re-test.
 *
 * Scope is the United States and Canada: recipient numbers are read as North
 * American numbers, and anything else is rejected at import rather than sent.
 *
 * TWILIO_API_BASE / TWILIO_MESSAGING_BASE exist only so tests can point at a
 * fake server.
 */

const KIND = 'twilio-sms';
const PROVIDER = { id: KIND, label: 'Twilio SMS', note: null, source: 'twilio' };
const OPT_OUT = 'Reply STOP to opt out.';

function apiBase() { return (process.env.TWILIO_API_BASE || 'https://api.twilio.com').replace(/\/$/, ''); }
function messagingBase() { return (process.env.TWILIO_MESSAGING_BASE || 'https://messaging.twilio.com').replace(/\/$/, ''); }

function isTwilio(conn) {
  return Boolean(conn && conn.kind === KIND);
}

/** An error that already knows how the worker should treat it. */
class TwilioError extends Error {
  constructor(message, info) {
    super(message);
    this.name = 'TwilioError';
    Object.assign(this, info || {});
  }
}

// ------------------------------------------------------------ phone numbers --

/**
 * A North American number in E.164 (+1XXXXXXXXXX), or '' when the value is not
 * one. Accepts the usual ways people write them: (555) 123-4567, 555.123.4567,
 * 1-555-123-4567, +1 555 123 4567, with an extension dropped.
 */
function normalizePhone(raw) {
  let value = String(raw == null ? '' : raw).trim();
  if (!value) return '';
  value = value.replace(/\s*(?:x|ext\.?|extension)\s*\d+$/i, '');
  const plus = value.startsWith('+');
  const digits = value.replace(/\D/g, '');
  if (plus && !digits.startsWith('1')) return '';
  let national = digits;
  if (digits.length === 11 && digits.startsWith('1')) national = digits.slice(1);
  if (national.length !== 10) return '';
  // Area code and exchange both start 2-9 in the North American Numbering Plan.
  if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(national)) return '';
  return '+1' + national;
}

function isValidPhone(value) {
  return /^\+1[2-9]\d{2}[2-9]\d{6}$/.test(String(value || ''));
}

/** The sender: a number we can normalise, or a Messaging Service SID. */
function normalizeSender(raw) {
  const value = String(raw == null ? '' : raw).trim();
  if (/^MG[0-9a-f]{32}$/i.test(value)) return 'MG' + value.slice(2).toLowerCase();
  return normalizePhone(value);
}

// ------------------------------------------------------------- the message --

// Characters in the GSM 03.38 alphabet; the ones on the second line count twice.
const GSM_BASIC = '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM_EXTENDED = '^{}\\[~]|€\f';

/**
 * How carriers will split a message, which is also how Twilio bills it.
 * Plain GSM text fits 160 characters in one message and 153 per part after
 * that; a single character outside GSM (an emoji, curly quotes, most accents)
 * switches the whole message to UCS-2: 70, then 67 per part.
 */
function segments(text) {
  const value = String(text || '');
  let gsm = true;
  let units = 0;
  for (const ch of value) {
    if (GSM_BASIC.includes(ch)) units += 1;
    else if (GSM_EXTENDED.includes(ch)) units += 2;
    else { gsm = false; break; }
  }
  if (!gsm) {
    // UCS-2 counts UTF-16 code units, so an emoji takes two.
    const length = value.length;
    return { encoding: 'UCS-2', characters: length, segments: length <= 70 ? (length ? 1 : 0) : Math.ceil(length / 67) };
  }
  return { encoding: 'GSM-7', characters: units, segments: units <= 160 ? (units ? 1 : 0) : Math.ceil(units / 153) };
}

/** Does the text already tell people how to opt out? */
function hasOptOut(text) {
  return /\b(stop|unsubscribe|opt[\s-]?out)\b/i.test(String(text || ''));
}

/** The text as it will be sent: the opt-out line is added unless it is already there. */
function finalText(text, addOptOut) {
  const body = String(text || '').trim();
  if (addOptOut === false || hasOptOut(body)) return body;
  return body ? body + '\n' + OPT_OUT : OPT_OUT;
}

// --------------------------------------------------------------- the API ---

function authHeader(accountSid, authToken) {
  return 'Basic ' + Buffer.from(accountSid + ':' + authToken).toString('base64');
}

async function twilioFetch(url, init) {
  let res;
  try {
    res = await fetch(url, init);
  } catch (err) {
    throw new TwilioError('Could not reach Twilio: ' + (err.message || err), { kind: 'temporary' });
  }
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

/**
 * Turn a Twilio error reply into a worker decision. Codes are Twilio's own:
 * https://www.twilio.com/docs/api/errors
 */
function failureFrom(res, data) {
  const code = Number(data && data.code) || 0;
  const said = (data && data.message) || ('Twilio replied ' + res.status);
  const message = 'Twilio ' + (code || res.status) + ': ' + said;

  // The recipient replied STOP. Never message them again.
  if (code === 21610) return new TwilioError(message, { kind: 'permanent', code, optedOut: true, status: res.status });
  // The account, token or sending number is wrong: stop the whole campaign.
  if (res.status === 401 || code === 20003 || code === 20005 || code === 21606 || code === 21659 || code === 21660 || code === 21212) {
    return new TwilioError(message, { kind: 'auth', code, status: res.status });
  }
  if (res.status === 429 || code === 20429 || code === 14107) {
    return new TwilioError(message, { kind: 'rate_limited', code, status: res.status });
  }
  if (res.status >= 500) return new TwilioError(message, { kind: 'temporary', code, status: res.status });
  // Anything else Twilio refused is about this one recipient (not a mobile
  // number, a region the account cannot reach, a blocked number).
  return new TwilioError(message, { kind: 'permanent', code, status: res.status });
}

function credentials(conn) {
  return { accountSid: conn.sms.accountSid, authToken: secrets.open(conn.sms.token), from: conn.email };
}

/**
 * Check a set of credentials before saving them: the account answers, and the
 * sending number (or Messaging Service) belongs to it.
 */
async function verify({ accountSid, authToken, from }) {
  if (!/^AC[0-9a-f]{32}$/i.test(String(accountSid || ''))) {
    return { ok: false, kind: 'auth', message: 'The Account SID starts with AC and is 34 characters long. Copy it from the Twilio Console home page.' };
  }
  if (!authToken) return { ok: false, kind: 'auth', message: 'Enter the Auth Token from the Twilio Console.' };
  if (!from) return { ok: false, kind: 'auth', message: 'Enter the Twilio number to send from (+1...) or a Messaging Service SID (MG...).' };

  const auth = { Authorization: authHeader(accountSid, authToken) };
  try {
    const account = await twilioFetch(apiBase() + '/2010-04-01/Accounts/' + accountSid + '.json', { headers: auth });
    if (!account.res.ok) {
      const err = failureFrom(account.res, account.data);
      return { ok: false, kind: err.kind, message: err.kind === 'auth' ? 'Twilio rejected the Account SID or Auth Token.' : err.message };
    }
    if (account.data.status && account.data.status !== 'active') {
      return { ok: false, kind: 'auth', message: 'This Twilio account is ' + account.data.status + ', so it cannot send.' };
    }

    if (from.startsWith('MG')) {
      const service = await twilioFetch(messagingBase() + '/v1/Services/' + from, { headers: auth });
      if (!service.res.ok) return { ok: false, kind: 'auth', message: 'This account has no Messaging Service ' + from + '.' };
      return { ok: true, message: 'Twilio account verified. Sending through Messaging Service "' + (service.data.friendly_name || from) + '".', trial: account.data.type === 'Trial' };
    }

    const owned = await twilioFetch(apiBase() + '/2010-04-01/Accounts/' + accountSid + '/IncomingPhoneNumbers.json?PhoneNumber=' + encodeURIComponent(from), { headers: auth });
    const numbers = (owned.data && owned.data.incoming_phone_numbers) || [];
    if (!owned.res.ok || !numbers.length) {
      return { ok: false, kind: 'auth', message: from + ' is not a number on this Twilio account. Use one listed under Phone Numbers, Active numbers.' };
    }
    const sms = numbers[0].capabilities ? numbers[0].capabilities.sms !== false : true;
    if (!sms) return { ok: false, kind: 'auth', message: from + ' cannot send text messages.' };
    return { ok: true, message: 'Twilio account verified. Sending from ' + from + '.', trial: account.data.type === 'Trial' };
  } catch (err) {
    return { ok: false, kind: err.kind || 'temporary', message: err.message };
  }
}

/** Send one text. Resolves with Twilio's message SID. */
async function sendSms(creds, to, body) {
  const form = new URLSearchParams({ To: to, Body: body });
  if (creds.from.startsWith('MG')) form.set('MessagingServiceSid', creds.from);
  else form.set('From', creds.from);
  const { res, data } = await twilioFetch(apiBase() + '/2010-04-01/Accounts/' + creds.accountSid + '/Messages.json', {
    method: 'POST',
    headers: { Authorization: authHeader(creds.accountSid, creds.authToken), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString()
  });
  if (res.ok) return { sid: data.sid || null, status: data.status || 'queued' };
  throw failureFrom(res, data);
}

/** Placeholders that keep SMTP-shaped screens working, as Microsoft Graph does. */
function placeholderSmtp(accountSid) {
  return { host: 'api.twilio.com', port: 443, secure: true, user: accountSid, pass: null };
}

/** The Account SID with all but its last four characters hidden. */
function maskSid(sid) {
  const value = String(sid || '');
  return value.length > 6 ? value.slice(0, 2) + '…' + value.slice(-4) : value;
}

module.exports = {
  KIND,
  PROVIDER,
  OPT_OUT,
  TwilioError,
  isTwilio,
  normalizePhone,
  isValidPhone,
  normalizeSender,
  segments,
  hasOptOut,
  finalText,
  failureFrom,
  credentials,
  verify,
  sendSms,
  placeholderSmtp,
  maskSid
};
