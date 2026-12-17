const test = require('node:test');
const assert = require('node:assert');
const C = require('../dedupe-core.js');

const contactRules = [
  { label: 'Same email', mode: 'any', fields: [{ column: 'Email', norm: 'email' }, { column: 'Additional email addresses', norm: 'email' }] },
  { label: 'Same name and company', mode: 'all', fields: [
    { column: 'First Name', norm: 'name' }, { column: 'Last Name', norm: 'name' }, { column: 'Company Name', norm: 'name' } ] },
  { label: 'Same phone', mode: 'any', fields: [{ column: 'Phone Number', norm: 'phone' }] },
];

const c = (id, first, last, email, extra, company, phone, created) => ({
  'Record ID': String(id), 'First Name': first, 'Last Name': last, Email: email,
  'Additional email addresses': extra, 'Company Name': company, 'Phone Number': phone, 'Create Date': created,
});

test('parseCSV handles quotes, embedded commas, newlines, BOM and duplicate headers', () => {
  const text = '\uFEFFRecord ID,Name,Name,Note\r\n1,"Smith, Jo","Q ""X""","line1\nline2"\r\n\r\n2,A,B,C\r\n';
  const { headers, rows } = C.parseCSV(text);
  assert.deepStrictEqual(headers, ['Record ID', 'Name', 'Name (2)', 'Note']);
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(rows[0].Name, 'Smith, Jo');
  assert.strictEqual(rows[0]['Name (2)'], 'Q "X"');
  assert.strictEqual(rows[0].Note, 'line1\nline2');
});

test('parseCSV detects semicolon delimiter', () => {
  const { headers, rows } = C.parseCSV('A;B\n1;2\n');
  assert.deepStrictEqual(headers, ['A', 'B']);
  assert.strictEqual(rows[0].B, '2');
});

test('toCSV round-trips awkward values', () => {
  const headers = ['A', 'B'];
  const rows = [{ A: 'x,y', B: 'say "hi"\nthere' }];
  const back = C.parseCSV(C.toCSV(headers, rows));
  assert.strictEqual(back.rows[0].A, 'x,y');
  assert.strictEqual(back.rows[0].B, 'say "hi"\nthere');
});

test('normalizers', () => {
  assert.deepStrictEqual(C.normalize('email', ' A@B.com; c@d.com '), ['a@b.com', 'c@d.com']);
  assert.deepStrictEqual(C.normalize('email', 'not-an-email'), []);
  assert.deepStrictEqual(C.normalize('phone', '+91 (98765) 43210'), ['9876543210']);
  assert.deepStrictEqual(C.normalize('phone', '12345'), []);
  assert.deepStrictEqual(C.normalize('domain', 'https://www.Acme.com/about?x=1'), ['acme.com']);
  assert.deepStrictEqual(C.normalize('domain', 'priya@acme.com'), ['acme.com']);
  assert.deepStrictEqual(C.normalize('domain', 'priya@gmail.com'), []);
  assert.deepStrictEqual(C.normalize('name', 'The Acme, Inc.'), ['acme']);
  assert.deepStrictEqual(C.normalize('name', 'Zoë  O\'Brien'), ['zoe o brien']);
  assert.deepStrictEqual(C.normalize('number', '$1,200.50'), ['1200.5']);
  assert.deepStrictEqual(C.normalize('number', 'abc'), []);
});

test('contacts: matches by email, secondary email, name+company and phone; chains join into one group', () => {
  const rows = [
    c(1, 'Priya', 'Sharma', 'priya@acme.com', '', 'Acme Inc', '', '2024-01-01'),
    c(2, 'Priya', 'Sharma', 'priya.s@gmail.com', '', 'ACME', '', '2024-03-01'),          // name+company with #1
    c(3, 'P', 'S', 'other@x.com', 'priya.s@gmail.com', '', '', '2024-05-01'),             // secondary email with #2
    c(4, 'Raj', 'Kumar', 'raj@foo.com', '', 'Foo', '+91 99999 11111', '2024-02-01'),
    c(5, 'Rajesh', 'K', 'rk@foo.com', '', 'Foo', '099999 11111', '2024-02-02'),           // phone with #4
    c(6, 'Solo', 'Person', 'solo@z.com', '', 'Z', '', '2024-02-02'),
  ];
  const { groups, stats } = C.findDuplicateGroups(rows, { idColumn: 'Record ID', rules: contactRules });
  assert.strictEqual(groups.length, 2);
  const ids = groups.map((g) => g.rows.map((r) => r['Record ID']).sort().join(','));
  assert.deepStrictEqual(ids.sort(), ['1,2,3', '4,5']);
  assert.strictEqual(stats.duplicateCount, 3);
  assert.ok(groups.find((g) => g.rows.length === 3).reasons.some((r) => r.startsWith('Same name and company')));
});

