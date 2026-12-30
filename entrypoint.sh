#!/bin/bash
# Starts the managed browser's pieces in order and supervises them:
#   1. Xvfb on :99 (virtual display)
#   2. x11vnc on that display, 127.0.0.1:5900 only
#   3. websockify on :6080 (VNC over a WebSocket), bridged to that local VNC
#   4. Chromium, headed, on the persistent profile, always open: the owner
#      signs in through it on the dashboard's screen (byte5ai/palaia#493), whether an
#      AI app is connected or not. Its DevTools port listens on 127.0.0.1 only.
#   5. Playwright MCP (streamable HTTP on :8931/mcp), attached to that
#      Chromium over CDP, so the AI apps use the same pages and sign-ins.
# With a route other than 'direct' (byte5ai/palaia-browser#9) it first starts
# the route: tailscaled (for a Tailscale exit node) and route-proxy.cjs, the
# browser's only way out, on 127.0.0.1:3128.
# If any of them exits, the others are stopped and the script exits non-zero,
# so Docker's restart policy brings the add-on back as a whole. On SIGTERM or
# SIGINT it stops Playwright MCP first, then Chromium (which flushes the
# profile on SIGTERM), then the rest, and exits 0.
set -uo pipefail

readonly DISPLAY_NUM=99
readonly SCREEN="${PALAIA_BROWSER_SCREEN:-1280x800x24}"
readonly MCP_PORT=8931
readonly NOVNC_PORT=6080
readonly VNC_PORT=5900
readonly CDP_PORT=9222
readonly CHROMIUM=/usr/local/bin/palaia-chromium
readonly PROFILE_DIR=/data/profile
readonly OUTPUT_DIR=/tmp/playwright-output
# Files taken out of and into the browser (files.cjs reads the same paths).
# Downloads are kept across restarts, files for upload forms are not.
readonly FILES_DIR=/data/files
readonly DOWNLOADS_DIR=${FILES_DIR}/downloads
# Chromium reads its managed policies from
# /etc/opt/chrome_for_testing/policies/managed, which the image links here
# because the root filesystem is read-only.
readonly POLICY_DIR=/tmp/chromium-policies
# Requests to a site that is not allowed are sent to this proxy, where nothing
# listens, so they fail. Port 9 (discard) is never used in the container.
readonly DEAD_PROXY=http://127.0.0.1:9
# With a route, Chromium sends everything to route-proxy.cjs here, which hands
# it on to the owner's proxy or Tailscale exit node and nowhere else.
readonly ROUTE_PORT=3128
readonly ROUTE_PROXY=http://127.0.0.1:${ROUTE_PORT}
# tailscaled's SOCKS5 server, inside the container only.
readonly TAILSCALE_SOCKS_PORT=1055
readonly TAILSCALE_STATE_DIR=/data/tailscale
readonly TAILSCALE_HOSTNAME=palaia-browser
# The route's state, written by route-proxy.cjs and reported by the image's
# health check (healthcheck.mjs reads the same path).
readonly ROUTE_STATE_FILE=/tmp/runtime/route-status.json

export DISPLAY=":${DISPLAY_NUM}"

log() { printf '[palaia-browser] %s\n' "$*" >&2; }

