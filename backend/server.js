'use strict';

// Simple backend API with a public and a protected endpoint.
// The protected endpoint only accepts access tokens issued by Keycloak
// (i.e. tokens produced by the gateway's token exchange), never Entra ID tokens.

const http = require('node:http');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 8082);
const KEYCLOAK_ISSUER = process.env.KEYCLOAK_ISSUER || 'http://localhost:8080/realms/demo';
const KEYCLOAK_JWKS_URL =
  process.env.KEYCLOAK_JWKS_URL || 'http://keycloak:8080/realms/demo/protocol/openid-connect/certs';
const EXPECTED_AUDIENCE = process.env.EXPECTED_AUDIENCE || 'backend';
const CLOCK_SKEW_SECONDS = 30;

let jwksCache = { keys: new Map(), fetchedAt: 0 };

async function getSigningKey(kid) {
  const stale = Date.now() - jwksCache.fetchedAt > 5 * 60 * 1000;
  if (stale || !jwksCache.keys.has(kid)) {
    const res = await fetch(KEYCLOAK_JWKS_URL);
    if (!res.ok) throw new Error(`Unable to fetch JWKS (${res.status})`);
    const { keys } = await res.json();
    const map = new Map();
    for (const jwk of keys) {
      if (jwk.use === 'enc') continue;
      map.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
    }
    jwksCache = { keys: map, fetchedAt: Date.now() };
  }
  const key = jwksCache.keys.get(kid);
  if (!key) throw new Error('Unknown signing key');
  return key;
}

function b64urlJson(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

async function verifyToken(token) {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('Malformed token');
  const header = b64urlJson(parts[0]);
  const payload = b64urlJson(parts[1]);

  if (header.alg !== 'RS256') throw new Error(`Unsupported alg ${header.alg}`);
  const key = await getSigningKey(header.kid);
  const valid = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${parts[0]}.${parts[1]}`),
    key,
    Buffer.from(parts[2], 'base64url'),
  );
  if (!valid) throw new Error('Invalid signature');

  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp + CLOCK_SKEW_SECONDS < now) throw new Error('Token expired');
  if (typeof payload.nbf === 'number' && payload.nbf - CLOCK_SKEW_SECONDS > now) throw new Error('Token not yet valid');
  if (payload.iss !== KEYCLOAK_ISSUER) throw new Error(`Unexpected issuer ${payload.iss}`);
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(EXPECTED_AUDIENCE)) throw new Error(`Token audience does not include ${EXPECTED_AUDIENCE}`);
  return payload;
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body, null, 2));
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://backend');

  if (req.method === 'GET' && pathname === '/health') {
    return send(res, 200, { status: 'ok' });
  }

  if (req.method === 'GET' && pathname === '/public') {
    return send(res, 200, {
      endpoint: '/public',
      message: 'Hello from the backend! This endpoint is public - no token required.',
      time: new Date().toISOString(),
    });
  }

  if (req.method === 'GET' && pathname === '/protected') {
    const auth = req.headers.authorization || '';
    const match = auth.match(/^Bearer\s+(\S+)$/i);
    if (!match) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return send(res, 401, { error: 'unauthorized', message: 'Missing bearer token' });
    }
    try {
      const claims = await verifyToken(match[1]);
      return send(res, 200, {
        endpoint: '/protected',
        message: `Hello ${claims.preferred_username || claims.sub}! You reached the protected endpoint with a Keycloak token.`,
        token: {
          iss: claims.iss,
          aud: claims.aud,
          azp: claims.azp,
          sub: claims.sub,
          preferred_username: claims.preferred_username,
          email: claims.email,
          name: claims.name,
          exp: claims.exp,
        },
        time: new Date().toISOString(),
      });
    } catch (err) {
      res.setHeader('WWW-Authenticate', ['Bearer', 'error="invalid_token"'].join(' '));
      return send(res, 401, { error: 'invalid_token', message: err.message });
    }
  }

  return send(res, 404, { error: 'not_found' });
});

server.listen(PORT, () => {
  console.log(`backend listening on :${PORT} (issuer=${KEYCLOAK_ISSUER}, audience=${EXPECTED_AUDIENCE})`);
});
