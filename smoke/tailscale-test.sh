#!/bin/bash
# Smoke test for the browser's route through a Tailscale exit node
# (byte5ai/palaia-browser#9). Needs only docker and internet access (for
# Tailscale's public relay servers). Builds a throwaway tailnet: Headscale as
# the control server and an official tailscale/tailscale container as the
# exit node, then runs the image under the add-on supervisor's posture with
# ROUTE=tailscale.
#
#   smoke/tailscale-test.sh <image>
#
# As in route-test.sh, the website sits on a network only the exit node
# reaches, the browser's DNS server logs every query (and answers names under
# palaia.test with a decoy that logs every connection), so a lookup or a
# request that bypasses the exit node shows up.
#
# Checks, in order:
#   1. The page and a WebSocket opened through MCP, and the page on the
#      owner's screen, see the exit node's address; the health check
#      reports the route reachable.
#   2. A new container on the same volume, without the auth key, signs in
#      again from the state on the volume and reaches the site.
#   3. The exit node stops: the page says "Route unreachable", the WebSocket
#      fails, the health check reports the exit node offline.
#   4. The browser never looked up a name under palaia.test, the decoy saw
#      no connection, the auth key is in no log and no health check output,
#      and `docker stop` takes less than 10 seconds.
# Cleans up after itself.
set -euo pipefail

IMAGE="${1:?usage: tailscale-test.sh <image>}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUN_ID="abr-ts-$$"
NEAR="$RUN_ID-near"
FAR="$RUN_ID-far"
VOL="$RUN_ID-data"
NAME="$RUN_ID-browser"
HS="$RUN_ID-hs"
EXIT="$RUN_ID-exit"
MCP_URL="http://$NAME:8931/mcp"
HEADSCALE_IMAGE=headscale/headscale@sha256:f549a444481d7ab0ad8b506a7ee43cadb00001a20fbaec34b56f8ccb136735e0
TAILSCALE_IMAGE=tailscale/tailscale@sha256:72c1e19e0aedca96b8533bbb0b4368564410ff20b17e53b804eb6c1f04a31be4
WORK="$(mktemp -d)"
HELPERS=("$RUN_ID-site" "$RUN_ID-decoy" "$RUN_ID-dns" "$HS" "$EXIT")

cleanup() {
  docker rm -f "$NAME" "${HELPERS[@]}" >/dev/null 2>&1 || true
  docker volume rm "$VOL" >/dev/null 2>&1 || true
  docker network rm "$NEAR" "$FAR" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  docker logs --tail 60 "$NAME" 2>&1 | grep -v -E 'dbus|GLib|ERROR:gpu' >&2 || true
  exit 1
}

client() {
  docker run --rm -i --network "$NEAR" --entrypoint node "$IMAGE" - "$MCP_URL" "$@" < "$HERE/route-client.mjs"
}
screen() { docker exec -i "$NAME" node - cdp screen "$@" < "$HERE/route-client.mjs"; }
fixture() {
  # fixture <name> <network alias or ''> <network> <role> [args...]
  local name="$1" alias=() net="$3"
  [[ -n "$2" ]] && alias=(--network-alias "$2")
  shift 3
  docker run -d --name "$name" --network "$net" "${alias[@]}" --user 0 \
    -v "$HERE/route-fixtures.mjs:/fixtures.mjs:ro" --entrypoint node "$IMAGE" /fixtures.mjs "$@" >/dev/null
}
ip_on() { docker inspect -f "{{(index .NetworkSettings.Networks \"$2\").IPAddress}}" "$1"; }
hs() { docker exec "$HS" headscale "$@"; }
json() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"; }
health() { docker exec "$NAME" node /opt/palaia-browser/healthcheck.mjs; }

wait_route() {
  # wait_route <state> <seconds>
  local out
  for _ in $(seq 1 "$2"); do
    out=$(health 2>/dev/null) || true
    [[ "$out" == *"\"state\":\"$1\""* ]] && { echo "health check: $out"; return 0; }
    sleep 1
  done
  fail "the health check never reported the route $1: $out"
}

start_browser() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker run -d --name "$NAME" --network "$NEAR" --dns "$DNS_IP" --init \
    --cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp \
    --shm-size 256m --memory 1g --pids-limit 512 \
    -e PRIVATE_ADDRESSES=palaia.test -e ROUTE=tailscale -e TAILSCALE_EXIT_NODE=exitnode -e TAILSCALE_LOGIN_SERVER="http://$HS:8080" \
    "$@" -v "$VOL:/data" "$IMAGE" >/dev/null
}

docker network create "$NEAR" >/dev/null
# An exit node never passes traffic on into its own local network (a real one
# reaches websites through its router), so the exit node below also offers
# the website's network as a subnet route. The browser still uses that one
# node, and still resolves names through it.
SITE_NET=198.18.0.0/24
docker network create --internal --subnet "$SITE_NET" "$FAR" >/dev/null
docker volume create "$VOL" >/dev/null

echo "== the website, the decoy and the DNS observer"
fixture "$RUN_ID-site" site.palaia.test "$FAR" site
fixture "$RUN_ID-decoy" '' "$NEAR" decoy
DECOY_IP=$(ip_on "$RUN_ID-decoy" "$NEAR")
fixture "$RUN_ID-dns" '' "$NEAR" dns "$DECOY_IP" forward
DNS_IP=$(ip_on "$RUN_ID-dns" "$NEAR")

