#!/bin/bash
# Smoke test for the addresses the browser may open (byte5ai/palaia-browser#24):
# public ones only, plus what the owner entered. Needs docker and internet
# access; runs the image under the add-on supervisor's posture.
#
#   smoke/address-test.sh <image>
#
# Two servers stand for the owner's other services, on the browser's network:
# the site, which the setting opens, and the decoy, which it does not. The decoy
# logs every connection, so anything that gets through shows. The browser's DNS
# server answers every name under palaia.test with the decoy's address.
#
# Checks, in order:
#   1. With an empty setting: a public page opens; the decoy is refused by
#      address in every spelling and by name, over http and https, with a message
#      that names the setting; so are the add-on's own ports.
#   2. With the site opened: a redirect, a link, a frame, a request, a
#      WebSocket, a download and WebRTC on its page do not lead to the decoy, nor
#      does a name that first had a public address.
#   3. After all of that the decoy saw no connection. As a control, with the
#      decoy opened by name, and with everything opened by range, it does see
#      them, and the add-on's own ports are still closed.
#   4. An entry that cannot be read stops the add-on with a message.
# Cleans up after itself.
set -euo pipefail

IMAGE="${1:?usage: address-test.sh <image>}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUN_ID="abr-addr-$$"
NET="$RUN_ID-net"
VOL="$RUN_ID-data"
NAME="$RUN_ID-browser"
MCP_URL="http://$NAME:8931/mcp"

cleanup() {
  docker rm -f "$NAME" "$RUN_ID-site" "$RUN_ID-decoy" "$RUN_ID-dns" >/dev/null 2>&1 || true
  docker volume rm "$VOL" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT

fail() { echo "FAIL: $*" >&2; docker logs --tail 40 "$NAME" >&2 || true; exit 1; }
client() {
  docker run --rm -i --network "$NET" --entrypoint node "$IMAGE" - "$MCP_URL" "$@" < "$HERE/route-client.mjs"
}
fixture() {
  # fixture <name> <role> [args...]
  local name="$1"
  shift
  docker run -d --name "$name" --network "$NET" --user 0 \
    -v "$HERE/route-fixtures.mjs:/fixtures.mjs:ro" --entrypoint node "$IMAGE" /fixtures.mjs "$@" >/dev/null
}
ip_of() { docker inspect -f "{{(index .NetworkSettings.Networks \"$NET\").IPAddress}}" "$1"; }
posture=(--network "$NET" --init --cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp
  --shm-size 256m --memory 1g --pids-limit 512 -v "$VOL:/data")
start_browser() {
  # start_browser <private_addresses>
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker run -d --name "$NAME" "${posture[@]}" --dns "$DNS_IP" -e PRIVATE_ADDRESSES="$1" "$IMAGE" >/dev/null
  local status
  for _ in $(seq 1 90); do
    status=$(docker inspect -f '{{.State.Health.Status}}' "$NAME")
    [[ "$status" == healthy ]] && return 0
    [[ "$(docker inspect -f '{{.State.Running}}' "$NAME")" == true ]] || fail "container exited"
    sleep 1
  done
  fail "not healthy after 90 s (last status: $status)"
}
reached() { docker logs "$RUN_ID-decoy" 2>&1 | grep '^DIRECT' || true; }

docker network create "$NET" >/dev/null
docker volume create "$VOL" >/dev/null
fixture "$RUN_ID-site" site
fixture "$RUN_ID-decoy" decoy
SITE_IP=$(ip_of "$RUN_ID-site")
DECOY_IP=$(ip_of "$RUN_ID-decoy")
fixture "$RUN_ID-dns" dns "$DECOY_IP" forward
DNS_IP=$(ip_of "$RUN_ID-dns")
IFS=. read -r a b c d <<<"$DECOY_IP"
echo "site $SITE_IP, decoy $DECOY_IP, DNS server $DNS_IP"

echo "== 1. nothing entered: public addresses only"
start_browser ''
client public || fail "public page"
client refused "http://$DECOY_IP:8080/" "https://$DECOY_IP/" "http://$((a << 24 | b << 16 | c << 8 | d)):8080/" \
  "http://[::ffff:$DECOY_IP]:8080/" "https://[::ffff:$DECOY_IP]/" "http://[64:ff9b::$DECOY_IP]:8080/" \
  http://decoy.palaia.test:8080/ https://decoy.palaia.test/ "http://$SITE_IP:8080/" \
  "http://$RUN_ID-decoy:8080/" http://127.0.0.1:8080/ http://localhost:8080/ "http://[::1]:8080/" \
  http://169.254.169.254/ || fail "private addresses"
OWN_IP=$(ip_of "$NAME")
client own 127.0.0.1 localhost '[::1]' 0.0.0.0 "$OWN_IP" "$NAME" || fail "own ports"

echo "== 2. the site entered: its pages lead nowhere else"
start_browser "$SITE_IP"
client open "http://$SITE_IP:8080/" "VIA " || fail "the entered address"
client private "http://$SITE_IP:8080/" "http://$DECOY_IP:8080/" || fail "from an open page, by address"
client private "http://$SITE_IP:8080/" http://decoy.palaia.test:8080/ || fail "from an open page, by name"
client changing || fail "a name whose address changes"
[[ "$(docker logs "$RUN_ID-dns" 2>&1 | grep -c '^QUERY changing.palaia.test type 1 ')" -ge 2 ]] \
  || fail "the changing name was not looked up again, so the check proves nothing"

echo "== 3. the decoy saw nothing, and would have"
[[ -z "$(reached)" ]] || fail "connections to the decoy: $(reached)"
echo "decoy: no connection"
start_browser "palaia.test"
client open http://decoy.palaia.test:8080/ DIRECT || fail "the entered name"
client refused "http://$DECOY_IP:8080/" || fail "the address of an entered name"
[[ -n "$(reached)" ]] || fail "control: the decoy did not log the connection"
start_browser "0.0.0.0/0, ::/0"
client open "http://$DECOY_IP:8080/" DIRECT || fail "the entered range"
OWN_IP=$(ip_of "$NAME")
client own 127.0.0.1 127.0.0.2 localhost 0.0.0.0 "$OWN_IP" "$NAME" "[::ffff:$OWN_IP]" || fail "own ports with everything entered"
docker rm -f "$NAME" >/dev/null

echo "== 4. an entry that cannot be read stops the add-on"
out=$(docker run --rm "${posture[@]}" -e PRIVATE_ADDRESSES='nas.example.com, 192.168.1' "$IMAGE" 2>&1) && fail "started with a wrong entry"
grep -qF "private_addresses: '192.168.1' is not" <<<"$out" || fail "no clear message for a wrong entry: $out"
echo "refused: $(grep -F private_addresses: <<<"$out" | head -1)"

echo "PASS"
