#!/bin/bash
# Smoke test for the browser's route (byte5ai/palaia-browser#9): an upstream
# proxy instead of the server's own connection. Needs only docker; runs the
# image under the add-on supervisor's posture against two independent proxy
# implementations, Squid (HTTP) and go-socks5-proxy (SOCKS5), both requiring
# a user name and password.
#
#   smoke/route-test.sh <image>
#
# The setup makes any leak visible:
#   - The website (site.palaia.test, also named other.palaia.test) sits on a
#     network only the proxies reach. It answers with the client address it
#     sees, over HTTP and over a WebSocket.
#   - The browser's DNS server is an observer that logs every query and
#     answers every name with the address of a decoy, which logs every
#     connection. A name the browser looked up itself, or a request that
#     left directly, shows up in their logs.
#
# Checks, in order:
#   1. SOCKS5: a page and a WebSocket opened through MCP, and the same page
#      opened on the owner's screen (through Chromium's DevTools, not MCP),
#      see the proxy's address; file:///proc/1/environ does not open; the
#      health check reports the route reachable.
#   2. HTTP proxy with site access 'listed' (site.palaia.test only): the
#      listed site loads through the proxy; the unlisted one is refused as a
#      page, as a request and as a WebSocket.
#      Both proxies: a public page opens, its name looked up through the
#      proxy; private addresses are refused, and so is the site itself while
#      its name is not entered in the setting.
#   3. The proxy stops: the page says "Route unreachable", the WebSocket
#      fails, the health check reports the route unreachable.
#   4. A wrong password: the page says the proxy refused it.
#   5. After all of that: the DNS observer saw no query and the decoy no
#      connection; the password is in no container log, no health check
#      output and no tool result. As a control, the same page opened without
#      a route must show up at both.
#   6. Misconfigurations stop the add-on with a message: credentials in
#      proxy_url, an unknown route, a proxy route without a port, a Tailscale
#      route without an exit node.
# Cleans up after itself.
set -euo pipefail

IMAGE="${1:?usage: route-test.sh <image>}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUN_ID="abr-route-$$"
NEAR="$RUN_ID-near"     # browser, MCP client, proxies, DNS observer, decoy
FAR="$RUN_ID-far"       # proxies and the website only, no internet
VOL="$RUN_ID-data"
NAME="$RUN_ID-browser"
MCP_URL="http://$NAME:8931/mcp"
SQUID_IMAGE=ubuntu/squid@sha256:6a097f68bae708cedbabd6188d68c7e2e7a38cedd05a176e1cc0ba29e3bbe029
SOCKS_IMAGE=serjs/go-socks5-proxy@sha256:0af522996f402c03ecd985a87997158eabeb28935365e3a384df37eafcf740ea
USER_NAME=smoke-user
PASSWORD="pw-$RANDOM$RANDOM-s3cret"
WORK="$(mktemp -d)"
HELPERS=("$RUN_ID-site" "$RUN_ID-decoy" "$RUN_ID-dns" "$RUN_ID-squid" "$RUN_ID-socks")

cleanup() {
  docker rm -f "$NAME" "${HELPERS[@]}" >/dev/null 2>&1 || true
  docker volume rm "$VOL" >/dev/null 2>&1 || true
  docker network rm "$NEAR" "$FAR" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

fail() { echo "FAIL: $*" >&2; docker logs --tail 40 "$NAME" >&2 || true; exit 1; }

client() {
  docker run --rm -i --network "$NEAR" -e SMOKE_SECRET="$PASSWORD" --entrypoint node "$IMAGE" - "$MCP_URL" "$@" \
    < "$HERE/route-client.mjs"
}
screen() {
  docker exec -i "$NAME" node - cdp screen "$@" < "$HERE/route-client.mjs"
}
fixture() {
  # fixture <name> <network> <role> <arg or ''> [docker run options...]
  local name="$1" net="$2" role="$3" arg=()
  [[ -n "$4" ]] && arg=("$4")
  shift 4
  docker run -d --name "$name" --network "$net" --user 0 "$@" \
    -v "$HERE/route-fixtures.mjs:/fixtures.mjs:ro" --entrypoint node "$IMAGE" /fixtures.mjs "$role" "${arg[@]}" >/dev/null
}
ip_on() { docker inspect -f "{{(index .NetworkSettings.Networks \"$2\").IPAddress}}" "$1"; }

wait_healthy() {
  local status
  for _ in $(seq 1 90); do
    status=$(docker inspect -f '{{.State.Health.Status}}' "$NAME")
    [[ "$status" == healthy ]] && return 0
    [[ "$(docker inspect -f '{{.State.Running}}' "$NAME")" == true ]] || fail "container exited"
    sleep 1
  done
  fail "not healthy after 90 s (last status: $status)"
}

# logged <container> <text>: the container's log holds the text. Not as
# `docker logs | grep -q`: grep stops reading at the first match, docker then
# fails to write, and with pipefail a text that was found counts as missing.
logged() { grep -qF -- "$2" <<<"$(docker logs "$1" 2>&1)"; }

health() { docker exec "$NAME" node /opt/palaia-browser/healthcheck.mjs; }

wait_route() {
  # wait_route <state>: the health check reports the route in <state>.
  local out
  for _ in $(seq 1 40); do
    out=$(health) || true
    [[ "$out" == *"\"state\":\"$1\""* ]] && { echo "health check: $out"; return 0; }
    sleep 0.5
  done
  fail "the health check never reported the route $1: $out"
}

start_browser() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker run -d --name "$NAME" --network "$NEAR" --dns "$DNS_IP" --init \
    --cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp \
    --shm-size 256m --memory 1g --pids-limit 512 \
    "$@" -v "$VOL:/data" "$IMAGE" >/dev/null
  wait_healthy
}