# Which websites the browser may reach, from the add-on's settings:
#   SITE_ACCESS=all      (the default) every website
#   SITE_ACCESS=listed   only the domains in ALLOWED_SITES, each with all its
#                        subdomains; separated by commas, spaces or new lines
SITE_ACCESS="${SITE_ACCESS:-all}"
ALLOWED=() SITES=()
case "$SITE_ACCESS" in
  all) ;;
  listed)
    # Split without glob expansion: "*.example.com" stays as typed.
    IFS=$' ,\t\n' read -r -d '' -a SITES < <(printf '%s' "${ALLOWED_SITES:-}") || true
    for site in "${SITES[@]}"; do
      site="${site,,}"
      site="${site#\*.}"
      site="${site%.}"
      if [[ ! "$site" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]]; then
        log "allowed_sites: '$site' is not a domain name such as example.com"
        exit 1
      fi
      ALLOWED+=("$site")
    done
    if ((${#ALLOWED[@]} == 0)); then
      log "site_access is 'listed' but allowed_sites names no website; list at least one, or choose 'all'"
      exit 1
    fi
    ;;
  *)
    log "site_access must be 'all' or 'listed', not '$SITE_ACCESS'"
    exit 1
    ;;
esac

# How the browser reaches websites, from the add-on's settings:
#   ROUTE=direct      (the default) through this server's own connection
#   ROUTE=proxy       through PROXY_URL (socks5://host:port or
#                     http://host:port), signing in with PROXY_USERNAME and
#                     PROXY_PASSWORD if set
#   ROUTE=tailscale   through the exit node TAILSCALE_EXIT_NODE of the
#                     owner's tailnet, signed in with TAILSCALE_AUTH_KEY
# The secrets are taken out of the environment here, so only the process that
# needs one gets it: the browser, the MCP server and the display never do.
ROUTE="${ROUTE:-direct}"
proxy_password="${PROXY_PASSWORD:-}"
tailscale_auth_key="${TAILSCALE_AUTH_KEY:-}"
unset PROXY_PASSWORD TAILSCALE_AUTH_KEY
ROUTE_UPSTREAM='' ROUTE_LABEL='' ROUTE_USER=''
case "$ROUTE" in
  direct) ;;
  proxy)
    ROUTE_UPSTREAM="${PROXY_URL:-}"
    ROUTE_USER="${PROXY_USERNAME:-}"
    # The address is checked by route-proxy.cjs, which refuses to start on a
    # bad one; it never holds credentials, so it may appear in the log.
    if [[ "$ROUTE_UPSTREAM" == *@* ]]; then
      log "proxy_url contains a user name or password; put them in proxy_username and proxy_password instead"
      exit 1
    fi
    ROUTE_LABEL="proxy ${ROUTE_UPSTREAM}"
    ;;
  tailscale)
    TAILSCALE_EXIT_NODE="${TAILSCALE_EXIT_NODE:-}"
    TAILSCALE_EXIT_NODE="${TAILSCALE_EXIT_NODE//[[:space:]]/}"
    if [[ -z "$TAILSCALE_EXIT_NODE" ]]; then
      log "route is 'tailscale' but tailscale_exit_node is empty; enter the exit node's name or Tailscale IP address"
      exit 1
    fi
    if [[ -z "$tailscale_auth_key" && ! -s "$TAILSCALE_STATE_DIR/tailscaled.state" ]]; then
      log "route is 'tailscale' but tailscale_auth_key is empty; create an auth key in the Tailscale admin console and enter it"
      exit 1
    fi
    ROUTE_UPSTREAM="socks5://127.0.0.1:${TAILSCALE_SOCKS_PORT}"
    ROUTE_LABEL="exit node ${TAILSCALE_EXIT_NODE}"
    ;;
  *)
    log "route must be 'direct', 'proxy' or 'tailscale', not '$ROUTE'"
    exit 1
    ;;
esac

# The policy directory is created on every start and then made read-only, so
# nothing running as this user can write a policy into it later. With
# 'listed' it holds three rules Chromium enforces for the owner's browsing and
# the AI apps' alike:
#   - URLBlocklist/URLAllowlist: pages, frames and redirects to any other
#     site, file:// and chrome:// URLs are refused ("blocked by administrator").
#   - ProxySettings: every other request (fetch, images, WebSockets, IP
#     addresses, loopback) goes to the dead proxy and fails.
#   - WebRtcIPHandling: WebRTC may not send UDP around the proxy.
# Chromium's --host-resolver-rules (below) also stops it from even looking up
# the name of a site that is not allowed.
# A restart may find the previous start's read-only policy still in /tmp.
if ! { install -d -m 0755 "$POLICY_DIR" && find "$POLICY_DIR" -mindepth 1 -delete; }; then
  log "cannot prepare the policy directory"
  exit 1
