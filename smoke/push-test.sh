#!/bin/bash
# Checks the release's push without publishing anything: script/push-image
# copies the archive to a registry that lives for this test.
#
#   smoke/push-test.sh <archive.tar> <image>
#
# Expects there: the very image <image> that was loaded from the archive and
# tested (same config digest), and its provenance attestation.
set -euo pipefail

ARCHIVE="${1:?usage: push-test.sh <archive.tar> <image>}"
IMAGE="${2:?usage: push-test.sh <archive.tar> <image>}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NAME="abr-push-$$"
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

docker run -d --name "$NAME" -p 127.0.0.1::5000 registry:3@sha256:b16f50434f3fc0f545c4b340b166b0d80f229c027859729bff1407396d006586 >/dev/null
port=$(docker port "$NAME" 5000/tcp | head -1 | sed 's/.*://')
repo="127.0.0.1:$port/palaia-browser"
for _ in $(seq 1 50); do
  curl -fsS "http://127.0.0.1:$port/v2/" >/dev/null 2>&1 && break
  sleep 0.2
done
"$HERE/../script/push-image" "$ARCHIVE" "$repo:test" --dest-tls-verify=false

raw() { skopeo inspect --raw --tls-verify=false "docker://$1"; }
index=$(raw "$repo:test")
image=$(jq -er '[.manifests[] | select(.platform.os != "unknown")] | if length == 1 then .[0].digest else error("expected one platform") end' <<<"$index")
attestation=$(jq -er --arg image "$image" '.manifests[] | select(.annotations["vnd.docker.reference.type"] == "attestation-manifest" and .annotations["vnd.docker.reference.digest"] == $image) | .digest' <<<"$index") \
  || fail "no attestation for the image in the registry"
raw "$repo@$attestation" | jq -e '[.layers[].annotations["in-toto.io/predicate-type"]] | any(startswith("https://slsa.dev/provenance/"))' >/dev/null \
  || fail "the attestation holds no provenance"
config=$(raw "$repo@$image" | jq -er .config.digest)
tested=$(docker image inspect -f '{{.Id}}' "$IMAGE")
[[ "$config" == "$tested" ]] || fail "the registry holds $config, the tested image is $tested"
echo "registry: the tested image ($config) with its provenance"
echo "PASS"
