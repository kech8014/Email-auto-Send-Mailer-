/* =============================================================================
   Kech Mailer - console
   No credential ever lives here: the session is an HttpOnly cookie and the
   mailbox password is posted once, then only ever exists encrypted server-side.
   ========================================================================== */
(function () {
  'use strict';

  // ------------------------------------------------------------------ utils --

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value == null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'html') node.innerHTML = value;
      else if (key === 'text') node.textContent = value;
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
      else if (key === 'style' && typeof value === 'object') {
        // Object.assign cannot set CSS custom properties (--name); setProperty can.
        for (const [prop, v] of Object.entries(value)) {
          if (prop.startsWith('--')) node.style.setProperty(prop, v);
          else node.style[prop] = v;
        }
      }
      else node.setAttribute(key, value === true ? '' : value);
    }
    for (const child of [].concat(children || [])) {
      if (child == null || child === false) continue;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
  }

  const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const nf = new Intl.NumberFormat('en-US');
  const fmtNum = (n) => nf.format(Math.round(Number(n) || 0));

  function fmtBytes(bytes) {
    if (!bytes) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    return (bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
  }

  function fmtDuration(ms, compact) {
    if (ms == null || !isFinite(ms)) return '--';
    const total = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (compact) {
      if (h) return h + 'h ' + String(m).padStart(2, '0') + 'm';
      if (m) return m + 'm ' + String(s).padStart(2, '0') + 's';
      return s + 's';
    }
    if (h) return h + 'h ' + m + 'm';
    if (m) return m + 'm ' + s + 's';
    return s + 's';
  }

  /**
   * Mirrors GAP_BUCKETS in api/_engine.js. Duplicated because the browser cannot
   * require server modules; keep the two in step or client-side duration
   * estimates will disagree with what the worker actually does.
   */
  const GAP_BUCKETS = [
    { from: 5000, to: 10000, weight: 55 },
    { from: 10000, to: 30000, weight: 25 },
    { from: 30000, to: 80000, weight: 15 },
    { from: 80000, to: 120000, weight: 5 }
  ];

  const fmtClock = (ms) => {
    const t = Math.max(0, Math.round(ms / 1000));
    return String(Math.floor(t / 60)).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0');
  };

  const fmtTime = (ts) => ts ? new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) : '--';
  const fmtDate = (ts) => ts ? new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) : '--';
  const fmtDateTime = (ts) => ts ? fmtDate(ts) + ', ' + fmtTime(ts) : '--';

  const debounce = (fn, wait) => {
    let timer;
    return function () {
      const args = arguments;
      clearTimeout(timer);
      timer = setTimeout(() => fn.apply(null, args), wait);
    };
  };

  const normKey = (key) => String(key).toLowerCase().replace(/[^a-z0-9]/g, '');

  // -------------------------------------------------------------------- api --

  async function api(endpoint, payload) {
    let res;
    try {
      res = await fetch('/api/' + endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(payload || {})
      });
    } catch (err) {
      throw new Error('Network unreachable. Check your connection.');
    }

    let data = {};
    try { data = await res.json(); } catch (_) {}

    if (res.status === 401 && data.code === 'unauthenticated') {
      showGate('Your session expired. Sign in again.');
      throw new Error('Session expired');
    }
    if (!res.ok) {
      const err = new Error(data.error || 'Request failed (' + res.status + ')');
      err.payload = data;
      throw err;
    }
    return data;
  }

  // ------------------------------------------------------------------ toast --

  function toast(message, kind, ttl) {
    const node = el('div', { class: 'toast', 'data-kind': kind || 'info' }, [
      el('span', { class: 'mark' }),
      el('div', { style: { minWidth: 0, flex: '1' }, text: message }),
      el('button', { class: 'x', 'aria-label': 'Dismiss', text: '×', onclick: () => dismiss() })
    ]);
    $('#toasts').appendChild(node);
    let timer = setTimeout(dismiss, ttl || (kind === 'err' ? 8000 : 4200));
    function dismiss() {
      clearTimeout(timer);
      node.classList.add('is-out');
      setTimeout(() => node.remove(), 220);
    }
    return dismiss;
  }

  // ------------------------------------------------------------------ modal --

  function modal(title, bodyNode, actions) {
    const backdrop = el('div', { class: 'modal-backdrop', onclick: (e) => { if (e.target === backdrop) close(); } });
    const box = el('div', { class: 'modal' }, [
      el('h3', { class: 'h-md', style: { marginBottom: '16px' }, text: title }),
      bodyNode,
      el('div', { class: 'row', style: { justifyContent: 'flex-end', marginTop: '22px' } }, actions || [])
    ]);
    backdrop.appendChild(box);
    $('#modal-root').appendChild(backdrop);
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    function close() {
      document.removeEventListener('keydown', onKey);
      backdrop.remove();
    }
    return close;
  }

  function confirmDialog(title, message, confirmLabel) {
    return new Promise((resolve) => {
      const close = modal(title, el('p', { class: 'lede', text: message }), [
        el('button', { class: 'btn', text: 'Cancel', onclick: () => { close(); resolve(false); } }),
        el('button', { class: 'btn btn--primary', text: confirmLabel || 'Confirm', onclick: () => { close(); resolve(true); } })
      ]);
    });
  }

  /**
   * Two-step delete for something irreversible.
   *
   * The first step states the consequences. The second asks the operator to
   * type the word, because a second identical "are you sure?" is dismissed by
   * reflex and a campaign's send history cannot be recovered once it is gone.
   */
  function confirmDestructive(title, message, typeWord, confirmLabel) {
    return new Promise((resolve) => {
      const first = modal(title, el('div', {}, [
        el('p', { class: 'lede', text: message }),
        el('p', { class: 'hint', style: { marginTop: '12px' }, text: 'This cannot be undone.' })
      ]), [
        el('button', { class: 'btn', text: 'Cancel', onclick: () => { first(); resolve(false); } }),
        el('button', { class: 'btn btn--danger', text: confirmLabel || 'Continue', onclick: () => { first(); step2(); } })
      ]);

      function step2() {
        const input = el('input', { class: 'input', placeholder: typeWord, autocomplete: 'off' });
        const err = el('p', { class: 'hint hint--err', hidden: true, text: 'That does not match.' });
        const go = el('button', { class: 'btn btn--danger', text: 'Delete permanently', onclick: () => {
          if (input.value.trim().toUpperCase() !== typeWord.toUpperCase()) { err.hidden = false; input.focus(); return; }
          second(); resolve(true);
        } });
        const second = modal('Confirm deletion', el('div', {}, [
          el('p', { class: 'lede', text: 'Type ' + typeWord + ' to confirm.' }),
          el('div', { class: 'field', style: { marginTop: '14px' } }, [input, err])
        ]), [
          el('button', { class: 'btn', text: 'Cancel', onclick: () => { second(); resolve(false); } }),
          go
        ]);
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go.click(); });
        setTimeout(() => input.focus(), 30);
      }
    });
  }

  // ------------------------------------------------------------------ state --

  function newDraft(accountId) {
    return {
      accountId,
      name: '',
      rows: [],
      columns: [],
      emailField: '',
      subjectField: null,      // set when the sheet carries a subject column
      bodyField: null,         // set when the sheet carries the message body
      composeManually: false,  // user chose to override the mapping
      subject: '',
      body: '',
      isHtml: true,
      attachments: [],
      pacing: null,
      fileName: ''
    };
  }

  const state = {
    route: 'dashboard',
    connection: null,    // the first connected mailbox (kept for the top bar)
    connections: [],     // every connected mailbox, each with an id
    maxMailboxes: 5,
    settings: null,
    campaigns: [],
    analytics: null,
    activeCampaignId: null,
    sessionExpiresAt: null,
    user: null,          // who is signed in: { name, admin }
    campaign: null,
    metrics: null,
    stream: null,
    countdownTimer: null,
    draft: newDraft(null),  // the draft on screen; always one of `drafts`
    drafts: {},             // one draft per mailbox id, so campaigns can be prepared side by side
    runAccount: null,       // the mailbox being set up on the Run campaigns page
    runTimer: null,
    dashAccount: null,      // the email opened on the dashboard; null shows all of them
    connectHint: ''         // address to prefill in the connection form (from /?connect=...)
  };

  // ------------------------------------------------------------ spreadsheet --

  /** Delimiter-aware CSV parser with quoted-field support. */
  function parseCsv(text) {
    const sample = text.slice(0, 5000);
    const counts = { ',': 0, ';': 0, '\t': 0, '|': 0 };
    let inQuote = false;
    for (let i = 0; i < sample.length; i += 1) {
      const c = sample[i];
      if (c === '"') inQuote = !inQuote;
      else if (!inQuote && counts[c] !== undefined) counts[c] += 1;
    }
    const delim = Object.keys(counts).reduce((a, b) => (counts[b] > counts[a] ? b : a), ',');

    const rows = [];
    let row = [];
    let field = '';
    let quoted = false;

    for (let i = 0; i < text.length; i += 1) {
      const c = text[i];
      if (quoted) {
        if (c === '"') {
          if (text[i + 1] === '"') { field += '"'; i += 1; }
          else quoted = false;
        } else field += c;
        continue;
      }
      if (c === '"') { quoted = true; continue; }
      if (c === delim) { row.push(field); field = ''; continue; }
      if (c === '\r') continue;
      if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue; }
      field += c;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows.filter((r) => r.some((cell) => String(cell).trim() !== ''));
  }

  function matrixToObjects(matrix) {
    if (!matrix.length) return { columns: [], rows: [] };

    // Skip any preamble rows above the real header.
    let headerIndex = 0;
    for (let i = 0; i < Math.min(5, matrix.length); i += 1) {
      const filled = matrix[i].filter((c) => String(c).trim() !== '').length;
      if (filled >= Math.max(2, Math.floor(matrix[i].length * 0.5))) { headerIndex = i; break; }
    }

    const rawHeader = matrix[headerIndex];
    const seen = {};
    const columns = rawHeader.map((cell, i) => {
      let name = String(cell == null ? '' : cell).trim() || ('Column ' + (i + 1));
      if (seen[name]) { seen[name] += 1; name = name + ' (' + seen[name] + ')'; }
      else seen[name] = 1;
      return name;
    });

    const rows = matrix.slice(headerIndex + 1).map((line) => {
      const obj = {};
      columns.forEach((col, i) => { obj[col] = line[i] == null ? '' : String(line[i]).trim(); });
      return obj;
    }).filter((obj) => Object.values(obj).some((v) => v !== ''));

    return { columns, rows };
  }

  const EMAIL_HINTS = ['email', 'emailaddress', 'e-mail', 'mail', 'emailid', 'contactemail', 'workemail', 'primaryemail', 'address', 'to'];
  const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  /** Pick the email column by header name first, then by what the data looks like. */
  function detectEmailColumn(columns, rows) {
    const byName = columns.find((c) => EMAIL_HINTS.includes(normKey(c)));
    if (byName) return byName;
    const partial = columns.find((c) => /mail/i.test(c));
    if (partial) return partial;

    let best = null;
    let bestScore = 0;
    const sample = rows.slice(0, 60);
    for (const col of columns) {
      const hits = sample.filter((r) => EMAIL_SHAPE.test(String(r[col] || '').trim())).length;
      const score = sample.length ? hits / sample.length : 0;
      if (score > bestScore) { bestScore = score; best = col; }
    }
    return bestScore >= 0.5 ? best : null;
  }

  const FIELD_ROLES = [
    { role: 'first_name', hints: ['firstname', 'fname', 'givenname', 'first'] },
    { role: 'last_name', hints: ['lastname', 'lname', 'surname', 'familyname', 'last'] },
    { role: 'full_name', hints: ['name', 'fullname', 'contactname', 'attorney', 'attorneyname', 'contact'] },
    { role: 'firm_name', hints: ['firm', 'firmname', 'company', 'companyname', 'organisation', 'organization', 'practice'] },
    { role: 'city', hints: ['city', 'town', 'locality'] },
    { role: 'county', hints: ['county'] },
    { role: 'state', hints: ['state', 'province', 'region'] },
    { role: 'phone', hints: ['phone', 'telephone', 'mobile', 'cell'] },
    { role: 'case_id', hints: ['caseid', 'case', 'matter', 'matterid', 'docket'] },
    { role: 'title', hints: ['title', 'role', 'position'] },
    { role: 'website', hints: ['website', 'url', 'site', 'web'] }
  ];

  /**
   * A spreadsheet often carries the whole message: a subject column and a
   * ready-written body per recipient. When it does, there is nothing for the
   * user to compose, so finding these columns is what removes the manual step.
   *
   * Header names vary between exports, so match on a normalised key first, then
   * fall back to the shape of the data - a body column is long and prose-like,
   * a subject column is short and single-line.
   */
  const SUBJECT_HINTS = [
    'subject', 'subjectline', 'emailsubject', 'mailsubject', 'subjecttext',
    'headline', 'subj', 'titleline'
  ];
  const BODY_HINTS = [
    'customizedemail', 'customisedemail', 'customemail', 'personalizedemail',
    'personalisedemail', 'emailcontent', 'emailbody', 'messagebody', 'mailbody',
    'body', 'message', 'content', 'emailtext', 'letter', 'draft', 'pitch',
    'emailmessage', 'text'
  ];

  function columnStats(rows, col) {
    const sample = rows.slice(0, 40).map((r) => String(r[col] == null ? '' : r[col]));
    const filled = sample.filter((v) => v.trim() !== '');
    if (!filled.length) return { avgLen: 0, multiline: 0, filled: 0 };
    return {
      avgLen: filled.reduce((a, v) => a + v.length, 0) / filled.length,
      multiline: filled.filter((v) => /\r|\n/.test(v)).length / filled.length,
      filled: filled.length / sample.length
    };
  }

  function detectSubjectColumn(columns, rows, exclude) {
    const pool = columns.filter((c) => !exclude.includes(c));
    const named = pool.find((c) => SUBJECT_HINTS.includes(normKey(c)));
    if (named) return named;
    // A subject is short, single-line and present on most rows.
    let best = null, bestLen = Infinity;
    for (const col of pool) {
      const s = columnStats(rows, col);
      if (s.filled < 0.8 || s.multiline > 0.05) continue;
      if (s.avgLen >= 12 && s.avgLen <= 120 && s.avgLen < bestLen) { bestLen = s.avgLen; best = col; }
    }
    return best;
  }

  function detectBodyColumn(columns, rows, exclude) {
    const pool = columns.filter((c) => !exclude.includes(c));
    const named = pool.find((c) => BODY_HINTS.includes(normKey(c)));
    if (named) return named;
    // A body is the long, prose-like column - usually multi-line.
    let best = null, bestLen = 0;
    for (const col of pool) {
      const s = columnStats(rows, col);
      if (s.filled < 0.6) continue;
      const looksLikeBody = s.avgLen > 160 || (s.multiline > 0.4 && s.avgLen > 80);
      if (looksLikeBody && s.avgLen > bestLen) { bestLen = s.avgLen; best = col; }
    }
    return best;
  }

  /** Map spreadsheet columns onto the personalisation roles we recognise. */
  function detectRoles(columns) {
    const out = [];
    for (const { role, hints } of FIELD_ROLES) {
      const match = columns.find((c) => hints.includes(normKey(c)));
      if (match) out.push({ role, column: match });
    }
    return out;
  }

  /**
   * Workbooks are rarely one sheet of clean data. Templates ship an
   * "Instructions" or "Readme" tab, and it is not always first - taking sheet
   * zero on faith imports the documentation as recipients.
   *
   * So score every sheet on the only thing that actually matters: how many
   * cells look like email addresses. Ties break toward the earlier sheet.
   */
  function pickRecipientSheet(workbook) {
    let best = null;

    for (const name of workbook.SheetNames) {
      const sheet = workbook.Sheets[name];
      if (!sheet) continue;
      const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, blankrows: false, defval: '' });
      if (matrix.length < 2) continue;

      let emails = 0;
      let cells = 0;
      for (const row of matrix.slice(1, 60)) {
        for (const cell of row) {
          const v = String(cell == null ? '' : cell).trim();
          if (!v) continue;
          cells += 1;
          if (EMAIL_SHAPE.test(v)) emails += 1;
        }
      }
      const score = cells ? emails / cells : 0;
      if (!best || emails > best.emails || (emails === best.emails && score > best.score)) {
        best = { name, matrix, emails, score };
      }
    }

    if (!best) throw new Error('The workbook has no sheets with data');

    // Nothing resembled an address anywhere - fall back to the first sheet with
    // rows and let column detection and validation report the problem.
    if (!best.emails) {
      const first = workbook.SheetNames
        .map((n) => XLSX.utils.sheet_to_json(workbook.Sheets[n], { header: 1, blankrows: false, defval: '' }))
        .find((m) => m.length >= 2);
      return first || best.matrix;
    }

    return best.matrix;
  }

  function readSpreadsheet(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      const isCsv = /\.(csv|tsv|txt)$/i.test(file.name);

      reader.onerror = () => reject(new Error('Could not read the file'));
      reader.onload = () => {
        try {
          let matrix;
          if (isCsv) {
            // Strip a UTF-8 BOM so the first header is not corrupted.
            const text = String(reader.result).replace(/^﻿/, '');
            matrix = parseCsv(text);
          } else {
            if (typeof XLSX === 'undefined') throw new Error('Spreadsheet reader failed to load. Check your network and reload.');
            const workbook = XLSX.read(new Uint8Array(reader.result), { type: 'array', cellDates: false, raw: false });
            if (!workbook.SheetNames.length) throw new Error('The workbook has no sheets');
            matrix = pickRecipientSheet(workbook);
          }
          const parsed = matrixToObjects(matrix);
          if (!parsed.rows.length) throw new Error('No data rows were found in the file');
          resolve(parsed);
        } catch (err) {
          reject(err);
        }
      };

      if (isCsv) reader.readAsText(file, 'utf-8');
      else reader.readAsArrayBuffer(file);
    });
  }

  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Could not read ' + file.name));
      reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
      reader.readAsDataURL(file);
    });
  }

  // -------------------------------------------------------- shared renderers --

  function statCard(label, value, unit, foot) {
    return el('div', { class: 'stat' }, [
      el('span', { class: 'label', text: label }),
      el('div', { class: 'value' }, [
        document.createTextNode(String(value)),
        unit ? el('span', { class: 'unit', text: unit }) : null
      ]),
      foot ? el('div', { class: 'foot' }, [].concat(foot)) : null
    ]);
  }

  function statePill(status) {
    const map = {
      running: ['pill--ok pill--live', 'Running'],
      completed: ['pill--ok', 'Completed'],
      paused: ['pill--warn', 'Paused'],
      scheduled: ['pill--warn pill--live', 'Scheduled'],
      blocked: ['pill--err', 'Blocked'],
      stopped: ['', 'Stopped'],
      ready: ['', 'Ready'],
      draft: ['', 'Draft']
    };
    const [cls, text] = map[status] || ['', status];
    return el('span', { class: 'pill ' + cls }, [el('span', { class: 'dot' }), el('span', { text })]);
  }

  function emptyState(title, detail, action) {
    return el('div', { class: 'empty' }, [
      el('div', { class: 'big', text: title }),
      el('p', { style: { margin: '0 auto', maxWidth: '44ch' }, text: detail }),
      action ? el('div', { style: { marginTop: '20px' } }, [action]) : null
    ]);
  }

  /** Keep every mailbox in one place; the first one drives the top bar. */
  function setConnections(list, max) {
    state.connections = Array.isArray(list) ? list : [];
    state.connection = state.connections[0] || null;
    if (max) state.maxMailboxes = max;
    for (const id of Object.keys(state.drafts)) {
      if (!state.connections.some((c) => c.id === id)) delete state.drafts[id];
    }
  }

  /** The mailbox the current draft will send from (the first one unless chosen). */
  function selectedConnection() {
    return state.connections.find((c) => c.id === (state.draft && state.draft.accountId)) || state.connections[0] || null;
  }

  /** What the "From" line should say: the chosen mailbox, or a prompt if none is chosen yet. */
  function fromLabel() {
    const c = selectedConnection();
    if (!c) return '(no mailbox)';
    return c.fromName ? c.fromName + ' <' + c.email + '>' : c.email;
  }

  /** The mailbox the top bar speaks for: the one last picked, or the first. */
  function currentConnection() {
    return state.connections.find((c) => c.id === state.runAccount) || state.connection;
  }

  function connectionPill(conn) {
    if (!conn) return { cls: 'pill--err', text: 'No mailbox' };
    const health = conn.health ? conn.health.state : 'unknown';
    const more = state.connections.length > 1 ? '  (+' + (state.connections.length - 1) + ')' : '';
    if (health === 'connected') return { cls: 'pill--ok', text: conn.email + more };
    if (health === 'invalid_credentials') return { cls: 'pill--err', text: 'Credentials rejected' };
    if (health === 'unavailable') return { cls: 'pill--warn', text: 'Server unreachable' };
    return { cls: 'pill--warn', text: conn.email + more };
  }

  // ==========================================================================
  //  VIEW - DASHBOARD
  // ==========================================================================

  async function viewDashboard(root) {
    root.appendChild(el('div', { class: 'hero' }, [
      el('p', { class: 'eyebrow', text: 'Console' }),
      el('h1', { class: 'display' }, [
        document.createTextNode('Campaign '),
        el('em', { text: 'control.' })
      ]),
      el('p', { class: 'lede', text: 'Everything below reflects what the server actually did — transport results only, never inferred opens or clicks.' }),
      state.connection ? el('div', { style: { marginTop: '22px' } }, [
        el('button', { class: 'btn btn--primary btn--lg', onclick: () => go('run') }, [
          el('span', { class: 'btn-plus', 'aria-hidden': 'true', text: '+' }),
          el('span', { text: 'Run a campaign' })
        ])
      ]) : null
    ]));

    if (!state.connection) {
      root.appendChild(el('div', { class: 'card card--glass card--pad-lg' }, [
        el('p', { class: 'eyebrow', text: 'Step one' }),
        el('h2', { class: 'h-lg', style: { margin: '10px 0 10px' }, text: 'Connect a sending mailbox' }),
        el('p', { class: 'lede', style: { marginBottom: '20px' }, text: 'Kech sends through your own mailbox over SMTP. Enter the address and password and it will find the right servers for you.' }),
        el('button', { class: 'btn btn--primary btn--lg', text: 'Set up connection', onclick: () => go('connection') })
      ]));
      return;
    }

    // Every mailbox and what it is doing. Clicking one opens its own dashboard below.
    if (!state.connections.some((c) => c.id === state.dashAccount)) state.dashAccount = null;
    const mailboxes = el('div', { class: 'lane-grid' });
    const panel = el('div', { class: 'run-form' });
    root.appendChild(mailboxes);
    root.appendChild(panel);

    const paintMailboxes = () => {
      mailboxes.innerHTML = '';
      runCards({ selectedId: state.dashAccount, onOpen: open, onRun: startCampaignOn }).forEach((card) => mailboxes.appendChild(card));
    };

    let opened = 0;
    function open(id) {
      state.dashAccount = id;
      if (id) state.runAccount = id;
      updateChrome();
      paintMailboxes();
      // A newer click wins over one still loading.
      const ticket = opened += 1;
      const done = dashboardPanel(panel, state.connections.find((c) => c.id === id) || null, () => ticket === opened, paintMailboxes, () => open(null));
      if (ticket > 1) panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return done;
    }
    await open(state.dashAccount);
  }

  /** Open one email's dashboard from anywhere in the console. */
  function openMailbox(accountId) {
    state.dashAccount = accountId;
    state.runAccount = accountId;
    go('dashboard');
  }

  /** The figures below the cards: for one email, or for all of them when `conn` is null. */
  async function dashboardPanel(panel, conn, isCurrent, onFresh, onClose) {
    panel.innerHTML = '';
    panel.appendChild(el('div', { class: 'run-form-head' }, [
      conn ? el('span', { class: 'mbx-dot', style: { '--lane': mailboxColor(conn.id) } }) : null,
      el('h2', { class: 'h-md truncate', style: { flex: '1', minWidth: '0' }, text: conn ? conn.email : 'All emails' }),
      conn ? el('button', { class: 'btn btn--sm', text: 'Show all emails', onclick: onClose }) : null,
      conn ? el('button', { class: 'btn btn--sm btn--primary', text: '+ Run campaign', onclick: () => startCampaignOn(conn.id) }) : null
    ]));

    const skeleton = el('div', { class: 'grid grid--4' }, [1, 2, 3, 4].map(() => el('div', { class: 'stat' }, [el('div', { class: 'skeleton', style: { height: '14px', width: '50%' } }), el('div', { class: 'skeleton', style: { height: '32px', marginTop: '16px', width: '70%' } })])));
    panel.appendChild(skeleton);

    // Needed for the pacing readout below; harmless if it fails.
    if (!state.settings) {
      try { state.settings = (await api('settings', { action: 'get' })).settings; } catch (_) {}
    }

    let analytics;
    let campaigns;
    try {
      analytics = (await api('campaign', { action: 'analytics', accountId: conn ? conn.id : null }));
      campaigns = (await api('campaign', { action: 'list' })).campaigns;
    } catch (err) {
      if (!isCurrent()) return;
      skeleton.replaceWith(el('div', { class: 'card' }, [el('p', { class: 'hint hint--err', text: err.message })]));
      return;
    }
    if (!isCurrent()) return;
    state.analytics = analytics;
    state.campaigns = campaigns;
    onFresh();
    if (conn) campaigns = campaigns.filter((c) => c.mailbox && c.mailbox.connected && c.mailbox.id === conn.id);

    const identity = conn || state.connection;
    const totals = analytics.totals;
    const successRate = analytics.successRate == null ? '--' : analytics.successRate.toFixed(1);

    skeleton.replaceWith(el('div', { class: 'grid grid--4' }, [
      conn ? statCard('Campaigns', fmtNum(totals.campaigns), null, [el('span', { text: totals.active ? 'One is sending now' : 'None sending now' })]) : null,
      statCard('Delivered', fmtNum(totals.sent), null, [el('span', { text: 'Accepted by the receiving server' })]),
      statCard('Success rate', successRate, '%', [el('span', { text: fmtNum(totals.failed) + ' permanent failures' })]),
      statCard('Recipients', fmtNum(totals.recipients), null, [el('span', { text: 'Across ' + fmtNum(totals.campaigns) + (totals.campaigns === 1 ? ' campaign' : ' campaigns') })]),
      conn ? null : statCard('Average gap', analytics.avgIntervalMs ? fmtDuration(analytics.avgIntervalMs, true) : '--', null, [el('span', { text: 'Between consecutive sends' })])
    ]));

    // Nothing has ever run on this email: say so and offer the one useful step.
    if (conn && !campaigns.length) {
      panel.appendChild(el('div', { class: 'table-wrap', style: { marginTop: '14px' } }, [
        emptyState('0 campaigns', 'Nothing has been sent from ' + conn.email + ' yet. Add a spreadsheet and a message to run the first one.',
          el('button', { class: 'btn btn--primary', text: '+ Run campaign', onclick: () => startCampaignOn(conn.id) }))
      ]));
      return;
    }

    // Send volume, last 14 days
    const max = Math.max(1, ...analytics.series.map((d) => d.sent));
    const today = new Date().toISOString().slice(0, 10);
    panel.appendChild(el('div', { class: 'grid grid--sidebar', style: { marginTop: '14px' } }, [
      el('div', { class: 'card' }, [
        el('div', { class: 'between', style: { marginBottom: '20px' } }, [
          el('div', {}, [
            el('span', { class: 'label', text: 'Send volume' }),
            el('div', { class: 'h-md', style: { marginTop: '4px' }, text: 'Last 14 days' })
          ]),
          el('span', { class: 'pill' }, [el('span', { class: 'dot' }), el('span', { text: fmtNum(analytics.series.reduce((a, b) => a + b.sent, 0)) + ' sent' })])
        ]),
        el('div', { class: 'bars' }, analytics.series.map((d) => el('div', {
          class: 'b',
          'data-today': d.day === today ? '1' : '0',
          title: d.day + ': ' + d.sent + ' sent',
          style: { height: Math.max(2, (d.sent / max) * 100) + '%' }
        }))),
        el('div', { class: 'between', style: { marginTop: '10px' } }, [
          el('span', { class: 'hint', text: analytics.series[0].day }),
          el('span', { class: 'hint', text: 'today' })
        ])
      ]),

      el('div', { class: 'card' }, [
        el('span', { class: 'label', text: 'Sending identity' }),
        el('div', { class: 'h-md', style: { margin: '10px 0 2px' }, text: identity.email }),
        el('p', { class: 'hint', text: identity.provider ? identity.provider.label : identity.smtp.host }),
        el('hr', { class: 'divider' }),
        infoRow('Domain', identity.domain),
        identity.kind === 'microsoft-graph'
          ? infoRow('Sends via', 'Microsoft 365 · signed in with Microsoft')
          : infoRow('SMTP', identity.smtp.host + ':' + identity.smtp.port + (identity.smtp.secure ? ' · TLS' : ' · STARTTLS')),
        identity.kind === 'microsoft-graph'
          ? infoRow('Sent copies', 'Filed by Microsoft in Sent Items')
          : infoRow('IMAP', identity.imap ? identity.imap.host + ':' + identity.imap.port : 'Not configured'),
        infoRow('Daily limit', identity.dailyLimit ? fmtNum(identity.dailyLimit) + ' messages' : 'Not published by provider'),
        infoRow('Last verified', fmtDateTime(identity.verifiedAt)),
        infoRow('Sending gap', pacingLabel()),
        el('div', { style: { marginTop: '16px' } }, [
          el('button', { class: 'btn btn--block', text: 'Manage connection', onclick: () => go('connection') })
        ])
      ])
    ]));

    // All of one email's campaigns, or the latest few across every email
    const shown = conn ? campaigns : campaigns.slice(0, 5);
    panel.appendChild(el('div', { style: { marginTop: '26px' } }, [
      el('div', { class: 'between', style: { marginBottom: '14px' } }, [
        el('h2', { class: 'h-md', text: conn ? 'Campaigns from this email' : 'Recent campaigns' }),
        conn ? null : el('button', { class: 'btn btn--sm', text: 'New campaign', onclick: () => go('run') })
      ]),
      shown.length ? campaignTable(shown) : el('div', { class: 'table-wrap' }, [
        emptyState('No campaigns yet', 'Upload a recipient list, write the message once, and Kech handles the rest.',
          el('button', { class: 'btn btn--primary', text: 'Build a campaign', onclick: () => go('run') }))
      ])
    ]));
  }

  /** The pacing window currently in force, stated in plain units. */
  function pacingLabel() {
    const p = (state.settings && state.settings.pacing) || {};
    const min = p.minDelayMs != null ? p.minDelayMs : 5000;
    const max = p.maxDelayMs != null ? p.maxDelayMs : 120000;
    if (p.randomize === false) return 'every ' + fmtDuration(min, true) + ', fixed';
    // The draw is weighted toward the short end, so "min–max" alone would
    // misdescribe it; say where the mass actually sits.
    return fmtDuration(min, true) + '–' + fmtDuration(max, true) + ', mostly near ' + fmtDuration(min, true);
  }

  function infoRow(label, value) {
    return el('div', { class: 'between', style: { padding: '7px 0' } }, [
      el('span', { class: 'hint', text: label }),
      el('span', { class: 'truncate', style: { fontSize: '12.5px', maxWidth: '60%', textAlign: 'right' }, title: String(value), text: String(value) })
    ]);
  }

  function campaignTable(campaigns) {
    return el('div', { class: 'table-wrap' }, [
      el('div', { class: 'table-scroll' }, [
        el('table', { class: 'data' }, [
          el('thead', {}, [el('tr', {}, [
            el('th', { text: 'Campaign' }),
            el('th', { text: 'Status' }),
            el('th', { class: 'num', text: 'Recipients' }),
            el('th', { class: 'num', text: 'Sent' }),
            el('th', { class: 'num', text: 'Failed' }),
            el('th', { class: 'num', text: 'Progress' }),
            el('th', { text: 'Created' }),
            el('th', {})
          ])]),
          el('tbody', {}, campaigns.map((c) => {
            const settled = c.stats.sent + c.stats.failed + c.stats.skipped;
            const pct = c.stats.total ? (settled / c.stats.total) * 100 : 0;
            return el('tr', {}, [
              el('td', {}, [
                el('div', { class: 'truncate', style: { maxWidth: '260px' }, text: c.name }),
                el('div', { class: 'hint truncate', style: { maxWidth: '260px' }, text: c.subject || '(no subject)' }),
                c.mailbox ? el('div', { style: { marginTop: '5px' } }, [mailboxChip(c.mailbox)]) : null
              ]),
              el('td', {}, [
                statePill(c.status),
                c.status === 'scheduled' && c.scheduledStartAt ? el('div', { class: 'hint', style: { marginTop: '5px', whiteSpace: 'nowrap' }, text: 'starts ' + fmtET(c.scheduledStartAt) }) : null
              ]),
              el('td', { class: 'num', text: fmtNum(c.stats.total) }),
              el('td', { class: 'num', text: fmtNum(c.stats.sent) }),
              el('td', { class: 'num', text: c.stats.failed ? fmtNum(c.stats.failed) : '—' }),
              el('td', { class: 'num', style: { minWidth: '110px' } }, [
                el('div', { class: 'row', style: { justifyContent: 'flex-end', gap: '8px' } }, [
                  el('span', { class: 'num', text: pct.toFixed(0) + '%' }),
                  el('div', { class: 'progress', style: { width: '54px' } }, [el('div', { class: 'bar', style: { width: pct + '%' } })])
                ])
              ]),
              el('td', { class: 'hint', text: fmtDate(c.createdAt) }),
              el('td', {}, [el('div', { class: 'row', style: { gap: '6px', justifyContent: 'flex-end' } }, [
                el('button', { class: 'btn btn--sm', text: 'Open', onclick: () => openCampaign(c.id) }),
                ['ready', 'paused', 'stopped'].includes(c.status)
                  ? el('button', { class: 'btn btn--sm', text: 'Schedule', title: 'Start this campaign at a time you choose (New York time)', onclick: () => scheduleCampaign(c) })
                  : null,
                c.status === 'scheduled'
                  ? el('button', { class: 'btn btn--sm', text: 'Cancel', title: 'Cancel the scheduled start', onclick: async () => { try { await api('campaign', { action: 'control', id: c.id, command: 'stop' }); toast('Schedule cancelled', 'ok'); render(); } catch (err) { toast(err.message, 'err'); } } })
                  : null,
                state.connections.length > 1 && c.status !== 'running' && c.status !== 'scheduled'
                  ? el('button', { class: 'btn btn--sm', text: 'Move', title: 'Send the rest of this campaign from a different mailbox', onclick: () => moveCampaign(c) })
                  : null,
                el('button', { class: 'btn btn--sm btn--danger', text: 'Delete', title: 'Delete this campaign and its history', onclick: () => deleteCampaign(c) })
              ])])
            ]);
          }))
        ])
      ])
    ]);
  }

  // ---- scheduled start (all times are New York time) ----------------------------

  const ET = 'America/New_York';

  /** The wall-clock parts of an instant, in New York. */
  function etParts(ms) {
    const f = new Intl.DateTimeFormat('en-US', { timeZone: ET, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    const o = {};
    for (const p of f.formatToParts(new Date(ms))) o[p.type] = p.value;
    return { y: +o.year, mo: +o.month, d: +o.day, h: +o.hour, mi: +o.minute };
  }

  /** The instant at which New York's clock reads this date and time (handles daylight saving). */
  function etToEpoch(y, mo, d, h, mi) {
    const want = Date.UTC(y, mo - 1, d, h, mi);
    let t = want;
    for (let i = 0; i < 3; i += 1) {
      const p = etParts(t);
      t += want - Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi);
    }
    return t;
  }

  function fmtET(ms) {
    if (!ms) return '';
    return new Intl.DateTimeFormat('en-US', { timeZone: ET, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(ms)) + ' ET';
  }

  /** The next 7:15 AM in New York: today if it has not passed yet, otherwise tomorrow. */
  function nextSevenFifteen() {
    const now = Date.now();
    const p = etParts(now);
    let t = etToEpoch(p.y, p.mo, p.d, 7, 15);
    if (t <= now + 60000) t = etToEpoch(p.y, p.mo, p.d + 1, 7, 15);
    return etParts(t);
  }

  function scheduleCampaign(c) {
    const def = nextSevenFifteen();
    const pad = (n) => String(n).padStart(2, '0');
    const date = el('input', { class: 'input', type: 'date', value: def.y + '-' + pad(def.mo) + '-' + pad(def.d) });
    const time = el('input', { class: 'input', type: 'time', value: pad(def.h) + ':' + pad(def.mi) });
    const preview = el('p', { class: 'hint', style: { marginTop: '10px' } });
    const compute = () => {
      const [y, mo, d] = (date.value || '').split('-').map(Number);
      const [h, mi] = (time.value || '').split(':').map(Number);
      if (!y || !mo || !d || Number.isNaN(h) || Number.isNaN(mi)) return null;
      return etToEpoch(y, mo, d, h, mi);
    };
    const paint = () => {
      const at = compute();
      preview.textContent = at ? 'Starts ' + fmtET(at) + (at < Date.now() + 5000 ? '  \u2014 that time has already passed' : '') : 'Choose a date and time';
    };
    date.addEventListener('input', paint); time.addEventListener('input', paint); paint();

    const left = c.stats.total - c.stats.sent - c.stats.failed - c.stats.skipped;
    const confirmBtn = el('button', { class: 'btn btn--primary', text: 'Schedule start' });
    const close = modal('Schedule \u201c' + c.name + '\u201d', el('div', {}, [
      el('p', { class: 'hint', style: { marginBottom: '12px' }, text: fmtNum(left) + ' recipient(s) are still waiting. ' + fmtNum(c.stats.sent) + ' already sent will not be mailed again.' }),
      el('div', { class: 'grid grid--2' }, [
        el('div', { class: 'field' }, [el('label', { class: 'label', text: 'Date (New York)' }), date]),
        el('div', { class: 'field' }, [el('label', { class: 'label', text: 'Time (New York)' }), time])
      ]),
      preview,
      el('ul', { class: 'hint', style: { margin: '14px 0 0', paddingLeft: '18px', lineHeight: '1.7' } }, [
        el('li', { text: 'Nothing is sent until that time. The campaign holds its mailbox, so no other campaign can start on it first.' }),
        el('li', { text: 'You can cancel the schedule, or start it right away, from the Campaigns page.' })
      ])
    ]), [el('button', { class: 'btn', text: 'Cancel', onclick: () => close() }), confirmBtn]);

    confirmBtn.onclick = async () => {
      const at = compute();
      if (!at) return toast('Choose a date and time', 'warn');
      confirmBtn.disabled = true;
      try {
        await api('campaign', { action: 'control', id: c.id, command: 'schedule', startAt: at });
        close();
        toast('Scheduled for ' + fmtET(at), 'ok', 6000);
        render();
      } catch (err) { toast(err.message, 'err'); confirmBtn.disabled = false; }
    };
  }

  /**
   * Send the rest of a campaign from a different mailbox.
   *
   * What was already sent cannot change - those messages left from the old
   * address. Only the people still waiting are affected, and the campaign stays
   * exactly as it is (paused, stopped...) until it is resumed on purpose.
   */
  function moveCampaign(c) {
    const here = c.mailbox && c.mailbox.email;
    const others = state.connections.filter((m) => m.email !== here);
    if (!others.length) return toast('Connect another mailbox first', 'warn');

    const pick = el('select', { class: 'select' }, [
      el('option', { value: '', text: 'Choose a mailbox…' }),
      ...others.map((m) => el('option', { value: m.id, text: (m.fromName ? m.fromName + ' <' + m.email + '>' : m.email) }))
    ]);
    const remaining = c.stats.total - c.stats.sent - c.stats.failed - c.stats.skipped;
    const confirmBtn = el('button', { class: 'btn btn--primary', text: 'Move campaign', disabled: true });
    pick.addEventListener('change', () => { confirmBtn.disabled = !pick.value; });

    const close = modal('Move “' + c.name + '”', el('div', {}, [
      el('div', { class: 'callout', style: { marginBottom: '14px' } }, [
        el('div', { class: 'hint', text: 'Currently sends from' }),
        el('div', { style: { marginTop: '6px' } }, [mailboxChip(c.mailbox)])
      ]),
      el('div', { class: 'field' }, [el('label', { class: 'label', text: 'Send the rest from' }), pick]),
      el('ul', { class: 'hint', style: { margin: '14px 0 0', paddingLeft: '18px', lineHeight: '1.7' } }, [
        el('li', { text: fmtNum(c.stats.sent) + ' message(s) already sent stay as they are — they went out from ' + (here || 'the old address') + ' and cannot be recalled.' }),
        el('li', { text: fmtNum(Math.max(0, remaining)) + ' recipient(s) still waiting will be sent from the mailbox you choose.' }),
        el('li', { text: 'The campaign stays ' + c.status + ' until you resume it. Nothing is sent by moving it.' }),
        el('li', { text: 'The new mailbox must not already be sending another campaign when you resume.' })
      ])
    ]), [
      el('button', { class: 'btn', text: 'Cancel', onclick: () => close() }),
      confirmBtn
    ]);

    confirmBtn.onclick = async () => {
      confirmBtn.disabled = true;
      try {
        const res = await api('campaign', { action: 'move', id: c.id, accountId: pick.value });
        close();
        toast('Moved to ' + res.to + ' — ' + c.name + ' is still ' + c.status, 'ok', 6000);
        render();
      } catch (err) { toast(err.message, 'err'); confirmBtn.disabled = false; }
    };
  }

  /**
   * Delete a campaign everywhere at once.
   *
   * The server drops the metadata, every recipient chunk and the index entry,
   * so it cannot come back in a list. The client then has to forget it too:
   * a stale activeCampaignId would send the monitor looking for a campaign that
   * no longer exists, and cached summaries would keep it on the dashboard until
   * the next reload.
   */
  async function deleteCampaign(c) {
    const running = c.status === 'running';
    const ok = await confirmDestructive(
      'Delete "' + (c.name || 'campaign') + '"?',
      (running
        ? 'This campaign is still sending. It will be stopped immediately, then deleted. '
        : '') +
      'Its recipient list, per-recipient results and activity history will be removed from the dashboard, campaign history and analytics. ' +
      fmtNum(c.stats ? c.stats.sent : 0) + ' message(s) have already been delivered and cannot be recalled.',
      'DELETE'
    );
    if (!ok) return;

    try {
      await api('campaign', { action: 'delete', id: c.id });
    } catch (err) {
      return toast(err.message, 'err');
    }

    // Forget it locally so nothing keeps pointing at a deleted record.
    if (state.activeCampaignId === c.id) {
      state.activeCampaignId = null;
      state.campaign = null;
      state.metrics = null;
      unsubscribe();
    }
    state.campaigns = state.campaigns.filter((x) => x.id !== c.id);
    state.analytics = null;          // totals and the 14-day series both included it

    toast('Campaign deleted', 'ok');
    render();
  }

  // ==========================================================================
  //  VIEW - CONNECTION
  // ==========================================================================

  function viewConnection(root) {
    const many = state.connections.length;
    root.appendChild(el('div', { class: 'hero' }, [
      el('p', { class: 'eyebrow', text: 'Configuration' }),
      el('h1', { class: 'h-lg', style: { margin: '10px 0' }, text: many > 1 ? 'Sending mailboxes' : many ? 'Sending mailbox' : 'Connect a mailbox' }),
      el('p', { class: 'lede', text: 'Kech sends through your own mail server. The password is encrypted with AES-256-GCM before it is stored and is only decrypted inside the sending worker.' + (many ? ' Connect more mailboxes to run several campaigns at the same time — each campaign sends from one mailbox, and a mailbox only ever runs one campaign at a time.' : '') })
    ]));

    if (!many) {
      root.appendChild(connectionForm('main', state.connectHint));
      state.connectHint = '';
      return;
    }

    state.connections.forEach((conn, i) => {
      if (many > 1) {
        root.appendChild(el('div', { class: 'between', style: { margin: (i ? '34px' : '6px') + ' 0 12px' } }, [
          el('span', { class: 'label', text: 'Mailbox ' + (i + 1) + ' of ' + many })
        ]));
      }
      root.appendChild(connectedPanel(conn));
      root.appendChild(el('div', { style: { marginTop: '18px' } }, [
        el('details', {}, [
          el('summary', { class: 'label', style: { cursor: 'pointer', padding: '8px 0' }, text: 'Replace this connection' }),
          el('div', { style: { marginTop: '14px' } }, [connectionForm(conn.id)])
        ])
      ]));
    });

    // Add another mailbox, up to the limit.
    if (many < state.maxMailboxes) {
      root.appendChild(el('div', { class: 'card card--pad-lg', style: { marginTop: '34px', maxWidth: '760px' } }, [
        el('div', { class: 'between' }, [
          el('div', {}, [
            el('span', { class: 'label', text: 'Add another mailbox' }),
            el('p', { class: 'hint', style: { marginTop: '6px' }, text: 'Run campaigns on different mailboxes at the same time without sharing a sending limit. You can connect up to ' + state.maxMailboxes + '.' })
          ])
        ]),
        el('details', { id: 'add-mailbox', open: Boolean(state.connectHint), style: { marginTop: '14px' } }, [
          el('summary', { class: 'btn btn--sm', style: { cursor: 'pointer', display: 'inline-flex' }, text: 'Connect another mailbox' }),
          el('div', { style: { marginTop: '16px' } }, [connectionForm('new', state.connectHint)])
        ])
      ]));
      if (state.connectHint) setTimeout(() => { const box = $('#add-mailbox'); if (box) box.scrollIntoView({ block: 'center' }); }, 60);
    }
    state.connectHint = '';
  }

  /** Open the Connection page with the "add a mailbox" form ready, optionally prefilled. */
  function connectMailbox(email) {
    state.connectHint = email || ' ';
    go('connection');
  }

  /**
   * The name recipients actually see in their inbox, next to the address.
   * Editable on its own: it is not a credential, so changing it should not mean
   * re-entering a password and re-testing the servers.
   */
  function senderNameField(conn, onSaved) {
    const input = el('input', {
      class: 'input',
      value: conn.fromName || '',
      placeholder: 'e.g. Sarah Chen, or Kech Legal Outreach',
      maxlength: '120'
    });
    const preview = el('p', { class: 'hint', style: { marginTop: '8px' } });
    const paint = () => {
      const name = input.value.trim();
      preview.textContent = 'Recipients will see: ' + (name ? name + '  <' + conn.email + '>' : conn.email);
    };
    input.addEventListener('input', paint);
    paint();

    const save = el('button', { class: 'btn', text: 'Save name', onclick: async () => {
      save.disabled = true;
      const label = save.textContent;
      save.textContent = 'Saving…';
      try {
        const data = await api('connection', { action: 'set-name', accountId: conn.id, fromName: input.value });
        conn.fromName = data.connection.fromName;
        const slot = state.connections.findIndex((c) => c.id === conn.id);
        if (slot >= 0) state.connections[slot] = data.connection;
        state.connection = state.connections[0] || null;
        updateChrome();
        toast('Sender name updated', 'ok');
        paint();
        if (onSaved) onSaved();
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        save.disabled = false;
        save.textContent = label;
      }
    } });

    return el('div', {}, [
      el('span', { class: 'label', text: 'Sender name' }),
      el('div', { class: 'row', style: { marginTop: '8px', gap: '10px', alignItems: 'flex-start' } }, [
        el('div', { style: { flex: '1', minWidth: '0' } }, [input, preview]),
        save
      ])
    ]);
  }

  function connectedPanel(conn) {
    const health = conn.health || { state: 'unknown' };
    const healthMap = {
      connected: ['pill--ok', 'Connected'],
      invalid_credentials: ['pill--err', 'Credentials rejected'],
      unavailable: ['pill--warn', 'Temporarily unavailable'],
      error: ['pill--err', 'Error'],
      unknown: ['pill--warn', 'Not verified']
    };
    const [cls, text] = healthMap[health.state] || healthMap.unknown;

    return el('div', { class: 'grid grid--sidebar' }, [
      el('div', { class: 'card card--pad-lg' }, [
        el('div', { class: 'between', style: { marginBottom: '20px' } }, [
          el('div', {}, [
            el('span', { class: 'label', text: 'Sender identity' }),
            el('div', { class: 'h-lg', style: { marginTop: '6px' }, text: conn.email })
          ]),
          el('span', { class: 'pill ' + cls }, [el('span', { class: 'dot' }), el('span', { text })])
        ]),
        health.message ? el('p', { class: 'hint', style: { marginBottom: '16px' }, text: health.message }) : null,
        el('hr', { class: 'divider' }),
        senderNameField(conn),
        el('hr', { class: 'divider' }),
        conn.kind === 'microsoft-graph' ? microsoftPanel(conn, health) : el('div', { class: 'grid grid--2' }, [
          el('div', {}, [
            el('span', { class: 'label', text: 'Outgoing · SMTP' }),
            el('p', { class: 'mono', style: { marginTop: '8px' }, text: conn.smtp.host }),
            el('p', { class: 'hint', text: 'Port ' + conn.smtp.port + ' · ' + (conn.smtp.secure ? 'Implicit TLS' : 'STARTTLS') }),
            el('p', { class: 'hint', text: 'User ' + conn.smtp.user })
          ]),
          el('div', {}, [
            el('span', { class: 'label', text: 'Incoming · IMAP' }),
            conn.imap ? el('div', {}, [
              el('p', { class: 'mono', style: { marginTop: '8px' }, text: conn.imap.host }),
              el('p', { class: 'hint', text: 'Port ' + conn.imap.port + ' · TLS' }),
              el('p', { class: 'hint', text: 'User ' + conn.imap.user })
            ]) : el('p', { class: 'hint', style: { marginTop: '8px' }, text: 'Not configured. IMAP is optional — it confirms mailbox access but sending does not need it.' })
          ])
        ]),
        el('hr', { class: 'divider' }),
        el('div', { class: 'row row--wrap' }, [
          el('button', { class: 'btn', text: 'Re-test connection', onclick: () => recheckConnection(conn.id) }),
          el('button', {
            class: 'btn btn--danger', text: 'Disconnect', onclick: async () => {
              if (!(await confirmDialog('Disconnect ' + conn.email, 'Any campaign sending from this mailbox will stop until it is connected again. The stored password will be deleted. Your other mailboxes are not affected.', 'Disconnect'))) return;
              const res = await api('connection', { action: 'disconnect', accountId: conn.id });
              setConnections(res.connections || []);
              toast(conn.email + ' disconnected', 'warn');
              updateChrome();
              render();
            }
          })
        ])
      ]),

      el('div', { class: 'card' }, [
        el('span', { class: 'label', text: 'Security posture' }),
        el('div', { style: { marginTop: '14px' } }, [
          secRow('Password storage', 'AES-256-GCM, server-side only'),
          secRow('Browser exposure', 'Never sent back to this page'),
          secRow('Session', 'HttpOnly cookie, 8 hour expiry'),
          secRow('Transport', 'TLS 1.2 minimum to your mail server'),
          secRow('Provider limits', 'Respected — never circumvented')
        ]),
        conn.provider && conn.provider.note ? el('div', { style: { marginTop: '18px', padding: '13px', background: 'var(--warn-dim)', borderRadius: '10px', border: '1px solid rgba(230,201,141,0.2)' } }, [
          el('p', { class: 'hint', style: { color: 'var(--warn)' }, text: conn.provider.note })
        ]) : null
      ])
    ]);
  }

  function secRow(label, value) {
    return el('div', { style: { display: 'flex', gap: '10px', padding: '8px 0', borderBottom: '1px solid rgba(255,255,255,0.04)' } }, [
      el('span', { class: 'state state--sent' }, [el('span', { class: 'dot' })]),
      el('div', {}, [
        el('div', { style: { fontSize: '12.5px' }, text: label }),
        el('div', { class: 'hint', text: value })
      ])
    ]);
  }

  // Microsoft 365 through Microsoft Graph: the owner signs in on Microsoft's own
  // page, so no password is typed here and two-step verification just works.
  function microsoftStartUrl(accountId, email, name) {
    const q = new URLSearchParams({ account: accountId || 'main' });
    if (email) q.set('email', email);
    if (name) q.set('name', name);
    return '/api/oauth/microsoft/start?' + q.toString();
  }

  function microsoftPanel(conn, health) {
    const broken = health && health.state === 'invalid_credentials';
    return el('div', {}, [
      el('span', { class: 'label', text: 'Outgoing · Microsoft 365' }),
      el('p', { class: 'mono', style: { marginTop: '8px' }, text: 'Microsoft Graph · ' + conn.email }),
      el('p', { class: 'hint', text: 'Signed in with Microsoft. No password is stored. The sign-in stays active while this mailbox keeps sending; after 90 days without use, sign in again.' }),
      el('p', { class: 'hint', text: 'Microsoft files a copy of every message in Sent Items, and replies arrive in this mailbox as usual.' }),
      el('button', {
        class: broken ? 'btn btn--primary btn--sm' : 'btn btn--sm', type: 'button', style: { marginTop: '12px' },
        text: broken ? 'Sign in with Microsoft again' : 'Re-sign in with Microsoft',
        onclick: () => { location.href = microsoftStartUrl(conn.id, conn.email, conn.fromName); }
      })
    ]);
  }

  function connectionForm(accountId, prefillEmail) {
    let discovered = null;
    let manual = false;

    const emailInput = el('input', { class: 'input', type: 'email', placeholder: 'campaigns@yourfirm.com', autocomplete: 'username' });
    const passInput = el('input', { class: 'input', type: 'password', placeholder: 'Password or app password', autocomplete: 'current-password' });
    const nameInput = el('input', { class: 'input', type: 'text', placeholder: 'Firm Outreach' });

    const smtpUser = el('input', { class: 'input', placeholder: 'Same as the mailbox address', autocomplete: 'off' });
    let noImap = false;   // true when a send-only service (no inbox) is chosen
    const smtpHost = el('input', { class: 'input', placeholder: 'smtp.yourfirm.com' });
    const smtpPort = el('input', { class: 'input num', type: 'number', placeholder: '465' });
    const smtpSecure = el('select', { class: 'select' }, [
      el('option', { value: 'true', text: 'Implicit TLS (465)' }),
      el('option', { value: 'false', text: 'STARTTLS (587)' })
    ]);
    const imapHost = el('input', { class: 'input', placeholder: 'imap.yourfirm.com' });
    const imapPort = el('input', { class: 'input num', type: 'number', placeholder: '993' });

    const discoveryBox = el('div', { hidden: true });
    const resultBox = el('div', { hidden: true, style: { marginTop: '18px' } });

    const manualPanel = el('div', { hidden: true, style: { marginTop: '18px' } }, [
      el('hr', { class: 'divider' }),
      el('div', { style: { marginBottom: '16px' } }, [
        el('button', {
          class: 'btn btn--sm', type: 'button', text: 'Send through Resend',
          onclick: () => {
            smtpHost.value = 'smtp.resend.com';
            smtpPort.value = '465';
            smtpSecure.value = 'true';
            smtpUser.value = 'resend';
            imapHost.value = '';
            imapPort.value = '';
            noImap = true;
            toast('Resend settings filled in. Enter your Resend API key as the password.', 'info', 6000);
          }
        }),
        el('p', { class: 'hint', style: { marginTop: '8px' }, text: 'For a domain verified in Resend. Use your Resend API key as the password. Resend has no inbox, so incoming mail is skipped.' })
      ]),
      el('p', { class: 'label', style: { marginBottom: '12px' }, text: 'Outgoing · SMTP' }),
      el('div', { class: 'grid grid--3' }, [
        el('div', { class: 'field' }, [el('label', { class: 'label', text: 'Host' }), smtpHost]),
        el('div', { class: 'field' }, [el('label', { class: 'label', text: 'Port' }), smtpPort]),
        el('div', { class: 'field' }, [el('label', { class: 'label', text: 'Encryption' }), smtpSecure])
      ]),
      el('div', { class: 'field', style: { marginTop: '14px' } }, [
        el('label', { class: 'label', text: 'SMTP username (optional)' }),
        smtpUser,
        el('p', { class: 'hint', text: 'Only if the server uses a different login from the mailbox address.' })
      ]),
      el('p', { class: 'label', style: { margin: '18px 0 12px' }, text: 'Incoming · IMAP (optional)' }),
      el('div', { class: 'grid grid--3' }, [
        el('div', { class: 'field' }, [el('label', { class: 'label', text: 'Host' }), imapHost]),
        el('div', { class: 'field' }, [el('label', { class: 'label', text: 'Port' }), imapPort]),
        el('div', {})
      ])
    ]);

    const testBtn = el('button', { class: 'btn', type: 'button', text: 'Test connection' });
    const saveBtn = el('button', { class: 'btn btn--primary', type: 'button', text: 'Test and save' });

    // Autodiscovery fires as soon as a plausible address is typed.
    const runDiscovery = debounce(async () => {
      const email = emailInput.value.trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { discoveryBox.hidden = true; return; }
      try {
        discovered = await api('connection', { action: 'discover', email });
        discoveryBox.hidden = false;
        discoveryBox.innerHTML = '';
        discoveryBox.appendChild(el('div', { style: { marginTop: '14px', padding: '14px', border: '1px solid var(--line)', borderRadius: '12px', background: 'var(--surface-2)' } }, [
          el('div', { class: 'between' }, [
            el('div', {}, [
              el('span', { class: 'label', text: 'Detected' }),
              el('div', { style: { marginTop: '5px', fontSize: '13.5px' }, text: discovered.provider ? discovered.provider.label : 'Custom mail server' }),
              el('p', { class: 'hint', style: { marginTop: '3px' }, text: discovered.suggested.smtp ? discovered.suggested.smtp.host + ':' + discovered.suggested.smtp.port : 'No published settings — we will probe common host names.' })
            ]),
            el('span', { class: 'pill ' + (discovered.provider ? 'pill--ok' : '') }, [
              el('span', { class: 'dot' }),
              el('span', { text: discovered.provider ? 'via ' + discovered.provider.source : 'unknown' })
            ])
          ]),
          discovered.provider && discovered.provider.note
            ? el('p', { class: 'hint', style: { marginTop: '11px', color: 'var(--warn)' }, text: discovered.provider.note })
            : null
        ]));
        if (discovered.suggested.smtp) {
          smtpHost.placeholder = discovered.suggested.smtp.host;
          smtpPort.placeholder = String(discovered.suggested.smtp.port);
        }
        if (discovered.suggested.imap) {
          imapHost.placeholder = discovered.suggested.imap.host;
          imapPort.placeholder = String(discovered.suggested.imap.port);
        }
      } catch (_) { discoveryBox.hidden = true; }
    }, 550);

    emailInput.addEventListener('input', runDiscovery);
    if (prefillEmail && prefillEmail.trim()) { emailInput.value = prefillEmail.trim(); runDiscovery(); }

    function payload() {
      const body = {
        accountId: accountId || 'main',
        email: emailInput.value.trim(),
        password: passInput.value,
        fromName: nameInput.value.trim()
      };
      if (manual && smtpHost.value.trim()) {
        body.smtp = { host: smtpHost.value.trim(), port: Number(smtpPort.value) || 465, secure: smtpSecure.value === 'true' };
      }
      if (manual && imapHost.value.trim()) {
        body.imap = { host: imapHost.value.trim(), port: Number(imapPort.value) || 993, secure: true };
      }
      if (manual && smtpUser.value.trim()) body.user = smtpUser.value.trim();
      if (manual && noImap && !imapHost.value.trim()) body.skipImap = true;
      return body;
    }

    function renderResult(data) {
      resultBox.hidden = false;
      resultBox.innerHTML = '';
      const line = (service, result) => {
        if (!result) return null;
        return el('div', { class: 'check-row', 'data-level': result.ok ? 'pass' : 'error' }, [
          el('span', { class: 'mark', text: result.ok ? '✓' : '!' }),
          el('div', {}, [
            el('div', { class: 't', text: service + (result.config ? ' · ' + result.config.host + ':' + result.config.port : '') }),
            el('div', { class: 'd', text: result.message })
          ])
        ]);
      };
      resultBox.appendChild(el('div', { class: 'card' }, [
        el('span', { class: 'label', text: 'Connection test' }),
        el('div', { style: { marginTop: '10px' } }, [
          line('SMTP — outgoing', data.smtp),
          line('IMAP — incoming', data.imap)
        ]),
        !data.smtp.ok && data.attempts && data.attempts.length > 1
          ? el('details', { style: { marginTop: '12px' } }, [
            el('summary', { class: 'hint', style: { cursor: 'pointer' }, text: 'Show all ' + data.attempts.length + ' attempts' }),
            el('div', { style: { marginTop: '10px' } }, data.attempts.map((a) => el('p', { class: 'hint mono', text: a.service + ' ' + a.host + ':' + a.port + ' — ' + a.message })))
          ])
          : null,
        !data.smtp.ok ? el('p', { class: 'hint', style: { marginTop: '12px' }, text: 'If your provider uses 2-factor authentication, generate an app-specific password rather than using the account password.' }) : null
      ]));
      saveBtn.disabled = false;
    }

    async function withBusy(button, label, fn) {
      const original = button.textContent;
      button.disabled = true;
      button.innerHTML = '';
      button.appendChild(el('span', { class: 'spin' }));
      button.appendChild(document.createTextNode(label));
      try { await fn(); } finally {
        button.disabled = false;
        button.textContent = original;
      }
    }

    testBtn.onclick = () => {
      if (!emailInput.value.trim() || !passInput.value) return toast('Enter the mailbox address and password', 'warn');
      withBusy(testBtn, 'Testing…', async () => {
        try { renderResult(await api('connection', Object.assign({ action: 'test' }, payload()))); }
        catch (err) { toast(err.message, 'err'); }
      });
    };

    saveBtn.onclick = () => {
      withBusy(saveBtn, 'Saving…', async () => {
        try {
          const data = await api('connection', Object.assign({ action: 'save' }, payload()));
          setConnections(data.connections || [data.connection]);
          passInput.value = '';
          toast('Mailbox connected and verified', 'ok');
          updateChrome();
          // Adding or replacing from this page: stay here so the new mailbox is visible.
          go(accountId === 'new' || state.connections.length > 1 ? 'connection' : 'dashboard');
        } catch (err) {
          toast(err.message, 'err');
          if (err.payload && err.payload.detail) renderResult(err.payload.detail);
        }
      });
    };

    // Shown only when the server has a Microsoft app registration configured.
    const microsoftBox = el('div', { hidden: true }, [
      el('span', { class: 'label', text: 'Microsoft 365 / Outlook for business' }),
      el('p', { class: 'hint', style: { margin: '6px 0 12px' }, text: 'Recommended for Microsoft 365 mailboxes. Sign in on Microsoft\'s page instead of typing a password here: it works with two-step verification and is not affected by Microsoft retiring SMTP passwords. Fill in the address and display name below first if you like.' }),
      el('button', {
        class: 'btn btn--primary', type: 'button', text: 'Sign in with Microsoft',
        onclick: () => { location.href = microsoftStartUrl(accountId, emailInput.value.trim(), nameInput.value.trim()); }
      }),
      el('hr', { class: 'divider', style: { margin: '20px 0' } }),
      el('span', { class: 'label', text: 'Or connect any mailbox with a password' })
    ]);
    api('connection', { action: 'providers' })
      .then((data) => { if (data && data.microsoft) microsoftBox.hidden = false; })
      .catch(() => {});

    return el('div', { class: 'card card--pad-lg', style: { maxWidth: '760px' } }, [
      microsoftBox,
      el('div', { class: 'grid grid--2', style: { marginTop: '14px' } }, [
        el('div', { class: 'field' }, [el('label', { class: 'label', text: 'Mailbox address' }), emailInput]),
        el('div', { class: 'field' }, [el('label', { class: 'label', text: 'Password' }), passInput])
      ]),
      el('div', { class: 'field', style: { marginTop: '14px' } }, [
        el('label', { class: 'label', text: 'Display name (optional)' }),
        nameInput,
        el('p', { class: 'hint', text: 'Shown as the sender name. Leave blank to send from the bare address.' })
      ]),
      discoveryBox,
      el('label', { class: 'switch', style: { marginTop: '18px' } }, [
        el('input', {
          type: 'checkbox', onchange: (e) => { manual = e.target.checked; manualPanel.hidden = !manual; }
        }),
        el('span', { class: 'track' }),
        el('span', { style: { fontSize: '13px' }, text: 'Enter server settings manually' })
      ]),
      manualPanel,
      el('div', { class: 'row', style: { marginTop: '22px' } }, [testBtn, saveBtn]),
      resultBox
    ]);
  }

  async function recheckConnection(accountId) {
    const dismiss = toast('Re-testing connection…', 'info', 30000);
    try {
      // From the top bar, test the mailbox shown there.
      const id = typeof accountId === 'string' ? accountId : (currentConnection() || {}).id || 'main';
      const data = await api('connection', { action: 'recheck', accountId: id });
      const slot = state.connections.findIndex((c) => c.id === data.connection.id);
      if (slot >= 0) state.connections[slot] = data.connection;
      state.connection = state.connections[0] || data.connection;
      dismiss();
      const ok = data.connection.health.state === 'connected';
      toast(ok ? 'Connection healthy' : data.connection.health.message, ok ? 'ok' : 'err');
      updateChrome();
      if (state.route === 'connection' || state.route === 'dashboard') render();
    } catch (err) {
      dismiss();
      toast(err.message, 'err');
    }
  }

  // ==========================================================================
  //  VIEW - RUN CAMPAIGNS
  // ==========================================================================

  /** The draft for one mailbox. Each mailbox keeps its own, so none overwrites another. */
  function draftFor(accountId) {
    if (!state.drafts[accountId]) state.drafts[accountId] = newDraft(accountId);
    return state.drafts[accountId];
  }

  /** Open the Run campaigns page with this mailbox selected. */
  function startCampaignOn(accountId) {
    state.runAccount = accountId;
    go('run');
  }

  /** What a mailbox is doing now: the campaign holding it, or null when it is free. */
  function campaignOn(accountId, status) {
    const group = groupByMailbox(state.campaigns).find((g) => g.connected && g.id === accountId);
    return (group && group.campaigns.find((c) => c.status === status)) || null;
  }

  /** An address that wraps after the @ rather than in the middle of a word. */
  function addressParts(email) {
    const at = email.indexOf('@') + 1;
    return [email.slice(0, at), el('wbr'), email.slice(at)];
  }

  /** One card per connected mailbox, plus a "connect another" card while there is room. */
  /**
   * `onOpen` runs when a card itself is clicked, `onRun` from its run button. On the
   * Run campaigns page (`form`) the open card's form is already showing below.
   */
  function runCards({ selectedId, onOpen, onRun, form }) {
    const cards = state.connections.map((conn) => {
      const live = campaignOn(conn.id, 'running');
      const held = live ? null : campaignOn(conn.id, 'scheduled');
      const draft = state.drafts[conn.id];
      const [cls, label] = mailboxHealth(conn);
      const selected = conn.id === selectedId;

      let now;
      if (live) {
        const settled = live.stats.sent + live.stats.failed + live.stats.skipped;
        const pct = live.stats.total ? (settled / live.stats.total) * 100 : 0;
        now = [
          el('span', { class: 'pill pill--ok pill--live' }, [el('span', { class: 'dot' }), el('span', { text: 'Sending now' })]),
          el('div', { class: 'truncate', style: { marginTop: '10px', fontSize: '13.5px' }, text: live.name }),
          el('div', { class: 'progress progress--tall', style: { marginTop: '10px' } }, [el('div', { class: 'bar', style: { width: pct + '%' } })]),
          el('div', { class: 'hint', style: { marginTop: '8px' }, text: fmtNum(live.stats.sent) + ' of ' + fmtNum(live.stats.total) + ' sent' })
        ];
      } else if (held) {
        now = [
          el('span', { class: 'pill pill--warn pill--live' }, [el('span', { class: 'dot' }), el('span', { text: 'Scheduled' })]),
          el('div', { class: 'truncate', style: { marginTop: '10px', fontSize: '13.5px' }, text: held.name }),
          el('div', { class: 'hint', style: { marginTop: '6px' }, text: 'Starts ' + fmtET(held.scheduledStartAt) })
        ];
      } else {
        now = [
          el('span', { class: 'pill' }, [el('span', { class: 'dot' }), el('span', { text: 'Free' })]),
          el('div', { class: 'hint', style: { marginTop: '10px' }, text: draft && draft.rows.length
            ? 'Draft: ' + draft.fileName + ' · ' + fmtNum(draft.rows.length) + ' rows'
            : 'No campaign running on this mailbox.' })
        ];
      }

      const busy = live || held;
      return el('div', {
        class: 'lane run-card' + (live ? ' lane--busy' : '') + (selected ? ' is-selected' : ''), style: { '--lane': mailboxColor(conn.id) },
        onclick: (e) => { if (!e.target.closest('.run-foot')) onOpen(conn.id); }
      }, [
        el('div', { class: 'between', style: { alignItems: 'flex-start' } }, [
          el('div', { style: { minWidth: 0 } }, [
            el('button', { class: 'lane__email run-card__open', type: 'button', 'aria-expanded': String(selected) }, addressParts(conn.email)),
            el('div', { class: 'hint truncate', style: { marginTop: '3px' }, text: conn.fromName ? 'Sender name: ' + conn.fromName : 'No sender name set' })
          ]),
          el('span', { class: 'pill ' + cls, style: { flex: 'none' } }, [el('span', { class: 'dot' }), el('span', { text: label })])
        ]),
        el('div', { class: 'lane__now' }, now),
        el('div', { class: 'row row--wrap run-foot', style: { gap: '8px' } }, [
          busy ? el('button', { class: 'btn btn--sm', text: live ? 'Watch' : 'Open', onclick: () => openCampaign(busy.id) }) : null,
          conn.health && conn.health.state === 'invalid_credentials'
            ? el('button', { class: 'btn btn--sm', text: 'Fix connection', onclick: () => go('connection') }) : null,
          el('button', {
            class: 'btn btn--sm' + (busy || (form && selected) ? '' : ' btn--primary'),
            disabled: form && selected,
            text: form && selected ? 'Selected' : busy ? 'Prepare the next one' : draft && draft.rows.length ? 'Continue draft' : '+ Run campaign',
            onclick: () => onRun(conn.id)
          })
        ])
      ]);
    });

    if (state.connections.length < state.maxMailboxes) {
      cards.push(el('button', { class: 'lane run-card run-card--add', type: 'button', onclick: () => connectMailbox() }, [
        el('span', { class: 'plus', 'aria-hidden': 'true', text: '+' }),
        el('span', { text: 'Connect another email' }),
        el('span', { class: 'hint', text: state.connections.length + ' of ' + state.maxMailboxes + ' connected' })
      ]));
    }
    return cards;
  }

  function viewRun(root) {
    if (!state.connection) {
      root.appendChild(emptyState('Connect a mailbox first', 'A campaign needs somewhere to send from.',
        el('button', { class: 'btn btn--primary', text: 'Set up connection', onclick: () => go('connection') })));
      return;
    }

    root.appendChild(el('div', { class: 'hero' }, [
      el('p', { class: 'eyebrow', text: 'Campaigns' }),
      el('h1', { class: 'h-lg', style: { margin: '10px 0' }, text: 'Run campaigns' }),
      el('p', { class: 'lede', text: 'Each email runs its own campaign, and they can all send at the same time. Pick an email, add its spreadsheet, message and attachments, and start it. Then pick the next one.' })
    ]));

    // Land on the mailbox asked for, or else the first one that is free.
    const ids = state.connections.map((c) => c.id);
    if (!ids.includes(state.runAccount)) {
      state.runAccount = ids.find((id) => !campaignOn(id, 'running') && !campaignOn(id, 'scheduled')) || ids[0];
      updateChrome();
    }

    const cards = el('div', { class: 'lane-grid' });
    const form = el('div', { class: 'run-form' });
    root.appendChild(cards);
    root.appendChild(form);

    const paintCards = () => {
      cards.innerHTML = '';
      runCards({ selectedId: state.runAccount, onOpen: select, onRun: select, form: true }).forEach((card) => cards.appendChild(card));
    };

    function select(id) {
      state.runAccount = id;
      updateChrome();
      paintCards();
      paintForm();
      form.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    function paintForm() {
      const id = state.runAccount;
      const conn = state.connections.find((c) => c.id === id);
      const draft = state.draft = draftFor(id);
      const busy = campaignOn(id, 'running') || campaignOn(id, 'scheduled');
      form.innerHTML = '';

      form.appendChild(el('div', { class: 'run-form-head' }, [
        el('span', { class: 'mbx-dot', style: { '--lane': mailboxColor(id) } }),
        el('h2', { class: 'h-md truncate', text: 'New campaign from ' + conn.email })
      ]));
      if (busy) {
        form.appendChild(el('div', { class: 'callout callout--warn', style: { marginBottom: '14px' } }, [
          el('div', { style: { fontSize: '13px' }, text: 'This email is busy with “' + busy.name + '”.' }),
          el('div', { class: 'hint', style: { marginTop: '4px' }, text: 'An email runs one campaign at a time. You can prepare the next one here, but it can only start after that one finishes or is stopped. To send now, pick a different email.' })
        ]));
      }

      let sections = null;
      form.appendChild(el('div', { class: 'card card--pad-lg', style: { marginBottom: '14px' } }, [
        senderNameField(conn, () => { paintCards(); if (sections) sections.refreshMessage(); })
      ]));
      const holder = el('div');
      form.appendChild(holder);
      sections = campaignForm(holder, draft, paintCards);
    }

    paintCards();
    paintForm();

    // Keep the progress bars moving while something is sending. Only the cards
    // are repainted, so nothing being typed below is disturbed.
    state.runTimer = setInterval(async () => {
      if (document.hidden || !state.campaigns.some((c) => c.status === 'running' || c.status === 'scheduled')) return;
      try {
        const list = (await api('campaign', { action: 'list' })).campaigns;
        state.campaigns = list;
        if (state.route === 'run') paintCards();
      } catch (_) { /* the next round tries again */ }
    }, 15000);
  }

  /** Spreadsheet, message, attachments, pacing and launch for one mailbox's draft. */
  function campaignForm(root, draft, onChange) {
    const recipientsSection = el('div', { class: 'card card--pad-lg' });
    const messageSection = el('div', { class: 'card card--pad-lg', style: { marginTop: '14px' } });
    const attachSection = el('div', { class: 'card card--pad-lg', style: { marginTop: '14px' } });
    const pacingSection = el('div', { class: 'card card--pad-lg', style: { marginTop: '14px' } });
    const launchSection = el('div', { style: { marginTop: '14px' } });

    root.appendChild(recipientsSection);
    root.appendChild(messageSection);
    root.appendChild(attachSection);
    root.appendChild(pacingSection);
    root.appendChild(launchSection);

    renderRecipients();
    renderMessage();
    renderAttachments();
    renderPacing();
    renderLaunch();
    return { refreshMessage: renderMessage };

    // ---- 1. recipients ----
    function renderRecipients() {
      recipientsSection.innerHTML = '';
      recipientsSection.appendChild(sectionHead('01', 'Recipients', 'Excel or CSV. The email column is detected automatically.'));

      if (!draft.rows.length) {
        const zone = el('div', { class: 'dropzone' }, [
          el('div', { class: 'big', text: 'Drop a spreadsheet here' }),
          el('p', { class: 'hint', text: '.xlsx, .xls, .csv or .tsv — up to 20,000 rows' })
        ]);
        const input = el('input', { type: 'file', accept: '.xlsx,.xls,.csv,.tsv,.txt', hidden: true, onchange: (e) => { if (e.target.files[0]) loadFile(e.target.files[0]); } });
        zone.onclick = () => input.click();
        zone.ondragover = (e) => { e.preventDefault(); zone.classList.add('is-over'); };
        zone.ondragleave = () => zone.classList.remove('is-over');
        zone.ondrop = (e) => {
          e.preventDefault();
          zone.classList.remove('is-over');
          if (e.dataTransfer.files[0]) loadFile(e.dataTransfer.files[0]);
        };
        recipientsSection.appendChild(zone);
        recipientsSection.appendChild(input);
        return;
      }

      const valid = draft.rows.filter((r) => EMAIL_SHAPE.test(String(r[draft.emailField] || '').trim().replace(/.*<|>.*/g, '')));
      const unique = new Set(valid.map((r) => String(r[draft.emailField]).trim().toLowerCase())).size;
      const roles = detectRoles(draft.columns);

      recipientsSection.appendChild(el('div', { class: 'between', style: { marginBottom: '16px' } }, [
        el('div', {}, [
          el('div', { class: 'h-sm', text: draft.fileName }),
          el('p', { class: 'hint', text: fmtNum(draft.rows.length) + ' rows · ' + draft.columns.length + ' columns' })
        ]),
        el('button', { class: 'btn btn--sm', text: 'Replace file', onclick: () => {
          // Clear the detected mapping too - it belongs to the file being replaced.
          draft.rows = []; draft.columns = []; draft.emailField = '';
          draft.subjectField = null; draft.bodyField = null; draft.composeManually = false;
          renderRecipients(); renderMessage(); renderLaunch();
        } })
      ]));

      recipientsSection.appendChild(el('div', { class: 'grid grid--4', style: { marginBottom: '18px' } }, [
        miniStat('Rows', fmtNum(draft.rows.length)),
        miniStat('Valid addresses', fmtNum(valid.length)),
        miniStat('Unique', fmtNum(unique)),
        miniStat('Duplicates', fmtNum(valid.length - unique))
      ]));

      const select = el('select', { class: 'select', onchange: (e) => { draft.emailField = e.target.value; renderRecipients(); renderLaunch(); } },
        draft.columns.map((c) => el('option', { value: c, selected: c === draft.emailField, text: c })));

      recipientsSection.appendChild(el('div', { class: 'grid grid--2', style: { marginBottom: '18px' } }, [
        el('div', { class: 'field' }, [el('label', { class: 'label', text: 'Email column' }), select]),
        el('div', {}, [
          el('span', { class: 'label', text: 'Personalisation detected' }),
          el('div', { class: 'row row--wrap', style: { marginTop: '8px' } },
            roles.length
              ? roles.map((r) => el('span', { class: 'chip', title: 'Column: ' + r.column, text: '{{' + r.role + '}}' }))
              : [el('span', { class: 'hint', text: 'No standard fields recognised — every column is still usable as a variable.' })])
        ])
      ]));

      // Preview table
      const previewCols = draft.columns.slice(0, 6);
      recipientsSection.appendChild(el('div', { class: 'table-wrap' }, [
        el('div', { class: 'table-scroll', style: { maxHeight: '300px' } }, [
          el('table', { class: 'data' }, [
            el('thead', {}, [el('tr', {}, previewCols.map((c) => el('th', { text: c + (c === draft.emailField ? '  ·  email' : '') })))]),
            el('tbody', {}, draft.rows.slice(0, 25).map((row) => {
              const address = String(row[draft.emailField] || '').trim();
              const bad = !EMAIL_SHAPE.test(address.replace(/.*<|>.*/g, ''));
              return el('tr', {}, previewCols.map((c) => el('td', {
                style: c === draft.emailField && bad ? { color: 'var(--err)' } : null,
                title: String(row[c] || '')
              }, [el('span', { class: 'truncate', style: { display: 'block', maxWidth: '220px' }, text: String(row[c] || '—') })])));
            }))
          ])
        ])
      ]));
      recipientsSection.appendChild(el('p', { class: 'hint', style: { marginTop: '10px' }, text: 'Showing the first 25 rows. Duplicates, malformed addresses and previously suppressed contacts are removed when the campaign is created.' }));
    }

    async function loadFile(file) {
      try {
        const parsed = await readSpreadsheet(file);
        draft.rows = parsed.rows;
        draft.columns = parsed.columns;
        draft.fileName = file.name;
        draft.emailField = detectEmailColumn(parsed.columns, parsed.rows) || parsed.columns[0];
        if (!draft.name) draft.name = file.name.replace(/\.[^.]+$/, '') + ' outreach';

        // If the sheet already carries the message, wire it up: the subject and
        // body become per-row tokens and there is nothing left to compose.
        const exclude = [draft.emailField];
        draft.subjectField = detectSubjectColumn(parsed.columns, parsed.rows, exclude);
        draft.bodyField = detectBodyColumn(parsed.columns, parsed.rows, exclude.concat(draft.subjectField || []));

        if (draft.subjectField) draft.subject = '{{' + draft.subjectField + '}}';
        if (draft.bodyField) { draft.body = '{{' + draft.bodyField + '}}'; draft.isHtml = true; }

        const mapped = [draft.subjectField && 'subject', draft.bodyField && 'message'].filter(Boolean);
        toast(fmtNum(parsed.rows.length) + ' rows imported from ' + file.name +
          (mapped.length ? ' · ' + mapped.join(' and ') + ' taken from the sheet' : ''), 'ok');
        renderRecipients();
        renderMessage();
        renderLaunch();
      } catch (err) {
        toast(err.message, 'err');
      }
    }

    // ---- 2. message ----

    /**
     * The spreadsheet carried the whole message. Confirm the mapping and show
     * what row 1 will actually receive - no fields to fill in.
     */
    function renderMappedMessage() {
      messageSection.appendChild(sectionHead('02', 'Message', 'Taken from your spreadsheet — each recipient gets their own subject and body. Nothing to write.'));

      messageSection.appendChild(el('div', { class: 'field', style: { marginBottom: '16px' } }, [
        el('label', { class: 'label', text: 'Campaign name' }),
        el('input', { class: 'input', value: draft.name, placeholder: 'Q1 attorney outreach', oninput: (e) => { draft.name = e.target.value; } })
      ]));

      const mapRow = (label, column) => el('div', { class: 'between', style: { padding: '9px 0' } }, [
        el('span', { class: 'hint', text: label }),
        el('span', { class: 'row', style: { gap: '8px' } }, [
          el('span', { class: 'chip', text: column }),
          el('span', { class: 'pill pill--ok' }, [el('span', { class: 'dot' }), el('span', { text: 'per recipient' })])
        ])
      ]);

      messageSection.appendChild(el('div', { class: 'card card--flat', style: { marginBottom: '18px' } }, [
        el('span', { class: 'label', text: 'Column mapping' }),
        el('div', { style: { marginTop: '6px' } }, [
          mapRow('Recipient', draft.emailField),
          mapRow('Subject', draft.subjectField),
          mapRow('Body', draft.bodyField)
        ])
      ]));

      // Row stepper, so more than the first recipient can be spot-checked.
      let previewRow = 0;
      const previewBox = el('div');

      const paint = () => {
        const sample = draft.rows[previewRow] || {};
        const subject = renderTemplate(draft.subject, sample, false);
        const rendered = renderTemplate(draft.body, sample, draft.isHtml);
        previewBox.innerHTML = '';
        previewBox.appendChild(el('div', { class: 'preview-head' }, [
          el('div', { class: 'between' }, [
            el('div', { style: { minWidth: 0 } }, [
              el('div', { class: 'truncate', style: { fontSize: '13.5px' }, text: subject || '(no subject)' }),
              el('p', { class: 'hint truncate', text: 'From ' + fromLabel() + '  ·  To ' + (sample[draft.emailField] || 'recipient@example.com') })
            ]),
            el('div', { class: 'row', style: { gap: '6px', flex: 'none' } }, [
              el('button', { class: 'btn btn--sm', text: '‹', title: 'Previous recipient', disabled: previewRow === 0, onclick: () => { previewRow -= 1; paint(); } }),
              el('span', { class: 'hint', style: { minWidth: '74px', textAlign: 'center' }, text: 'Row ' + (previewRow + 1) + ' / ' + fmtNum(draft.rows.length) }),
              el('button', { class: 'btn btn--sm', text: '›', title: 'Next recipient', disabled: previewRow >= draft.rows.length - 1, onclick: () => { previewRow += 1; paint(); } })
            ])
          ])
        ]));
        const frame = el('div', { class: 'preview-frame' });
        if (draft.isHtml) frame.innerHTML = sanitize(rendered || '<p style="color:#999">This row has an empty body.</p>');
        else frame.appendChild(el('pre', { style: { whiteSpace: 'pre-wrap', margin: '0', fontFamily: 'inherit' }, text: rendered || 'This row has an empty body.' }));
        previewBox.appendChild(frame);
      };

      messageSection.appendChild(el('div', { class: 'between', style: { marginBottom: '10px' } }, [
        el('span', { class: 'label', text: 'Live preview' }),
        el('button', {
          class: 'btn btn--sm',
          text: 'Write the message myself instead',
          onclick: () => { draft.composeManually = true; renderMessage(); renderLaunch(); }
        })
      ]));
      messageSection.appendChild(previewBox);
      paint();
    }

    function renderMessage() {
      messageSection.innerHTML = '';

      // Nothing to compose against until a list is imported, and the sheet may
      // well supply the message itself - so this step stays out of the way
      // rather than presenting empty fields that may never need filling.
      if (!draft.rows.length) {
        messageSection.hidden = true;
        return;
      }
      messageSection.hidden = false;

      // When the sheet supplies both the subject and the body there is nothing
      // to write, so the editor would be a step that asks for work already done.
      // Show what was mapped instead, with a way back to writing by hand.
      if (draft.subjectField && draft.bodyField && !draft.composeManually) {
        return renderMappedMessage();
      }

      messageSection.appendChild(sectionHead('02', 'Message', 'Insert {{variables}} from any spreadsheet column. Add a fallback with {{column|default}}.'));

      const nameInput = el('input', { class: 'input', value: draft.name, placeholder: 'Q1 attorney outreach', oninput: (e) => { draft.name = e.target.value; } });
      const subjectInput = el('input', { class: 'input', value: draft.subject, placeholder: 'A quick note for {{first_name}}', oninput: (e) => { draft.subject = e.target.value; schedulePreview(); renderLaunch(); } });

      const previewBox = el('div');
      const schedulePreview = debounce(renderPreview, 260);

      // The three authoring modes share one body; switching converts between
      // HTML and plain text so nothing is silently lost.
      const mode = draft.editorMode || 'rich';
      draft.isHtml = mode !== 'text';

      let bodyEditor;       // the focusable element for this mode
      let getBody;          // reads the current body out of the editor

      if (mode === 'rich') {
        bodyEditor = el('div', {
          class: 'rte',
          contenteditable: 'true',
          spellcheck: 'true',
          role: 'textbox',
          'aria-multiline': 'true',
          'aria-label': 'Email body'
        });
        bodyEditor.innerHTML = draft.body ? sanitize(draft.body) : '';
        getBody = () => bodyEditor.innerHTML;

        bodyEditor.addEventListener('input', () => { draft.body = getBody(); schedulePreview(); renderLaunch(); });

        // Paste as sanitised HTML so a Word or browser paste cannot smuggle in
        // scripts, styles or absurd markup.
        bodyEditor.addEventListener('paste', (e) => {
          e.preventDefault();
          const html = e.clipboardData.getData('text/html');
          const text = e.clipboardData.getData('text/plain');
          if (html) document.execCommand('insertHTML', false, sanitize(html));
          else document.execCommand('insertText', false, text);
        });
      } else {
        bodyEditor = el('textarea', {
          class: 'textarea' + (mode === 'html' ? ' textarea--code' : ''),
          rows: '14',
          placeholder: mode === 'html' ? '<p>Hello {{first_name}},</p>' : 'Hello {{first_name}},',
          oninput: (e) => { draft.body = e.target.value; schedulePreview(); renderLaunch(); }
        });
        bodyEditor.value = draft.body;
        getBody = () => bodyEditor.value;
      }

      function switchMode(next) {
        if (next === mode) return;
        const current = getBody();
        if (mode !== 'text' && next === 'text') draft.body = htmlToText(current);
        else if (mode === 'text' && next !== 'text') draft.body = textToHtml(current);
        else draft.body = current;
        draft.editorMode = next;
        renderMessage();
      }

      /** Insert a merge token wherever the caret is, in any mode. */
      function insertToken(token) {
        const text = '{{' + token + '}}';
        const target = document.activeElement === subjectInput ? subjectInput : bodyEditor;

        if (target === bodyEditor && mode === 'rich') {
          bodyEditor.focus();
          document.execCommand('insertText', false, text);
          draft.body = getBody();
        } else {
          const start = target.selectionStart != null ? target.selectionStart : target.value.length;
          const end = target.selectionEnd != null ? target.selectionEnd : start;
          target.value = target.value.slice(0, start) + text + target.value.slice(end);
          target.focus();
          target.selectionStart = target.selectionEnd = start + text.length;
          if (target === subjectInput) draft.subject = target.value;
          else draft.body = target.value;
        }
        schedulePreview();
        renderLaunch();
      }

      function renderPreview() {
        const sample = draft.rows[0] || {};
        const rendered = renderTemplate(draft.body, sample, draft.isHtml);
        const subject = renderTemplate(draft.subject, sample);
        previewBox.innerHTML = '';
        previewBox.appendChild(el('div', { class: 'preview-head' }, [
          el('div', { class: 'between' }, [
            el('div', { style: { minWidth: 0 } }, [
              el('div', { class: 'truncate', style: { fontSize: '13.5px' }, text: subject || '(no subject)' }),
              el('p', { class: 'hint truncate', text: 'From ' + fromLabel() + '  ·  To ' + (sample[draft.emailField] || 'recipient@example.com') })
            ]),
            el('span', { class: 'pill', style: { flex: 'none' } }, [el('span', { class: 'dot' }), el('span', { text: 'Row 1' })])
          ])
        ]));
        const frame = el('div', { class: 'preview-frame' });
        if (draft.isHtml) frame.innerHTML = sanitize(rendered || '<p style="color:#999">Nothing written yet.</p>');
        else frame.appendChild(el('pre', { style: { whiteSpace: 'pre-wrap', margin: '0', fontFamily: 'inherit' }, text: rendered || 'Nothing written yet.' }));
        previewBox.appendChild(frame);

        const tokens = collectTokens(draft.subject + ' ' + draft.body);
        const available = new Set(draft.columns.map(normKey));
        if (tokens.length) {
          previewBox.appendChild(el('div', { class: 'row row--wrap', style: { marginTop: '12px' } },
            tokens.map((t) => {
              const ok = available.has(normKey(t));
              return el('span', { class: 'chip' + (ok ? '' : ' chip--off'), title: ok ? 'Resolves from the spreadsheet' : 'No matching column — renders empty unless a fallback is set', text: '{{' + t + '}}' });
            })));
        }
      }

      messageSection.appendChild(el('div', { class: 'field', style: { marginBottom: '14px' } }, [
        el('label', { class: 'label', text: 'Campaign name' }), nameInput
      ]));
      messageSection.appendChild(el('div', { class: 'field', style: { marginBottom: '14px' } }, [
        el('label', { class: 'label', text: 'Subject' }), subjectInput
      ]));

      messageSection.appendChild(el('div', { class: 'between', style: { marginBottom: '10px', flexWrap: 'wrap', gap: '10px' } }, [
        el('span', { class: 'label', text: 'Body' }),
        el('div', { class: 'tabs' }, [
          el('button', { class: 'tab' + (mode === 'rich' ? ' is-active' : ''), text: 'Rich text', onclick: () => switchMode('rich') }),
          el('button', { class: 'tab' + (mode === 'html' ? ' is-active' : ''), text: 'HTML', onclick: () => switchMode('html') }),
          el('button', { class: 'tab' + (mode === 'text' ? ' is-active' : ''), text: 'Plain text', onclick: () => switchMode('text') })
        ])
      ]));

      if (mode === 'rich') {
        const exec = (command, value) => {
          bodyEditor.focus();
          document.execCommand(command, false, value || null);
          draft.body = getBody();
          schedulePreview();
          renderLaunch();
        };

        const tool = (label, title, command, value) => el('button', {
          class: 'rte-btn', type: 'button', title,
          onmousedown: (e) => e.preventDefault(),   // keep the caret where it is
          onclick: () => exec(command, value),
          html: label
        });

        messageSection.appendChild(el('div', { class: 'rte-toolbar' }, [
          tool('<b>B</b>', 'Bold', 'bold'),
          tool('<i>I</i>', 'Italic', 'italic'),
          tool('<u>U</u>', 'Underline', 'underline'),
          el('span', { class: 'rte-sep' }),
          tool('H', 'Heading', 'formatBlock', '<h2>'),
          tool('&para;', 'Paragraph', 'formatBlock', '<p>'),
          el('span', { class: 'rte-sep' }),
          tool('&bull;&nbsp;List', 'Bulleted list', 'insertUnorderedList'),
          tool('1.&nbsp;List', 'Numbered list', 'insertOrderedList'),
          el('span', { class: 'rte-sep' }),
          el('button', {
            class: 'rte-btn', type: 'button', title: 'Insert link', text: 'Link',
            onmousedown: (e) => e.preventDefault(),
            onclick: () => {
              const href = window.prompt('Link address', 'https://');
              if (!href) return;
              if (!/^https?:\/\//i.test(href) && !/^mailto:/i.test(href)) {
                return toast('Only http, https and mailto links are allowed', 'warn');
              }
              exec('createLink', href);
            }
          }),
          tool('Clear', 'Remove formatting', 'removeFormat')
        ]));
      }

      messageSection.appendChild(bodyEditor);

      if (draft.columns.length) {
        messageSection.appendChild(el('div', { style: { marginTop: '12px' } }, [
          el('span', { class: 'label', text: 'Click to insert' }),
          el('div', { class: 'row row--wrap', style: { marginTop: '8px' } },
            draft.columns.slice(0, 14).map((c) => el('span', { class: 'chip', onclick: () => insertToken(c), text: '{{' + c + '}}' })))
        ]));
      }

      messageSection.appendChild(el('div', { style: { marginTop: '20px' } }, [
        el('span', { class: 'label', style: { display: 'block', marginBottom: '10px' }, text: 'Live preview' }),
        previewBox
      ]));

      renderPreview();
    }

    // ---- 3. attachments ----
    function renderAttachments() {
      attachSection.innerHTML = '';
      attachSection.appendChild(sectionHead('03', 'Attachments', 'Any file — PDF, document, image, or the email content itself. Every file here is attached to every recipient.'));

      const list = el('div', { class: 'stack', style: { marginBottom: draft.attachments.length ? '14px' : '0' } },
        draft.attachments.map((a, i) => el('div', { class: 'file-row' }, [
          el('span', { class: 'ext', text: (a.name.split('.').pop() || '?').toUpperCase().slice(0, 4) }),
          el('div', { style: { minWidth: 0, flex: '1' } }, [
            el('div', { class: 'truncate', style: { fontSize: '13px' }, text: a.name }),
            el('p', { class: 'hint', text: fmtBytes(a.size) + (a.url ? ' · stored' : ' · inline') })
          ]),
          el('span', { class: 'pill pill--ok' }, [el('span', { class: 'dot' }), el('span', { text: 'all recipients' })]),
          el('button', {
            class: 'btn btn--ghost btn--icon', 'aria-label': 'Remove', html: '&times;', onclick: async () => {
              if (a.url) api('upload', { action: 'delete', url: a.url }).catch(() => {});
              draft.attachments.splice(i, 1);
              renderAttachments();
              renderLaunch();
            }
          })
        ])));
      attachSection.appendChild(list);

      const zone = el('div', { class: 'dropzone', style: { padding: '24px' } }, [
        el('div', { class: 'big', text: draft.attachments.length ? 'Add another file' : 'Drop any attachment here' }),
        el('p', { class: 'hint', text: 'PDF, Word, Excel, PowerPoint, images, CSV or ZIP' })
      ]);
      const input = el('input', { type: 'file', multiple: true, hidden: true, onchange: (e) => uploadFiles(Array.from(e.target.files)) });
      zone.onclick = () => input.click();
      zone.ondragover = (e) => { e.preventDefault(); zone.classList.add('is-over'); };
      zone.ondragleave = () => zone.classList.remove('is-over');
      zone.ondrop = (e) => { e.preventDefault(); zone.classList.remove('is-over'); uploadFiles(Array.from(e.dataTransfer.files)); };
      attachSection.appendChild(zone);
      attachSection.appendChild(input);

      const total = draft.attachments.reduce((s, a) => s + a.size, 0);
      if (total) {
        attachSection.appendChild(el('p', {
          class: 'hint',
          style: { marginTop: '10px', color: total > 8388608 ? 'var(--warn)' : null },
          text: 'Total ' + fmtBytes(total) + ' per email' + (total > 8388608 ? ' — large attachments are more likely to be rejected by strict receivers.' : '')
        }));
      }
    }

    async function uploadFiles(files) {
      for (const file of files) {
        const dismiss = toast('Uploading ' + file.name + '…', 'info', 60000);
        try {
          const data = await api('upload', { name: file.name, type: file.type, data: await fileToBase64(file) });
          draft.attachments.push(data.attachment);
          dismiss();
          toast(file.name + ' attached', 'ok');
          if (data.warning) toast(data.warning, 'warn');
        } catch (err) {
          dismiss();
          toast(err.message, 'err');
        }
      }
      renderAttachments();
      renderLaunch();
    }

    // ---- 4. pacing ----
    function renderPacing() {
      const defaults = (state.settings && state.settings.pacing) || { minDelayMs: 5000, maxDelayMs: 120000, randomize: true, hourlyCap: 200, dailyCap: 1500 };
      draft.pacing = draft.pacing || Object.assign({}, defaults);
      const p = draft.pacing;

      pacingSection.innerHTML = '';
      pacingSection.appendChild(sectionHead('04', 'Pacing', 'A human-paced gap between messages. These are your own guard rails — if the provider pushes back, the campaign backs off and tells you why.'));

      const readout = el('p', { class: 'hint' });
      function updateReadout() {
        const perHour = Math.min(p.hourlyCap, Math.floor(3600000 / avgGap(p)));
        readout.textContent = 'About ' + perHour + ' messages per hour at this setting'
          + (draft.rows.length ? ' — roughly ' + fmtDuration(estimateMs(p, draft.rows.length)) + ' for this list.' : '.');
        renderLaunch();
      }

      const mk = (labelText, key, min, max, step, format) => {
        const out = el('span', { class: 'num', style: { fontSize: '13px' } });
        const range = el('input', {
          type: 'range', min, max, step, value: p[key],
          style: { width: '100%', accentColor: '#f4f4f5' },
          oninput: (e) => {
            p[key] = Number(e.target.value);
            if (key === 'minDelayMs' && p.minDelayMs > p.maxDelayMs) p.maxDelayMs = p.minDelayMs;
            if (key === 'maxDelayMs' && p.maxDelayMs < p.minDelayMs) p.minDelayMs = p.maxDelayMs;
            out.textContent = format(p[key]);
            updateReadout();
          }
        });
        out.textContent = format(p[key]);
        return el('div', { class: 'field' }, [
          el('div', { class: 'between' }, [el('label', { class: 'label', text: labelText }), out]),
          range
        ]);
      };

      pacingSection.appendChild(el('div', { class: 'grid grid--2' }, [
        mk('Minimum gap', 'minDelayMs', 5000, 300000, 1000, (v) => fmtDuration(v, true)),
        mk('Maximum gap', 'maxDelayMs', 5000, 600000, 1000, (v) => fmtDuration(v, true))
      ]));

      pacingSection.appendChild(el('div', { class: 'grid grid--2', style: { marginTop: '16px' } }, [
        el('div', { class: 'field' }, [
          el('label', { class: 'label', text: 'Hourly cap' }),
          el('input', { class: 'input num', type: 'number', min: '1', value: p.hourlyCap, oninput: (e) => { p.hourlyCap = Number(e.target.value) || 1; updateReadout(); } })
        ]),
        el('div', { class: 'field' }, [
          el('label', { class: 'label', text: 'Daily cap' }),
          el('input', { class: 'input num', type: 'number', min: '1', value: p.dailyCap, oninput: (e) => { p.dailyCap = Number(e.target.value) || 1; updateReadout(); } })
        ])
      ]));

      pacingSection.appendChild(el('label', { class: 'switch', style: { marginTop: '16px' } }, [
        el('input', { type: 'checkbox', checked: p.randomize, onchange: (e) => { p.randomize = e.target.checked; updateReadout(); } }),
        el('span', { class: 'track' }),
        el('span', { style: { fontSize: '13px' }, text: 'Randomise the gap within the window' })
      ]));

      pacingSection.appendChild(el('div', { style: { marginTop: '12px' } }, [readout]));
      updateReadout();
    }

    // ---- 5. launch ----
    function renderLaunch() {
      launchSection.innerHTML = '';
      onChange();

      const problems = [];
      if (!draft.rows.length) problems.push('Upload a recipient list');
      if (!draft.emailField) problems.push('Choose the email column');
      if (!draft.subject.trim()) problems.push('Write a subject line');
      if (!draft.body.trim()) problems.push('Write the email body');

      const ready = problems.length === 0;
      const p = draft.pacing || {};
      const eta = draft.rows.length ? estimateMs(p, draft.rows.length) : 0;

      launchSection.appendChild(el('div', { class: 'card card--glass card--pad-lg' }, [
        el('div', { class: 'between', style: { flexWrap: 'wrap', gap: '20px' } }, [
          el('div', { style: { minWidth: '260px' } }, [
            el('p', { class: 'eyebrow', text: 'Ready to run' }),
            el('h2', { class: 'h-lg', style: { margin: '8px 0 6px' }, text: draft.name || 'Untitled campaign' }),
            el('p', { class: 'hint', text: 'Sends from ' + fromLabel() }),
            el('p', { class: 'hint', text: ready
              ? fmtNum(draft.rows.length) + ' rows · ' + draft.attachments.length + ' attachment(s) · about ' + fmtDuration(eta) + ' to complete'
              : problems.join(' · ') })
          ]),
          el('button', {
            class: 'btn btn--primary btn--lg', disabled: !ready,
            text: 'Review and start', onclick: createAndReview
          })
        ])
      ]));
    }

    async function createAndReview() {
      const dismiss = toast('Validating recipients…', 'info', 60000);
      try {
        const data = await api('campaign', {
          action: 'create',
          name: draft.name,
          rows: draft.rows,
          columns: draft.columns,
          emailField: draft.emailField,
          subject: draft.subject,
          body: draft.body,
          isHtml: draft.isHtml,
          attachments: draft.attachments,
          pacing: draft.pacing,
          accountId: draft.accountId
        });
        dismiss();
        showPreflight(data.campaign, data.preflight, draft.accountId);
      } catch (err) {
        dismiss();
        toast(err.message, 'err');
      }
    }
  }

  function sectionHead(number, title, detail) {
    return el('div', { style: { marginBottom: '20px' } }, [
      el('div', { class: 'row', style: { gap: '12px', alignItems: 'baseline' } }, [
        el('span', { class: 'eyebrow', text: number }),
        el('h2', { class: 'h-md', text: title })
      ]),
      detail ? el('p', { class: 'hint', style: { marginTop: '6px', maxWidth: '70ch' }, text: detail }) : null
    ]);
  }

  function miniStat(label, value) {
    return el('div', { style: { padding: '13px 15px', border: '1px solid var(--line)', borderRadius: '12px', background: 'var(--surface-2)' } }, [
      el('span', { class: 'label', text: label }),
      el('div', { class: 'num', style: { fontSize: '22px', letterSpacing: '-0.04em', marginTop: '5px', fontWeight: '300' }, text: value })
    ]);
  }

  /** HTML -> readable plain text, mirroring the server's own conversion. */
  function htmlToText(html) {
    return String(html)
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|tr|h[1-6]|li)>/gi, '\n')
      .replace(/<li[^>]*>/gi, '- ')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  /** Plain text -> simple paragraph HTML, preserving blank-line breaks. */
  function textToHtml(text) {
    return String(text)
      .split(/\n{2,}/)
      .map((block) => '<p>' + esc(block).replace(/\n/g, '<br>') + '</p>')
      .join('');
  }

  /**
   * Mean gap under the weighted draw - about 22s on the default window, not the
   * 62s a uniform midpoint would suggest. Mirrors expectedDelay() on the server.
   */
  const avgGap = (p) => {
    if (!p.randomize) return Math.max(1, p.minDelayMs);
    const min = p.minDelayMs, max = p.maxDelayMs;
    const total = GAP_BUCKETS.reduce((sum, b) => sum + b.weight, 0);
    const canonMean = GAP_BUCKETS.reduce((sum, b) => sum + b.weight * ((b.from + b.to) / 2), 0) / total;
    return Math.max(1, min + ((canonMean - 5000) / (120000 - 5000)) * (max - min));
  };

  /** Mirrors estimateDuration on the server: caps only bind on longer lists. */
  function estimateMs(p, count) {
    let ms = count * avgGap(p);
    if (p.hourlyCap && count > p.hourlyCap) ms = Math.max(ms, (count / p.hourlyCap) * 3600000);
    if (p.dailyCap && count > p.dailyCap) ms = Math.max(ms, (count / p.dailyCap) * 86400000);
    return ms;
  }

  function collectTokens(template) {
    const out = [];
    const re = /\{\{\s*([^}|]+?)\s*(?:\|[^}]*)?\}\}/g;
    let m;
    while ((m = re.exec(String(template || '')))) if (!out.includes(m[1].trim())) out.push(m[1].trim());
    return out;
  }

  /** Mirror of the server-side renderer so the preview is faithful. */
  const escapeHtml = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /**
   * Mirrors render() in api/_engine.js, including the html mode that escapes
   * substituted values and converts their line breaks. The preview is only
   * worth showing if it matches what the worker will actually send.
   */
  function renderTemplate(template, fields, asHtml) {
    if (!template) return '';
    const lookup = new Map();
    for (const [k, v] of Object.entries(fields || {})) lookup.set(normKey(k), v);
    const emit = (v) => (asHtml ? escapeHtml(v).replace(/\r\n|\r|\n/g, '<br>') : v);
    return String(template).replace(/\{\{\s*([^}|]+?)\s*(?:\|\s*([^}]*?)\s*)?\}\}/g, (match, token, fallback) => {
      const value = lookup.get(normKey(token));
      if (value != null && String(value).trim() !== '') return emit(String(value).trim());
      return fallback != null ? emit(fallback) : '';
    });
  }

  /** Strip script/handler vectors before showing operator-authored HTML. */
  function sanitize(html) {
    const doc = new DOMParser().parseFromString(String(html), 'text/html');
    doc.querySelectorAll('script, iframe, object, embed, link, meta, base').forEach((n) => n.remove());
    doc.querySelectorAll('*').forEach((node) => {
      for (const attr of Array.from(node.attributes)) {
        if (/^on/i.test(attr.name) || (/^(href|src|action)$/i.test(attr.name) && /^\s*javascript:/i.test(attr.value))) {
          node.removeAttribute(attr.name);
        }
      }
    });
    return doc.body.innerHTML;
  }

  // ==========================================================================
  //  PREFLIGHT + LAUNCH
  // ==========================================================================

  function showPreflight(campaign, preflight, accountId) {
    const body = el('div', {}, [
      el('div', { class: 'grid grid--2', style: { marginBottom: '18px' } }, [
        miniStat('Valid recipients', fmtNum(campaign.stats.total)),
        miniStat('Excluded', fmtNum(campaign.import.invalid + campaign.import.duplicates + campaign.import.missing + campaign.import.suppressed)),
        miniStat('Attachments', String(campaign.attachments.length)),
        miniStat('Estimated duration', fmtDuration(preflight.estimate.ms))
      ]),

      el('div', { style: { padding: '14px', border: '1px solid var(--line)', borderRadius: '12px', background: 'var(--surface-2)', marginBottom: '18px' } }, [
        infoRow('Sending as', campaign.sender.name ? campaign.sender.name + ' <' + campaign.sender.email + '>' : campaign.sender.email),
        infoRow('Subject', campaign.subject),
        infoRow('Pacing', fmtDuration(campaign.pacing.minDelayMs, true) + ' – ' + fmtDuration(campaign.pacing.maxDelayMs, true) + (campaign.pacing.randomize ? ', randomised' : ', fixed')),
        infoRow('Caps', campaign.pacing.hourlyCap + '/hour · ' + campaign.pacing.dailyCap + '/day')
      ]),

      el('span', { class: 'label', text: 'Preflight' }),
      el('div', { style: { marginTop: '8px' } }, preflight.checks.map((c) => el('div', { class: 'check-row', 'data-level': c.level }, [
        el('span', { class: 'mark', text: c.level === 'pass' ? '✓' : c.level === 'warn' ? '!' : '×' }),
        el('div', { style: { minWidth: 0 } }, [
          el('div', { class: 't', text: c.label }),
          c.detail ? el('div', { class: 'd', text: c.detail }) : null
        ])
      ])))
    ]);

    const close = modal('Start "' + campaign.name + '"?', body, [
      el('button', { class: 'btn', text: 'Not yet', onclick: () => close() }),
      el('button', {
        class: 'btn btn--primary', disabled: !preflight.canStart, text: 'Start campaign',
        onclick: async (e) => {
          e.target.disabled = true;
          e.target.textContent = 'Starting…';
          try {
            await api('campaign', { action: 'control', id: campaign.id, command: 'start' });
            close();
            delete state.drafts[accountId];
            if (state.connections.length < 2) {
              toast('Campaign started — it now runs on the server', 'ok');
              return openCampaign(campaign.id);
            }
            // Stay here so the next mailbox can be set up while this one sends.
            toast('Started on ' + campaign.sender.email + '. You can set up the next mailbox now.', 'ok', 7000);
            state.runAccount = null;
            try { state.campaigns = (await api('campaign', { action: 'list' })).campaigns; } catch (_) {}
            go('run');
          } catch (err) {
            toast(err.message, 'err');
            e.target.disabled = false;
            e.target.textContent = 'Start campaign';
          }
        }
      })
    ]);
  }

  // ==========================================================================
  //  VIEW - MONITOR
  // ==========================================================================

  function openCampaign(id) {
    state.activeCampaignId = id;
    go('monitor');
  }

  async function viewMonitor(root) {
    if (!state.activeCampaignId) {
      const running = state.campaigns.find((c) => c.status === 'running');
      if (running) state.activeCampaignId = running.id;
      else {
        try {
          const list = (await api('campaign', { action: 'list' })).campaigns;
          state.campaigns = list;
          const active = list.find((c) => c.status === 'running') || list[0];
          if (active) state.activeCampaignId = active.id;
        } catch (_) {}
      }
    }

    if (!state.activeCampaignId) {
      root.appendChild(emptyState('Nothing to monitor', 'Start a campaign and this becomes a live view of every send.',
        el('button', { class: 'btn btn--primary', text: 'Build a campaign', onclick: () => go('run') })));
      return;
    }

    const shell = el('div');
    root.appendChild(shell);
    shell.appendChild(el('div', { class: 'grid grid--4' }, [1, 2, 3, 4].map(() => el('div', { class: 'stat' }, [el('div', { class: 'skeleton', style: { height: '12px', width: '45%' } }), el('div', { class: 'skeleton', style: { height: '30px', marginTop: '16px' } })]))));

    try {
      const data = await api('campaign', { action: 'get', id: state.activeCampaignId });
      state.campaign = data.campaign;
      state.metrics = data.metrics;
      shell.innerHTML = '';
      renderMonitor(shell);
      subscribe(state.activeCampaignId, shell);
    } catch (err) {
      // It may have been deleted from another device since we last looked.
      // Forget it and fall back rather than pinning the view to a dead id.
      if (/not found/i.test(err.message)) {
        state.activeCampaignId = null;
        state.campaign = null;
        state.campaigns = state.campaigns.filter((c) => c.id !== state.activeCampaignId);
        shell.innerHTML = '';
        shell.appendChild(emptyState('That campaign no longer exists', 'It was deleted. Pick another from Campaigns.',
          el('button', { class: 'btn btn--primary', text: 'View campaigns', onclick: () => go('campaigns') })));
        return;
      }
      shell.innerHTML = '';
      shell.appendChild(emptyState('Could not load that campaign', err.message));
    }
  }

  function renderMonitor(shell) {
    const c = state.campaign;
    const m = state.metrics;
    shell.innerHTML = '';

    const running = c.status === 'running';
    const sentPct = c.stats.total ? (c.stats.sent / c.stats.total) * 100 : 0;
    const failPct = c.stats.total ? (c.stats.failed / c.stats.total) * 100 : 0;
    const retryPct = c.stats.total ? (c.stats.retrying / c.stats.total) * 100 : 0;

    // Header
    shell.appendChild(el('div', { class: 'between', style: { marginBottom: '22px', flexWrap: 'wrap', gap: '14px' } }, [
      el('div', { style: { minWidth: 0 } }, [
        el('p', { class: 'eyebrow', text: 'Live monitor' }),
        el('h1', { class: 'h-lg', style: { margin: '8px 0 6px' }, text: c.name }),
        el('p', { class: 'hint truncate', text: c.subject })
      ]),
      el('div', { class: 'row row--wrap' }, [
        statePill(c.status),
        running ? el('button', { class: 'btn', text: 'Pause', onclick: () => control('pause') }) : null,
        (c.status === 'paused' || c.status === 'blocked') ? el('button', { class: 'btn btn--primary', text: 'Resume', onclick: () => control('resume') }) : null,
        c.status === 'stopped' ? el('button', { class: 'btn btn--primary', text: 'Resume', onclick: async () => {
          const left = c.stats.total - c.stats.sent - c.stats.failed - c.stats.skipped;
          if (await confirmDialog('Resume campaign', 'Sending continues with the ' + fmtNum(left) + ' recipients not yet sent. The ' + fmtNum(c.stats.sent) + ' already sent will not be mailed again.', 'Resume now')) control('resume');
        } }) : null,
        c.status === 'scheduled' ? el('span', { class: 'hint', style: { alignSelf: 'center' }, text: 'Starts ' + fmtET(c.scheduledStartAt) }) : null,
        c.status === 'scheduled' ? el('button', { class: 'btn', text: 'Start now', onclick: () => control('start') }) : null,
        c.status === 'scheduled' ? el('button', { class: 'btn btn--danger', text: 'Cancel schedule', onclick: () => control('stop') }) : null,
        (running || c.status === 'paused') ? el('button', { class: 'btn btn--danger', text: 'Stop', onclick: async () => {
          if (await confirmDialog('Stop campaign', 'Sending stops immediately. ' + fmtNum(c.stats.sent) + ' messages have already gone out and cannot be recalled.', 'Stop now')) control('stop');
        } }) : null,
        c.stats.failed ? el('button', { class: 'btn', text: 'Retry ' + c.stats.failed + ' failed', onclick: () => control('retry-failed') }) : null,
        c.stats.total ? el('button', { class: 'btn', text: 'View message', title: 'See the subject and body each recipient received', onclick: () => showSentMessage(c, 0) }) : null
      ])
    ]));

    // Progress panel
    const ring = el('div', { class: 'ring', style: { '--p': String(m.percent) } }, [
      el('div', { class: 'inner' }, [
        el('span', { class: 'pct', text: m.percent.toFixed(0) + '%' }),
        el('span', { class: 'cap', text: 'complete' })
      ])
    ]);

    const countdown = el('span', { class: 'num', style: { fontSize: '34px', letterSpacing: '-0.045em', fontWeight: '300' }, text: '--:--' });

    shell.appendChild(el('div', { class: 'card card--pad-lg', style: { marginBottom: '14px' } }, [
      el('div', { class: 'row', style: { gap: '30px', flexWrap: 'wrap', alignItems: 'center' } }, [
        ring,
        el('div', { style: { flex: '1', minWidth: '260px' } }, [
          el('div', { class: 'meter', style: { marginBottom: '14px' } }, [
            el('span', { class: 's-sent', style: { width: sentPct + '%' } }),
            el('span', { class: 's-retry', style: { width: retryPct + '%' } }),
            el('span', { class: 's-failed', style: { width: failPct + '%' } })
          ]),
          el('div', { class: 'row row--wrap', style: { gap: '20px' } }, [
            legend('Sent', c.stats.sent, 'var(--ok)'),
            legend('Retrying', c.stats.retrying, 'var(--warn)'),
            legend('Failed', c.stats.failed, 'var(--err)'),
            legend('Queued', c.stats.queued, 'var(--faint)')
          ])
        ]),
        el('div', { style: { minWidth: '150px' } }, [
          el('span', { class: 'label', text: running ? 'Next send in' : 'Status' }),
          el('div', { style: { marginTop: '8px' } }, [running ? countdown : el('span', { style: { fontSize: '19px' }, text: c.status })]),
          el('p', { class: 'hint', style: { marginTop: '6px' }, text: running && m.nextSendAt ? 'at ' + fmtTime(m.nextSendAt) : (c.completedAt ? 'finished ' + fmtTime(c.completedAt) : '') })
        ])
      ])
    ]));

    // Live countdown, independent of the stream so it stays smooth.
    clearInterval(state.countdownTimer);
    if (running && m.nextSendAt) {
      const target = m.nextSendAt;
      const paint = () => { countdown.textContent = fmtClock(target - Date.now()); };
      paint();
      state.countdownTimer = setInterval(paint, 250);
    }

    // Stat cards
    shell.appendChild(el('div', { class: 'grid grid--4', style: { marginBottom: '14px' } }, [
      statCard('Sent', fmtNum(c.stats.sent), '/ ' + fmtNum(c.stats.total), [el('span', { text: fmtNum(m.remaining) + ' remaining' })]),
      statCard('Rate', fmtNum(m.ratePerHour), '/hr', [el('span', { text: m.avgIntervalMs ? 'avg gap ' + fmtDuration(m.avgIntervalMs, true) : 'measuring…' })]),
      statCard('Elapsed', fmtDuration(m.elapsedMs, true), null, [el('span', { text: c.startedAt ? 'since ' + fmtTime(c.startedAt) : 'not started' })]),
      statCard('Remaining', m.etaMs != null ? fmtDuration(m.etaMs, true) : '--', null, [el('span', { text: 'estimated' })])
    ]));

    if (m.caps && m.caps.blocked) {
      shell.appendChild(el('div', { class: 'card', style: { marginBottom: '14px', borderColor: 'rgba(230,201,141,0.3)', background: 'var(--warn-dim)' } }, [
        el('div', { class: 'row' }, [
          el('span', { class: 'pill pill--warn' }, [el('span', { class: 'dot' }), el('span', { text: m.caps.scope + ' cap' })]),
          el('span', { class: 'hint', text: 'Sending is paused until ' + fmtTime(m.caps.resumeAt) + ' to stay inside your configured limit.' })
        ])
      ]));
    }

    // Recipients + activity
    const recipientsPanel = el('div', { class: 'card', style: { padding: '0', overflow: 'hidden' } });
    const activityPanel = el('div', { class: 'card' }, [
      el('div', { class: 'between', style: { marginBottom: '12px' } }, [
        el('span', { class: 'label', text: 'Activity' }),
        running ? el('span', { class: 'pill pill--ok pill--live' }, [el('span', { class: 'dot' }), el('span', { text: 'live' })]) : null
      ]),
      el('div', { class: 'feed' }, (c.events || []).slice(0, 60).map(feedRow))
    ]);

    shell.appendChild(el('div', { class: 'grid grid--sidebar' }, [recipientsPanel, activityPanel]));
    renderRecipientsPanel(recipientsPanel);
  }

  function legend(label, value, color) {
    return el('div', { class: 'row', style: { gap: '7px' } }, [
      el('span', { style: { width: '6px', height: '6px', borderRadius: '50%', background: color, flex: 'none' } }),
      el('span', { class: 'hint', text: label }),
      el('span', { class: 'num', style: { fontSize: '13px' }, text: fmtNum(value) })
    ]);
  }

  function feedRow(ev) {
    return el('div', { class: 'feed-row', 'data-type': ev.type }, [
      el('span', { class: 't', text: fmtTime(ev.t) }),
      el('span', { class: 'icon' }),
      el('div', { class: 'body' }, [
        el('div', { class: 'msg', text: ev.message }),
        ev.detail ? el('div', { class: 'det', text: ev.detail }) : null
      ])
    ]);
  }

  async function renderRecipientsPanel(panel) {
    let filter = 'all';
    let search = '';
    let offset = 0;

    const head = el('div', { class: 'between', style: { padding: '18px 20px', borderBottom: '1px solid var(--line)', flexWrap: 'wrap', gap: '10px' } });
    const bodyWrap = el('div');
    panel.innerHTML = '';
    panel.appendChild(head);
    panel.appendChild(bodyWrap);

    const searchInput = el('input', {
      class: 'input', placeholder: 'Search recipients…', style: { width: '200px', height: '30px', padding: '0 11px', fontSize: '12.5px' },
      oninput: debounce((e) => { search = e.target.value; offset = 0; load(); }, 300)
    });

    head.appendChild(el('span', { class: 'label', text: 'Recipients' }));
    head.appendChild(el('div', { class: 'row row--wrap' }, [
      el('div', { class: 'tabs' }, ['all', 'sent', 'queued', 'retrying', 'failed'].map((f) => el('button', {
        class: 'tab' + (f === filter ? ' is-active' : ''),
        text: f[0].toUpperCase() + f.slice(1),
        onclick: (e) => {
          filter = f; offset = 0;
          $$('.tab', head).forEach((t) => t.classList.remove('is-active'));
          e.target.classList.add('is-active');
          load();
        }
      }))),
      searchInput
    ]));

    async function load() {
      bodyWrap.innerHTML = '';
      bodyWrap.appendChild(el('div', { style: { padding: '20px' } }, [el('div', { class: 'skeleton', style: { height: '160px' } })]));
      try {
        const data = await api('campaign', { action: 'recipients', id: state.activeCampaignId, offset, limit: 200, filter, search });
        bodyWrap.innerHTML = '';
        if (!data.recipients.length) {
          bodyWrap.appendChild(emptyState('Nothing here', filter === 'all' ? 'This campaign has no recipients in range.' : 'No recipients with status "' + filter + '".'));
          return;
        }
        bodyWrap.appendChild(el('div', { class: 'table-scroll' }, [
          el('table', { class: 'data' }, [
            el('thead', {}, [el('tr', {}, [
              el('th', { text: 'Recipient' }),
              el('th', { text: 'Personalised' }),
              el('th', { text: 'State' }),
              el('th', { class: 'num', text: 'Tries' }),
              el('th', { text: 'Time' }),
              el('th', { text: '' })
            ])]),
            el('tbody', {}, data.recipients.map((r) => {
              const fieldCount = Object.keys(r.fields || {}).filter((k) => String(r.fields[k] || '').trim() !== '').length;
              return el('tr', { title: r.lastError || '' }, [
                el('td', {}, [
                  el('div', { class: 'truncate', style: { maxWidth: '240px' }, text: r.email }),
                  r.lastError ? el('div', { class: 'hint truncate', style: { maxWidth: '240px', color: 'var(--err)' }, text: r.lastError }) : null
                ]),
                el('td', { class: 'hint', text: fieldCount + ' field' + (fieldCount === 1 ? '' : 's') }),
                el('td', {}, [el('span', { class: 'state state--' + r.status }, [el('span', { class: 'dot' }), el('span', { text: r.status })])]),
                el('td', { class: 'num hint', text: String(r.attempts || 0) }),
                el('td', { class: 'hint', text: r.sentAt ? fmtTime(r.sentAt) : (r.nextAttemptAt ? 'retry ' + fmtTime(r.nextAttemptAt) : '—') }),
                el('td', {}, [el('button', { class: 'btn btn--sm', text: 'View', title: 'See the message sent to ' + r.email, onclick: () => showSentMessage(state.campaign, r.index) })])
              ]);
            }))
          ])
        ]));

        if (data.total > 200) {
          bodyWrap.appendChild(el('div', { class: 'between', style: { padding: '12px 20px', borderTop: '1px solid var(--line)' } }, [
            el('span', { class: 'hint', text: 'Showing ' + (offset + 1) + '–' + Math.min(offset + 200, data.total) + ' of ' + fmtNum(data.total) }),
            el('div', { class: 'row' }, [
              el('button', { class: 'btn btn--sm', disabled: offset === 0, text: 'Previous', onclick: () => { offset = Math.max(0, offset - 200); load(); } }),
              el('button', { class: 'btn btn--sm', disabled: offset + 200 >= data.total, text: 'Next', onclick: () => { offset += 200; load(); } })
            ])
          ]));
        }
      } catch (err) {
        bodyWrap.innerHTML = '';
        bodyWrap.appendChild(el('p', { class: 'hint hint--err', style: { padding: '20px' }, text: err.message }));
      }
    }

    load();
  }

  /**
   * The message one recipient received, rendered by the server with the same
   * code the sender uses - subject, body and attachments as delivered.
   * Arrows step through the campaign's recipients in list order.
   */
  function showSentMessage(campaign, startIndex) {
    const total = (campaign && campaign.stats && campaign.stats.total) || 0;
    if (!campaign || !total) return;
    let index = Math.min(Math.max(0, startIndex || 0), total - 1);
    let seq = 0;

    const content = el('div');
    const close = modal('Message — ' + campaign.name, content, [
      el('button', { class: 'btn', text: 'Close', onclick: () => close() })
    ]);

    async function load() {
      const mine = ++seq;
      content.innerHTML = '';
      content.appendChild(el('div', { class: 'skeleton', style: { height: '240px' } }));
      let msg;
      try {
        msg = (await api('campaign', { action: 'message', id: campaign.id, index })).message;
      } catch (err) {
        if (mine !== seq) return;
        content.innerHTML = '';
        content.appendChild(el('p', { class: 'hint hint--err', text: err.message }));
        return;
      }
      if (mine !== seq) return;

      const when = msg.status === 'sent' && msg.sentAt
        ? 'Sent ' + fmtET(msg.sentAt)
        : msg.status === 'queued' ? 'Not sent yet — this is what will go out'
        : msg.status === 'failed' ? 'Not delivered' + (msg.lastError ? ': ' + msg.lastError : '')
        : msg.status === 'retrying' ? 'Retrying' + (msg.lastError ? ' — ' + msg.lastError : '')
        : msg.status;

      content.innerHTML = '';
      content.appendChild(el('div', { class: 'preview-head' }, [
        el('div', { class: 'between', style: { gap: '10px' } }, [
          el('div', { style: { minWidth: 0 } }, [
            el('div', { style: { fontSize: '13.5px', wordBreak: 'break-word' }, text: msg.subject || '(no subject)' }),
            el('p', { class: 'hint truncate', text: (msg.from ? 'From ' + msg.from + '  ·  ' : '') + 'To ' + msg.to })
          ]),
          el('div', { class: 'row', style: { gap: '6px', flex: 'none' } }, [
            el('button', { class: 'btn btn--sm', text: '‹', title: 'Previous recipient', disabled: index === 0, onclick: () => { index -= 1; load(); } }),
            el('span', { class: 'hint', style: { minWidth: '74px', textAlign: 'center' }, text: fmtNum(index + 1) + ' / ' + fmtNum(total) }),
            el('button', { class: 'btn btn--sm', text: '›', title: 'Next recipient', disabled: index >= total - 1, onclick: () => { index += 1; load(); } })
          ])
        ]),
        el('div', { class: 'row', style: { gap: '8px', marginTop: '8px' } }, [
          el('span', { class: 'state state--' + msg.status }, [el('span', { class: 'dot' }), el('span', { text: msg.status })]),
          el('span', { class: 'hint', text: when })
        ])
      ]));

      const frame = el('div', { class: 'preview-frame' });
      if (msg.isHtml) frame.innerHTML = sanitize(msg.html || '<p style="color:#999">Empty body.</p>');
      else frame.appendChild(el('pre', { style: { whiteSpace: 'pre-wrap', margin: '0', fontFamily: 'inherit' }, text: msg.text || 'Empty body.' }));
      content.appendChild(frame);

      if (msg.attachments && msg.attachments.length) {
        content.appendChild(el('p', { class: 'hint', style: { marginTop: '10px' }, text: 'Attachments: ' + msg.attachments.map((a) => a.name + (a.size ? ' (' + fmtBytes(a.size) + ')' : '')).join(', ') }));
      }
    }

    load();
  }

  async function control(command) {
    try {
      const data = await api('campaign', { action: 'control', id: state.activeCampaignId, command });
      state.campaign = data.campaign;
      toast('Campaign ' + (command === 'retry-failed' ? 'retrying failed recipients' : command + 'd'), 'ok');
      go('monitor');
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  // ---- SSE subscription ----

  function subscribe(id, shell) {
    unsubscribe();
    if (!window.EventSource) return pollFallback(id, shell);

    const source = new EventSource('/api/stream?id=' + encodeURIComponent(id));
    state.stream = source;

    let repaintPending = false;
    const repaint = () => {
      if (repaintPending) return;
      repaintPending = true;
      requestAnimationFrame(() => {
        repaintPending = false;
        if (state.route === 'monitor' && shell.isConnected) renderMonitor(shell);
        updateChrome();
      });
    };

    source.addEventListener('state', (e) => {
      const data = JSON.parse(e.data);
      state.campaign = data.campaign;
      state.metrics = data.metrics;
      repaint();
    });

    source.addEventListener('tick', (e) => {
      const data = JSON.parse(e.data);
      if (state.metrics) state.metrics = data.metrics;
    });

    source.addEventListener('final', (e) => {
      const data = JSON.parse(e.data);
      state.campaign = data.campaign;
      state.metrics = data.metrics;
      repaint();
      toast('Campaign ' + data.campaign.status, data.campaign.status === 'completed' ? 'ok' : 'warn');
      source.close();
      state.stream = null;
    });

    source.addEventListener('notice', (e) => {
      const data = JSON.parse(e.data);
      if (data.message) toast(data.message, 'warn');
    });

    // EventSource reconnects on its own; nothing to do but let it.
    source.onerror = () => {};
  }

  function pollFallback(id, shell) {
    const timer = setInterval(async () => {
      if (state.route !== 'monitor' || !shell.isConnected) return clearInterval(timer);
      try {
        const data = await api('campaign', { action: 'get', id });
        state.campaign = data.campaign;
        state.metrics = data.metrics;
        renderMonitor(shell);
      } catch (_) {}
    }, 4000);
    state.stream = { close: () => clearInterval(timer) };
  }

  function unsubscribe() {
    if (state.stream) { try { state.stream.close(); } catch (_) {} state.stream = null; }
    clearInterval(state.countdownTimer);
    clearInterval(state.runTimer);
  }

  // ==========================================================================
  //  VIEW - CAMPAIGNS
  // ==========================================================================

  // Each mailbox keeps one accent colour everywhere it appears.
  const MBX_COLORS = ['#7aa7ff', '#c79bff', '#ffb27a', '#7ae0c3', '#ff8fb0'];
  function mailboxColor(id) {
    const i = state.connections.findIndex((c) => c.id === id);
    return MBX_COLORS[(i < 0 ? MBX_COLORS.length - 1 : i) % MBX_COLORS.length];
  }

  /** A small "sends from" tag: colour dot + address. Red when the mailbox is not connected. */
  function mailboxChip(mb) {
    if (!mb) return null;
    const bad = mb.connected === false;
    return el('span', { class: 'mbx-chip' + (bad ? ' mbx-chip--bad' : ''), title: bad ? (mb.problem || 'Mailbox not connected') : 'Sends only from ' + mb.email }, [
      el('span', { class: 'mbx-dot', style: { '--lane': bad ? 'var(--err)' : mailboxColor(mb.id) } }),
      el('span', { class: 'truncate', text: (bad ? 'not connected · ' : '') + (mb.email || 'unknown mailbox') })
    ]);
  }

  /**
   * Group campaigns by the mailbox they send from. Every connected mailbox gets a
   * group even when it has no campaigns yet, and a campaign whose mailbox is not
   * connected is kept apart in its own group - never folded into another mailbox.
   */
  function groupByMailbox(campaigns) {
    const groups = state.connections.map((c) => ({ key: 'id:' + c.id, id: c.id, email: c.email, conn: c, connected: true, campaigns: [] }));
    for (const camp of campaigns) {
      const mb = camp.mailbox || { id: 'main', email: camp.sender && camp.sender.email, connected: true };
      const key = mb.connected ? 'id:' + mb.id : 'missing:' + (mb.email || '?');
      let g = groups.find((x) => x.key === key);
      if (!g) {
        g = { key, id: mb.id, email: mb.email || 'Unknown mailbox', conn: null, connected: false, problem: mb.problem, campaigns: [] };
        groups.push(g);
      }
      g.campaigns.push(camp);
    }
    return groups;
  }

  function mailboxHealth(conn) {
    const h = conn && conn.health ? conn.health.state : 'unknown';
    return ({
      connected: ['pill--ok', 'Connected'],
      invalid_credentials: ['pill--err', 'Credentials rejected'],
      unavailable: ['pill--warn', 'Unavailable'],
      error: ['pill--err', 'Error']
    })[h] || ['pill--warn', 'Not verified'];
  }

  /** One card per mailbox: what it is sending right now and how much it has sent lately. */
  function mailboxCard(g, onFocus) {
    const count = (s) => g.campaigns.filter((c) => c.status === s).length;
    const running = g.campaigns.filter((c) => c.status === 'running');
    const hour = g.campaigns.reduce((n, c) => n + (c.sentLastHour || 0), 0);
    const day = g.campaigns.reduce((n, c) => n + (c.sentLast24h || 0), 0);
    const live = running[0];
    const held = g.campaigns.find((c) => c.status === 'scheduled');
    const [cls, label] = g.connected ? mailboxHealth(g.conn) : ['pill--err', 'Not connected'];
    const caps = live && live.pacing ? live.pacing : null;

    let now;
    if (!g.connected) {
      now = el('div', { class: 'lane__now' }, [
        el('div', { class: 'hint', style: { color: 'var(--err)' }, text: g.problem || 'This mailbox is not connected, so nothing can send from it.' })
      ]);
    } else if (live) {
      const settled = live.stats.sent + live.stats.failed + live.stats.skipped;
      const pct = live.stats.total ? (settled / live.stats.total) * 100 : 0;
      now = el('div', { class: 'lane__now' }, [
        el('div', { class: 'between' }, [
          el('span', { class: 'pill pill--ok pill--live' }, [el('span', { class: 'dot' }), el('span', { text: 'Sending now' })]),
          el('button', { class: 'btn btn--sm', text: 'Watch', onclick: () => openCampaign(live.id) })
        ]),
        el('div', { style: { marginTop: '10px', fontSize: '13.5px' }, class: 'truncate', text: live.name }),
        el('div', { class: 'progress progress--tall', style: { marginTop: '10px' } }, [el('div', { class: 'bar', style: { width: pct + '%' } })]),
        el('div', { class: 'between', style: { marginTop: '8px' } }, [
          el('span', { class: 'hint', text: fmtNum(live.stats.sent) + ' of ' + fmtNum(live.stats.total) + ' sent' }),
          el('span', { class: 'hint', text: caps ? 'cap ' + caps.hourlyCap + '/hr · ' + caps.dailyCap + '/day' : '' })
        ]),
        running.length > 1 ? el('p', { class: 'hint', style: { color: 'var(--err)', marginTop: '8px' }, text: running.length + ' campaigns are running on this mailbox - stop all but one.' }) : null
      ]);
    } else if (held) {
      now = el('div', { class: 'lane__now' }, [
        el('div', { class: 'between' }, [
          el('span', { class: 'pill pill--warn pill--live' }, [el('span', { class: 'dot' }), el('span', { text: 'Scheduled' })]),
          el('button', { class: 'btn btn--sm', text: 'Open', onclick: () => openCampaign(held.id) })
        ]),
        el('div', { style: { marginTop: '10px', fontSize: '13.5px' }, class: 'truncate', text: held.name }),
        el('div', { class: 'hint', style: { marginTop: '6px' }, text: 'Starts ' + fmtET(held.scheduledStartAt) + ' · ' + fmtNum(held.stats.total - held.stats.sent - held.stats.failed - held.stats.skipped) + ' to send. Nothing else can start on this mailbox before then.' })
      ]);
    } else {
      now = el('div', { class: 'lane__now' }, [
        el('div', { class: 'between' }, [
          el('span', { class: 'pill' }, [el('span', { class: 'dot' }), el('span', { text: 'Idle' })]),
          el('span', { class: 'hint', text: 'free to start a campaign' })
        ])
      ]);
    }

    return el('div', { class: 'lane' + (live ? ' lane--busy' : ''), style: { '--lane': g.connected ? mailboxColor(g.id) : 'var(--err)' } }, [
      el('div', { class: 'between', style: { alignItems: 'flex-start' } }, [
        el('div', { style: { minWidth: 0 } }, [
          el('span', { class: 'label', text: g.connected ? 'Mailbox' : 'Mailbox not connected' }),
          el('div', { class: 'lane__email', style: { marginTop: '6px' }, text: g.email })
        ]),
        el('span', { class: 'pill ' + cls }, [el('span', { class: 'dot' }), el('span', { text: label })])
      ]),
      el('div', { class: 'lane__nums' }, [
        el('div', { class: 'lane__num' }, [el('b', { text: fmtNum(g.campaigns.length) }), el('span', { text: 'campaigns' })]),
        el('div', { class: 'lane__num' }, [el('b', { text: fmtNum(count('paused') + count('stopped') + count('blocked')) }), el('span', { text: 'paused / stopped' })]),
        el('div', { class: 'lane__num' }, [el('b', { text: fmtNum(hour) }), el('span', { text: 'sent last hr' })]),
        el('div', { class: 'lane__num' }, [el('b', { text: fmtNum(day) }), el('span', { text: 'sent last 24h' })])
      ]),
      now,
      el('div', { class: 'row row--wrap', style: { marginTop: '14px', gap: '8px' } }, [
        el('button', { class: 'btn btn--sm', text: 'Show only this mailbox', onclick: () => onFocus(g.key) }),
        g.connected ? el('button', {
          class: 'btn btn--sm', text: 'New campaign from here', onclick: () => startCampaignOn(g.id)
        }) : el('button', { class: 'btn btn--sm', text: 'Go to Connection', onclick: () => go('connection') })
      ])
    ]);
  }

  async function viewCampaigns(root) {
    root.appendChild(el('div', { class: 'hero' }, [
      el('p', { class: 'eyebrow', text: 'History' }),
      el('h1', { class: 'h-lg', style: { margin: '10px 0' }, text: 'Campaigns' }),
      el('p', { class: 'lede', text: 'Every campaign belongs to exactly one mailbox. They are grouped by mailbox below, so one mailbox’s campaigns are never mixed with another’s.' })
    ]));

    const wrap = el('div');
    root.appendChild(wrap);
    wrap.appendChild(el('div', { class: 'skeleton', style: { height: '220px' } }));

    try {
      // A campaign can be saved yet missing from the list if two people save at the
      // same moment. Look for any, and put them back before showing the list.
      let recovered = [];
      try {
        const rec = await api('campaign', { action: 'recover', dryRun: false });
        if (rec.restored > 0) recovered = rec.found;
      } catch (_) { /* the list below still loads */ }

      const campaigns = (await api('campaign', { action: 'list' })).campaigns;
      state.campaigns = campaigns;
      wrap.innerHTML = '';

      if (recovered.length) {
        wrap.appendChild(el('div', { class: 'callout callout--warn', style: { marginBottom: '14px' } }, [
          el('div', { style: { fontSize: '13px' }, text: recovered.length + (recovered.length === 1 ? ' campaign was' : ' campaigns were') + ' saved but missing from this list, and ' + (recovered.length === 1 ? 'has' : 'have') + ' been restored.' }),
          el('div', { class: 'hint', style: { marginTop: '6px' }, text: recovered.map((c) => c.name + ' (' + c.status + (c.mailbox ? ', ' + c.mailbox : '') + ')').join('  ·  ') })
        ]));
      }

      if (!campaigns.length) {
        wrap.appendChild(emptyState('No campaigns yet', 'Your first campaign will appear here with a full per-recipient record.',
          el('button', { class: 'btn btn--primary', text: 'Build a campaign', onclick: () => go('run') })));
        return;
      }

      const groups = groupByMailbox(campaigns);
      const multi = state.connections.length > 1 || groups.length > 1;
      let filter = 'all';
      let focus = 'all';           // 'all' or a group key
      const search = el('input', { class: 'input', placeholder: 'Search by name or subject…', style: { maxWidth: '280px', height: '34px' } });
      const sections = el('div');
      const chipRow = el('div', { class: 'row row--wrap', style: { gap: '8px' } });
      const note = el('div');

      // ---- 1. how separation works (only meaningful with more than one mailbox) ----
      if (multi) {
        wrap.appendChild(el('div', { class: 'card card--pad-lg', style: { marginBottom: '14px' } }, [
          el('span', { class: 'label', text: 'How your mailboxes are kept separate' }),
          el('div', { class: 'rules', style: { marginTop: '16px' } }, [
            el('div', { class: 'rule' }, [el('span', { class: 'n', text: '1' }), el('div', {}, [
              el('div', { style: { fontSize: '13px' }, text: 'Locked when it is created' }),
              el('div', { class: 'hint', text: 'Each campaign is tied to one mailbox address and can only ever send from that address.' })
            ])]),
            el('div', { class: 'rule' }, [el('span', { class: 'n', text: '2' }), el('div', {}, [
              el('div', { style: { fontSize: '13px' }, text: 'One campaign per mailbox' }),
              el('div', { class: 'hint', text: 'A mailbox runs one campaign at a time, so campaigns never share a sending limit. Different mailboxes run side by side.' })
            ])]),
            el('div', { class: 'rule' }, [el('span', { class: 'n', text: '3' }), el('div', {}, [
              el('div', { style: { fontSize: '13px' }, text: 'Checked on every send' }),
              el('div', { class: 'hint', text: 'If a campaign’s mailbox is missing or has a different address, it sends nothing and tells you why.' })
            ])])
          ])
        ]));
      }

      // ---- 2. one card per mailbox ----
      const setFocus = (key) => { focus = key; paintChips(); paint(); window.scrollTo({ top: sections.offsetTop - 80, behavior: 'smooth' }); };
      wrap.appendChild(el('div', { class: 'lane-grid' }, groups.map((g) => mailboxCard(g, setFocus))));

      // ---- 3. filters ----
      const statusTabs = el('div', { class: 'tabs' }, ['all', 'running', 'completed', 'paused', 'stopped'].map((f) => el('button', {
        class: 'tab' + (f === filter ? ' is-active' : ''),
        text: f[0].toUpperCase() + f.slice(1),
        onclick: (e) => { filter = f; $$('.tab', statusTabs).forEach((t) => t.classList.remove('is-active')); e.target.classList.add('is-active'); paint(); }
      })));

      function paintChips() {
        chipRow.innerHTML = '';
        if (!multi) return;
        const chip = (key, label, color, n) => el('button', {
          class: 'filter-chip' + (focus === key ? ' is-active' : ''), style: { '--lane': color || 'var(--text-2)' },
          onclick: () => { focus = key; paintChips(); paint(); }
        }, [color ? el('span', { class: 'mbx-dot', style: { '--lane': color } }) : null, el('span', { text: label }), el('span', { class: 'count', text: String(n) })]);
        chipRow.appendChild(chip('all', 'All mailboxes', null, campaigns.length));
        for (const g of groups) chipRow.appendChild(chip(g.key, g.email, g.connected ? mailboxColor(g.id) : 'var(--err)', g.campaigns.length));
      }

      wrap.appendChild(el('div', { class: 'lane-section' }, [
        el('div', { class: 'between', style: { flexWrap: 'wrap', gap: '12px', marginBottom: '14px' } }, [
          el('h2', { class: 'h-md', text: multi ? 'Campaigns by mailbox' : 'All campaigns' }),
          search
        ]),
        multi ? el('div', { style: { marginBottom: '12px' } }, [chipRow]) : null,
        el('div', { style: { marginBottom: '4px' } }, [statusTabs]),
        note
      ]));
      wrap.appendChild(sections);

      // ---- 4. a section per mailbox ----
      function paint() {
        const q = search.value.trim().toLowerCase();
        const match = (c) => (filter === 'all' || c.status === filter) &&
          (!q || c.name.toLowerCase().includes(q) || String(c.subject || '').toLowerCase().includes(q));
        sections.innerHTML = '';
        note.innerHTML = '';
        let shown = 0;

        for (const g of groups) {
          if (focus !== 'all' && focus !== g.key) continue;
          const list = g.campaigns.filter(match);
          // A mailbox with nothing to show under the current filter is skipped, unless it has no campaigns at all.
          if (!list.length && (filter !== 'all' || q || g.campaigns.length)) continue;
          shown += list.length;

          const color = g.connected ? mailboxColor(g.id) : 'var(--err)';
          const running = g.campaigns.filter((c) => c.status === 'running').length;
          sections.appendChild(el('div', { class: 'lane-section', style: { '--lane': color } }, [
            el('div', { class: 'lane-section__head' }, [
              el('div', { class: 'row', style: { gap: '12px', minWidth: 0 } }, [
                el('span', { class: 'mbx-dot', style: { '--lane': color } }),
                el('div', { style: { minWidth: 0 } }, [
                  el('div', { class: 'h-md truncate', text: g.email }),
                  el('div', { class: 'hint', text: g.connected
                    ? 'These campaigns send only from this mailbox · ' + fmtNum(g.campaigns.length) + ' total' + (running ? ' · 1 sending now' : (g.campaigns.some((c) => c.status === 'scheduled') ? ' · 1 scheduled' : ' · none sending'))
                    : 'Their mailbox is not connected, so none of them can send.' })
                ])
              ]),
              g.connected ? el('span', { class: 'pill ' + mailboxHealth(g.conn)[0] }, [el('span', { class: 'dot' }), el('span', { text: mailboxHealth(g.conn)[1] })])
                : el('button', { class: 'btn btn--sm', text: 'Connect it again', onclick: () => go('connection') })
            ]),
            !g.connected && g.problem ? el('div', { class: 'callout callout--err', style: { marginBottom: '12px' } }, [el('div', { class: 'hint', style: { color: 'var(--err)' }, text: g.problem })]) : null,
            list.length ? campaignTable(list)
              : el('div', { class: 'table-wrap' }, [emptyState('No campaigns on this mailbox yet', g.connected ? 'It is free: start one from the Run campaigns page.' : 'Nothing to show.',
                g.connected ? el('button', { class: 'btn btn--primary', text: 'New campaign from here', onclick: () => startCampaignOn(g.id) }) : null)])
          ]));
        }
        if (!sections.children.length) sections.appendChild(emptyState('No matches', 'Try a different filter, mailbox or search term.'));
      }

      search.oninput = debounce(paint, 220);
      paintChips();
      paint();
    } catch (err) {
      wrap.innerHTML = '';
      wrap.appendChild(el('p', { class: 'hint hint--err', text: err.message }));
    }
  }

  // ==========================================================================
  //  VIEW - REPLIES
  // ==========================================================================

  // Claude drafts an answer to each reply; a person reads it, edits it and sends it.
  // Nothing here sends on its own.

  const REPLY_CATEGORIES = {
    interested: ['Interested', 'good'],
    question: ['Has a question', 'good'],
    not_now: ['Not now', 'warn'],
    retired: ['Retired', 'warn'],
    not_interested: ['Not interested', 'bad'],
    unsubscribe: ['Wants no more email', 'bad'],
    out_of_office: ['Out of office', ''],
    wrong_person: ['Wrong person', ''],
    other: ['Other', '']
  };

  function categoryTag(category) {
    if (!category) return null;
    const [text, tone] = REPLY_CATEGORIES[category] || [category, ''];
    return el('span', { class: 'cat' + (tone ? ' cat--' + tone : ''), text });
  }

  function setRepliesBadge(n) {
    const badge = $('#nav-replies');
    if (!badge) return;
    state.repliesOpen = n || 0;
    badge.textContent = String(n || 0);
    badge.hidden = !n;
  }

  /** Quietly fetch the count for the nav badge. */
  function refreshRepliesBadge() {
    api('replies', { action: 'list' }).then((d) => setRepliesBadge(d.counts.toAnswer)).catch(() => {});
  }

  const isOpenReply = (r) => r.status !== 'sent' && r.status !== 'dismissed';

  async function viewReplies(root) {
    root.appendChild(el('div', { class: 'hero' }, [
      el('p', { class: 'eyebrow', text: 'Inbox' }),
      el('h1', { class: 'h-lg', style: { margin: '10px 0' }, text: 'Replies' }),
      el('p', { class: 'lede', text: 'People who answered your campaigns. Claude reads each reply and drafts an answer. Nothing is sent until you check it and press Send.' })
    ]));

    const banners = el('div');
    const tabsBox = el('div', { style: { minWidth: '0', maxWidth: '100%' } });
    const status = el('span', { class: 'hint' });
    const checkBtn = el('button', { class: 'btn btn--primary btn--sm', text: 'Check for replies', onclick: () => checkNow() });
    const listBox = el('div', { class: 'reply-list' });
    const detail = el('div', { class: 'reply-detail' });

    root.appendChild(banners);
    root.appendChild(el('div', { class: 'between', style: { flexWrap: 'wrap', gap: '12px', margin: '4px 0 14px' } }, [
      tabsBox,
      el('div', { class: 'row', style: { gap: '10px' } }, [status, checkBtn])
    ]));
    root.appendChild(el('div', { class: 'reply-split' }, [listBox, detail]));
    listBox.appendChild(el('div', { class: 'skeleton', style: { height: '220px' } }));

    const view = { data: null, filter: state.replyFilter || 'open', selected: state.replySelected || null, busy: false };
    const alive = () => root.isConnected;

    function paintBanners() {
      banners.innerHTML = '';
      const d = view.data;
      if (!d) return;
      const waiting = d.replies.filter((r) => isOpenReply(r) && !r.category).length;
      if (!d.ai.configured && d.claudeCode && d.claudeCode.connected) {
        if (waiting) banners.appendChild(el('div', { class: 'callout', style: { marginBottom: '12px' } }, [
          el('div', { style: { fontSize: '13px' }, text: waiting + (waiting === 1 ? ' reply is' : ' replies are') + ' waiting for a draft. In Claude Code, type ' + CLAUDE_CODE_PROMPT + ', then press “Check for replies” here to see the drafts.' }),
          el('div', { class: 'row', style: { marginTop: '10px' } }, [
            el('button', { class: 'btn btn--sm', text: 'Copy ' + CLAUDE_CODE_PROMPT, onclick: () => copyText(CLAUDE_CODE_PROMPT, 'Copied') })
          ])
        ]));
      } else if (!d.ai.configured) {
        banners.appendChild(el('div', { class: 'callout callout--warn', style: { marginBottom: '12px' } }, [
          el('div', { style: { fontSize: '13px' }, text: 'Connect your Claude Code to have Claude draft the answers, at no extra cost. Until then, replies are collected here and you write the answers yourself.' }),
          el('div', { class: 'row', style: { marginTop: '10px' } }, [
            el('button', { class: 'btn btn--sm', text: 'Connect Claude Code in Settings', onclick: () => go('settings') })
          ])
        ]));
      }
      for (const m of d.mailboxes) {
        if (!m.problem) continue;
        banners.appendChild(el('div', { class: 'callout ' + (m.canRead ? 'callout--warn' : 'callout--err'), style: { marginBottom: '12px' } }, [
          el('div', { style: { fontSize: '13px' }, text: (m.canRead ? 'Could not check ' : 'Replies cannot be read from ') + m.email }),
          el('div', { class: 'hint', style: { marginTop: '4px' }, text: m.problem }),
          m.canRead ? null : el('div', { class: 'row', style: { marginTop: '10px' } }, [
            el('button', { class: 'btn btn--sm', text: 'Open Connection', onclick: () => go('connection') })
          ])
        ]));
      }
      if (!d.mailboxes.length) {
        banners.appendChild(el('div', { class: 'callout', style: { marginBottom: '12px' } }, [
          el('div', { style: { fontSize: '13px' }, text: 'Connect a mailbox first. Replies are read from the mailboxes your campaigns sent from.' })
        ]));
      }
    }

    function paintTabs() {
      tabsBox.innerHTML = '';
      const c = (view.data && view.data.counts) || { toAnswer: 0, sent: 0, dismissed: 0, all: 0 };
      const tabs = [['open', 'To answer', c.toAnswer], ['sent', 'Answered', c.sent], ['dismissed', 'Dismissed', c.dismissed], ['all', 'All', c.all]];
      tabsBox.appendChild(el('div', { class: 'tabs reply-tabs' }, tabs.map(([key, label, n]) => el('button', {
        class: 'tab' + (view.filter === key ? ' is-active' : ''),
        text: label + (n ? ' ' + fmtNum(n) : ''),
        onclick: () => { view.filter = state.replyFilter = key; paintTabs(); paintList(); }
      }))));
    }

    function visible() {
      const all = (view.data && view.data.replies) || [];
      if (view.filter === 'open') return all.filter(isOpenReply);
      if (view.filter === 'all') return all;
      return all.filter((r) => r.status === view.filter);
    }

    function paintList() {
      listBox.innerHTML = '';
      const list = visible();
      if (!list.length) {
        const none = view.filter === 'open'
          ? ['Nothing to answer', 'New replies to your campaigns show up here. Press "Check for replies" to look now.']
          : ['Nothing here', 'No replies in this list.'];
        listBox.appendChild(el('div', { class: 'card' }, [emptyState(none[0], none[1])]));
        return;
      }
      for (const r of list) {
        listBox.appendChild(el('button', {
          class: 'reply-item' + (r.id === view.selected ? ' is-active' : ''),
          onclick: () => select(r.id)
        }, [
          el('div', { class: 'between', style: { gap: '8px' } }, [
            el('span', { class: 'who truncate', text: r.fromName || r.from }),
            el('span', { class: 'hint', style: { flex: 'none' }, text: fmtDate(r.receivedAt) })
          ]),
          el('div', { class: 'row row--wrap', style: { gap: '6px', marginTop: '6px' } }, [
            categoryTag(r.category),
            r.status === 'sent' ? el('span', { class: 'cat cat--good', text: 'Answered' }) : null,
            r.status === 'dismissed' ? el('span', { class: 'cat', text: 'Dismissed' }) : null,
            r.status === 'drafted' && r.hasDraft ? el('span', { class: 'cat', text: 'Draft ready' }) : null,
            r.automatic ? el('span', { class: 'cat', text: 'Automatic' }) : null,
            el('span', { class: 'hint truncate', text: r.campaignName || '' })
          ]),
          el('div', { class: 'snip', text: r.summary || r.snippet || '(empty)' })
        ]));
      }
    }

    function paintAll() {
      paintBanners();
      paintTabs();
      paintList();
      setRepliesBadge(view.data ? view.data.counts.toAnswer : 0);
      if (!view.selected) {
        const first = visible()[0];
        if (first && window.innerWidth > 900) return select(first.id);
        detail.innerHTML = '';
        if (window.innerWidth > 900) detail.appendChild(el('div', { class: 'card card--pad-lg' }, [el('p', { class: 'hint', text: 'Choose a reply to read it and its draft answer.' })]));
      }
    }

    /** Swap one reply in the list after an action on it. */
    function updateBrief(b) {
      if (!view.data || !b) return;
      const i = view.data.replies.findIndex((r) => r.id === b.id);
      const before = i >= 0 ? view.data.replies[i] : null;
      if (i >= 0) view.data.replies[i] = b;
      const c = view.data.counts;
      const bucket = (r) => r.status === 'sent' ? 'sent' : r.status === 'dismissed' ? 'dismissed' : 'toAnswer';
      if (before && bucket(before) !== bucket(b)) { c[bucket(before)] -= 1; c[bucket(b)] += 1; }
      paintTabs();
      paintList();
      setRepliesBadge(c.toAnswer);
    }

    let seq = 0;
    async function select(id) {
      view.selected = state.replySelected = id;
      $$('.reply-item', listBox).forEach((n, i) => n.classList.toggle('is-active', visible()[i] && visible()[i].id === id));
      const mine = ++seq;
      detail.innerHTML = '';
      detail.appendChild(el('div', { class: 'skeleton', style: { height: '320px' } }));
      let data;
      try { data = await api('replies', { action: 'get', id }); }
      catch (err) {
        if (mine !== seq) return;
        detail.innerHTML = '';
        detail.appendChild(el('p', { class: 'hint hint--err', text: err.message }));
        return;
      }
      if (mine !== seq || !alive()) return;
      paintDetail(data.reply, data.original);
      if (window.innerWidth <= 900) detail.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    function paintDetail(reply, original) {
      detail.innerHTML = '';
      const ai = reply.ai;
      const open = isOpenReply(reply);

      // ---- who and what ----
      const head = el('div', { class: 'card card--pad-lg' }, [
        el('div', { class: 'between', style: { gap: '10px', alignItems: 'flex-start' } }, [
          el('div', { style: { minWidth: 0 } }, [
            el('div', { class: 'h-md', style: { wordBreak: 'break-word' }, text: reply.fromName ? reply.fromName + ' <' + reply.from + '>' : reply.from }),
            el('p', { class: 'hint', style: { marginTop: '4px' }, text: fmtET(reply.receivedAt) + '  ·  to ' + reply.mailbox + '  ·  campaign ' + (reply.campaignName || '?') })
          ]),
          categoryTag(ai && ai.category)
        ]),
        ai && ai.summary ? el('p', { class: 'hint', style: { marginTop: '10px', color: 'var(--text-2)' }, text: (ai.model === 'claude-code' ? 'Claude Code: ' : 'Claude: ') + ai.summary }) : null,
        el('div', { style: { fontSize: '13px', marginTop: '14px', color: 'var(--text-2)' }, text: reply.subject || '(no subject)' }),
        el('pre', { class: 'reply-quote', style: { marginTop: '10px' }, text: reply.text || '(empty)' })
      ]);
      if (reply.quoted) {
        const quoted = el('pre', { class: 'reply-quote reply-quote--faint', style: { marginTop: '10px' }, hidden: true, text: reply.quoted });
        const toggle = el('button', { class: 'btn btn--sm', style: { marginTop: '12px' }, text: 'Show earlier messages', onclick: () => {
          quoted.hidden = !quoted.hidden;
          toggle.textContent = quoted.hidden ? 'Show earlier messages' : 'Hide earlier messages';
        } });
        head.appendChild(toggle);
        head.appendChild(quoted);
      }
      detail.appendChild(head);

      // ---- what they were answering ----
      const sentBox = el('details', { class: 'card card--pad-lg', style: { marginTop: '10px' } }, [
        el('summary', { class: 'label', style: { cursor: 'pointer' }, text: 'What you sent them' }),
        el('div', { style: { fontSize: '13px', marginTop: '12px', color: 'var(--text-2)' }, text: (original && original.subject) || '' }),
        el('pre', { class: 'reply-quote reply-quote--faint', style: { marginTop: '8px' }, text: (original && original.text) || '' })
      ]);
      detail.appendChild(sentBox);

      // ---- already answered ----
      if (reply.status === 'sent') {
        detail.appendChild(el('div', { class: 'card card--pad-lg', style: { marginTop: '10px' } }, [
          el('span', { class: 'label', text: 'Your answer' }),
          el('p', { class: 'hint', style: { marginTop: '6px' }, text: 'Sent ' + fmtET(reply.sentAt) + (reply.sent && reply.sent.edited ? '  ·  you edited Claude’s draft' : '') }),
          el('div', { style: { fontSize: '13px', marginTop: '12px', color: 'var(--text-2)' }, text: (reply.sent && reply.sent.subject) || '' }),
          el('pre', { class: 'reply-quote', style: { marginTop: '8px' }, text: (reply.sent && reply.sent.body) || '' })
        ]));
        return;
      }

      // ---- the answer ----
      const card = el('div', { class: 'card card--pad-lg', style: { marginTop: '10px' } });
      detail.appendChild(card);
      card.appendChild(el('div', { class: 'between', style: { gap: '10px' } }, [
        el('span', { class: 'label', text: 'Your answer' }),
        reply.status === 'dismissed' ? el('span', { class: 'cat', text: 'Dismissed' }) : null
      ]));

      if (reply.aiError) {
        card.appendChild(el('div', { class: 'callout callout--err', style: { marginTop: '12px' } }, [el('div', { class: 'hint', style: { color: 'var(--err)' }, text: reply.aiError })]));
      }
      if (ai && !ai.shouldReply) {
        card.appendChild(el('div', { class: 'callout', style: { marginTop: '12px' } }, [
          el('div', { style: { fontSize: '13px' }, text: 'Claude suggests not answering this one.' }),
          ai.reason ? el('div', { class: 'hint', style: { marginTop: '4px' }, text: ai.reason }) : null
        ]));
      }
      if (ai && ai.suggestSuppress && !reply.suppressed) {
        card.appendChild(el('div', { class: 'callout callout--warn', style: { marginTop: '12px' } }, [
          el('div', { style: { fontSize: '13px' }, text: 'They asked not to be emailed again. Add them to the do-not-contact list so no future campaign reaches them.' })
        ]));
      }
      if (reply.suppressed) {
        card.appendChild(el('p', { class: 'hint', style: { marginTop: '12px' }, text: reply.from + ' is on the do-not-contact list.' }));
      }

      const draft = reply.draft || {};
      const subject = el('input', { class: 'input', value: draft.subject || ('Re: ' + String(reply.subject || '').replace(/^re:\s*/i, '')) });
      const bodyArea = el('textarea', { class: 'textarea', rows: '12', placeholder: ai ? 'Write your answer here, or ask Claude for a draft below.' : (view.data && view.data.ai.configured ? 'No draft yet. Press "Draft with Claude" below, or write your own.' : 'Write your answer here.') }, [draft.body || '']);
      let savedBody = bodyArea.value;
      let savedSubject = subject.value;
      const saveDraft = async () => {
        if (bodyArea.value === savedBody && subject.value === savedSubject) return;
        savedBody = bodyArea.value; savedSubject = subject.value;
        try { await api('replies', { action: 'save-draft', id: reply.id, subject: subject.value, body: bodyArea.value }); } catch (_) {}
      };
      subject.addEventListener('blur', saveDraft);
      bodyArea.addEventListener('blur', saveDraft);

      // When Claude advises against answering, keep the editor out of the way until asked for.
      const quiet = Boolean(ai && !ai.shouldReply && !String(draft.body || '').trim());
      const editor = el('div', { hidden: quiet });
      card.appendChild(editor);
      if (quiet) {
        const reveal = el('button', { class: 'btn btn--sm', style: { marginTop: '12px' }, text: 'Write an answer anyway', onclick: () => {
          editor.hidden = false;
          reveal.remove();
          if (send) send.hidden = false;
          bodyArea.focus();
        } });
        card.appendChild(reveal);
      }
      editor.appendChild(el('div', { class: 'field', style: { marginTop: '14px' } }, [el('label', { class: 'label', text: 'Subject' }), subject]));
      editor.appendChild(el('div', { class: 'field', style: { marginTop: '12px' } }, [
        el('label', { class: 'label', text: 'Message' }),
        bodyArea,
        el('p', { class: 'hint', text: 'Sent as plain text from ' + reply.mailbox + ' to ' + reply.from + ', in the same thread as their reply.' })
      ]));

      // ---- ask Claude ----
      const instruction = el('input', { class: 'input', placeholder: 'Optional: tell Claude what to change, e.g. "shorter", "offer Tuesday at 10"' });
      const redo = el('button', { class: 'btn btn--sm', text: ai ? 'Redo draft' : 'Draft with Claude', onclick: async () => {
        await saveDraft();
        redo.disabled = true;
        redo.textContent = 'Claude is writing…';
        try {
          const res = await api('replies', { action: 'draft', id: reply.id, instruction: instruction.value.trim() || undefined });
          updateBrief(res.brief);
          if (alive() && view.selected === reply.id) paintDetail(res.reply, original);
        } catch (err) {
          toast(err.message, 'err');
          redo.disabled = false;
          redo.textContent = ai ? 'Redo draft' : 'Draft with Claude';
        }
      } });
      const configured = view.data && view.data.ai.configured;
      editor.appendChild(el('div', { class: 'row', style: { gap: '8px', marginTop: '10px' } }, configured
        ? [instruction, redo]
        : [el('p', { class: 'hint', text: view.data && view.data.claudeCode && view.data.claudeCode.connected
          ? (ai ? 'To change the draft, edit it here, or ask Claude Code: “redo the Kech draft for ' + reply.from + ', …”.' : 'To get a draft, type ' + CLAUDE_CODE_PROMPT + ' in Claude Code, then press “Check for replies”.')
          : 'Connect Claude Code in Settings to have Claude draft answers.' })]));
      instruction.style.flex = '1';
      instruction.addEventListener('keydown', (e) => { if (e.key === 'Enter') redo.click(); });

      // ---- decide ----
      const send = el('button', { class: 'btn btn--primary', text: 'Send answer', hidden: quiet, onclick: async () => {
        const text = bodyArea.value.trim();
        if (!text) { toast('Write an answer first.', 'err'); bodyArea.focus(); return; }
        const ok = await confirmDialog('Send this answer?', 'It goes now from ' + reply.mailbox + ' to ' + (reply.fromName ? reply.fromName + ' <' + reply.from + '>' : reply.from) + '. It cannot be taken back.', 'Send');
        if (!ok) return;
        send.disabled = true;
        send.textContent = 'Sending…';
        try {
          const res = await api('replies', { action: 'send', id: reply.id, subject: subject.value, body: text });
          toast('Answer sent to ' + reply.from, 'ok');
          if (res.warning) toast(res.warning, 'err');
          updateBrief(res.brief);
          if (alive() && view.selected === reply.id) paintDetail(res.reply, original);
        } catch (err) {
          toast(err.message, 'err');
          send.disabled = false;
          send.textContent = 'Send answer';
        }
      } });

      const act = (action, label, done) => el('button', { class: 'btn', text: label, onclick: async (e) => {
        e.target.disabled = true;
        await saveDraft();
        try {
          const res = await api('replies', { action, id: reply.id });
          toast(done, 'ok');
          updateBrief(res.brief);
          if (alive() && view.selected === reply.id) paintDetail(res.reply, original);
        } catch (err) { toast(err.message, 'err'); e.target.disabled = false; }
      } });

      card.appendChild(el('hr', { class: 'divider' }));
      card.appendChild(el('div', { class: 'row row--wrap', style: { gap: '8px' } }, [
        reply.status === 'dismissed' ? act('restore', 'Move back to To answer', 'Moved back') : send,
        open ? act('dismiss', 'Dismiss', 'Dismissed — no answer will be sent') : null,
        reply.suppressed ? null : el('button', { class: 'btn ' + (ai && ai.suggestSuppress ? 'btn--primary' : 'btn--danger'), text: 'Add to do-not-contact', onclick: async (e) => {
          const ok = await confirmDialog('Stop emailing ' + reply.from + '?', 'They are added to the do-not-contact list and skipped by every future campaign. This reply is dismissed.', 'Add to list');
          if (!ok) return;
          e.target.disabled = true;
          try {
            const res = await api('replies', { action: 'suppress', id: reply.id });
            toast(reply.from + ' will not be emailed again', 'ok');
            updateBrief(res.brief);
            if (alive() && view.selected === reply.id) paintDetail(res.reply, original);
          } catch (err) { toast(err.message, 'err'); e.target.disabled = false; }
        } })
      ]));
    }

    /** Look in the mailboxes, then have Claude draft the new ones, one at a time. */
    async function checkNow() {
      if (view.busy) return;
      view.busy = true;
      checkBtn.disabled = true;
      checkBtn.textContent = 'Checking mailboxes…';
      status.textContent = '';
      try {
        const res = await api('replies', { action: 'sync' });
        state.repliesCheckedAt = Date.now();
        view.data = res;
        if (!alive()) return;
        paintAll();
        if (res.sync && res.sync.busy) status.textContent = 'Already being checked; try again in a moment.';
        else status.textContent = res.sync && res.sync.added ? fmtNum(res.sync.added) + ' new ' + (res.sync.added === 1 ? 'reply' : 'replies') : 'No new replies';

        const pending = res.ai.configured ? res.replies.filter((r) => r.status === 'new' && !r.automatic) : [];
        for (let i = 0; i < pending.length; i++) {
          if (!alive()) return;
          checkBtn.textContent = 'Drafting ' + (i + 1) + ' of ' + pending.length + '…';
          try {
            const d = await api('replies', { action: 'draft', id: pending[i].id });
            updateBrief(d.brief);
            if (view.selected === pending[i].id) paintDetail(d.reply, (await api('replies', { action: 'get', id: d.reply.id })).original);
          } catch (err) {
            toast(err.message, 'err');
            if (err.payload && err.payload.kind === 'config') break;
          }
        }
        if (pending.length) status.textContent = 'Drafted ' + pending.length + ' ' + (pending.length === 1 ? 'answer' : 'answers') + ' — check them before sending';
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        view.busy = false;
        if (alive()) { checkBtn.disabled = false; checkBtn.textContent = 'Check for replies'; }
      }
    }

    try {
      view.data = await api('replies', { action: 'list' });
    } catch (err) {
      listBox.innerHTML = '';
      listBox.appendChild(el('p', { class: 'hint hint--err', text: err.message }));
      return;
    }
    if (!alive()) return;
    if (view.selected && !view.data.replies.some((r) => r.id === view.selected)) view.selected = null;
    paintAll();
    if (view.selected) select(view.selected);
    // Look for new replies when the page opens, unless that was done a moment ago.
    if (view.data.mailboxes.length && (!state.repliesCheckedAt || Date.now() - state.repliesCheckedAt > 5 * 60000)) checkNow();
  }

  // ==========================================================================
  //  VIEW - SETTINGS
  // ==========================================================================

  async function viewSettings(root) {
    root.appendChild(el('div', { class: 'hero' }, [
      el('p', { class: 'eyebrow', text: 'Configuration' }),
      el('h1', { class: 'h-lg', style: { margin: '10px 0' }, text: 'Settings' }),
      el('p', { class: 'lede', text: 'Defaults applied to every new campaign. Existing campaigns keep the policy they started with.' })
    ]));

    const wrap = el('div');
    root.appendChild(wrap);

    let data;
    try { data = await api('settings', { action: 'get' }); }
    catch (err) { wrap.appendChild(el('p', { class: 'hint hint--err', text: err.message })); return; }

    state.settings = data.settings;
    const s = JSON.parse(JSON.stringify(data.settings));

    const num = (label, value, onInput, hint) => el('div', { class: 'field' }, [
      el('label', { class: 'label', text: label }),
      el('input', { class: 'input num', type: 'number', min: '1', value: String(value), oninput: (e) => onInput(Number(e.target.value)) }),
      hint ? el('p', { class: 'hint', text: hint }) : null
    ]);

    wrap.appendChild(el('div', { class: 'grid grid--2' }, [
      el('div', { class: 'card card--pad-lg' }, [
        el('span', { class: 'label', text: 'Pacing defaults' }),
        el('div', { class: 'grid grid--2', style: { marginTop: '16px' } }, [
          num('Minimum gap (seconds)', s.pacing.minDelayMs / 1000, (v) => { s.pacing.minDelayMs = v * 1000; }),
          num('Maximum gap (seconds)', s.pacing.maxDelayMs / 1000, (v) => { s.pacing.maxDelayMs = v * 1000; })
        ]),
        el('div', { class: 'grid grid--2', style: { marginTop: '14px' } }, [
          num('Hourly cap', s.pacing.hourlyCap, (v) => { s.pacing.hourlyCap = v; }),
          num('Daily cap', s.pacing.dailyCap, (v) => { s.pacing.dailyCap = v; })
        ]),
        el('label', { class: 'switch', style: { marginTop: '16px' } }, [
          el('input', { type: 'checkbox', checked: s.pacing.randomize, onchange: (e) => { s.pacing.randomize = e.target.checked; } }),
          el('span', { class: 'track' }),
          el('span', { style: { fontSize: '13px' }, text: 'Randomise gaps by default' })
        ])
      ]),

      el('div', { class: 'card card--pad-lg' }, [
        el('span', { class: 'label', text: 'Retry policy' }),
        el('div', { class: 'grid grid--2', style: { marginTop: '16px' } }, [
          num('Max attempts', s.retry.maxAttempts, (v) => { s.retry.maxAttempts = v; }, 'Per recipient, including the first try'),
          num('Base backoff (seconds)', s.retry.baseBackoffMs / 1000, (v) => { s.retry.baseBackoffMs = v * 1000; }, 'Doubles with each attempt')
        ]),
        el('hr', { class: 'divider' }),
        el('span', { class: 'label', text: 'Data' }),
        el('div', { style: { marginTop: '14px' } }, [
          num('Retention (days)', s.retentionDays, (v) => { s.retentionDays = v; }, 'How long campaign records are kept')
        ])
      ])
    ]));

    wrap.appendChild(el('div', { class: 'card card--pad-lg', style: { marginTop: '14px' } }, [
      el('span', { class: 'label', text: 'Default template' }),
      el('div', { class: 'field', style: { marginTop: '14px' } }, [
        el('label', { class: 'label', text: 'Subject' }),
        el('input', { class: 'input', value: s.defaultSubject || '', oninput: (e) => { s.defaultSubject = e.target.value; } })
      ]),
      el('div', { class: 'field', style: { marginTop: '12px' } }, [
        el('label', { class: 'label', text: 'Body' }),
        el('textarea', { class: 'textarea textarea--code', rows: '7', oninput: (e) => { s.defaultBody = e.target.value; } }, [s.defaultBody || ''])
      ])
    ]));

    wrap.appendChild(el('div', { class: 'card card--pad-lg', style: { marginTop: '14px' } }, [
      el('div', { class: 'between' }, [
        el('div', {}, [
          el('span', { class: 'label', text: 'Suppression list' }),
          el('p', { class: 'hint', style: { marginTop: '6px' }, text: fmtNum(data.suppression) + ' addresses are excluded from every campaign.' })
        ]),
        el('button', { class: 'btn btn--sm', text: 'Add addresses', onclick: showSuppressionDialog })
      ])
    ]));

    wrap.appendChild(aiCard(s, data.claudeCode));

    // Only the owner sees this. Everyone else works in their own workspace.
    if (state.user && state.user.admin) wrap.appendChild(peopleCard());

    wrap.appendChild(el('div', { class: 'row', style: { marginTop: '18px' } }, [
      el('button', {
        class: 'btn btn--primary', text: 'Save settings', onclick: async (e) => {
          e.target.disabled = true;
          try {
            const saved = await api('settings', Object.assign({ action: 'save' }, s));
            state.settings = saved.settings;
            toast('Settings saved', 'ok');
            // A new key is never shown again: redraw so the card shows it as saved.
            if (s.ai && s.ai.key) { e.target.disabled = false; return render(); }
          } catch (err) { toast(err.message, 'err'); }
          e.target.disabled = false;
        }
      })
    ]));
  }

  /** Settings card: the Anthropic key and what Claude should know when it drafts answers. */
  /** The prompt to give Claude Code. Kept in one place for the copy buttons. */
  const CLAUDE_CODE_PROMPT = '/mcp__kech__draft_replies';

  async function copyText(value, label) {
    try { await navigator.clipboard.writeText(value); toast((label || 'Copied') + ' — paste it where it goes', 'ok'); }
    catch (_) { toast('Could not copy. Select the text and copy it by hand.', 'err'); }
  }

  /** Show the connect command once, with what to do next. */
  function showClaudeCodeCommand(res) {
    const box = el('textarea', { class: 'textarea textarea--code', rows: '4', readonly: true, style: { minHeight: '0' } }, [res.command]);
    const close = modal('Connect Claude Code', el('div', {}, [
      el('p', { class: 'lede', text: 'Copy this command and run it once in the Terminal of the computer where you use Claude Code. It is shown only now; if you lose it, create a new one.' }),
      el('div', { class: 'field', style: { marginTop: '14px' } }, [box]),
      el('div', { class: 'rules', style: { marginTop: '16px' } }, [
        el('div', { class: 'rule' }, [el('span', { class: 'n', text: '1' }), el('div', {}, [
          el('div', { style: { fontSize: '13px' }, text: 'Run the command in Terminal' }),
          el('div', { class: 'hint', text: 'It adds “kech” to your Claude Code, for every folder.' })
        ])]),
        el('div', { class: 'rule' }, [el('span', { class: 'n', text: '2' }), el('div', {}, [
          el('div', { style: { fontSize: '13px' }, text: 'Open Claude Code and type ' + CLAUDE_CODE_PROMPT }),
          el('div', { class: 'hint', text: 'Or just ask: “draft answers to my Kech replies”. Claude checks your mailboxes and saves a draft for each reply. It cannot send anything.' })
        ])]),
        el('div', { class: 'rule' }, [el('span', { class: 'n', text: '3' }), el('div', {}, [
          el('div', { style: { fontSize: '13px' }, text: 'Review and send on the Replies page' }),
          el('div', { class: 'hint', text: 'Every answer waits for you to read it and press Send.' })
        ])])
      ])
    ]), [
      el('button', { class: 'btn', text: 'Close', onclick: () => { close(); render(); } }),
      el('button', { class: 'btn btn--primary', text: 'Copy command', onclick: () => { box.select(); copyText(res.command, 'Command copied'); } })
    ]);
    box.addEventListener('focus', () => box.select());
  }

  function claudeCodeBlock(link) {
    const connected = link && link.connected;
    const connect = async (e) => {
      if (connected) {
        const ok = await confirmDialog('Create a new command?', 'The command you ran before stops working. Run the new one on each computer where you use Claude Code with Kech.', 'Create new command');
        if (!ok) return;
      }
      e.target.disabled = true;
      try { showClaudeCodeCommand(await api('settings', { action: 'claude-code-connect' })); }
      catch (err) { toast(err.message, 'err'); }
      e.target.disabled = false;
    };
    return el('div', { class: 'callout', style: { marginTop: '16px' } }, [
      el('div', { class: 'between', style: { gap: '12px', flexWrap: 'wrap' } }, [
        el('div', { style: { minWidth: 0 } }, [
          el('div', { style: { fontSize: '13.5px' }, text: 'Claude Code — included in your Claude plan' }),
          el('div', { class: 'hint', style: { marginTop: '4px', maxWidth: '62ch' }, text: connected
            ? 'Connected' + (link.lastUsedAt ? ', last used ' + fmtDateTime(link.lastUsedAt) : ', not used yet') + '. In Claude Code, type ' + CLAUDE_CODE_PROMPT + ' to draft answers.'
            : 'No extra cost. Your own Claude Code writes the drafts when you ask it to, then you review and send them here.' })
        ]),
        el('div', { class: 'row', style: { gap: '8px', flex: 'none' } }, [
          el('button', { class: 'btn btn--sm' + (connected ? '' : ' btn--primary'), text: connected ? 'New command' : 'Connect Claude Code', onclick: connect }),
          connected ? el('button', { class: 'btn btn--sm', text: 'Disconnect', onclick: async (e) => {
            const ok = await confirmDialog('Disconnect Claude Code?', 'Claude Code can no longer read your replies or save drafts until you connect it again.', 'Disconnect');
            if (!ok) return;
            e.target.disabled = true;
            try { await api('settings', { action: 'claude-code-disconnect' }); toast('Claude Code disconnected', 'ok'); render(); }
            catch (err) { toast(err.message, 'err'); e.target.disabled = false; }
          } }) : null
        ])
      ])
    ]);
  }

  function aiCard(s, claudeCode) {
    s.ai = s.ai || {};
    const a = s.ai;
    const area = (label, key, rows, placeholder, hint) => el('div', { class: 'field', style: { marginTop: '14px' } }, [
      el('label', { class: 'label', text: label }),
      el('textarea', { class: 'textarea', rows: String(rows), placeholder, oninput: (e) => { a[key] = e.target.value; } }, [a[key] || '']),
      hint ? el('p', { class: 'hint', text: hint }) : null
    ]);

    let keyLine;
    if (a.keySource === 'environment') keyLine = 'Using the key set on the server (ANTHROPIC_API_KEY). A key saved here is ignored while that one is set.';
    else if (a.keySaved) keyLine = 'A key is saved (' + (a.keyHint || 'hidden') + '). It is stored encrypted and never shown again. Paste a new one to replace it.';
    else keyLine = 'Not needed with Claude Code. With a key, drafts are written automatically when replies arrive, billed by Anthropic per reply.';

    const keyInput = el('input', { class: 'input', type: 'password', autocomplete: 'off', placeholder: a.keySaved ? 'Paste a new key to replace it' : 'sk-ant-…', oninput: (e) => { a.key = e.target.value.trim(); } });

    return el('div', { class: 'card card--pad-lg', style: { marginTop: '14px' } }, [
      el('span', { class: 'label', text: 'AI replies' }),
      el('p', { class: 'hint', style: { marginTop: '6px', maxWidth: '70ch' }, text: 'Claude drafts answers to people who reply to your campaigns. You read and edit every answer before it is sent; nothing goes out on its own.' }),
      claudeCodeBlock(claudeCode),
      el('div', { class: 'field', style: { marginTop: '16px' } }, [
        el('label', { class: 'label', text: 'Optional: Anthropic API key (paid per use)' }),
        el('div', { class: 'row', style: { gap: '8px' } }, [
          keyInput,
          a.keySaved ? el('button', { class: 'btn btn--sm', text: 'Remove key', onclick: async (e) => {
            const ok = await confirmDialog('Remove the saved key?', 'Claude stops drafting answers until a key is added again.', 'Remove');
            if (!ok) return;
            e.target.disabled = true;
            try {
              const saved = await api('settings', { action: 'save', ai: { clearKey: true } });
              state.settings = saved.settings;
              toast('Key removed', 'ok');
              render();
            } catch (err) { toast(err.message, 'err'); e.target.disabled = false; }
          } }) : null
        ]),
        el('p', { class: 'hint', text: keyLine })
      ]),
      area('About you and your offer', 'profile', 5, 'Who you are, what you offer, who it is for, prices or terms you are happy to share, your phone number or booking link…',
        'Claude only uses facts written here or in the email you sent. It does not make up prices, dates or promises.'),
      area('How to answer', 'instructions', 3, 'e.g. Keep it short and friendly. Always offer a quick call. Never mention pricing by email.'),
      el('div', { class: 'grid grid--2', style: { marginTop: '2px' } }, [
        el('div', { class: 'field', style: { marginTop: '14px' } }, [
          el('label', { class: 'label', text: 'Sign-off' }),
          el('input', { class: 'input', value: a.signoff != null ? a.signoff : 'Best,', placeholder: 'Best,', oninput: (e) => { a.signoff = e.target.value; } })
        ]),
        el('div')
      ]),
      area('Signature', 'signature', 4, 'Your name\nCompany\nPhone', 'Added under every answer, after the sign-off. A mailbox with its own signature below uses that one instead.'),
      ...state.connections.map((conn) => {
        const email = String(conn.email).toLowerCase();
        return el('div', { class: 'field', style: { marginTop: '14px' } }, [
          el('label', { class: 'label', text: 'Signature for ' + conn.email }),
          el('textarea', { class: 'textarea', rows: '4', placeholder: 'Empty: uses the signature above', oninput: (e) => {
            a.signatures = a.signatures || {};
            a.signatures[email] = e.target.value;
          } }, [(a.signatures || {})[email] || ''])
        ]);
      })
    ]);
  }

  // ---- People: let several people run campaigns at the same time -------------

  /** Show a one-time code. It is never shown again, so make it easy to copy. */
  function showCodeDialog(title, name, code) {
    const box = el('input', { class: 'input num', value: code, readonly: true, style: { fontSize: '20px', letterSpacing: '1px', textAlign: 'center' } });
    const close = modal(title, el('div', {}, [
      el('p', { class: 'lede', text: 'Give this code to ' + name + '. It is shown only once and cannot be looked up later - if it is lost, issue a new one.' }),
      el('div', { class: 'field', style: { marginTop: '16px' } }, [box]),
      el('p', { class: 'hint', style: { marginTop: '12px' }, text: name + ' signs in with it on the same sign-in page, then connects their own mailbox. They only ever see their own campaigns.' })
    ]), [
      el('button', {
        class: 'btn', text: 'Copy code', onclick: async (e) => {
          try { await navigator.clipboard.writeText(code); e.target.textContent = 'Copied'; }
          catch (_) { box.select(); }
        }
      }),
      el('button', { class: 'btn btn--primary', text: 'Done', onclick: () => close() })
    ]);
    setTimeout(() => box.select(), 40);
  }

  function peopleCard() {
    const list = el('div', { style: { marginTop: '14px' } });
    const card = el('div', { class: 'card card--pad-lg', style: { marginTop: '14px' } }, [
      el('div', { class: 'between' }, [
        el('div', {}, [
          el('span', { class: 'label', text: 'People' }),
          el('p', { class: 'hint', style: { marginTop: '6px' }, text: 'Each person signs in with their own code and gets their own mailbox, campaigns, suppression list and settings, so several people can send at the same time without touching each other.' })
        ]),
        el('button', { class: 'btn btn--sm', text: 'Add person', onclick: addPerson })
      ]),
      list
    ]);

    async function refresh() {
      list.innerHTML = '';
      let res;
      try { res = await api('settings', { action: 'users-list' }); }
      catch (err) { list.appendChild(el('p', { class: 'hint hint--err', text: err.message })); return; }

      list.appendChild(el('div', { class: 'between', style: { padding: '10px 0', borderTop: '1px solid var(--line, rgba(255,255,255,.08))' } }, [
        el('div', {}, [el('strong', { text: (state.user && state.user.name) || 'Owner' }), el('span', { class: 'hint', text: '  ·  owner (you)' })])
      ]));
      if (!res.users.length) {
        list.appendChild(el('p', { class: 'hint', style: { marginTop: '8px' }, text: 'No one else has been added yet.' }));
      }
      for (const u of res.users) {
        list.appendChild(el('div', { class: 'between', style: { padding: '10px 0', borderTop: '1px solid var(--line, rgba(255,255,255,.08))' } }, [
          el('div', {}, [el('strong', { text: u.name }), el('span', { class: 'hint', text: '  ·  added ' + new Date(u.createdAt).toLocaleDateString() })]),
          el('div', { class: 'row' }, [
            el('button', { class: 'btn btn--sm', text: 'New code', onclick: () => newCode(u) }),
            el('button', { class: 'btn btn--sm btn--danger', text: 'Remove', onclick: () => removePerson(u) })
          ])
        ]));
      }
    }

    function addPerson() {
      const input = el('input', { class: 'input', placeholder: 'e.g. Alex Rivera', autocomplete: 'off' });
      const submit = el('button', {
        class: 'btn btn--primary', text: 'Add and show code', onclick: async (e) => {
          const name = input.value.trim();
          if (!name) return input.focus();
          e.target.disabled = true;
          try {
            const res = await api('settings', { action: 'users-add', name });
            close();
            showCodeDialog('Sign-in code for ' + res.user.name, res.user.name, res.code);
            refresh();
          } catch (err) { toast(err.message, 'err'); e.target.disabled = false; }
        }
      });
      const close = modal('Add a person', el('div', {}, [
        el('p', { class: 'hint', style: { marginBottom: '12px' }, text: 'They get their own sign-in code and a separate workspace. They connect their own mailbox, so nothing is shared with you or anyone else.' }),
        input
      ]), [
        el('button', { class: 'btn', text: 'Cancel', onclick: () => close() }),
        submit
      ]);
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit.click(); } });
      setTimeout(() => input.focus(), 40);
    }

    async function newCode(u) {
      if (!(await confirmDialog('Issue a new code for ' + u.name + '?', 'Their current code stops working immediately. They stay signed in until their session ends.', 'Issue new code'))) return;
      try {
        const res = await api('settings', { action: 'users-reset', id: u.id });
        showCodeDialog('New code for ' + u.name, u.name, res.code);
      } catch (err) { toast(err.message, 'err'); }
    }

    async function removePerson(u) {
      if (!(await confirmDialog('Remove ' + u.name + '?', 'They are signed out at once and their code stops working. Any campaign of theirs that is still running is stopped. Their data is kept.', 'Remove'))) return;
      try {
        const res = await api('settings', { action: 'users-remove', id: u.id });
        toast(u.name + ' removed' + (res.stoppedCampaigns ? ' · ' + res.stoppedCampaigns + ' running campaign stopped' : ''), 'ok');
        refresh();
      } catch (err) { toast(err.message, 'err'); }
    }

    refresh();
    return card;
  }

  function showSuppressionDialog() {
    const area = el('textarea', { class: 'textarea textarea--code', rows: '8', placeholder: 'one@example.com\ntwo@example.com' });
    const close = modal('Add to suppression list', el('div', {}, [
      el('p', { class: 'hint', style: { marginBottom: '12px' }, text: 'These addresses will be skipped by every future campaign. One per line.' }),
      area
    ]), [
      el('button', { class: 'btn', text: 'Cancel', onclick: () => close() }),
      el('button', {
        class: 'btn btn--primary', text: 'Add', onclick: async () => {
          const emails = area.value.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
          if (!emails.length) return close();
          try {
            const res = await api('settings', { action: 'suppression-add', emails });
            toast(res.suppressed + ' addresses suppressed', 'ok');
            close();
            render();
          } catch (err) { toast(err.message, 'err'); }
        }
      })
    ]);
  }

  // ==========================================================================
  //  ROUTER + CHROME
  // ==========================================================================

  const ROUTES = {
    dashboard: { title: 'Dashboard', render: viewDashboard },
    run: { title: 'Run campaigns', render: viewRun },
    monitor: { title: 'Monitor', render: viewMonitor },
    campaigns: { title: 'Campaigns', render: viewCampaigns },
    replies: { title: 'Replies', render: viewReplies },
    connection: { title: 'Connection', render: viewConnection },
    settings: { title: 'Settings', render: viewSettings }
  };

  function go(route) {
    if (route === 'compose') route = 'run';   // the page's old address
    if (!ROUTES[route]) route = 'dashboard';
    state.route = route;
    if (location.hash !== '#' + route) history.replaceState(null, '', '#' + route);
    render();
  }

  function render() {
    unsubscribe();
    const root = $('#view');
    root.innerHTML = '';
    $$('.nav-item[data-route]').forEach((n) => n.classList.toggle('is-active', n.dataset.route === state.route));
    $('#topbar-title').textContent = ROUTES[state.route].title;
    $('#nav').classList.remove('is-open');
    $('.nav-scrim') && $('.nav-scrim').remove();
    updateChrome();
    window.scrollTo(0, 0);

    Promise.resolve(ROUTES[state.route].render(root)).catch((err) => {
      if (err && err.message === 'Session expired') return;
      root.appendChild(el('p', { class: 'hint hint--err', text: err.message }));
      console.error(err);
    });
  }

  // ---- mailbox menu in the top bar --------------------------------------------

  function closeMailboxMenu() {
    $('#mbx-menu').hidden = true;
    $('#conn-pill').setAttribute('aria-expanded', 'false');
  }

  /** Every connected email; picking one opens its dashboard. */
  function openMailboxMenu() {
    const menu = $('#mbx-menu');
    const current = currentConnection();
    const pick = (action) => () => { closeMailboxMenu(); action(); };
    menu.innerHTML = '';
    menu.appendChild(el('p', { class: 'label', text: 'Connected emails' }));
    for (const conn of state.connections) {
      const busy = campaignOn(conn.id, 'running') || campaignOn(conn.id, 'scheduled');
      const [cls, label] = mailboxHealth(conn);
      const healthy = cls === 'pill--ok';
      const isCurrent = Boolean(current) && conn.id === current.id;
      menu.appendChild(el('button', {
        class: 'mbx-option' + (isCurrent ? ' is-current' : ''), type: 'button',
        'aria-current': isCurrent ? 'true' : null,
        onclick: pick(() => openMailbox(conn.id))
      }, [
        el('span', { class: 'mbx-dot', style: { '--lane': mailboxColor(conn.id) } }),
        el('span', { class: 'who' }, [
          el('span', { class: 'truncate', title: conn.email, text: conn.email }),
          el('span', { class: 'hint truncate', text: busy
            ? (busy.status === 'running' ? 'Sending “' : 'Scheduled “') + busy.name + '”'
            : healthy ? 'Free to run a campaign' : 'Needs attention' })
        ]),
        el('span', { class: 'pill ' + cls }, [el('span', { class: 'dot' }), el('span', { text: label })])
      ]));
    }
    menu.appendChild(el('div', { class: 'mbx-menu__foot' }, [
      state.connections.length < state.maxMailboxes
        ? el('button', { class: 'btn btn--sm', type: 'button', text: '+ Connect another', onclick: pick(() => connectMailbox()) }) : null,
      el('button', { class: 'btn btn--sm btn--ghost', type: 'button', text: 'Manage connections', onclick: pick(() => go('connection')) })
    ]));
    menu.hidden = false;
    $('#conn-pill').setAttribute('aria-expanded', 'true');
  }

  function updateChrome() {
    const pill = $('#conn-pill');
    const info = connectionPill(currentConnection());
    pill.hidden = false;
    pill.className = 'pill ' + info.cls;
    $('.txt', pill).textContent = info.text;
    $('#btn-recheck').hidden = !state.connection;

    const live = state.campaigns.some((c) => c.status === 'running') || (state.campaign && state.campaign.status === 'running');
    $('#nav-live').hidden = !live;

    const meta = $('#footer-meta');
    if (meta) {
      const bits = ['Kech v1.0.0'];
      if (state.user && state.user.name) bits.push('signed in as ' + state.user.name);
      if (state.sessionExpiresAt) bits.push('session until ' + fmtTime(state.sessionExpiresAt));
      meta.textContent = bits.join('  ·  ');
    }
  }

  // ---- heartbeat: revive a worker chain that died while nobody was watching --
  let heartbeat = null;
  function startHeartbeat() {
    clearInterval(heartbeat);
    // Every 5 minutes (each sweep reads the store, which is metered), and also from a background tab: a Kech page left open is the
    // watchdog that restarts a stalled campaign, so it must not go quiet when unfocused.
    heartbeat = setInterval(() => {
      fetch('/api/tick?sweep=1', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{"sweep":true}' }).catch(() => {});
    }, 300000);
  }

  // ==========================================================================
  //  BOOT
  // ==========================================================================

  function showGate(message) {
    unsubscribe();
    clearInterval(heartbeat);
    $('#app').hidden = true;
    $('#gate').hidden = false;
    if (message) {
      const box = $('#gate-error');
      box.hidden = false;
      box.textContent = message;
    }
    setTimeout(() => $('#gate-code').focus(), 60);
  }

  async function enterConsole() {
    $('#gate').hidden = true;
    $('#app').hidden = false;

    try {
      const [conn, settings, list] = await Promise.all([
        api('connection', { action: 'get' }),
        api('settings', { action: 'get' }),
        api('campaign', { action: 'list' })
      ]);
      setConnections(conn.connections || (conn.connection ? [conn.connection] : []), conn.max);
      state.settings = settings.settings;
      state.campaigns = list.campaigns;
    } catch (err) {
      if (err.message === 'Session expired') return;
      toast(err.message, 'err');
    }

    startHeartbeat();
    refreshRepliesBadge();

    // Back from "Sign in with Microsoft": say how it went and show the mailbox.
    const back = new URLSearchParams(location.search);
    if (back.get('microsoft')) {
      const detail = back.get('detail') || '';
      history.replaceState(null, '', location.pathname + '#connection');
      if (back.get('microsoft') === 'connected') toast('Microsoft 365 connected' + (detail ? ': ' + detail : ''), 'ok', 7000);
      else toast(detail || 'Microsoft sign-in did not complete', 'err', 15000);
      return go('connection');
    }

    // /?connect=someone@firm.com opens the connection form with that address filled in.
    const wanted = (back.get('connect') || '').trim().toLowerCase();
    if (wanted) {
      history.replaceState(null, '', location.pathname + '#connection');
      if (state.connections.some((c) => c.email === wanted)) {
        toast(wanted + ' is already connected', 'ok', 6000);
        return go('run');
      }
      return connectMailbox(wanted);
    }

    // A campaign runs on the server, not in this tab. Whoever opens the console
    // next - after a reload, on a phone, on a colleague's machine - should land
    // on it rather than have to go looking.
    const live = state.campaigns.find((c) => c.status === 'running' || c.status === 'paused' || c.status === 'blocked');
    if (live && !location.hash) {
      state.activeCampaignId = live.id;
      toast((live.status === 'running' ? 'Campaign in progress' : 'Campaign ' + live.status) + ' — ' + live.name, 'ok', 5000);
      return go('monitor');
    }

    go((location.hash || '#dashboard').slice(1));
  }

  $('#gate-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const button = $('#gate-submit');
    const errorBox = $('#gate-error');
    errorBox.hidden = true;
    button.disabled = true;
    button.textContent = 'Checking…';

    try {
      const result = await api('auth', { action: 'login', code: $('#gate-code').value });
      state.sessionExpiresAt = result.expiresAt;
      state.user = result.user || null;
      $('#gate-code').value = '';
      await enterConsole();
    } catch (err) {
      errorBox.hidden = false;
      errorBox.textContent = err.message;
      $('#gate-code').select();
    } finally {
      button.disabled = false;
      button.textContent = 'Enter console';
    }
  });

  $('#sign-out').addEventListener('click', async () => {
    await api('auth', { action: 'logout' }).catch(() => {});
    state.connection = null;
    state.connections = [];
    state.campaigns = [];
    state.user = null;
    state.settings = null;
    state.campaign = null;
    state.activeCampaignId = null;
    state.drafts = {};
    state.draft = newDraft(null);
    state.runAccount = null;
    state.dashAccount = null;
    showGate('Signed out.');
  });

  $('#btn-recheck').addEventListener('click', recheckConnection);

  $('#conn-pill').addEventListener('click', () => {
    if (!state.connections.length) return go('connection');
    if ($('#mbx-menu').hidden) openMailboxMenu();
    else closeMailboxMenu();
  });
  document.addEventListener('click', (e) => { if (!$('#mbx-switch').contains(e.target)) closeMailboxMenu(); });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || $('#mbx-menu').hidden) return;
    closeMailboxMenu();
    $('#conn-pill').focus();
  });

  $('#nav-toggle').addEventListener('click', () => {
    const nav = $('#nav');
    nav.classList.add('is-open');
    const scrim = el('div', { class: 'nav-scrim', onclick: () => { nav.classList.remove('is-open'); scrim.remove(); } });
    document.body.appendChild(scrim);
  });

  $$('.nav-item[data-route]').forEach((node) => {
    node.addEventListener('click', () => go(node.dataset.route));
  });

  window.addEventListener('hashchange', () => {
    const route = (location.hash || '#dashboard').slice(1);
    if (route !== state.route && !$('#app').hidden) go(route);
  });

  // Resume the session if the cookie is still valid.
  (async function boot() {
    try {
      const session = await api('auth', { action: 'session' });
      if (session.authenticated) {
        state.sessionExpiresAt = session.expiresAt;
        state.user = session.user || null;
        return enterConsole();
      }
    } catch (_) {}
    showGate();
  })();

  window.showGate = showGate;
})();