fi
HOST_RULES=()
POLICY_FILE="$POLICY_DIR/palaia-site-access.json"
if [[ "$ROUTE" != direct ]]; then
  # Everything goes to route-proxy.cjs, loopback included (<-loopback>), and
  # Chromium may not look up any name itself, so no lookup or request leaves
  # around the route. route-proxy.cjs enforces the list of allowed websites
  # too. file:// stays closed: the container's environment, readable under
  # /proc, holds the route's credentials.
  if [[ "$SITE_ACCESS" == listed ]]; then
    allow_json='"about:blank"'
    for site in "${ALLOWED[@]}"; do allow_json+=", \"$site\""; done
    url_rules="\"URLBlocklist\": [\"*\"], \"URLAllowlist\": [${allow_json}],"
    log "site access: only ${ALLOWED[*]} (and their subdomains)"
  else
    url_rules='"URLBlocklist": ["file://*"],'
    log "site access: every website"
  fi
  cat > "$POLICY_FILE" <<EOF || { log "cannot write the site-access policy"; exit 1; }
{
  ${url_rules}
  "ProxySettings": {
    "ProxyMode": "fixed_servers",
    "ProxyServer": "${ROUTE_PROXY}",
    "ProxyBypassList": "<-loopback>"
  },
  "WebRtcIPHandling": "disable_non_proxied_udp"
}
EOF
  chmod 0444 "$POLICY_FILE"
  HOST_RULES=(--host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1")
  log "route: ${ROUTE_LABEL}"
elif [[ "$SITE_ACCESS" == listed ]]; then
  allow_json='"about:blank"' bypass='' rules='MAP * ~NOTFOUND'
  for site in "${ALLOWED[@]}"; do
    allow_json+=", \"$site\""
    bypass+="$site;*.$site;"
    rules+=", EXCLUDE $site, EXCLUDE *.$site"
  done
  cat > "$POLICY_FILE" <<EOF || { log "cannot write the site-access policy"; exit 1; }
{
  "URLBlocklist": ["*"],
  "URLAllowlist": [${allow_json}],
  "ProxySettings": {
    "ProxyMode": "fixed_servers",
    "ProxyServer": "${DEAD_PROXY}",
    "ProxyBypassList": "${bypass}<-loopback>"
  },
  "WebRtcIPHandling": "disable_non_proxied_udp"
}
EOF
  chmod 0444 "$POLICY_FILE"
  HOST_RULES=(--host-resolver-rules="$rules")
  log "site access: only ${ALLOWED[*]} (and their subdomains)"
  log "route: direct"
else
  log "site access: every website"
  log "route: direct"
fi
# Every download, the owner's and the AI apps' alike, goes to one folder
# without asking, where browser_downloads finds it. PDFs are downloaded too: no
# tool can read what Chromium's viewer shows.
printf '{"DownloadDirectory": "%s", "PromptForDownloadLocation": false, "AlwaysOpenPdfExternally": true}\n' "$DOWNLOADS_DIR" \
  > "$POLICY_DIR/palaia-downloads.json" || { log "cannot write the downloads policy"; exit 1; }
chmod 0444 "$POLICY_DIR/palaia-downloads.json"
chmod 0555 "$POLICY_DIR"

# Left over from before: files brought in for uploads, unfinished downloads.
rm -rf "$FILES_DIR/uploads"
rm -f "$DOWNLOADS_DIR"/*.crdownload
mkdir -p "$HOME" "$XDG_CACHE_HOME" "$XDG_CONFIG_HOME" "$OUTPUT_DIR" "$PROFILE_DIR" \
  "$DOWNLOADS_DIR" "$FILES_DIR/uploads" \
  || { log "cannot create runtime directories (is /tmp writable and /data mounted?)"; exit 1; }
install -d -m 0700 "$XDG_RUNTIME_DIR"
rm -f "$ROUTE_STATE_FILE"

# Chromium's singleton lock names the hostname and PID of the browser that
# held the profile. A container that was killed, or replaced on update, leaves
# it behind. Only one browser ever runs on this profile (this container's), so
# a lock present at start is always stale.
rm -f "$PROFILE_DIR/SingletonLock" "$PROFILE_DIR/SingletonSocket" "$PROFILE_DIR/SingletonCookie"

# X server socket directory. Xvfb creates it only as root and complains
# otherwise; /tmp is a fresh tmpfs, so create it here. Also drop a stale X
# lock in case /tmp is not a fresh tmpfs (a manual run without --tmpfs).
install -d -m 1777 /tmp/.X11-unix
rm -f "/tmp/.X${DISPLAY_NUM}-lock" "/tmp/.X11-unix/X${DISPLAY_NUM}"

declare -A PIDS=()
STOPPING=0
TAILSCALE_SETUP_PID=''

stop_all() {
  local code="$1"
  STOPPING=1
  trap '' TERM INT
  # Playwright MCP first: it closes Chromium cleanly on SIGTERM.
  if [[ -n "${PIDS[mcp]:-}" ]] && kill -0 "${PIDS[mcp]}" 2>/dev/null; then
    kill -TERM "${PIDS[mcp]}" 2>/dev/null
    for _ in $(seq 1 60); do
      kill -0 "${PIDS[mcp]}" 2>/dev/null || break
      sleep 0.1
    done
    kill -KILL "${PIDS[mcp]}" 2>/dev/null
  fi
  # Then Chromium: on SIGTERM it writes the profile out and exits. The cookies
  # are saved beside it first, in case it does not write them all (cookies.cjs).
  if [[ -n "${PIDS[chromium]:-}" ]] && kill -0 "${PIDS[chromium]}" 2>/dev/null; then
    node /opt/palaia-browser/cookies.cjs save
    kill -TERM "${PIDS[chromium]}" 2>/dev/null
    for _ in $(seq 1 100); do
      kill -0 "${PIDS[chromium]}" 2>/dev/null || break
      sleep 0.1
    done
    kill -KILL "${PIDS[chromium]}" 2>/dev/null
  fi
  # Anything but 0 means Chromium may not have written the profile out.
  if [[ -n "${PIDS[chromium]:-}" ]]; then
    wait "${PIDS[chromium]}" 2>/dev/null
    log "Chromium exited (status $?)"
  fi
  [[ -n "$TAILSCALE_SETUP_PID" ]] && kill -TERM "$TAILSCALE_SETUP_PID" 2>/dev/null
  for name in websockify x11vnc xvfb route tailscaled; do
    [[ -n "${PIDS[$name]:-}" ]] && kill -TERM "${PIDS[$name]}" 2>/dev/null
  done
  wait 2>/dev/null
  exit "$code"
}

on_signal() {
  log "received $1, stopping"
  stop_all 0
}
trap 'on_signal TERM' TERM
trap 'on_signal INT' INT

wait_for() {
  # wait_for <description> <seconds> <test command...>
  local what="$1" secs="$2"
  shift 2
  local i
  for ((i = 0; i < secs * 10; i++)); do
    "$@" && return 0
    sleep 0.1
  done
  log "timed out waiting for $what"
  stop_all 1
}

port_listening() {
  # True if something listens on TCP port $1 (any address), read from /proc.
  local hex
  hex=$(printf '%04X' "$1")
  grep -q "^ *[0-9]*: [0-9A-F]*:${hex} [0-9A-F]*:0000 0A" /proc/net/tcp /proc/net/tcp6 2>/dev/null
}

running_and() {
  # running_and <name> <test command...>: stops the add-on at once if the
  # piece <name> has exited (its own message says why), else runs the test.
  local name="$1"
  shift
  if ! kill -0 "${PIDS[$name]}" 2>/dev/null; then
    log "$name exited, stopping the add-on"
    stop_all 1
  fi
  "$@"
}

tailscale_setup() {
  # Signs in to the tailnet when needed and selects the exit node. Runs in the
  # background and retries until both are done; until then route-proxy.cjs
  # passes nothing on, because tailscaled reports no exit node online. The
  # device's sign-in is kept on the volume, so a restart signs in again on its
  # own; the auth key is used only for a first sign-in, after it was replaced,
  # or when the sign-in was lost. It reaches tailscale only as a file in the
  # private runtime directory, never on a command line.
  local cli=(tailscale --socket="$TAILSCALE_SOCKET")
  local key_file="$XDG_RUNTIME_DIR/tailscale-auth-key" key_sum='' sum_file="$TAILSCALE_STATE_DIR/auth-key.sha256"
  local state='' said='' out up=()
  for _ in $(seq 1 60); do
    state=$("${cli[@]}" status --json --peers=false 2>/dev/null \
      | sed -n 's/^ *"BackendState": *"\([A-Za-z]*\)".*/\1/p' | head -1)
    [[ -n "$state" && "$state" != NoState ]] && break
    sleep 0.5
  done
  if [[ -n "$tailscale_auth_key" ]]; then
    key_sum=$(printf '%s' "$tailscale_auth_key" | sha256sum | cut -d' ' -f1)
  fi
  if [[ "$state" == NeedsLogin || ( -n "$key_sum" && "$(cat "$sum_file" 2>/dev/null)" != "$key_sum" ) ]]; then
    if [[ -z "$key_sum" ]]; then
      log "tailscale: this device is signed out of the tailnet; enter a new tailscale_auth_key"
      return 0
    fi
    (umask 077 && printf '%s' "$tailscale_auth_key" > "$key_file")
    up=("${cli[@]}" up --reset --hostname="$TAILSCALE_HOSTNAME" --auth-key="file:$key_file" --timeout=60s)
    [[ -n "${TAILSCALE_LOGIN_SERVER:-}" ]] && up+=(--login-server="$TAILSCALE_LOGIN_SERVER")
    # Signed in before with another key: sign in again with this one
    # (another tailnet, or a key the owner replaced).
    [[ "$state" != NeedsLogin ]] && up+=(--force-reauth)
    until out=$("${up[@]}" 2>&1); do
      [[ "$out" != "$said" ]] && log "tailscale: sign-in failed: ${out//$'\n'/ }"
      said="$out"
      sleep 10
    done
    printf '%s\n' "$key_sum" > "$sum_file"
    rm -f "$key_file"
    log "tailscale: signed in"
  fi
  said=''
  until out=$("${cli[@]}" set --exit-node="$TAILSCALE_EXIT_NODE" --exit-node-allow-lan-access=false 2>&1); do
    [[ "$out" != "$said" ]] && log "tailscale: cannot use the exit node ${TAILSCALE_EXIT_NODE}: ${out//$'\n'/ }"
    said="$out"
    sleep 10
  done
  log "tailscale: exit node ${TAILSCALE_EXIT_NODE} selected"
}