expect_refused() {
  # expect_refused <message part> <docker run -e options...>
  local want="$1" out
  shift
  out=$(docker run --rm --network "$NEAR" --init \
    --cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp \
    "$@" -v "$VOL:/data" "$IMAGE" 2>&1) && fail "started with $*"
  grep -qF "$want" <<<"$out" || fail "no clear message for $*: $out"
  grep -qF "$PASSWORD" <<<"$out" && fail "the password appeared in the message for $*"
  echo "refused: $(grep -F "$want" <<<"$out" | head -1)"
}

docker network create "$NEAR" >/dev/null
docker network create --internal "$FAR" >/dev/null
docker volume create "$VOL" >/dev/null

echo "== the website, the decoy and the DNS observer"
fixture "$RUN_ID-site" "$FAR" site '' --network-alias site.palaia.test --network-alias other.palaia.test
fixture "$RUN_ID-decoy" "$NEAR" decoy ''
DECOY_IP=$(ip_on "$RUN_ID-decoy" "$NEAR")
fixture "$RUN_ID-dns" "$NEAR" dns "$DECOY_IP"
DNS_IP=$(ip_on "$RUN_ID-dns" "$NEAR")
echo "decoy $DECOY_IP, DNS observer $DNS_IP"

echo "== the proxies (Squid for HTTP, go-socks5-proxy for SOCKS5)"
printf '%s:%s\n' "$USER_NAME" "$(openssl passwd -apr1 "$PASSWORD")" > "$WORK/passwd"
cat > "$WORK/squid.conf" <<'EOF'
http_port 3128
auth_param basic program /usr/lib/squid/basic_ncsa_auth /etc/squid/passwd
auth_param basic realm palaia-browser-smoke
acl authenticated proxy_auth REQUIRED
http_access allow authenticated
http_access deny all
cache deny all
pid_filename none
EOF
chmod 0644 "$WORK/passwd" "$WORK/squid.conf"
docker run -d --name "$RUN_ID-squid" --network "$FAR" \
  -v "$WORK/squid.conf:/etc/squid/squid.conf:ro" -v "$WORK/passwd:/etc/squid/passwd:ro" \
  "$SQUID_IMAGE" >/dev/null
docker run -d --name "$RUN_ID-socks" --network "$FAR" \
  -e PROXY_USER="$USER_NAME" -e PROXY_PASSWORD="$PASSWORD" "$SOCKS_IMAGE" >/dev/null
for proxy in squid socks; do docker network connect "$NEAR" "$RUN_ID-$proxy"; done
SQUID_IP=$(ip_on "$RUN_ID-squid" "$FAR")
SOCKS_IP=$(ip_on "$RUN_ID-socks" "$FAR")
echo "Squid seen by the site as $SQUID_IP, SOCKS5 proxy as $SOCKS_IP"
for _ in $(seq 1 30); do
  logged "$RUN_ID-squid" 'Accepting HTTP' && break
  sleep 1
done

echo "== 1. SOCKS5 route, every website"
start_browser -e ROUTE=proxy -e PROXY_URL="socks5://$RUN_ID-socks:1080" \
  -e PROXY_USERNAME="$USER_NAME" -e PROXY_PASSWORD="$PASSWORD" -e PRIVATE_ADDRESSES=palaia.test
wait_route reachable
client via "$SOCKS_IP" || fail "SOCKS5 route through MCP"
screen http://site.palaia.test:8080/ "VIA $SOCKS_IP" || fail "SOCKS5 route on the owner's screen"
client files || fail "file access"
client public || fail "a public page through the SOCKS5 proxy"
client refused "http://$DECOY_IP:8080/" "https://$DECOY_IP/" || fail "private addresses through the SOCKS5 proxy"

