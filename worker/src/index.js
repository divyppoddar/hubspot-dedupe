/**
 * HubSpot Dedupe relay (Cloudflare Worker)
 *
 * Why this exists: HubSpot's API does not accept calls made directly from a web page
 * (the browser blocks them). This Worker sits in the middle: the page calls the Worker,
 * the Worker calls HubSpot with the token the user typed in, and passes the answer back.
 *
 * What it does NOT do: store tokens, store contact data, or log request bodies.
 * The token is used for the one request it arrives with and then dropped.
 *
 * Routes
 *   GET  /check?objectType=contacts   -> checks the token can read that object type
 *   POST /merge                       -> body { objectType, primaryObjectId, objectIdToMerge }
 *
 * The token is sent in the X-HubSpot-Token request header.
 */

const HUBSPOT = 'https://api.hubapi.com';
// HubSpot's merge endpoint: POST {HUBSPOT}{OBJECTS_BASE}/{objectType}/merge
// HubSpot also has a newer date-versioned path (/crm/objects/2026-09/{objectType}/merge).
// If v3 is ever retired, change this one line.
const OBJECTS_BASE = '/crm/v3/objects';

const OBJECT_TYPE = /^[A-Za-z0-9_-]{1,64}$/; // contacts, deals, 2-1234567, p12345_pets ...
const RECORD_ID = /^\d{1,20}$/;

function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-HubSpot-Token',
    'Access-Control-Expose-Headers': 'Retry-After',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function json(status, body, origin, extra) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(origin), ...(extra || {}) },
  });
}

function readToken(request) {
  const t = (request.headers.get('X-HubSpot-Token') || '').trim();
  if (!t || t.length > 600 || /\s/.test(t)) return null;
  return t;
}

// Relay one call to HubSpot and hand back its status and body unchanged.
async function relay(path, init, token, origin) {
  let upstream;
  try {
    upstream = await fetch(HUBSPOT + path, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    });
  } catch (e) {
    return json(502, { message: 'Could not reach HubSpot.' }, origin);
  }
  const text = await upstream.text();
  const extra = {};
  const retryAfter = upstream.headers.get('Retry-After');
  if (retryAfter) extra['Retry-After'] = retryAfter;
  return new Response(text, {
    status: upstream.status,
    headers: { 'Content-Type': upstream.headers.get('Content-Type') || 'application/json', ...corsHeaders(origin), ...extra },
  });
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = allowedOrigins(env);

    if (!origin || !allowed.includes(origin)) {
      return new Response(JSON.stringify({ message: 'Origin not allowed.' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    const url = new URL(request.url);
    const token = readToken(request);

    if (url.pathname === '/check' && request.method === 'GET') {
      if (!token) return json(401, { message: 'Missing token.' }, origin);
      const objectType = url.searchParams.get('objectType') || '';
      if (!OBJECT_TYPE.test(objectType)) return json(400, { message: 'Invalid object type.' }, origin);
      return relay(`${OBJECTS_BASE}/${objectType}?limit=1`, { method: 'GET' }, token, origin);
    }

    if (url.pathname === '/merge' && request.method === 'POST') {
      if (!token) return json(401, { message: 'Missing token.' }, origin);
      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json(400, { message: 'Body must be JSON.' }, origin);
      }
      const { objectType, primaryObjectId, objectIdToMerge } = body || {};
      if (!OBJECT_TYPE.test(String(objectType || ''))) return json(400, { message: 'Invalid object type.' }, origin);
      if (!RECORD_ID.test(String(primaryObjectId || '')) || !RECORD_ID.test(String(objectIdToMerge || ''))) {
        return json(400, { message: 'Record IDs must be numbers.' }, origin);
      }
      if (String(primaryObjectId) === String(objectIdToMerge)) {
        return json(400, { message: 'Cannot merge a record into itself.' }, origin);
      }
      return relay(
        `${OBJECTS_BASE}/${objectType}/merge`,
        { method: 'POST', body: JSON.stringify({ primaryObjectId: String(primaryObjectId), objectIdToMerge: String(objectIdToMerge) }) },
        token,
        origin
      );
    }

    return json(404, { message: 'Not found.' }, origin);
  },
};