if [[ "$ROUTE" == tailscale ]]; then
  # Userspace networking: no TUN device and no capabilities. tailscaled
  # offers a SOCKS5 server on loopback, which only route-proxy.cjs uses. Its
  # state (the device's identity in the tailnet) lives on the volume.
  TAILSCALE_SOCKET="$XDG_RUNTIME_DIR/tailscaled.sock"
  install -d -m 0700 "$TAILSCALE_STATE_DIR" \
    || { log "cannot create $TAILSCALE_STATE_DIR (is /data mounted?)"; exit 1; }
  log "starting tailscaled (userspace networking, SOCKS5 on 127.0.0.1:${TAILSCALE_SOCKS_PORT})"
  tailscaled --tun=userspace-networking \
    --statedir="$TAILSCALE_STATE_DIR" \
    --socket="$TAILSCALE_SOCKET" \
    --socks5-server="127.0.0.1:${TAILSCALE_SOCKS_PORT}" \
    --port=0 \
    --no-logs-no-support &
  PIDS[tailscaled]=$!
  wait_for "tailscaled" 20 running_and tailscaled test -S "$TAILSCALE_SOCKET"
  tailscale_setup &
  TAILSCALE_SETUP_PID=$!
fi

if [[ "$ROUTE" != direct ]]; then
  log "starting the route proxy on 127.0.0.1:${ROUTE_PORT}"
  ROUTE_KIND="$ROUTE" \
    ROUTE_LISTEN_PORT="$ROUTE_PORT" \
    ROUTE_UPSTREAM="$ROUTE_UPSTREAM" \
    ROUTE_LABEL="$ROUTE_LABEL" \
    ROUTE_USERNAME="$ROUTE_USER" \
    ROUTE_PASSWORD="$proxy_password" \
    ROUTE_ALLOWED="${ALLOWED[*]}" \
    ROUTE_STATUS_FILE="$ROUTE_STATE_FILE" \
    ROUTE_TAILSCALE_SOCKET="${TAILSCALE_SOCKET:-}" \
    ROUTE_EXIT_NODE="${TAILSCALE_EXIT_NODE:-}" \
    node /opt/palaia-browser/route-proxy.cjs &
  PIDS[route]=$!
  wait_for "the route proxy" 10 running_and route port_listening "$ROUTE_PORT"
