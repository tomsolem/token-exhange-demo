#!/bin/bash
# One-shot configuration that cannot be expressed in the realm import file:
# grant the "gateway" client permission to exchange tokens issued by the
# "entra" identity provider (legacy token exchange, external -> internal).
set -euo pipefail

KC_URL="${KEYCLOAK_URL:-http://keycloak:8080}"
REALM="${REALM:-demo}"
IDP_ALIAS="${IDP_ALIAS:-entra}"
CLIENT="${EXCHANGE_CLIENT_ID:-gateway}"
KCADM=/opt/keycloak/bin/kcadm.sh
export HOME=/tmp

echo "Waiting for Keycloak at ${KC_URL} ..."
until "$KCADM" config credentials --server "$KC_URL" --realm master \
  --user "$KC_BOOTSTRAP_ADMIN_USERNAME" --password "$KC_BOOTSTRAP_ADMIN_PASSWORD" >/dev/null 2>&1; do
  sleep 3
done
until "$KCADM" get "realms/${REALM}" --fields realm >/dev/null 2>&1; do
  echo "Waiting for realm ${REALM} ..."
  sleep 3
done

client_uuid() {
  "$KCADM" get clients -r "$REALM" -q clientId="$1" --fields id --format csv --noquotes | head -n1
}

# 1. Enable fine-grained permissions on the identity provider.
"$KCADM" update "identity-provider/instances/${IDP_ALIAS}/management/permissions" -r "$REALM" -s enabled=true
PERMS_JSON=$("$KCADM" get "identity-provider/instances/${IDP_ALIAS}/management/permissions" -r "$REALM")
PERMISSION_ID=$(echo "$PERMS_JSON" | tr -d '\n ' | sed -n 's/.*"token-exchange":"\([^"]*\)".*/\1/p')
if [ -z "$PERMISSION_ID" ]; then
  echo "Could not find token-exchange permission for identity provider ${IDP_ALIAS}" >&2
  echo "$PERMS_JSON" >&2
  exit 1
fi

REALM_MGMT_ID=$(client_uuid realm-management)
EXCHANGE_CLIENT_UUID=$(client_uuid "$CLIENT")
AUTHZ="clients/${REALM_MGMT_ID}/authz/resource-server"
POLICY_NAME="${CLIENT}-token-exchange"

# 2. Create (or reuse) a client policy that matches the exchanging client.
POLICY_ID=""
while IFS=, read -r id name; do
  if [ "$name" = "$POLICY_NAME" ]; then POLICY_ID="$id"; fi
done < <("$KCADM" get "${AUTHZ}/policy" -r "$REALM" -q name="$POLICY_NAME" --fields id,name --format csv --noquotes)
if [ -z "$POLICY_ID" ]; then
  POLICY_ID=$("$KCADM" create "${AUTHZ}/policy/client" -r "$REALM" \
    -s name="$POLICY_NAME" -s logic=POSITIVE -s "clients=[\"${EXCHANGE_CLIENT_UUID}\"]" \
    -o --fields id | tr -d '\n ' | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
fi

# 3. Attach the policy to the identity provider's token-exchange permission.
"$KCADM" update "${AUTHZ}/permission/scope/${PERMISSION_ID}" -r "$REALM" --merge \
  -s "policies=[\"${POLICY_ID}\"]" -s decisionStrategy=UNANIMOUS

echo "Client '${CLIENT}' may now exchange tokens from identity provider '${IDP_ALIAS}' in realm '${REALM}'."
