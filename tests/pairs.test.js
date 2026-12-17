// All data here is made up. Never put real exported contacts in tests.
const test = require('node:test');
const assert = require('node:assert');
const zlib = require('node:zlib');
const C = require('../dedupe-core.js');

const HEAD = ['ID_1', 'ID_2', 'SIMILARITY_SCORE_PERCENTAGE',
  'FIRSTNAME_1', 'FIRSTNAME_2', 'EMAIL_1', 'EMAIL_2', 'CREATEDATE_1', 'CREATEDATE_2',
  'GATE_1_ACCEPTANCE_DATETIME_1', 'GATE_1_ACCEPTANCE_DATETIME_2',
  'HS_ANALYTICS_SOURCE_DATA_1_1', 'HS_ANALYTICS_SOURCE_DATA_1_2'];
const row = (id1, id2, score, f1, f2, created1, created2) => ({
  ID_1: id1, ID_2: id2, SIMILARITY_SCORE_PERCENTAGE: score,
  FIRSTNAME_1: f1, FIRSTNAME_2: f2, EMAIL_1: f1 + '@x.test', EMAIL_2: f2 + '@y.test',
  CREATEDATE_1: created1, CREATEDATE_2: created2,
  GATE_1_ACCEPTANCE_DATETIME_1: '', GATE_1_ACCEPTANCE_DATETIME_2: '',
  HS_ANALYTICS_SOURCE_DATA_1_1: 'a', HS_ANALYTICS_SOURCE_DATA_1_2: 'b',
});
const table = (rows) => ({ headers: HEAD, rows });

test('parseHubspotPairs: not a pairs file -> null', () => {
  assert.equal(C.parseHubspotPairs({ headers: ['Email'], rows: [] }), null);
});

test('parseHubspotPairs: finds properties incl. tricky names, one record per id', () => {
  const p = C.parseHubspotPairs(table([
    row('1', '2', '90', 'ann', 'anne', '1700000000000', '1710000000000'),
    row('2', '3', '70', 'anne', 'annie', '1710000000000', '1720000000000'),
    row('5', '5', '99', 'z', 'z', '', ''),
    row('x', '6', '99', 'z', 'z', '', ''),
  ]));
  assert.deepEqual(p.baseHeaders, ['FIRSTNAME', 'EMAIL', 'CREATEDATE', 'GATE_1_ACCEPTANCE_DATETIME', 'HS_ANALYTICS_SOURCE_DATA_1']);
  assert.equal(p.records.size, 3);
  assert.equal(p.pairs.length, 2);
  assert.equal(p.stats.badRows, 2);
  assert.equal(p.records.get('2').FIRSTNAME, 'anne');
});

test('groupPairs: threshold, chaining, sorting, reasons', () => {
  const p = C.parseHubspotPairs(table([
    row('1', '2', '90', 'ann', 'anne', '1700000000000', '1710000000000'),
    row('2', '3', '85', 'anne', 'annie', '1710000000000', '1720000000000'),
    row('7', '8', '60', 'bob', 'rob', '1700000000000', '1700000000001'),
    row('9', '10', '97', 'cy', 'cyd', '1700000000000', '1700000000001'),
  ]));
  const all = C.groupPairs(p, { minScore: 0 });
  assert.equal(all.stats.groupCount, 3);
  assert.equal(all.stats.recordCount, 7);
  assert.equal(all.stats.duplicateCount, 4);
  assert.equal(all.groups[0].maxScore, 97);
  const chain = all.groups.find((g) => g.rows.length === 3);
  assert.deepEqual(chain.rows.map((r) => r['Record ID']), ['1', '2', '3']);
  assert.match(chain.reasons[0], /90%/);
  assert.equal(chain.rows[1]['HubSpot match %'], '90%');
  assert.equal(chain.rows[0].Created, '2023-11-14');

  const hi = C.groupPairs(p, { minScore: 80 });
  assert.equal(hi.stats.groupCount, 2);
  assert.equal(hi.stats.pairsBelow, 1);
});

test('groupPairs: big groups are flagged', () => {
  const rows = [];
  for (let i = 1; i <= 9; i++) rows.push(row(String(i), String(i + 1), '80', 'a', 'b', '1', '2'));
  const g = C.groupPairs(C.parseHubspotPairs(table(rows)), { minScore: 0 });
  assert.equal(g.groups[0].rows.length, 10);
  assert.equal(g.groups[0].large, true);
});

test('pickKeeper understands epoch milliseconds', () => {
  const rows = [{ 'Record ID': '5', CREATEDATE: '1720000000000' }, { 'Record ID': '9', CREATEDATE: '1700000000000' }];
  assert.equal(C.pickKeeper(rows, { strategy: 'oldest', createColumn: 'CREATEDATE', idColumn: 'Record ID' }), 1);
});

test('readZip: reads deflated and stored files, rejects non-zip', async () => {
  const mk = (name, data, method) => {
    const raw = Buffer.from(data);
    const comp = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const nm = Buffer.from(name);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nm.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(nm.length, 28);
    return { local: Buffer.concat([lh, nm, comp]), central: Buffer.concat([ch, nm]) };
  };
  const files = [mk('a.csv', 'hello,world\n'.repeat(50), 8), mk('b.txt', 'plain', 0)];
  let off = 0; const locals = []; const centrals = [];
  for (const f of files) { f.central.writeUInt32LE(off, 42); off += f.local.length; locals.push(f.local); centrals.push(f.central); }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(2, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(off, 16);
  const zip = Buffer.concat([...locals, cd, eocd]);
  const ab = zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.length);
  const out = await C.readZip(ab);
  assert.deepEqual(out.map((f) => f.name), ['a.csv', 'b.txt']);
  assert.equal(Buffer.from(out[0].bytes).toString(), 'hello,world\n'.repeat(50));
  assert.equal(Buffer.from(out[1].bytes).toString(), 'plain');
  await assert.rejects(() => C.readZip(new TextEncoder().encode('not a zip at all, just text padding..').buffer), /NOT_A_ZIP/);
});