fi

log "starting Xvfb on :${DISPLAY_NUM} (${SCREEN})"
Xvfb ":${DISPLAY_NUM}" -screen 0 "$SCREEN" -nolisten tcp -noreset &
PIDS[xvfb]=$!
wait_for "the X display" 10 test -S "/tmp/.X11-unix/X${DISPLAY_NUM}"

log "starting x11vnc on 127.0.0.1:${VNC_PORT}"
x11vnc -display ":${DISPLAY_NUM}" -rfbport "$VNC_PORT" -localhost -noipv6 \
  -forever -shared -nopw -quiet -noxdamage -norc &
PIDS[x11vnc]=$!
wait_for "x11vnc" 10 port_listening "$VNC_PORT"

log "starting websockify on :${NOVNC_PORT}"
websockify --web /usr/share/novnc "0.0.0.0:${NOVNC_PORT}" "127.0.0.1:${VNC_PORT}" &
PIDS[websockify]=$!
wait_for "websockify" 10 port_listening "$NOVNC_PORT"

# Chromium runs for the whole life of the add-on, so the screen always shows
# a browser to sign in with. Playwright MCP only attaches to it; on its own
# (`--user-data-dir`) it would start a browser per first tool call and close
# it again when the last AI app disconnects, leaving the owner a black screen.
SCREEN_SIZE="${SCREEN%x*}"
log "starting Chromium (DevTools on 127.0.0.1:${CDP_PORT})"
"$CHROMIUM" \
  --user-data-dir="$PROFILE_DIR" \
  --no-sandbox \
  --remote-debugging-address=127.0.0.1 \
  --remote-debugging-port="$CDP_PORT" \
  --no-first-run \
  --no-default-browser-check \
  --disable-dev-shm-usage \
  --window-position=0,0 \
  --window-size="${SCREEN_SIZE/x/,}" \
  --start-maximized \
  "${HOST_RULES[@]}" \
  about:blank &
