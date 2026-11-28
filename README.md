# token-exhange-demo

Keycloak token exchange demo with **Microsoft Entra ID** as identity provider, running with Docker Compose.

```
 ┌──────────┐  1. login (auth code + PKCE)   ┌──────────────┐
 │ frontend │ ─────────────────────────────▶ │ Entra ID     │
 │ :3000    │ ◀── Entra access token ─────── │              │
 └────┬─────┘     (aud = backend API app)    └──────▲───────┘
      │ 2. GET /api/protected                       │ JWKS (signature check)
      │    Authorization: Bearer <Entra token>      │
 ┌────▼─────┐  3. token exchange (RFC 8693)  ┌──────┴───────┐
 │ gateway  │ ─────────────────────────────▶ │ keycloak     │
 │ :8081    │ ◀── Keycloak access token ──── │ :8080        │
 └────┬─────┘     (aud = backend)            └──────▲───────┘
      │ 4. GET /protected                           │ JWKS
      │    Authorization: Bearer <Keycloak token>   │
 ┌────▼─────┐                                       │
 │ backend  │ ──────────────────────────────────────┘
 │ :8082    │
 └──────────┘
```

| Service           | Description |
|-------------------|-------------|
| `frontend`        | nginx serving a plain HTML/CSS/JS page. Signs the user in with Entra ID (authorization code + PKCE, no libraries) and has two buttons that call the public and protected backend endpoints through the gateway (`/api/*` is proxied to the gateway). |
| `gateway`         | Minimal Node.js API gateway. `/api/public` is forwarded as-is. `/api/protected` takes the Entra ID access token, exchanges it at Keycloak for a Keycloak token and calls the backend with it. |
| `backend`         | Minimal Node.js API. `/public` is open, `/protected` only accepts Keycloak tokens (signature, issuer, expiry and `aud=backend` are validated). |
| `keycloak`        | Keycloak 26.5 with realm `demo` (imported from `keycloak/realm-demo.json`): identity provider `entra` (Entra ID login), confidential client `gateway` (token exchange) and bearer-only client `backend`. |
| `keycloak-config` | One-shot job (`keycloak/configure-token-exchange.sh`) that grants the `gateway` client the *token-exchange* permission on the `entra` identity provider. |

> External-to-internal token exchange is a Keycloak **preview** feature (legacy token exchange v1), enabled with
> `--features=token-exchange:v1,admin-fine-grained-authz:v1`. Do not use this demo configuration in production.

## Entra ID app registrations

The demo uses **three** app registrations in your Entra ID tenant:

| # | App registration | Type | Used by | Purpose |
|---|------------------|------|---------|---------|
| 1 | `token-exchange-demo-keycloak` | Web (confidential, client secret) | Keycloak `entra` identity provider | Lets users sign in to Keycloak with Entra ID (browser login, e.g. the account console). |
| 2 | `token-exchange-demo-frontend` | Single-page application (public client) | `frontend` | Signs users in with auth code + PKCE and requests an access token for the backend API. |
| 3 | `token-exchange-demo-api` | API (exposes a scope) | `gateway` / Keycloak | Represents the backend API in Entra ID. The frontend's Entra access token is issued **for this app** and is the token the gateway exchanges. |

**Why a separate API app registration?** An access token is only meaningful (and verifiable) for the resource it was
issued for. Tokens Entra ID issues for Microsoft Graph cannot be validated by third parties, so the frontend must
request a token for *your own* API. The API app registration gives that token a proper audience
(`aud = <API client id>`), a v2 issuer (`https://login.microsoftonline.com/<tenant>/v2.0`) that matches the Keycloak
identity provider configuration, and lets the gateway reject Entra tokens that were not issued for this API.

### Option A – automated (Azure CLI)

```bash
az login --tenant <your-tenant-id>
./entra/setup-app-registrations.sh
```

The script creates the three app registrations (see below for the exact settings) and writes `.env` with
all IDs and the Keycloak broker client secret. Optional environment variables: `APP_PREFIX`,
`FRONTEND_URL` (default `http://localhost:3000`), `KEYCLOAK_URL` (default `http://localhost:8080`).

### Option B – manual (Azure portal → Microsoft Entra ID → App registrations)

