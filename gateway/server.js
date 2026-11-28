'use strict';

// Minimal API gateway.
//  - GET /api/public    -> forwarded to the backend as-is (no token needed)
//  - GET /api/protected -> requires an Entra ID access token. The gateway exchanges it
//                          at Keycloak (RFC 8693 token exchange, external -> internal)
//                          for a Keycloak access token and forwards the call to the
//                          backend with the Keycloak token.

const http = require('node:http');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 8081);
const BACKEND_URL = process.env.BACKEND_URL || 'http://backend:8082';
const KEYCLOAK_TOKEN_URL =
  process.env.KEYCLOAK_TOKEN_URL || 'http://keycloak:8080/realms/demo/protocol/openid-connect/token';
const CLIENT_ID = process.env.GATEWAY_CLIENT_ID || 'gateway';
const CLIENT_SECRET = process.env.GATEWAY_CLIENT_SECRET;
const SUBJECT_ISSUER = process.env.KEYCLOAK_IDP_ALIAS || 'entra';
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || 'http://localhost:3000';
// Client ID of the "Backend API" Entra app registration. Keycloak verifies the signature,
// issuer and expiry of the Entra token but ignores its audience for JWT subject tokens,
// so the gateway only forwards tokens that were issued for this API.
const ENTRA_API_AUDIENCE = process.env.ENTRA_API_AUDIENCE;

if (!CLIENT_SECRET) {
  console.error('GATEWAY_CLIENT_SECRET is required');
  process.exit(1);
}

function hasExpectedAudience(token) {
  if (!ENTRA_API_AUDIENCE) return true;
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    return aud.includes(ENTRA_API_AUDIENCE) || aud.includes(`api://${ENTRA_API_AUDIENCE}`);
  } catch {
    return false;
  }
}

// Cache exchanged tokens (keyed by a hash of the subject token) until shortly before they expire.
const tokenCache = new Map();

async function exchangeToken(subjectToken) {
  const cacheKey = crypto.createHash('sha256').update(subjectToken).digest('hex');
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.accessToken;

  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    subject_token: subjectToken,
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
    subject_issuer: SUBJECT_ISSUER,
    requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
  });

  const res = await fetch(KEYCLOAK_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    const err = new Error(json.error_description || json.error || `Token exchange failed (${res.status})`);
    err.details = json;
    throw err;
  }

  const ttlMs = Math.max(0, (Number(json.expires_in) || 60) - 30) * 1000;
  tokenCache.set(cacheKey, { accessToken: json.access_token, expiresAt: Date.now() + ttlMs });
  for (const [key, value] of tokenCache) {
    if (value.expiresAt <= Date.now()) tokenCache.delete(key);
  }
  return json.access_token;
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body, null, 2));
}

async function forward(res, path, headers = {}) {
  const upstream = await fetch(`${BACKEND_URL}${path}`, { headers });
  const text = await upstream.text();
  res.writeHead(upstream.status, {
    'Content-Type': upstream.headers.get('content-type') || 'application/json',
  });
  res.end(text);
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  const { pathname } = new URL(req.url, 'http://gateway');

  try {
    if (req.method === 'GET' && pathname === '/health') {
      return send(res, 200, { status: 'ok' });
    }

    if (req.method === 'GET' && pathname === '/api/public') {
      return await forward(res, '/public');
    }

    if (req.method === 'GET' && pathname === '/api/protected') {
      const match = (req.headers.authorization || '').match(/^Bearer\s+(\S+)$/i);
      if (!match) {
        return send(res, 401, { error: 'unauthorized', message: 'Missing Entra ID bearer token' });
      }

      if (!hasExpectedAudience(match[1])) {
        return send(res, 401, {
          error: 'invalid_token',
          message: `Entra ID token was not issued for the backend API (expected audience ${ENTRA_API_AUDIENCE})`,
        });
      }

      let keycloakToken;
      try {
        keycloakToken = await exchangeToken(match[1]);
      } catch (err) {
        console.warn('token exchange failed:', err.message, err.details || '');
        return send(res, 401, { error: 'token_exchange_failed', message: err.message, details: err.details });
      }

      return await forward(res, '/protected', { Authorization: ['Bearer', keycloakToken].join(' ') });
    }

    return send(res, 404, { error: 'not_found' });
  } catch (err) {
    console.error('gateway error:', err);
    return send(res, 502, { error: 'bad_gateway', message: err.message });
  }
});

server.listen(PORT, () => {
  console.log(`gateway listening on :${PORT} (backend=${BACKEND_URL}, keycloak=${KEYCLOAK_TOKEN_URL})`);
});
