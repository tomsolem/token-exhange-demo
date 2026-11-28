'use strict';

// Plain JS implementation of the OAuth 2.0 authorization code flow with PKCE against
// Microsoft Entra ID (no external libraries). The resulting Entra access token is sent
// to the gateway, which exchanges it at Keycloak for a Keycloak token.

const STORAGE_KEY = 'entra-tokens';
const PKCE_KEY = 'entra-pkce';
const redirectUri = window.location.origin + '/';

let config;

const $ = (id) => document.getElementById(id);

function base64UrlEncode(bytes) {
  let str = '';
  bytes.forEach((b) => { str += String.fromCharCode(b); });
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomString(size = 32) {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(size)));
}

async function sha256(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return base64UrlEncode(new Uint8Array(digest));
}

function decodeJwt(token) {
  try {
    const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = decodeURIComponent(
      atob(payload).split('').map((c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0')).join(''),
    );
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function authority() {
  return `https://login.microsoftonline.com/${config.tenantId}/oauth2/v2.0`;
}

function getTokens() {
  const tokens = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || 'null');
  if (!tokens) return null;
  if (tokens.expiresAt <= Date.now()) {
    sessionStorage.removeItem(STORAGE_KEY);
    return null;
  }
  return tokens;
}

async function login() {
  const verifier = randomString(48);
  const state = randomString(16);
  sessionStorage.setItem(PKCE_KEY, JSON.stringify({ verifier, state }));

  const params = new URLSearchParams({
    client_id: config.clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    response_mode: 'query',
    scope: `openid profile ${config.apiScope}`,
    state,
    code_challenge: await sha256(verifier),
    code_challenge_method: 'S256',
  });
  window.location.assign(`${authority()}/authorize?${params}`);
}

function logout() {
  const tokens = getTokens();
  sessionStorage.removeItem(STORAGE_KEY);
  const params = new URLSearchParams({ post_logout_redirect_uri: redirectUri });
  if (tokens && tokens.idToken) params.set('id_token_hint', tokens.idToken);
  window.location.assign(`${authority()}/logout?${params}`);
}

async function handleRedirect() {
  const url = new URL(window.location.href);
  const code = url.searchParams.get('code');
  const error = url.searchParams.get('error');
  if (!code && !error) return;

  window.history.replaceState({}, document.title, url.pathname);
  if (error) {
    throw new Error(`${error}: ${url.searchParams.get('error_description') || ''}`);
  }

  const pkce = JSON.parse(sessionStorage.getItem(PKCE_KEY) || 'null');
  sessionStorage.removeItem(PKCE_KEY);
  if (!pkce || pkce.state !== url.searchParams.get('state')) {
    throw new Error('Invalid state - please sign in again.');
  }

  const res = await fetch(`${authority()}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: config.clientId,
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      code_verifier: pkce.verifier,
      scope: `openid profile ${config.apiScope}`,
    }),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error_description || json.error || 'Token request failed');

  sessionStorage.setItem(STORAGE_KEY, JSON.stringify({
    accessToken: json.access_token,
    idToken: json.id_token,
    expiresAt: Date.now() + (Number(json.expires_in) - 30) * 1000,
  }));
}

function render() {
  const tokens = getTokens();
  const signedIn = !!tokens;
  $('login-btn').hidden = signedIn;
  $('logout-btn').hidden = !signedIn;
  $('entra-token-details').hidden = !signedIn;

  if (signedIn) {
    const idClaims = decodeJwt(tokens.idToken) || {};
    const atClaims = decodeJwt(tokens.accessToken) || {};
    $('user-status').textContent =
      `Signed in as ${idClaims.name || atClaims.name || ''} (${idClaims.preferred_username || atClaims.preferred_username || atClaims.oid})`;
    $('entra-token-claims').textContent = JSON.stringify(atClaims, null, 2);
  } else {
    $('user-status').textContent = 'Not signed in.';
  }
}

function showResult(status, ok, body) {
  $('result').hidden = false;
  $('result-status').textContent = status;
  $('result-status').className = ok ? 'ok' : 'error';
  $('result-body').textContent = typeof body === 'string' ? body : JSON.stringify(body, null, 2);
}

async function callApi(path, withToken) {
  const headers = {};
  const tokens = getTokens();
  if (withToken && tokens) headers.Authorization = 'Bearer ' + tokens.accessToken;
  try {
    const res = await fetch(path, { headers });
    const text = await res.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    showResult(`GET ${path} \u2192 ${res.status} ${res.statusText}`, res.ok, body);
  } catch (err) {
    showResult(`GET ${path} failed`, false, err.message);
  }
}

async function init() {
  config = await (await fetch('/config.json')).json();

  $('login-btn').addEventListener('click', () => login());
  $('logout-btn').addEventListener('click', () => logout());
  $('public-btn').addEventListener('click', () => callApi('/api/public', false));
  $('protected-btn').addEventListener('click', () => callApi('/api/protected', true));

  const placeholder = /^(0{8}-0{4}-0{4}-0{4}-0{12})?$/;
  if (placeholder.test(config.tenantId) || placeholder.test(config.clientId)) {
    showResult('Configuration missing', false,
      'Set ENTRA_TENANT_ID and ENTRA_FRONTEND_CLIENT_ID in .env (see README) and run "docker compose up -d".');
  }

  try {
    await handleRedirect();
  } catch (err) {
    showResult('Sign-in failed', false, err.message);
  }
  render();
}

init();