echo "== 2. HTTP proxy route, only site.palaia.test"
start_browser -e ROUTE=proxy -e PROXY_URL="http://$RUN_ID-squid:3128" \
  -e PROXY_USERNAME="$USER_NAME" -e PROXY_PASSWORD="$PASSWORD" \
  -e SITE_ACCESS=listed -e ALLOWED_SITES=site.palaia.test -e PRIVATE_ADDRESSES=site.palaia.test
client listed "$SQUID_IP" || fail "HTTP proxy route with listed sites"
screen http://site.palaia.test:8080/ "VIA $SQUID_IP" || fail "HTTP proxy route on the owner's screen"
wait_route reachable

echo "== HTTP proxy route, no private address entered"
start_browser -e ROUTE=proxy -e PROXY_URL="http://$RUN_ID-squid:3128" \
  -e PROXY_USERNAME="$USER_NAME" -e PROXY_PASSWORD="$PASSWORD"
wait_route reachable
client public || fail "a public page through the HTTP proxy"
# The name exists only behind the route; the message says how to open it.
client refused http://site.palaia.test:8080/ "http://$DECOY_IP:8080/" "https://$DECOY_IP/" || fail "private addresses through the HTTP proxy"

echo "== 3. the proxy stops"
start_browser -e ROUTE=proxy -e PROXY_URL="http://$RUN_ID-squid:3128" \
  -e PROXY_USERNAME="$USER_NAME" -e PROXY_PASSWORD="$PASSWORD" -e PRIVATE_ADDRESSES=palaia.test
wait_route reachable
docker stop "$RUN_ID-squid" >/dev/null
client down "Route unreachable" || fail "route down"
wait_route unreachable
docker start "$RUN_ID-squid" >/dev/null

echo "== 4. a wrong password"
start_browser -e ROUTE=proxy -e PROXY_URL="socks5://$RUN_ID-socks:1080" \
  -e PROXY_USERNAME="$USER_NAME" -e PROXY_PASSWORD="wrong-$PASSWORD" -e PRIVATE_ADDRESSES=palaia.test
wait_route unreachable
client down "refused the user name or password" || fail "wrong password"

echo "== 5. nothing left directly, the password stayed secret"
# The route proxy looks up the proxy's own name (here once Docker no longer
# knows the stopped Squid); any other name is a leak.
queries=$(docker logs "$RUN_ID-dns" 2>&1 | grep '^QUERY' | grep -vE "^QUERY $RUN_ID-(squid|socks) " || true)
[[ -z "$queries" ]] || fail "the browser looked up names itself: $queries"
echo "DNS observer: no query from the browser except the proxy's own name"
unlisted=$(docker logs "$RUN_ID-site" 2>&1 | grep 'other.palaia.test' || true)
[[ -z "$unlisted" ]] || fail "the unlisted site was reached: $unlisted"
echo "site: never reached as other.palaia.test"
direct=$(docker logs "$RUN_ID-decoy" 2>&1 | grep '^DIRECT' || true)
[[ -z "$direct" ]] || fail "requests left the browser directly: $direct"
echo "decoy: no direct connection"
logged "$NAME" "$PASSWORD" && fail "the password is in the add-on's log"
grep -qF "$PASSWORD" <<<"$(health)" && fail "the password is in the health check output"
grep -qF "$PASSWORD" <<<"$(docker inspect -f '{{range .State.Health.Log}}{{.Output}}{{end}}' "$NAME")" \
  && fail "the password is in Docker's health log"
echo "password: not in the log, the health check or any tool result"

echo "== control: without a route the same page leaks, and the observers see it"
start_browser -e PRIVATE_ADDRESSES=palaia.test
client down DIRECT >/dev/null 2>&1 || true
logged "$RUN_ID-dns" 'QUERY site.palaia.test ' \
  || fail "control: the DNS observer did not see the direct lookup"
logged "$RUN_ID-decoy" 'DIRECT ' || fail "control: the decoy did not see the direct request"
echo "control: the DNS observer and the decoy caught the direct route"
docker rm -f "$NAME" >/dev/null

echo "== 6. misconfigurations stop the add-on"
expect_refused "put them in proxy_username and proxy_password" \
  -e ROUTE=proxy -e PROXY_URL="socks5://$USER_NAME:$PASSWORD@$RUN_ID-socks:1080"
expect_refused "route must be 'direct', 'proxy' or 'tailscale'" -e ROUTE=vpn
expect_refused "names no port" -e ROUTE=proxy -e PROXY_URL="http://$RUN_ID-squid"
expect_refused "must start with socks5:// or http://" -e ROUTE=proxy -e PROXY_URL="ftp://$RUN_ID-squid:21"
expect_refused "tailscale_exit_node is empty" -e ROUTE=tailscale -e TAILSCALE_AUTH_KEY=tskey-unused

echo "PASS"
