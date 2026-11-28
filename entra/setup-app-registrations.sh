#!/usr/bin/env bash
# Creates the three Microsoft Entra ID app registrations used by the demo and writes
# their IDs (and the Keycloak broker client secret) to ../.env.
#
#   1. <prefix>-keycloak  - Keycloak broker (confidential web app). Used by the "entra"
#                           identity provider in Keycloak for browser login.
#   2. <prefix>-frontend  - Frontend SPA (public client). Signs users in with the
#                           authorization code flow + PKCE and requests a token for the API.
#   3. <prefix>-api       - Backend API. Exposes the "access_as_user" scope and issues v2
#                           access tokens. These are the tokens the gateway exchanges at Keycloak.
#
# Requirements: Azure CLI (az) logged in with `az login` to the target tenant, and
# permission to create app registrations.
set -euo pipefail

PREFIX="${APP_PREFIX:-token-exchange-demo}"
FRONTEND_URL="${FRONTEND_URL:-http://localhost:3000}"
KEYCLOAK_URL="${KEYCLOAK_URL:-http://localhost:8080}"
REALM="${REALM:-demo}"
IDP_ALIAS="${IDP_ALIAS:-entra}"
ENV_FILE="${ENV_FILE:-$(cd "$(dirname "$0")/.." && pwd)/.env}"

GRAPH_APP_ID="00000003-0000-0000-c000-000000000000"
GRAPH_OPENID="37f7f235-527c-4136-accd-4a02d197296e"
GRAPH_PROFILE="14dad69e-099b-42c9-810b-d002981feec1"
GRAPH_EMAIL="64a6cdd6-aab1-4aaf-94b8-3cc8405e90d0"
GRAPH_USER_READ="e1fe6dd8-ba31-4d61-89e7-88639da4683d"

new_uuid() {
  if command -v uuidgen >/dev/null 2>&1; then uuidgen | tr '[:upper:]' '[:lower:]'; else python3 -c 'import uuid; print(uuid.uuid4())'; fi
}

patch_app() { # <object id> <json body>
  az rest --method PATCH --uri "https://graph.microsoft.com/v1.0/applications/$1" \
    --headers "Content-Type=application/json" --body "$2" >/dev/null
}

create_app() { # <display name> -> prints "<appId> <objectId>"
  az ad app create --display-name "$1" --sign-in-audience AzureADMyOrg --query "[appId, id]" -o tsv | tr '\n\t' '  '
}

TENANT_ID=$(az account show --query tenantId -o tsv)
echo "Tenant: ${TENANT_ID}"

# --- 3. Backend API --------------------------------------------------------------------------
echo "Creating app registration '${PREFIX}-api' ..."
read -r API_APP_ID API_OBJ_ID <<<"$(create_app "${PREFIX}-api")"
SCOPE_ID=$(new_uuid)
az ad app update --id "$API_APP_ID" --identifier-uris "api://${API_APP_ID}"
api_body() { # <pre-authorized app id or empty>
  local preauth=""
  if [ -n "$1" ]; then
    preauth=", \"preAuthorizedApplications\": [{ \"appId\": \"$1\", \"delegatedPermissionIds\": [\"${SCOPE_ID}\"] }]"
  fi
  cat <<EOF
{
  "api": {
    "requestedAccessTokenVersion": 2,
    "oauth2PermissionScopes": [{
      "id": "${SCOPE_ID}",
      "value": "access_as_user",
      "type": "User",
      "isEnabled": true,
      "adminConsentDisplayName": "Access the token exchange demo API",
      "adminConsentDescription": "Allows the app to call the token exchange demo API on behalf of the signed-in user.",
      "userConsentDisplayName": "Access the token exchange demo API",
      "userConsentDescription": "Allows the app to call the token exchange demo API on your behalf."
    }]${preauth}
  },
  "optionalClaims": {
    "accessToken": [{ "name": "email", "essential": false }]
  }
}
EOF
}
patch_app "$API_OBJ_ID" "$(api_body "")"
az ad sp create --id "$API_APP_ID" >/dev/null