**3. Backend API (`token-exchange-demo-api`)** – create this one first
- Supported account types: *Accounts in this organizational directory only*.
- *Expose an API*: set Application ID URI to `api://<API client id>` and add scope `access_as_user`
  (who can consent: *Admins and users*).
- *Manifest*: set `"requestedAccessTokenVersion": 2` (`accessTokenAcceptedVersion` in the legacy manifest)
  so Entra issues v2 tokens with issuer `https://login.microsoftonline.com/<tenant>/v2.0`.
- Optional: *Token configuration* → add optional claim `email` to the access token.
- After creating the frontend app: *Expose an API* → *Add a client application* → frontend client id
  with the `access_as_user` scope (pre-authorization, so users don't get a consent prompt).

**2. Frontend SPA (`token-exchange-demo-frontend`)**
- *Authentication* → *Add a platform* → **Single-page application**, redirect URI `http://localhost:3000/`.
- *API permissions* → *Add a permission* → *My APIs* → `token-exchange-demo-api` → `access_as_user`.
- No client secret (public client, PKCE).

**1. Keycloak broker (`token-exchange-demo-keycloak`)**
- *Authentication* → *Add a platform* → **Web**, redirect URI
  `http://localhost:8080/realms/demo/broker/entra/endpoint`.
- *Certificates & secrets* → new client secret.
- *API permissions*: Microsoft Graph delegated `openid`, `profile`, `email`, `User.Read`.
- Optional: *Token configuration* → add optional claim `email` to the ID token.

Then copy `.env.example` to `.env` and fill in:

| Variable | Value |
|----------|-------|
| `ENTRA_TENANT_ID` | Directory (tenant) ID |
| `ENTRA_KEYCLOAK_CLIENT_ID` / `ENTRA_KEYCLOAK_CLIENT_SECRET` | App registration 1 |
| `ENTRA_FRONTEND_CLIENT_ID` | App registration 2 |
| `ENTRA_API_CLIENT_ID` | App registration 3 (`ENTRA_API_SCOPE` defaults to `api://<id>/access_as_user`) |
| `GATEWAY_CLIENT_SECRET` | Secret for the Keycloak `gateway` client (any random value) |

## Run

```bash
docker compose up -d --build
```

- Frontend: http://localhost:3000 – sign in, then click *Call public endpoint* / *Call protected endpoint*.
  The protected response shows the claims of the **Keycloak** token the backend received (`iss` = Keycloak,
  `azp` = `gateway`, `aud` contains `backend`).
- Keycloak admin console: http://localhost:8080/admin (`admin` / `admin`).
- Keycloak browser login via Entra ID (app registration 1): http://localhost:8080/realms/demo/account →
  *Microsoft Entra ID*.

Stop and remove everything with `docker compose down -v`.

## How the token exchange works

The gateway calls Keycloak's token endpoint with:

```
grant_type=urn:ietf:params:oauth:grant-type:token-exchange
client_id=gateway
client_secret=<GATEWAY_CLIENT_SECRET>
subject_token=<Entra ID access token>
subject_token_type=urn:ietf:params:oauth:token-type:jwt
subject_issuer=entra
requested_token_type=urn:ietf:params:oauth:token-type:access_token
```

Keycloak validates the Entra token's signature (Entra JWKS), issuer and expiry using the `entra` identity provider
configuration (`validateSignature`, `jwksUrl`, `issuer`; `disableTypeClaimCheck` is set because Entra access
tokens have no `typ` claim), creates/links the user and returns a Keycloak access token for the `gateway` client.
An audience mapper on the `gateway` client adds `backend` to the token's audience, which the backend requires.
Because Keycloak does not check the audience of `jwt` subject tokens, the gateway first verifies that the Entra
token was issued for the backend API app registration (`ENTRA_API_CLIENT_ID`).

## Troubleshooting

- `token_exchange_failed` / `invalid token`: the Entra token is probably a v1 token (issuer
  `https://sts.windows.net/...`) – set `requestedAccessTokenVersion` to `2` on the API app registration.
- `Client not allowed to exchange`: check the `keycloak-config` logs (`docker compose logs keycloak-config`).
- Keycloak logs: `docker compose logs -f keycloak`.
