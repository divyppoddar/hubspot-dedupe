/* app.js - page behaviour for the HubSpot Duplicate Merger. Matching logic lives in dedupe-core.js. */
(() => {
  'use strict';

  const C = window.DedupeCore;
  const $ = (id) => document.getElementById(id);

  // Small DOM helper. Text always goes in as text nodes, never as HTML, because CSV contents are untrusted.
  function el(tag, props, ...kids) {
    const n = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (k === 'class') n.className = v;
        else if (k === 'text') n.textContent = v;
        else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
        else if (v === true) n.setAttribute(k, '');
        else if (v !== false && v !== null && v !== undefined) n.setAttribute(k, v);
      }
    }
    for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) n.append(kid);
    return n;
  }

  const OBJECTS = {
    contacts: { scopes: 'crm.objects.contacts.read and crm.objects.contacts.write' },
    companies: { scopes: 'crm.objects.companies.read and crm.objects.companies.write' },
    deals: {
      scopes: 'crm.objects.deals.read and crm.objects.deals.write',
      warn: 'Duplicate-looking deals are often legitimate (renewals, repeat orders). Review each group carefully.',
    },
    tickets: {
      scopes: 'tickets (read and write)',
      warn: 'Similar tickets are often separate issues from the same customer. Review each group carefully.',
    },
    custom: { scopes: 'crm.objects.custom.read and crm.objects.custom.write' },
  };

  const NORM_LABELS = {
    exact: 'Text (ignore capitals and spaces)',
    email: 'Email address',
    phone: 'Phone number (last 10 digits)',
    domain: 'Website or domain',
    name: 'Name (ignore punctuation, Inc and Ltd)',
    number: 'Number (such as an amount)',
  };

  const PAGE_SIZE = 10;
  // The relay this page uses by default. If you copy this project, change this one line to your own relay address.
  const DEFAULT_RELAY = 'https://hubspot-dedupe.divyppoddar.workers.dev';
  const state = {
    mode: 'find', pairs: null,
    headers: [], rows: [], rules: [], groups: [], page: 0,
    pairCount: 0, currentSig: '', backupSig: null,
    running: false, abort: false, done: false, results: [],
  };

  // ------------------------------------------------------------ small helpers

  const objectKey = () => $('object').value;
  const objectType = () => (objectKey() === 'custom' ? $('customType').value.trim() : objectKey());
  const objectTypeValid = () => /^[A-Za-z0-9_-]{1,64}$/.test(objectType());
  const idCol = () => (state.mode === 'pairs' ? 'Record ID' : $('idCol').value);
  const createCol = () => (state.mode === 'pairs'
    ? (state.pairs && state.pairs.baseHeaders.includes('CREATEDATE') ? 'CREATEDATE' : '')
    : $('createCol').value);

  const FRIENDLY = {
    FIRSTNAME: 'First name', LASTNAME: 'Last name', EMAIL: 'Email', PHONE: 'Phone', COMPANY: 'Company',
    NAME: 'Name', DOMAIN: 'Domain', CITY: 'City', CREATEDATE: 'Created',
  };
  function colLabel(c) {
    if (state.mode !== 'pairs') return c;
    if (FRIENDLY[c]) return FRIENDLY[c];
    if (c !== c.toUpperCase()) return c; // already friendly, e.g. "HubSpot match %"
    const t = c.toLowerCase().replace(/_/g, ' ');
    return t.charAt(0).toUpperCase() + t.slice(1);
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function workerBase() {
    const u = ($('workerUrl').value.trim() || DEFAULT_RELAY).replace(/\/+$/, '');
    if (/^https:\/\/[^\s/]+/i.test(u) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i.test(u)) return u;
    return '';
  }

  function readFile(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result));
      fr.onerror = () => reject(fr.error);
      fr.readAsText(file);
    });
  }

  function readBuffer(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(fr.error);
      fr.readAsArrayBuffer(file);
    });
  }

  function download(name, text) {
    const blob = new Blob(['\uFEFF' + text], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = el('a', { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  function selectEl(options, current, onChange) {
    const s = el('select', { onchange: (e) => onChange(e.target.value) });
    for (const [v, label] of options) s.append(el('option', { value: v, text: label, selected: v === current }));
    return s;
  }

  const columnOptions = () => state.headers.map((h) => [h, h]);

  // ------------------------------------------------------------ step 1: object and file

  function refreshObjectUI() {
    const key = objectKey();
    $('customWrap').classList.toggle('hidden', key !== 'custom');
    const warn = OBJECTS[key].warn;
    $('objectWarn').textContent = warn || '';
    $('objectWarn').classList.toggle('hidden', !warn);
    $('scopeHint').textContent = `Permissions your private app needs: ${OBJECTS[key].scopes}.`;
  }

  function guessId(h) {
    return (
      h.find((x) => /^record id$/i.test(x)) || h.find((x) => /record id/i.test(x)) ||
      h.find((x) => /^id$/i.test(x)) || h.find((x) => /\bid$/i.test(x)) || ''
    );
  }
  const guessCreate = (h) => h.find((x) => /^create date$/i.test(x)) || h.find((x) => /create.*date|created/i.test(x)) || '';

  function fillColumnSelects() {
    const idSel = $('idCol');
    idSel.replaceChildren(el('option', { value: '', text: 'Choose the ID column' }));
    state.headers.forEach((h) => idSel.append(el('option', { value: h, text: h })));
    idSel.value = guessId(state.headers);

    const cSel = $('createCol');
    cSel.replaceChildren(el('option', { value: '', text: '(none)' }));
    state.headers.forEach((h) => cSel.append(el('option', { value: h, text: h })));
    cSel.value = guessCreate(state.headers);
  }

  function resetResults() {
    state.groups = [];
    state.page = 0;
    state.backupSig = null;
    state.done = false;
    state.results = [];
    $('scanStats').textContent = '';
    $('s-review').classList.add('hidden');
    $('s-merge').classList.add('hidden');
  }

  // HubSpot's Manage Duplicates export: a .zip (or the .csv inside it) with one row per pair.
  async function onPairsFile(file) {
    const info = $('fileInfo');
    let tables = [];
    try {
      const buf = await readBuffer(file);
      const head = new Uint8Array(buf.slice(0, 2));
      const texts = [];
      if (head[0] === 0x50 && head[1] === 0x4b) {
        const files = await C.readZip(buf);
        for (const f of files) if (/\.csv$/i.test(f.name)) texts.push(new TextDecoder('utf-8').decode(f.bytes));
      } else {
        texts.push(new TextDecoder('utf-8').decode(new Uint8Array(buf)));
      }
      tables = texts.map((t) => C.parseCSV(t));
    } catch (err) {
      const m = String(err && err.message);
      info.textContent = m === 'ZIP_UNSUPPORTED'
        ? 'This browser cannot open zip files here. Unzip the file yourself and choose the CSV inside (the one with "duplicate" in its name).'
        : m === 'ZIP_TOO_BIG' ? 'That zip is too large to open here. Unzip it yourself and choose the CSV inside.'
        : m === 'NOT_A_ZIP' ? 'That file looks damaged or is not a zip file.'
        : 'Could not read that file.';
      return;
    }
    let parsed = null;
    for (const t of tables) { parsed = C.parseHubspotPairs(t); if (parsed) break; }
    if (!parsed || !parsed.pairs.length) {
      info.textContent = 'This does not look like HubSpot\'s duplicates export. It should have columns named ID_1, ID_2 and SIMILARITY_SCORE_PERCENTAGE. If you picked a normal export, switch to "Find duplicates for me".';
      return;
    }
    state.pairs = parsed;
    state.headers = ['Record ID', ...parsed.baseHeaders];
    state.rows = [...parsed.records.values()];
    const name = file.name.toLowerCase();
    const guess = /duplicate-contact/.test(name) ? 'contacts' : /duplicate-compan/.test(name) ? 'companies' : '';
    if (guess && objectKey() !== guess) { $('object').value = guess; refreshObjectUI(); }
    const noScore = parsed.pairs.filter((p) => p.score === null).length;
    info.textContent = `${parsed.pairs.length.toLocaleString()} duplicate pairs loaded, covering ${parsed.records.size.toLocaleString()} records.` +
      (parsed.stats.badRows ? ` ${parsed.stats.badRows} rows were skipped (missing or invalid IDs).` : '') +
      (noScore ? ` ${noScore} pairs have no similarity percentage and are always included.` : '') +
      ' Check the object above matches the file, then continue.';
    resetResults();
    $('s-rules').classList.remove('hidden');
  }

  async function onFile(e) {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    if (state.mode === 'pairs') { await onPairsFile(file); return; }
    let text;
    try {
      text = await readFile(file);
    } catch (err) {
      $('fileInfo').textContent = 'Could not read that file.';
      return;
    }
    const parsed = C.parseCSV(text);
    if (!parsed.headers.length || !parsed.rows.length) {
      $('fileInfo').textContent = 'That file has no data rows. Check that it is a CSV export with a header row.';
      return;
    }
    state.headers = parsed.headers;
    state.rows = parsed.rows;
    $('fileInfo').textContent = `${state.rows.length.toLocaleString()} rows and ${state.headers.length} columns loaded.`;
    fillColumnSelects();
    $('colRow').classList.remove('hidden');
    resetResults();
    state.rules = presetRules();
    renderRules();
    $('s-rules').classList.remove('hidden');
  }

  function setMode(mode) {
    state.mode = mode;
    state.pairs = null;
    state.headers = [];
    state.rows = [];
    state.rules = [];
    const pairs = mode === 'pairs';
    $('file').value = '';
    $('file').accept = pairs ? '.zip,.csv,application/zip,text/csv' : '.csv,text/csv';
    $('fileLabel').textContent = pairs ? 'HubSpot duplicates export (.zip or .csv)' : 'CSV file';
    $('fileInfo').textContent = '';
    $('exportHint').classList.toggle('hidden', pairs);
    $('pairsHint').classList.toggle('hidden', !pairs);
    $('colRow').classList.add('hidden');
    $('rulesPanel').classList.toggle('hidden', pairs);
    $('pairsPanel').classList.toggle('hidden', !pairs);
    $('rulesTitle').textContent = pairs ? '2. Choose how strict to be' : '2. How should duplicates be spotted?';
    $('scan').textContent = pairs ? 'Show duplicates' : 'Find duplicates';
    $('s-rules').classList.add('hidden');
    resetResults();
    updateMergeButton();
  }

  // ------------------------------------------------------------ step 2: rules

  function presetRules() {
    const h = state.headers;
    const find = (re) => h.find((x) => re.test(x));
    const rules = [];
    const key = objectKey();

    if (key === 'contacts') {
      const emailCols = [find(/^e-?mail( address)?$/i), find(/additional e-?mail/i)].filter(Boolean);
      if (emailCols.length) {
        rules.push({ label: 'Same email', mode: 'any', fields: emailCols.map((c) => ({ column: c, norm: 'email' })) });
      }
      const fn = find(/^first name$/i);
      const ln = find(/^last name$/i);
      const co = find(/^(company name|company|associated company)$/i);
      if (fn && ln && co) {
        rules.push({ label: 'Same name and company', mode: 'all', fields: [fn, ln, co].map((c) => ({ column: c, norm: 'name' })) });
      }
      const phones = h.filter((x) => /^(phone number|phone|mobile phone number|mobile number)$/i.test(x));
      if (phones.length) {
        rules.push({ label: 'Same phone', mode: 'any', fields: phones.map((c) => ({ column: c, norm: 'phone' })) });
      }
    } else if (key === 'companies') {
      const dom = find(/^company domain name$/i) || find(/^domain( name)?$/i) || find(/^website url$/i);
      const nm = find(/^(company )?name$/i);
      if (dom) rules.push({ label: 'Same domain', mode: 'all', fields: [{ column: dom, norm: 'domain' }] });
      if (nm) rules.push({ label: 'Same company name', mode: 'all', fields: [{ column: nm, norm: 'name' }] });
    } else if (key === 'deals') {
      const nm = find(/^deal name$/i);
      const amt = find(/^amount$/i);
      if (nm && amt) {
        rules.push({ label: 'Same deal name and amount', mode: 'all', fields: [{ column: nm, norm: 'name' }, { column: amt, norm: 'number' }] });
      } else if (nm) {
        rules.push({ label: 'Same deal name', mode: 'all', fields: [{ column: nm, norm: 'name' }] });
      }
    } else if (key === 'tickets') {
      const nm = find(/^ticket name$/i);
      if (nm) rules.push({ label: 'Same ticket name', mode: 'all', fields: [{ column: nm, norm: 'name' }] });
    }

    if (!rules.length) {
      rules.push({ label: 'My rule', mode: 'all', fields: [{ column: h[0], norm: 'exact' }] });
    }
    return rules;
  }

  function renderRules() {
    const box = $('rules');
    box.replaceChildren();
    state.rules.forEach((rule, ri) => {
      const fieldsBox = el('div', { class: 'rule-fields' });
      rule.fields.forEach((f, fi) => {
        fieldsBox.append(
          el('div', { class: 'rule-field' },
            selectEl(columnOptions(), f.column, (v) => { f.column = v; }),
            selectEl(C.NORMALIZER_NAMES.map((n) => [n, NORM_LABELS[n]]), f.norm, (v) => { f.norm = v; }),
            el('button', { type: 'button', text: 'Remove', onclick: () => { rule.fields.splice(fi, 1); renderRules(); } })
          )
        );
      });
      box.append(
        el('div', { class: 'rule' },
          el('div', { class: 'row' },
            el('div', { class: 'field' },
              el('label', { text: 'Rule name' }),
              el('input', { type: 'text', value: rule.label, oninput: (e) => { rule.label = e.target.value; } })
            ),
            el('div', { class: 'field' },
              el('label', { text: 'How the columns combine' }),
              selectEl([['all', 'All of these must match'], ['any', 'Any one of these can match']], rule.mode, (v) => { rule.mode = v; })
            )
          ),
          fieldsBox,
          el('div', { class: 'row' },
            el('button', { type: 'button', text: 'Add a column', onclick: () => { rule.fields.push({ column: state.headers[0], norm: 'exact' }); renderRules(); } }),
            el('button', { type: 'button', text: 'Delete this rule', onclick: () => { state.rules.splice(ri, 1); renderRules(); } })
          )
        )
      );
    });
  }

  // ------------------------------------------------------------ scan

  function scanPairs() {
    const stats = $('scanStats');
    if (!state.pairs) { stats.textContent = 'Upload the HubSpot duplicates export first.'; return; }
    const min = Number($('minScore').value);
    if (Number.isNaN(min) || min < 0 || min > 100) { stats.textContent = 'Enter a percentage between 0 and 100.'; return; }
    const result = C.groupPairs(state.pairs, { minScore: min });
    const strategy = $('strategy').value;
    result.groups.forEach((g) => {
      g.keep = C.pickKeeper(g.rows, { idColumn: 'Record ID', createColumn: createCol(), strategy });
      g.merge = new Set(g.rows.map((_, i) => i).filter((i) => i !== g.keep));
      g.skip = g.large;
    });
    state.groups = result.groups;
    state.page = 0;
    state.backupSig = null;
    state.done = false;
    state.results = [];

    const s = result.stats;
    stats.textContent = `HubSpot listed ${s.pairsTotal.toLocaleString()} pairs. Using ${s.pairsUsed.toLocaleString()} that are at least ${min}% similar ` +
      `(${s.pairsBelow.toLocaleString()} left out). That makes ${s.groupCount.toLocaleString()} groups with ${s.duplicateCount.toLocaleString()} extra records.`;
    if (!state.groups.length) {
      $('s-review').classList.add('hidden');
      $('s-merge').classList.add('hidden');
      return;
    }
    $('s-review').classList.remove('hidden');
    $('s-merge').classList.remove('hidden');
    renderPage();
    updateSummary();
  }

  function scan() {
    if (state.mode === 'pairs') { scanPairs(); return; }
    const idColumn = idCol();
    const stats = $('scanStats');
    if (!idColumn) { stats.textContent = 'Choose the Record ID column first.'; return; }
    const rules = state.rules.filter((r) => r.fields.length);
    if (!rules.length) { stats.textContent = 'Add at least one rule with at least one column.'; return; }

    const result = C.findDuplicateGroups(state.rows, { idColumn, rules });
    const strategy = $('strategy').value;
    result.groups.forEach((g) => {
      g.keep = C.pickKeeper(g.rows, { idColumn, createColumn: createCol(), strategy });
      g.merge = new Set(g.rows.map((_, i) => i).filter((i) => i !== g.keep));
      g.skip = g.large;
    });

    state.groups = result.groups;
    state.page = 0;
    state.backupSig = null;
    state.done = false;
    state.results = [];

    const s = result.stats;
    const notes = [];
    if (s.skippedNoId) notes.push(`${s.skippedNoId} rows had no ID`);
    if (s.skippedBadId) notes.push(`${s.skippedBadId} rows had an ID that is not a plain number`);
    if (s.skippedRepeatId) notes.push(`${s.skippedRepeatId} rows repeated an ID already seen`);
    let msg = `Checked ${s.usedRows.toLocaleString()} records. Found ${s.groupCount.toLocaleString()} groups with ${s.duplicateCount.toLocaleString()} extra records.`;
    if (notes.length) msg += ` Left out: ${notes.join('; ')}.`;
    if (s.skippedBadId > s.usedRows) msg += ' Most IDs were not numbers, so check you picked the right ID column.';
    stats.textContent = msg;

    if (!state.groups.length) {
      $('s-review').classList.add('hidden');
      $('s-merge').classList.add('hidden');
      return;
    }
    $('s-review').classList.remove('hidden');
    $('s-merge').classList.remove('hidden');
    renderPage();
    updateSummary();
  }

  // ------------------------------------------------------------ step 3: review

  function shownColumns() {
    if (state.mode === 'pairs') {
      return C.pairDisplayColumns(objectKey(), state.pairs.baseHeaders).filter((c) => c !== 'Record ID');
    }
    const cols = [];
    const add = (c) => { if (c && c !== idCol() && !cols.includes(c)) cols.push(c); };
    state.rules.forEach((r) => r.fields.forEach((f) => add(f.column)));
    add(createCol());
    return cols.slice(0, 6);
  }

  function renderGroupCard(g) {
    const cols = shownColumns();
    const idColumn = idCol();
    const card = el('div', { class: 'group' + (g.skip ? ' skipped' : '') });
    const redraw = () => { card.replaceWith(renderGroupCard(g)); updateSummary(); };

    const head = el('div', { class: 'group-head' },
      el('label', { class: 'inline' },
        el('input', { type: 'checkbox', checked: !g.skip, onchange: (e) => { g.skip = !e.target.checked; redraw(); } }),
        `Group ${g.id} · ${g.rows.length} records`
      ),
      g.large ? el('span', { class: 'badge', text: 'Large group: check for chained matches' }) : null
    );

    let why = (state.mode === 'pairs' ? 'Flagged by HubSpot: ' : 'Matched on: ') + g.reasons.join('; ');
    if (g.reasonCount > g.reasons.length) why += ` (and ${g.reasonCount - g.reasons.length} more)`;

    const table = el('table', null,
      el('thead', null, el('tr', null,
        el('th', { text: 'Keep' }), el('th', { text: 'Merge in' }), el('th', { text: 'ID' }),
        cols.map((c) => el('th', { text: colLabel(c) }))
      )),
      el('tbody', null, g.rows.map((r, i) => el('tr', null,
        el('td', null, el('input', {
          type: 'radio', name: `keep-${g.id}`, checked: i === g.keep,
          onchange: () => { const old = g.keep; g.keep = i; g.merge.delete(i); g.merge.add(old); redraw(); },
        })),
        el('td', null, el('input', {
          type: 'checkbox', checked: g.merge.has(i), disabled: i === g.keep,
          onchange: (e) => { if (e.target.checked) g.merge.add(i); else g.merge.delete(i); updateSummary(); },
        })),
        el('td', { text: r[idColumn] }),
        cols.map((c) => el('td', { title: r[c], text: r[c] }))
      )))
    );

    card.append(head, el('div', { class: 'why', text: why }), el('div', { class: 'scroll' }, table));
    return card;
  }

  function renderPage() {
    const total = state.groups.length;
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    state.page = Math.min(state.page, pages - 1);
    const start = state.page * PAGE_SIZE;
    const box = $('groups');
    box.replaceChildren();
    state.groups.slice(start, start + PAGE_SIZE).forEach((g) => box.append(renderGroupCard(g)));
    $('pageInfo').textContent = `Page ${state.page + 1} of ${pages} · groups ${start + 1}-${Math.min(total, start + PAGE_SIZE)} of ${total}`;
    $('prev').disabled = state.page === 0;
    $('next').disabled = state.page >= pages - 1;
  }

  // ------------------------------------------------------------ step 4: back up and merge

  function buildPairs() {
    const idColumn = idCol();
    const pairs = [];
    for (const g of state.groups) {
      if (g.skip) continue;
      const keepId = g.rows[g.keep][idColumn];
      for (const i of g.merge) {
        if (i === g.keep) continue;
        pairs.push({ keep: keepId, merge: g.rows[i][idColumn], reason: g.reasons[0] || '', rows: [g.rows[g.keep], g.rows[i]] });
      }
    }
    return pairs;
  }

  function sigOf(pairs) {
    let h = 2166136261;
    const s = pairs.map((p) => `${p.keep}>${p.merge}`).join('|');
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return `${pairs.length}:${h >>> 0}`;
  }

  function updateSummary() {
    const pairs = buildPairs();
    state.pairCount = pairs.length;
    state.currentSig = sigOf(pairs);
    const active = state.groups.filter((g) => !g.skip).length;
    const skipped = state.groups.length - active;
    let text = pairs.length
      ? `${pairs.length.toLocaleString()} merges ready across ${active.toLocaleString()} groups (${skipped.toLocaleString()} groups skipped).`
      : 'Nothing is selected to merge yet.';
    if (pairs.length) text += state.backupSig === state.currentSig ? ' Backup downloaded.' : ' Download the backup to unlock merging.';
    $('mergeSummary').textContent = text;
    updateMergeButton();
  }

  function updateMergeButton() {
    const ready =
      !state.running && !state.done && state.pairCount > 0 &&
      state.backupSig === state.currentSig && $('confirm').checked &&
      $('token').value.trim() !== '' && workerBase() !== '' && objectTypeValid();
    $('merge').disabled = !ready;
  }

  function downloadBackup() {
    const pairs = buildPairs();
    if (!pairs.length) return;
    const idColumn = idCol();
    const seen = new Set();
    const rows = [];
    for (const p of pairs) for (const r of p.rows) {
      if (!seen.has(r[idColumn])) { seen.add(r[idColumn]); rows.push(r); }
    }
    download(`backup-${objectType() || 'records'}-${new Date().toISOString().slice(0, 10)}.csv`, C.toCSV(state.headers, rows));
    state.backupSig = state.currentSig;
    updateSummary();
  }

  function downloadList() {
    const pairs = buildPairs();
    if (!pairs.length) return;
    const rows = pairs.map((p) => ({ object: objectType(), keep_id: p.keep, merge_id: p.merge, matched_on: p.reason }));
    download(`merge-list-${objectType() || 'records'}.csv`, C.toCSV(['object', 'keep_id', 'merge_id', 'matched_on'], rows));
  }

  async function testConnection() {
    const out = $('testResult');
    const base = workerBase();
    if (!base) { out.textContent = 'Enter the relay address first (it starts with https://).'; return; }
    if (!$('token').value.trim()) { out.textContent = 'Paste your HubSpot token first.'; return; }
    if (!objectTypeValid()) { out.textContent = 'Enter a valid custom object type first.'; return; }
    out.textContent = 'Testing...';
    try {
      const r = await fetch(`${base}/check?objectType=${encodeURIComponent(objectType())}`, {
        headers: { 'X-HubSpot-Token': $('token').value.trim() },
      });
      if (r.ok) out.textContent = `Connected. The token can read ${objectType()}.`;
      else {
        let m = '';
        try { m = (await r.json()).message || ''; } catch (e) { /* ignore */ }
        out.textContent = `HubSpot said ${r.status}. ${m}`.slice(0, 300);
      }
    } catch (e) {
      out.textContent = 'Could not reach the relay. Check the address, and that its ALLOWED_ORIGINS setting includes this page\'s address.';
    }
  }

  function logLine(text, cls) {
    const log = $('log');
    log.classList.remove('hidden');
    log.append(el('div', { class: cls || '', text }));
    log.scrollTop = log.scrollHeight;
  }

  async function mergeOne(base, token, type, pair) {
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await fetch(`${base}/merge`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-HubSpot-Token': token },
          body: JSON.stringify({ objectType: type, primaryObjectId: pair.keep, objectIdToMerge: pair.merge }),
        });
        if (r.status === 429 && attempt < 3) {
          const wait = Math.min(30, Number(r.headers.get('Retry-After')) || 10);
          logLine(`Rate limited by HubSpot. Waiting ${wait}s then retrying.`);
          await sleep(wait * 1000);
          continue;
        }
        if (r.ok) return { ok: true, status: r.status, message: '' };
        const text = await r.text();
        let msg = text;
        try { msg = JSON.parse(text).message || text; } catch (e) { /* keep raw */ }
        return { ok: false, status: r.status, message: String(msg).slice(0, 300) };
      } catch (e) {
        return { ok: false, status: 0, message: 'Network error: could not reach the relay.' };
      }
    }
  }

  async function runMerge() {
    const pairs = buildPairs();
    const base = workerBase();
    const token = $('token').value.trim();
    const type = objectType();
    if (!pairs.length || !base || !token || !objectTypeValid()) return;

    state.running = true;
    state.abort = false;
    state.results = [];
    $('log').replaceChildren();
    $('merge').disabled = true;
    $('stop').classList.remove('hidden');
    $('dlResults').classList.add('hidden');
    const bar = $('progress');
    bar.classList.remove('hidden');
    bar.max = pairs.length;
    bar.value = 0;

    let okCount = 0;
    let failCount = 0;
    for (let i = 0; i < pairs.length; i++) {
      if (state.abort) { logLine('Stopped by you.', 'bad'); break; }
      const p = pairs[i];
      const res = await mergeOne(base, token, type, p);
      state.results.push({ object: type, keep_id: p.keep, merge_id: p.merge, status: res.ok ? 'merged' : 'failed', http_status: res.status, message: res.message });
      if (res.ok) okCount++;
      else { failCount++; logLine(`Failed ${p.merge} into ${p.keep}: ${res.message}`, 'bad'); }
      bar.value = i + 1;
      $('progressText').textContent = `${i + 1} of ${pairs.length} done. ${okCount} merged, ${failCount} failed.`;
      await sleep(250);
    }

    state.running = false;
    state.done = true;
    $('stop').classList.add('hidden');
    $('dlResults').classList.remove('hidden');
    $('progressText').textContent += ' Finished. Download the results file for the full list.';
    logLine(`Finished: ${okCount} merged, ${failCount} failed.`, failCount ? 'bad' : 'ok');
    updateMergeButton();
  }

  function downloadResults() {
    download(`merge-results-${objectType()}.csv`, C.toCSV(['object', 'keep_id', 'merge_id', 'status', 'http_status', 'message'], state.results));
  }

  // ------------------------------------------------------------ wiring

  function init() {
    try { $('workerUrl').value = localStorage.getItem('dedupe.workerUrl') || ''; } catch (e) { /* storage may be blocked */ }
    refreshObjectUI();

    $('object').addEventListener('change', () => {
      refreshObjectUI();
      if (state.mode === 'pairs') resetResults();
      else if (state.headers.length) { resetResults(); state.rules = presetRules(); renderRules(); }
      updateMergeButton();
    });
    $('customType').addEventListener('input', updateMergeButton);
    $('file').addEventListener('change', onFile);
    document.querySelectorAll('input[name="mode"]').forEach((r) => {
      r.addEventListener('change', (e) => { if (e.target.checked) setMode(e.target.value); });
    });
    $('addRule').addEventListener('click', () => {
      state.rules.push({ label: 'New rule', mode: 'all', fields: [{ column: state.headers[0], norm: 'exact' }] });
      renderRules();
    });
    $('resetRules').addEventListener('click', () => { state.rules = presetRules(); renderRules(); });
    $('scan').addEventListener('click', scan);
    $('prev').addEventListener('click', () => { state.page--; renderPage(); });
    $('next').addEventListener('click', () => { state.page++; renderPage(); });
    $('skipAll').addEventListener('click', () => { state.groups.forEach((g) => { g.skip = true; }); renderPage(); updateSummary(); });
    $('includeAll').addEventListener('click', () => { state.groups.forEach((g) => { g.skip = false; }); renderPage(); updateSummary(); });
    $('dlBackup').addEventListener('click', downloadBackup);
    $('dlList').addEventListener('click', downloadList);
    $('test').addEventListener('click', testConnection);
    $('merge').addEventListener('click', runMerge);
    $('stop').addEventListener('click', () => { state.abort = true; });
    $('dlResults').addEventListener('click', downloadResults);
    $('confirm').addEventListener('change', updateMergeButton);
    $('token').addEventListener('input', updateMergeButton);
    $('workerUrl').addEventListener('input', () => {
      try { localStorage.setItem('dedupe.workerUrl', $('workerUrl').value.trim()); } catch (e) { /* ignore */ }
      updateMergeButton();
    });
  }

  init();
})();