echo "== a throwaway tailnet: Headscale and an exit node"
cat > "$WORK/config.yaml" <<EOF
server_url: http://$HS:8080
listen_addr: 0.0.0.0:8080
metrics_listen_addr: 127.0.0.1:9090
grpc_listen_addr: 127.0.0.1:50443
noise:
  private_key_path: /var/lib/headscale/noise_private.key
prefixes:
  v4: 100.64.0.0/10
  v6: fd7a:115c:a1e0::/48
  allocation: sequential
derp:
  server:
    enabled: false
  urls:
    - https://controlplane.tailscale.com/derpmap/default
  auto_update_enabled: false
disable_check_updates: true
database:
  type: sqlite
  sqlite:
    path: /var/lib/headscale/db.sqlite
dns:
  magic_dns: true
  base_domain: tailnet.palaia-smoke
  override_local_dns: false
  nameservers:
    global: []
unix_socket: /var/run/headscale/headscale.sock
unix_socket_permission: "0770"
log:
  level: warn
EOF
chmod 0644 "$WORK/config.yaml"
docker run -d --name "$HS" --network "$NEAR" --tmpfs /var/lib/headscale --tmpfs /var/run/headscale \
  -v "$WORK/config.yaml:/etc/headscale/config.yaml:ro" "$HEADSCALE_IMAGE" serve >/dev/null
for _ in $(seq 1 30); do hs users list >/dev/null 2>&1 && break; sleep 1; done
hs users create smoke >/dev/null
USER_ID=$(hs users list -o json | json 'd[0]["id"]')
KEY=$(hs preauthkeys create --user "$USER_ID" --reusable --expiration 1h -o json | json 'd["key"]')
[[ -n "$KEY" ]] || fail "no auth key from Headscale"

docker run -d --name "$EXIT" --network "$NEAR" --hostname exitnode \
  -e TS_AUTHKEY="$KEY" -e TS_HOSTNAME=exitnode -e TS_USERSPACE=true -e TS_STATE_DIR=/var/lib/tailscale \
  -e TS_EXTRA_ARGS="--login-server=http://$HS:8080 --advertise-exit-node --advertise-routes=$SITE_NET --accept-dns=false" \
  "$TAILSCALE_IMAGE" >/dev/null
docker network connect "$FAR" "$EXIT"
EXIT_FAR_IP=$(ip_on "$EXIT" "$FAR")
for _ in $(seq 1 60); do
  EXIT_ID=$(hs nodes list -o json | json '[n["id"] for n in d if n.get("given_name") == "exitnode" or n.get("name") == "exitnode"][0] if d else ""' 2>/dev/null) && [[ -n "$EXIT_ID" ]] && break
  sleep 1
done
[[ -n "${EXIT_ID:-}" ]] || fail "the exit node never registered: $(docker logs --tail 20 "$EXIT" 2>&1)"
hs nodes approve-routes --identifier "$EXIT_ID" --routes "0.0.0.0/0,::/0,$SITE_NET" >/dev/null
echo "exit node registered (id $EXIT_ID), seen by the site as $EXIT_FAR_IP"

echo "== 1. route through the exit node"
start_browser -e TAILSCALE_AUTH_KEY="$KEY"
wait_route reachable 120
client via "$EXIT_FAR_IP" || fail "exit node route through MCP"
screen http://site.palaia.test:8080/ "VIA $EXIT_FAR_IP" || fail "exit node route on the owner's screen"

client public || fail "a public page through the exit node"
client refused "http://$DECOY_IP:8080/" "http://$EXIT_FAR_IP:8080/" || fail "private addresses through the exit node"

echo "== 2. signs in again from the volume, without the auth key"
start_browser
wait_route reachable 120
client via "$EXIT_FAR_IP" || fail "exit node route after a restart without the key"

echo "== 3. the exit node stops"
docker stop "$EXIT" >/dev/null
wait_route unreachable 120
client down "Route unreachable" || fail "exit node down"

echo "== 4. nothing bypassed the exit node, the auth key stayed secret"
queries=$(docker logs "$RUN_ID-dns" 2>&1 | grep -E '^QUERY ([^ ]*\.)?palaia\.test ' || true)
[[ -z "$queries" ]] || fail "the browser looked up the site's name itself: $queries"
echo "DNS observer: no lookup of the site's name from the browser"
direct=$(docker logs "$RUN_ID-decoy" 2>&1 | grep '^DIRECT' || true)
[[ -z "$direct" ]] || fail "requests left the browser directly: $direct"
echo "decoy: no direct connection"
grep -qF "$KEY" <<<"$(docker logs "$NAME" 2>&1)" && fail "the auth key is in the add-on's log"
grep -qF "$KEY" <<<"$(health)" && fail "the auth key is in the health check output"
echo "auth key: not in the log or the health check"
t0=$(date +%s%N)
docker stop -t 10 "$NAME" >/dev/null
took=$(( ($(date +%s%N) - t0) / 1000000 ))
code=$(docker inspect -f '{{.State.ExitCode}}' "$NAME")
echo "docker stop: ${took} ms, exit code $code"
(( took < 10000 )) || fail "docker stop took ${took} ms"
[[ "$code" == 0 ]] || fail "exit code $code after docker stop"

echo "PASS"