test('blank and placeholder values never match each other', () => {
  const rows = [
    c(1, 'A', 'B', 'a@x.com', '', '', 'N/A', ''),
    c(2, 'C', 'D', 'c@x.com', '', '', 'n/a', ''),
    c(3, 'E', 'F', 'e@x.com', '', '', '', ''),
    c(4, 'G', 'H', 'g@x.com', '', '', '', ''),
  ];
  const { groups } = C.findDuplicateGroups(rows, { idColumn: 'Record ID', rules: contactRules });
  assert.strictEqual(groups.length, 0);
});

test('bad, missing and repeated IDs are skipped and counted', () => {
  const rows = [
    c(1, 'A', 'B', 'a@x.com', '', '', '', ''),
    c('', 'A', 'B', 'a@x.com', '', '', '', ''),
    c('abc', 'A', 'B', 'a@x.com', '', '', '', ''),
    c(1, 'A', 'B', 'a@x.com', '', '', '', ''),
    c(2, 'A', 'B', 'a@x.com', '', '', '', ''),
  ];
  const { groups, stats } = C.findDuplicateGroups(rows, { idColumn: 'Record ID', rules: contactRules });
  assert.strictEqual(stats.skippedNoId, 1);
  assert.strictEqual(stats.skippedBadId, 1);
  assert.strictEqual(stats.skippedRepeatId, 1);
  assert.strictEqual(groups.length, 1);
  assert.strictEqual(groups[0].rows.length, 2);
});

test('companies: domain and normalised name', () => {
  const rows = [
    { 'Record ID': '10', 'Company name': 'Acme Inc.', 'Company Domain Name': 'acme.com' },
    { 'Record ID': '11', 'Company name': 'Acme Incorporated', 'Company Domain Name': 'www.acme.com' },
    { 'Record ID': '12', 'Company name': 'Globex Ltd', 'Company Domain Name': 'globex.com' },
    { 'Record ID': '13', 'Company name': 'GLOBEX LIMITED', 'Company Domain Name': '' },
  ];
  const rules = [
    { label: 'Same domain', mode: 'all', fields: [{ column: 'Company Domain Name', norm: 'domain' }] },
    { label: 'Same name', mode: 'all', fields: [{ column: 'Company name', norm: 'name' }] },
  ];
  const { groups } = C.findDuplicateGroups(rows, { idColumn: 'Record ID', rules });
  assert.strictEqual(groups.length, 2);
});

test('deals: same name and same amount only', () => {
  const rows = [
    { 'Record ID': '1', 'Deal Name': 'Acme - Renewal', Amount: '$5,000' },
    { 'Record ID': '2', 'Deal Name': 'acme - renewal', Amount: '5000' },
    { 'Record ID': '3', 'Deal Name': 'Acme - Renewal', Amount: '9000' },
  ];
  const rules = [{ label: 'Same deal', mode: 'all', fields: [{ column: 'Deal Name', norm: 'name' }, { column: 'Amount', norm: 'number' }] }];
  const { groups } = C.findDuplicateGroups(rows, { idColumn: 'Record ID', rules });
  assert.strictEqual(groups.length, 1);
  assert.deepStrictEqual(groups[0].rows.map((r) => r['Record ID']), ['1', '2']);
});

test('large groups are flagged', () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ 'Record ID': String(i + 1), Email: 'same@x.com' }));
  const rules = [{ label: 'Email', mode: 'any', fields: [{ column: 'Email', norm: 'email' }] }];
  const { groups } = C.findDuplicateGroups(rows, { idColumn: 'Record ID', rules });
  assert.strictEqual(groups.length, 1);
  assert.strictEqual(groups[0].large, true);
});

test('pickKeeper: oldest by date, fallback lowest ID, or most complete', () => {
  const rows = [
    { 'Record ID': '30', 'Create Date': '2024-05-01', A: 'x', B: 'y', C: 'z' },
    { 'Record ID': '20', 'Create Date': '2024-01-01', A: 'x', B: '', C: '' },
    { 'Record ID': '10', 'Create Date': '2024-09-01', A: '', B: '', C: '' },
  ];
  const o = { idColumn: 'Record ID', createColumn: 'Create Date' };
  assert.strictEqual(C.pickKeeper(rows, { ...o, strategy: 'oldest' }), 1);
  assert.strictEqual(C.pickKeeper(rows, { idColumn: 'Record ID', strategy: 'oldest' }), 2); // no date column: lowest ID
  assert.strictEqual(C.pickKeeper(rows, { ...o, strategy: 'complete' }), 0);
  const bad = rows.map((r, i) => (i === 0 ? { ...r, 'Create Date': 'garbage' } : r));
  assert.strictEqual(C.pickKeeper(bad, { ...o, strategy: 'oldest' }), 2); // unparseable date: lowest ID
});
