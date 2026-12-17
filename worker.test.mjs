import test from 'node:test';
import assert from 'node:assert';
import worker from '../worker/src/index.js';

const ENV = { ALLOWED_ORIGINS: 'https://me.github.io,http://localhost:8000' };
const ORIGIN = 'https://me.github.io';

function withFetch(handler, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push({ url, init }); return handler(url, init); };
  return Promise.resolve(fn(calls)).finally(() => { globalThis.fetch = real; });
}

const req = (path, init = {}, origin = ORIGIN) =>
  new Request('https://relay.example' + path, { ...init, headers: { Origin: origin, ...(init.headers || {}) } });

test('rejects unknown origins and missing origin', async () => {
  const a = await worker.fetch(req('/check?objectType=contacts', {}, 'https://evil.example'), ENV);
  assert.strictEqual(a.status, 403);
  assert.strictEqual(a.headers.get('Access-Control-Allow-Origin'), null);
  const b = await worker.fetch(new Request('https://relay.example/check'), ENV);
  assert.strictEqual(b.status, 403);
});

test('preflight returns CORS headers for allowed origin', async () => {
  const r = await worker.fetch(req('/merge', { method: 'OPTIONS' }), ENV);
  assert.strictEqual(r.status, 204);
  assert.strictEqual(r.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.match(r.headers.get('Access-Control-Allow-Headers'), /X-HubSpot-Token/);
});

test('merge forwards the right call to HubSpot with the user token', async () => {
  await withFetch(() => new Response('{"id":"1"}', { status: 200 }), async (calls) => {
    const r = await worker.fetch(req('/merge', {
      method: 'POST',
      headers: { 'X-HubSpot-Token': 'pat-abc', 'Content-Type': 'application/json' },
      body: JSON.stringify({ objectType: 'deals', primaryObjectId: '11', objectIdToMerge: '22' }),
    }), ENV);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers.get('Access-Control-Allow-Origin'), ORIGIN);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].url, 'https://api.hubapi.com/crm/v3/objects/deals/merge');
    assert.strictEqual(calls[0].init.method, 'POST');
    assert.strictEqual(calls[0].init.headers.Authorization, 'Bearer pat-abc');
    assert.deepStrictEqual(JSON.parse(calls[0].init.body), { primaryObjectId: '11', objectIdToMerge: '22' });
  });
});

test('merge passes HubSpot errors and Retry-After back to the page', async () => {
  await withFetch(() => new Response('{"message":"slow down"}', { status: 429, headers: { 'Retry-After': '7' } }), async () => {
    const r = await worker.fetch(req('/merge', {
      method: 'POST',
      headers: { 'X-HubSpot-Token': 'pat-abc' },
      body: JSON.stringify({ objectType: 'contacts', primaryObjectId: '1', objectIdToMerge: '2' }),
    }), ENV);
    assert.strictEqual(r.status, 429);
    assert.strictEqual(r.headers.get('Retry-After'), '7');
    assert.match(r.headers.get('Access-Control-Expose-Headers'), /Retry-After/);
  });
});

test('merge validates input and never calls HubSpot for bad requests', async () => {
  await withFetch(() => new Response('{}'), async (calls) => {
    const post = (body, token = 'pat-abc') => worker.fetch(req('/merge', {
      method: 'POST', headers: token ? { 'X-HubSpot-Token': token } : {}, body: typeof body === 'string' ? body : JSON.stringify(body),
    }), ENV);
    assert.strictEqual((await post({ objectType: 'contacts', primaryObjectId: '1', objectIdToMerge: '2' }, '')).status, 401);
    assert.strictEqual((await post({ objectType: '../../x', primaryObjectId: '1', objectIdToMerge: '2' })).status, 400);
    assert.strictEqual((await post({ objectType: 'contacts', primaryObjectId: 'a', objectIdToMerge: '2' })).status, 400);
    assert.strictEqual((await post({ objectType: 'contacts', primaryObjectId: '5', objectIdToMerge: '5' })).status, 400);
    assert.strictEqual((await post('not json')).status, 400);
    assert.strictEqual(calls.length, 0);
  });
});

test('check route reads one record of the chosen object; unknown routes 404', async () => {
  await withFetch(() => new Response('{"results":[]}', { status: 200 }), async (calls) => {
    const ok = await worker.fetch(req('/check?objectType=2-1234567', { headers: { 'X-HubSpot-Token': 'pat-abc' } }), ENV);
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(calls[0].url, 'https://api.hubapi.com/crm/v3/objects/2-1234567?limit=1');
    const nf = await worker.fetch(req('/nope', { headers: { 'X-HubSpot-Token': 'pat-abc' } }), ENV);
    assert.strictEqual(nf.status, 404);
  });
});

test('network failure to HubSpot becomes a clean 502', async () => {
  await withFetch(() => { throw new Error('boom'); }, async () => {
    const r = await worker.fetch(req('/merge', {
      method: 'POST', headers: { 'X-HubSpot-Token': 'pat-abc' },
      body: JSON.stringify({ objectType: 'contacts', primaryObjectId: '1', objectIdToMerge: '2' }),
    }), ENV);
    assert.strictEqual(r.status, 502);
  });
});
