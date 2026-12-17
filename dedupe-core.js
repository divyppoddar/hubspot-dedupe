/*
 * dedupe-core.js
 * Pure logic for finding duplicate records in a HubSpot CSV export.
 * No DOM, no network. Works in the browser (window.DedupeCore) and in Node (require).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DedupeCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------------------------------------------------------------- CSV

  function detectDelimiter(text) {
    const firstLine = text.split(/\r?\n/, 1)[0] || '';
    let best = ',';
    let bestCount = 0;
    for (const d of [',', ';', '\t']) {
      let count = 0;
      let inQuotes = false;
      for (const ch of firstLine) {
        if (ch === '"') inQuotes = !inQuotes;
        else if (ch === d && !inQuotes) count++;
      }
      if (count > bestCount) { best = d; bestCount = count; }
    }
    return best;
  }

  function parseCSV(text) {
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const delim = detectDelimiter(text);
    const table = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inQuotes) {
        if (c === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; }
          else inQuotes = false;
        } else field += c;
      } else if (c === '"') {
        inQuotes = true;
      } else if (c === delim) {
        row.push(field); field = '';
      } else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(field); field = '';
        table.push(row); row = [];
      } else {
        field += c;
      }
    }
    if (field !== '' || row.length) { row.push(field); table.push(row); }

    const lines = table.filter((r) => r.some((v) => v.trim() !== ''));
    if (!lines.length) return { headers: [], rows: [] };

    // Make header names unique so no column silently overwrites another.
    const seen = new Map();
    const headers = lines[0].map((h) => {
      const base = h.trim() || 'Column';
      const n = (seen.get(base) || 0) + 1;
      seen.set(base, n);
      return n === 1 ? base : `${base} (${n})`;
    });
    const rows = lines.slice(1).map((r) => {
      const o = {};
      headers.forEach((h, i) => { o[h] = (r[i] === undefined ? '' : r[i]).trim(); });
      return o;
    });
    return { headers, rows };
  }

  function toCSV(headers, rows) {
    const q = (v) => {
      const s = v === undefined || v === null ? '' : String(v);
      return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const out = [headers.map(q).join(',')];
    for (const r of rows) out.push(headers.map((h) => q(r[h])).join(','));
    return out.join('\r\n') + '\r\n';
  }

  // ---------------------------------------------------------------- Normalisers
  // Each normaliser takes a raw cell and returns an array of match keys
  // (empty array = "nothing usable here, don't match on it").

  const PLACEHOLDERS = new Set([
    'n/a', 'na', 'none', 'null', 'nil', '-', '--', 'unknown', 'undefined', 'not available', 'tbd',
  ]);
  const FREE_EMAIL_DOMAINS = new Set([
    'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.in', 'outlook.com', 'hotmail.com', 'live.com',
    'msn.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com', 'rediffmail.com',
  ]);
  const LEGAL_WORDS = new Set([
    'the', 'inc', 'incorporated', 'llc', 'llp', 'lp', 'ltd', 'limited', 'pvt', 'private', 'corp',
    'corporation', 'co', 'company', 'gmbh', 'ag', 'plc', 'pty', 'sa', 'bv', 'nv', 'oy', 'ab',
  ]);

  const clean = (v) => String(v === undefined || v === null ? '' : v).trim();
  const isBlank = (v) => {
    const s = clean(v).toLowerCase();
    return s === '' || PLACEHOLDERS.has(s);
  };
  const stripAccents = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  const NORMALIZERS = {
    exact: (v) => {
      const s = clean(v).toLowerCase().replace(/\s+/g, ' ');
      return s ? [s] : [];
    },
    email: (v) =>
      clean(v)
        .toLowerCase()
        .split(/[;,\s]+/)
        .filter((e) => e.includes('@') && e.indexOf('@') > 0 && e.indexOf('@') < e.length - 1),
    phone: (v) => {
      const digits = clean(v).replace(/\D/g, '');
      if (digits.length < 7) return [];
      return [digits.slice(-10)];
    },
    domain: (v) => {
      let s = clean(v).toLowerCase();
      if (s.includes('@')) s = s.slice(s.lastIndexOf('@') + 1);
      s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/^www\./, '');
      s = s.split(/[/?#:]/)[0];
      if (!s.includes('.') || FREE_EMAIL_DOMAINS.has(s)) return [];
      return [s];
    },
    name: (v) => {
      const words = stripAccents(clean(v).toLowerCase())
        .replace(/&/g, ' and ')
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w && !LEGAL_WORDS.has(w));
      return words.length ? [words.join(' ')] : [];
    },
    number: (v) => {
      const n = parseFloat(clean(v).replace(/[^0-9.\-]/g, ''));
      return Number.isNaN(n) ? [] : [String(n)];
    },
  };

  function normalize(kind, value) {
    const fn = NORMALIZERS[kind] || NORMALIZERS.exact;
    return fn(value);
  }

  // ---------------------------------------------------------------- Matching

  const SEP = '\u0001';

  // Rule shape:
  //   { label, mode: 'all' | 'any', fields: [{ column, norm }] }
  // mode 'all': every field must be filled, and all of them together form one key
  //             (e.g. first name + last name + company).
  // mode 'any': values from all fields go into one pool, and sharing any single value
  //             counts as a match (e.g. email + additional email addresses).
  function keysForRule(row, rule) {
    if (rule.mode === 'any') {
      const out = new Set();
      for (const f of rule.fields) {
        const v = row[f.column];
        if (isBlank(v)) continue;
        for (const k of normalize(f.norm, v)) out.add(k);
      }
      return [...out];
    }
    const parts = [];
    for (const f of rule.fields) {
      const v = row[f.column];
      if (isBlank(v)) return [];
      const ks = normalize(f.norm, v);
      if (!ks.length) return [];
      parts.push(ks[0]);
    }
    return parts.length ? [parts.join(SEP)] : [];
  }

  function findDuplicateGroups(rows, options) {
    const idColumn = options.idColumn;
    const rules = (options.rules || []).filter((r) => r.fields && r.fields.length);
    const largeAbove = options.largeAbove || 8;

    const stats = {
      totalRows: rows.length, usedRows: 0, skippedNoId: 0, skippedBadId: 0, skippedRepeatId: 0,
      groupCount: 0, duplicateCount: 0,
    };

    // Clean the list of records: need a numeric ID, and each ID only once.
    const seen = new Set();
    const recs = [];
    for (const r of rows) {
      const id = clean(r[idColumn]);
      if (!id) { stats.skippedNoId++; continue; }
      if (!/^\d+$/.test(id)) { stats.skippedBadId++; continue; }
      if (seen.has(id)) { stats.skippedRepeatId++; continue; }
      seen.add(id);
      recs.push(r);
    }
    stats.usedRows = recs.length;

    // Union-find: if A matches B and B matches C, all three land in one group.
    const parent = recs.map((_, i) => i);
    const find = (x) => {
      while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; }
      return x;
    };
    const union = (a, b) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    };

    const edges = [];
    for (const rule of rules) {
      const first = new Map();
      recs.forEach((r, i) => {
        for (const k of keysForRule(r, rule)) {
          if (first.has(k)) {
            const j = first.get(k);
            if (j !== i) { union(i, j); edges.push({ i, label: rule.label || 'Match', key: k }); }
          } else {
            first.set(k, i);
          }
        }
      });
    }

    const byRoot = new Map();
    recs.forEach((_, i) => {
      const root = find(i);
      if (!byRoot.has(root)) byRoot.set(root, { members: [], reasons: new Set() });
      byRoot.get(root).members.push(i);
    });
    for (const e of edges) {
      byRoot.get(find(e.i)).reasons.add(`${e.label}: ${e.key.split(SEP).join(' + ')}`);
    }

    const groups = [];
    for (const g of byRoot.values()) {
      if (g.members.length < 2) continue;
      const reasons = [...g.reasons];
      groups.push({
        id: groups.length + 1,
        rows: g.members.map((i) => recs[i]),
        reasons: reasons.slice(0, 4),
        reasonCount: reasons.length,
        large: g.members.length > largeAbove,
      });
    }
    stats.groupCount = groups.length;
    stats.duplicateCount = groups.reduce((n, g) => n + g.rows.length - 1, 0);
    return { groups, stats };
  }

  // ---------------------------------------------------------------- Keeper choice

  const filledCount = (row) => Object.values(row).filter((v) => !isBlank(v)).length;
  const numericId = (row, idColumn) => Number(clean(row[idColumn]));

  // strategy 'oldest'   : earliest create date; falls back to lowest record ID
  //                       (HubSpot IDs rise over time, so lower usually means older)
  // strategy 'complete' : the record with the most filled-in fields; ties go to the lowest ID
  function pickKeeper(rows, options) {
    const { idColumn, createColumn, strategy } = options;
    const byLowestId = () =>
      rows.reduce((best, r, i) => (numericId(r, idColumn) < numericId(rows[best], idColumn) ? i : best), 0);

    if (strategy === 'complete') {
      let best = 0;
      rows.forEach((r, i) => {
        const a = filledCount(r);
        const b = filledCount(rows[best]);
        if (a > b || (a === b && numericId(r, idColumn) < numericId(rows[best], idColumn))) best = i;
      });
      return best;
    }

    if (createColumn) {
      const dates = rows.map((r) => Date.parse(clean(r[createColumn])));
      if (dates.every((d) => !Number.isNaN(d))) {
        let best = 0;
        dates.forEach((d, i) => {
          if (d < dates[best] || (d === dates[best] && numericId(rows[i], idColumn) < numericId(rows[best], idColumn))) best = i;
        });
        return best;
      }
    }
    return byLowestId();
  }

  return {
    parseCSV, toCSV, normalize, isBlank, keysForRule, findDuplicateGroups, pickKeeper,
    NORMALIZER_NAMES: Object.keys(NORMALIZERS),
  };
});