# --- 2. Frontend SPA -------------------------------------------------------------------------
echo "Creating app registration '${PREFIX}-frontend' ..."
read -r FRONTEND_APP_ID FRONTEND_OBJ_ID <<<"$(create_app "${PREFIX}-frontend")"
patch_app "$FRONTEND_OBJ_ID" "$(cat <<EOF
{
  "spa": { "redirectUris": ["${FRONTEND_URL}/"] },
  "requiredResourceAccess": [
    { "resourceAppId": "${API_APP_ID}", "resourceAccess": [{ "id": "${SCOPE_ID}", "type": "Scope" }] },
    { "resourceAppId": "${GRAPH_APP_ID}", "resourceAccess": [
      { "id": "${GRAPH_OPENID}", "type": "Scope" },
      { "id": "${GRAPH_PROFILE}", "type": "Scope" }
    ] }
  ]
}
EOF
)"
az ad sp create --id "$FRONTEND_APP_ID" >/dev/null

# Pre-authorize the SPA on the API so users are not asked to consent to access_as_user.
patch_app "$API_OBJ_ID" "$(api_body "$FRONTEND_APP_ID")"

# --- 1. Keycloak broker ----------------------------------------------------------------------
echo "Creating app registration '${PREFIX}-keycloak' ..."
read -r KC_APP_ID KC_OBJ_ID <<<"$(create_app "${PREFIX}-keycloak")"
patch_app "$KC_OBJ_ID" "$(cat <<EOF
{
  "web": { "redirectUris": ["${KEYCLOAK_URL}/realms/${REALM}/broker/${IDP_ALIAS}/endpoint"] },
  "requiredResourceAccess": [
    { "resourceAppId": "${GRAPH_APP_ID}", "resourceAccess": [
      { "id": "${GRAPH_OPENID}", "type": "Scope" },
      { "id": "${GRAPH_PROFILE}", "type": "Scope" },
      { "id": "${GRAPH_EMAIL}", "type": "Scope" },
      { "id": "${GRAPH_USER_READ}", "type": "Scope" }
    ] }
  ],
  "optionalClaims": {
    "idToken": [{ "name": "email", "essential": false }]
  }
}
EOF
)"
az ad sp create --id "$KC_APP_ID" >/dev/null
KC_SECRET=$(az ad app credential reset --id "$KC_APP_ID" --display-name keycloak-broker --years 1 --query password -o tsv)

# --- .env ------------------------------------------------------------------------------------
if [ -f "$ENV_FILE" ]; then
  cp "$ENV_FILE" "${ENV_FILE}.bak"
  echo "Existing ${ENV_FILE} backed up to ${ENV_FILE}.bak"
fi
cat >"$ENV_FILE" <<EOF
ENTRA_TENANT_ID=${TENANT_ID}
ENTRA_KEYCLOAK_CLIENT_ID=${KC_APP_ID}
ENTRA_KEYCLOAK_CLIENT_SECRET=${KC_SECRET}
ENTRA_FRONTEND_CLIENT_ID=${FRONTEND_APP_ID}
ENTRA_API_CLIENT_ID=${API_APP_ID}
ENTRA_API_SCOPE=api://${API_APP_ID}/access_as_user

KEYCLOAK_ADMIN_USER=admin
KEYCLOAK_ADMIN_PASSWORD=admin
GATEWAY_CLIENT_SECRET=$(new_uuid)
EOF
chmod 600 "$ENV_FILE"

cat <<EOF

Done. Values written to ${ENV_FILE}:
  Tenant ID                : ${TENANT_ID}
  1. Keycloak broker app   : ${KC_APP_ID}  (redirect ${KEYCLOAK_URL}/realms/${REALM}/broker/${IDP_ALIAS}/endpoint)
  2. Frontend SPA app      : ${FRONTEND_APP_ID}  (SPA redirect ${FRONTEND_URL}/)
  3. Backend API app       : ${API_APP_ID}  (scope api://${API_APP_ID}/access_as_user)

Start the demo with: docker compose up -d --build
EOF