PIDS[chromium]=$!
wait_for "Chromium's DevTools port" 30 port_listening "$CDP_PORT"
# Before any AI app can use it. A failure is logged and costs no more than
# what Chromium itself lost.
node /opt/palaia-browser/cookies.cjs restore

# Playwright MCP shuts itself down when its stdin closes. A background job
# here would get /dev/null (closed at once), so it reads from a FIFO this
# script holds open for reading and writing: nothing is ever written, and it
# never reaches end-of-file.
STDIN_FIFO="$XDG_RUNTIME_DIR/mcp-stdin"
rm -f "$STDIN_FIFO"
mkfifo -m 0600 "$STDIN_FIFO"
exec 3<>"$STDIN_FIFO"

log "starting Playwright MCP on :${MCP_PORT}"
# mcp-server.cjs is Playwright MCP's own command line without the tool that
# runs arbitrary code in this process (see that file). Uploads may take files
# from its working directory and the output directory only; without
# --ignore-roots an AI app could name another folder, such as the profile.
cd "$FILES_DIR" || { log "cannot open $FILES_DIR"; stop_all 1; }
node /opt/palaia-browser/mcp-server.cjs \
  --port "$MCP_PORT" \
  --host 0.0.0.0 \
  --allowed-hosts '*' \
  --cdp-endpoint "http://127.0.0.1:${CDP_PORT}" \
  --output-dir "$OUTPUT_DIR" \
  --shared-browser-context \
  --ignore-roots \
  <&3 &
PIDS[mcp]=$!
cd /tmp || stop_all 1

# Block until any piece exits (or a signal arrives, which runs the trap).
while true; do
  wait -n
  status=$?
  ((STOPPING)) && break
  for name in "${!PIDS[@]}"; do
    if ! kill -0 "${PIDS[$name]}" 2>/dev/null; then
      log "$name exited (status $status), stopping the add-on"
      stop_all 1
    fi
  done
done
