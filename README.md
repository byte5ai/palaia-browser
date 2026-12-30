# palaia add-on: managed browser

The container image for [palaia](https://github.com/byte5ai/palaia)'s first official add-on
([byte5ai/palaia#493](https://github.com/byte5ai/palaia/issues/493)). It
gives agents a real, logged-in browser through MCP, and gives the owner a
live view of that browser's screen in the dashboard. palaia's add-on
supervisor starts it; the design is in
[ADR-008](https://github.com/byte5ai/palaia/blob/main/v3/decisions/008-addon-container-runtime.md).

One container runs:

- **Xvfb**, a virtual display `:99` (1280x800, 24-bit).
- **Chromium**, headed (Playwright's Chrome for Testing build), on that
  display and the persistent profile, open for the add-on's whole life: the
  owner signs in through it on the dashboard's screen whether an AI app is
  connected or not. Its DevTools port listens on `127.0.0.1:9222` only.
- **Playwright MCP** [`@playwright/mcp`](https://github.com/microsoft/playwright-mcp)
  `0.0.88` (pinned in `package.json` and `package-lock.json`), attached to
  that Chromium over CDP, so AI apps use the owner's tabs and sign-ins. It
  is started through `mcp-server.cjs`, which withholds the one tool that
  runs arbitrary code, puts the page's content into the answers, and adds
  the tools for files and the notes about sign-ins (see "Tools", "Files" and
  "Sign-ins" below).
- **x11vnc** on the display, listening on `127.0.0.1:5900` inside the
  container only.
- **websockify** on port 6080 (VNC over a WebSocket), bridged to that local
  VNC.
- **tini**, which reaps zombie processes and forwards signals to the
  entrypoint script.
- **route-proxy.cjs**, the browser's only way out, on `127.0.0.1:3128`. It
  connects to public addresses only (see "Settings: private addresses") and
  takes the route the owner chose (see "Settings: how the browser reaches
  websites").
- Only for a route through a Tailscale exit node: **tailscaled** in
  userspace networking mode, with its SOCKS5 server on `127.0.0.1:1055`.
  Tailscale `1.106.6` is pinned by version and SHA-256 in the `Dockerfile`.

Image: `ghcr.io/byte5ai/palaia-browser:<version>`, for `linux/amd64`
and `linux/arm64` (Raspberry Pi). Base: `node:22-trixie-slim` (Debian 13),
pinned by digest in the `Dockerfile`.

## Ports

| Port | What | Who reaches it |
|------|------|----------------|
| 8931 | MCP, streamable HTTP at `http://<container>:8931/mcp` | the hub, as an `http` upstream |
| 6080 | websockify: VNC over a WebSocket at `/websockify`; also noVNC's own page at `/vnc.html`, for development only | the hub, which relays only the WebSocket, behind dashboard sign-in |
| 5900 | VNC | nobody outside the container: bound to `127.0.0.1` |

Nothing is meant to be published on the host. The VNC stream has no
password of its own; the dashboard sign-in in front of it is the guard.
The dashboard brings its own noVNC client and never loads the page this
image serves. Never publish 6080 or 8931 directly.

## Settings: which websites

The add-on's settings decide which websites the browser may reach. They
arrive as environment variables (the field names, upper-cased):

| Field | Variable | Values |
|-------|----------|--------|
| `site_access` | `SITE_ACCESS` | `all` (the default): every website. `listed`: only the websites in `allowed_sites` |
| `allowed_sites` | `ALLOWED_SITES` | Domain names such as `example.com, mail.example.org`, separated by commas, spaces or new lines. Each one includes all its subdomains (`example.com` covers `www.example.com`); a leading `*.` is accepted and means the same |

palaia's bundled add-on index ([`v3/server/src/palaia_hub/market/data/starter-index.json`](https://github.com/byte5ai/palaia/blob/main/v3/server/src/palaia_hub/market/data/starter-index.json)) declares them as follows. The dashboard's install form shows each field's `title` with its `description` under it and starts with the `default`; leaving `site_access` unset means `all`:

```json
{
  "type": "object",
  "properties": {
    "site_access": {
      "type": "string",
      "enum": ["all", "listed"],
      "default": "all",
      "title": "Websites the browser may open",
      "description": "All websites, or only the ones you list below."
    },
    "allowed_sites": {
      "type": "string",
      "title": "Allowed websites",
      "description": "Only used when the browser may open listed websites only. Domain names separated by commas, such as example.com, mail.example.org. Each includes its subdomains."
    },
    "private_addresses": {
      "type": "string",
      "title": "Private addresses the browser may open",
      "description": "By default the browser opens public internet addresses only. To let it open a device or service in your own network, enter its host name, IP address or range, separated by commas, such as nas.example.com, 192.168.1.20, 192.168.1.0/24."
    }
  }
}
```

With `listed`, Chromium itself enforces the list, for the AI apps and for the
owner on the screen alike (it is one browser):

- Pages, frames and redirects to any other site are refused ("blocked by
  administrator"), and so is every `file://` and `chrome://` address
  except the new-tab page. A managed policy (`URLBlocklist` `*` plus
  `URLAllowlist`) does this.
- Every other request a page makes (fetch, images, scripts, WebSockets,
  addresses given as IP numbers) goes to `route-proxy.cjs` like all of the
  browser's traffic, which refuses it unless the site is listed.
- The name of a site that is not listed is not even looked up, so a page cannot
  leak data through DNS queries.

The entrypoint writes the policy to `/tmp/chromium-policies` (the image links
`/etc/opt/chrome_for_testing/policies/managed` there, as the root filesystem
is read-only) and then makes the file and its folder read-only, so nothing
running in the container can change or add a policy afterwards.

Consequences the owner should know:

- Sites load their pictures, scripts and fonts from other domains (a CDN, a
  separate static domain). Those have to be listed too, or the page loads
  incompletely.
- Signing in through another provider ("Sign in with Google") needs that
  provider's domain on the list.
- A misconfiguration stops the add-on with a message in its log instead of
  starting a browser that reaches nothing: `listed` with an empty list, a
  value of `site_access` other than `all` or `listed`, or an entry that is
  not a domain name.

## Settings: private addresses

The browser runs beside the owner's other services, and both web pages and AI
apps decide where it goes. So it opens public internet addresses only, on every
route. Closed are this server and the add-on itself, private and link-local
networks, the tailnet (`100.64.0.0/10`), IPv6 local addresses and every other
range that is not public, in every spelling (`::ffff:10.0.0.1`).

| Field | Variable | Values |
|-------|----------|--------|
| `private_addresses` | `PRIVATE_ADDRESSES` | What the browser may open all the same: host names (each includes its subdomains), IP addresses and ranges such as `nas.example.com, 192.168.1.20, 192.168.1.0/24`, separated by commas, spaces or new lines. Empty by default |

- Chromium sends every request to `route-proxy.cjs` on `127.0.0.1:3128`, loopback
  included (managed policy `ProxySettings`), WebRTC may not send UDP around it
  (`WebRtcIPHandling`), and Chromium looks up no name itself
  (`--host-resolver-rules`). A redirect, a frame, a download or a WebSocket is a
  request like any other.
- `route-proxy.cjs` looks the name up, checks the addresses (`addresses.cjs`) and
  connects to exactly the address it checked. A name that later leads somewhere
  else is checked again.
- A refused `http` page says so and names the setting. For `https` Chromium
  shows its own error page (`ERR_TUNNEL_CONNECTION_FAILED`). The AI app's
  answer and the add-on's log give the reason in both cases.
- An entry that is a host name opens private networks, but not this server's
  loopback or a link-local address, where cloud servers hand out credentials.
  Those need an entry that is an address or a range.
- The add-on's own ports (8931, 6080, 5900, 9222, 3128, 1055) stay closed
  whatever the setting says. On a route, they are closed for every entered host
  name, too.
- On a route, an entered host name is resolved by the network behind the route,
  which then decides where it leads. Enter only domains you control.
- With `site_access` `listed`, a private site has to be in both settings.
- An entry that cannot be read stops the add-on with a message in its log.

The server's own public address counts as public: what listens there is open to
the internet and needs its own protection.

## Settings: how the browser reaches websites

By default the browser leaves through the palaia server's own internet
connection. On a rented server every website then sees a data-centre
address, and sites with a sign-in often treat that as suspicious. A route
sends all of the browser's traffic another way instead.

In palaia the owner chooses the route under **Settings › Network route**, for
the whole server or for the browser alone
([byte5ai/palaia#1242](https://github.com/byte5ai/palaia/issues/1242)), not in
the add-on's own settings. palaia's catalog entry declares
`"network_route": "settings"` and offers no route fields; palaia sets the
variables itself:

- Own connection (`direct`): palaia sets none of them.
- A proxy or an exit node: `ROUTE=proxy`,
  `PROXY_URL=http://palaia-route:3128`, `PROXY_USERNAME` and
  `PROXY_PASSWORD`. That proxy is palaia's route gateway, which forwards to
  the owner's proxy or Tailscale exit node.

The image reads these variables. `ROUTE=tailscale` is for running the image
outside palaia:

| Variable | Values |
|----------|--------|
| `ROUTE` | `direct` (the default): the server's own connection. `proxy`: through `PROXY_URL`. `tailscale`: through an exit node of the owner's tailnet |
| `PROXY_URL` | `socks5://host:port` or `http://host:port`. Only scheme, host and port: an address with a user name or password in it is refused |
| `PROXY_USERNAME` | The proxy's user name, if it wants one |
| `PROXY_PASSWORD` | The proxy's password. Secret |
| `TAILSCALE_AUTH_KEY` | An auth key from the Tailscale admin console. Secret. Needed for the first sign-in only |
| `TAILSCALE_EXIT_NODE` | The exit node's name or Tailscale IP address, such as `home-router` or `100.101.102.103` |

With a route, the browser can reach nothing except through it:

- `route-proxy.cjs`, which gets all of Chromium's requests, looks names up
  through the route as well: DNS over HTTPS at `1.1.1.1` (Cloudflare), or
  `8.8.8.8` (Google) if that does not answer. This server's DNS never sees them.
  The route then gets the checked address. A name from `private_addresses` goes
  to the route as a name and is resolved there, since often only the network
  behind the route knows it.
- `route-proxy.cjs` hands each request to the route and nowhere else, through a
  tunnel (SOCKS5, or `CONNECT` on an HTTP proxy). An HTTP proxy that allows
  `CONNECT` for `https` only cannot open plain `http` pages, except those from
  `private_addresses`, which it gets in absolute form. The proxy's
  user name and password are used only towards the proxy; Chromium never
  sees them, so no sign-in dialog ever appears on the screen.
- If the route is down, nothing falls back to direct. A plain `http` page
  shows "Route unreachable" with the reason; Chromium shows its own error
  page for `https` (`ERR_TUNNEL_CONNECTION_FAILED`). A wrong password says
  so on the page and in the status.
- With `site_access` `listed`, Chromium's own policy still refuses
  unlisted pages, and `route-proxy.cjs` refuses requests to unlisted sites
  (and to bare IP addresses) before they reach the route. Listed sites go
  through the route.
- The secrets are taken out of the environment before anything else starts;
  only `route-proxy.cjs` gets the proxy password, and tailscale reads the
  auth key from a file in the private runtime directory, deleted after the
  sign-in. `file://` stays closed in the browser, because the container's
  initial environment (under `/proc`) still holds them. Neither appears in
  the log, in the status or in a tool result.

Through Tailscale (`ROUTE=tailscale`, outside palaia):

- tailscaled runs in userspace networking mode: no TUN device, no
  capabilities. The browser's device in the tailnet is named
  `palaia-browser`. Its sign-in is kept on the volume (`/data/tailscale`),
  so a restart or an update signs in again on its own; the auth key is used
  for the first sign-in, after it was replaced (the device signs in again
  with the new key), or when the sign-in was lost.
- The exit node must be approved as one in the admin console, and the
  tailnet's access rules must let `palaia-browser` use it. An exit node
  gives access to the internet, not to its own local network.
- Until tailscaled reports the
  exit node online and it answers a ping through the tailnet,
  `route-proxy.cjs` passes nothing on, because tailscaled would otherwise
  connect directly.
- `TAILSCALE_LOGIN_SERVER` points the add-on at another control server, such
  as Headscale; the Tailscale smoke test uses it.

### Route status

The image's health check prints one JSON line, which Docker keeps in the
container's health log (`docker inspect`, `State.Health.Log[].Output`):

```json
{"mcp":"ok","route":{"route":"proxy","target":"proxy socks5://proxy.example.net:1080",
 "state":"reachable","detail":"proxy answers","checked_at":"…","last_ok_at":"…","last_error_at":null},
 "sign_in":[{"site":"shop.example.com","since":"…"}]}
```

`state` is `starting`, `reachable` or `unreachable`; `detail` says why
(for example "the exit node home-router is offline" or "proxy … refused
the user name or password"). With the direct route it is
`{"mcp":"ok","route":{"route":"direct"},"sign_in":[]}`. The route is checked every 30
seconds (every 5 while it is down) and after every request that fails on
it. A route that is down does not make the add-on unhealthy: the screen
keeps working and pages say what is wrong. `route-proxy.cjs` also logs every
change of the state.

A misconfiguration stops the add-on with a message in its log: a route
other than `direct`, `proxy` or `tailscale`; a proxy address that is not
`socks5://` or `http://`, has no port or contains credentials; a password
without a user name; the Tailscale route without an exit node, or without
an auth key before the first sign-in.

## Tools

The add-on offers Playwright MCP's core tools; the optional `vision`, `pdf`
and `devtools` sets are not switched on. Two core tools are withheld:
`browser_run_code_unsafe` runs arbitrary JavaScript in the Playwright MCP
process (its own description calls it "RCE-equivalent"). No flag or config
file switches it off, so `mcp-server.cjs` removes it from the list Playwright
MCP builds its tool set from before the server starts, and refuses to start
if a new Playwright MCP version no longer has it where expected. An AI app
that a web page talked into calling it could otherwise read and send
anything the process can reach and rewrite the site-access policy.
`browser_evaluate`, which runs JavaScript inside the page and so under the
browser's own rules, stays.

`browser_network_request` returns what a request sent and got. The owner signs
in on the same screen, so that would hand their password, cookies or tokens to
an AI app. `browser_network_requests`, the list of requests, stays, with
addresses that end before their parameters. What an open page itself holds can
still be read by an AI app, as with any page.

Every answer to an action (`browser_navigate`, `browser_click` and so on)
holds the page's snapshot itself, so no `browser_snapshot` call has to
follow. Playwright MCP on its own would write the snapshot to a file and
answer with a link to it, which no AI app can open here; `mcp-server.cjs`
changes that. For new console messages the answer names
`browser_console_messages`.

### Files

Every download goes to `/data/files/downloads` on the volume, whether an AI
app or the owner on the screen started it (managed policy
`DownloadDirectory`). `files.cjs` tells the AI apps and adds four tools:

| Tool | What it does |
|------|--------------|
| `browser_downloads` | Lists the files as JSON: `{"files":[{"name","size","type","downloaded_at"}],"unfinished":0}`, newest first |
| `browser_download_read` | The text of a PDF (with `pdftotext`) or text file, up to 50,000 characters per answer (`offset` goes on), or an image. With `as_file`, the unchanged file as an embedded resource, up to 20 MB |
| `browser_download_delete` | Deletes one file |
| `browser_file_add` | Brings in a file for an upload form, as text or base64, and returns the path for `browser_file_upload` and `browser_drop`. Up to 3 MB per call; a larger file, up to 20 MB, comes in parts with `append_to` |

- The answer to the action that started a download names the file and its
  size, under "Downloads". It waits up to 10 seconds for a download to finish.
  A download that takes longer to start is named in the next answer.
- An address that is a file is no error any more: it is downloaded, and the
  page before it stays open. PDFs are downloaded as well instead of being
  shown on the screen (policy `AlwaysOpenPdfExternally`), because no tool can
  read what Chromium's viewer shows.
- `browser_file_upload` and `browser_drop` also take a downloaded file by its
  plain name, and one brought in by the path `browser_file_add` returned.
  Otherwise they reach only files in `/data/files` and Playwright's output
  folder, not the profile, whatever workspace the AI app names
  (`--ignore-roots`).
- Downloads survive restarts and updates. The oldest are deleted when there
  are more than 100 or they take more than 500 MB; the newest always stays.
  Files brought in for uploads and unfinished downloads go at every start,
  the oldest brought in also when they take more than 100 MB.
- Chromium asks on the screen before it keeps some files, such as programs and
  files from unencrypted (`http`) websites. Until the owner confirms, the download counts as unfinished.

The owner reaches the files through an AI app; the dashboard has no page for
them yet ([byte5ai/palaia#1446](https://github.com/byte5ai/palaia/issues/1446)).

### Sign-ins

When a website asks for a sign-in, the answer says so under "Sign-in needed",
names the site and tells the AI app to ask the owner to sign in on the
browser's screen. `sign-in.cjs` decides this without judging the page's text.
A page counts when

- the site answered with HTTP 401, or
- it shows a field for a user name or password (by the field's type and
  `autocomplete`, not one for a new password), and either its address is that
  of a sign-in page (`/login`, `sso.…` and the like) or the AI app had asked
  for another page and was sent there. After a request for a site's front
  page, the page it leads to must consist of little else than the form,
  because many front pages lead on to a start page with a login box.

A login box in the header of an open page does not count. Not recognised are
sign-in pages without such a field and address, for example one that only
offers "Continue with …" buttons.

The health check reports the sites too (`sign_in`, see "Route status"), so
palaia can tell the owner. A site leaves the list when the page that was asked
for opens, when the tab moves from the sign-in page to another page of the
site (also when the owner signs in on the screen), after 24 hours, and at a
restart.

palaia itself marks every result of this add-on as untrusted content
written by third parties, because it declares the `network` permission
(the hub's `palaia_hub.upstream.untrusted`).

## Volume

`/data` is the add-on's named volume. The browser profile lives in
`/data/profile` (cookies, local storage, logins) and downloads in
`/data/files/downloads`, so both survive restarts and image updates. Treat it as a credential: whoever has the volume has the
logged-in sessions.

The image contains an empty `/data` owned by uid/gid 1000. Docker fills a
new, empty named volume from it, so a fresh volume is writable without any
setup.

## Runtime posture

The image is built for exactly what the supervisor always applies:

```
--cap-drop ALL --security-opt no-new-privileges --read-only
--tmpfs /tmp --shm-size 256m --memory 1g --pids-limit 512
-v <volume>:/data      # and Init: true (docker's init as PID 1)
```

- Runs as uid/gid 1000 (`node`).
- Root filesystem read-only. Every runtime write goes to `/tmp` (`HOME`,
  X socket and lock, font and shader caches, Playwright output) or to
  `/data` (the profile and the files).
- Chromium runs with `--no-sandbox`: its sandbox needs user namespaces or a
  setuid helper, both unavailable without capabilities. The container is the
  isolation boundary.
- Works with or without Docker's `--init`; the image's own tini runs as a
  subreaper below it.

Chromium is started by the entrypoint with `--user-data-dir /data/profile
--no-sandbox --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222`,
maximized to the display, and with `--host-resolver-rules` when site access
is `listed` or a route is set (see the two "Settings" sections). Playwright MCP is started through
`mcp-server.cjs` with:

```
--port 8931 --host 0.0.0.0 --allowed-hosts '*'
--cdp-endpoint http://127.0.0.1:9222 --output-dir /tmp/playwright-output
--shared-browser-context --ignore-roots
```

Playwright MCP does not start a browser of its own: launched with
`--user-data-dir` it would open Chromium on the first tool call and close it
when the last AI app disconnects, and the owner would see a black screen
while nothing is connected. Attached over CDP it uses the one browser that is
always open, and every MCP session shares its pages
(`--shared-browser-context`).

## Lifecycle

The entrypoint starts the route (tailscaled and `route-proxy.cjs`, only
with a route other than `direct`), Xvfb, x11vnc, websockify, Chromium and
Playwright MCP in that order and waits for each to be ready.

- If any of them exits, it stops the others and exits with status 1, so
  Docker's restart policy restarts the add-on as a whole.
- On `SIGTERM` (`docker stop`) it stops Playwright MCP first, then Chromium,
  which writes the profile to disk on `SIGTERM`, then the rest, and exits 0,
  well inside Docker's 10-second stop timeout.
- Right before it stops Chromium, `cookies.cjs` saves the cookies to
  `/data/cookies-at-stop.json`, readable for the add-on's user only. The next
  start deletes the file and puts back what the profile lacks, so a sign-in
  from just before a restart is not lost if Chromium did not write it. The log
  then says how many cookies that were.
- If the owner closes Chromium's last window on the screen, Chromium exits
  and the add-on restarts with a fresh window, profile intact.
- A Chromium profile lock left behind by a killed or replaced container is
  removed at start; only this container ever uses the profile.
- After a hard kill without a stop (`SIGKILL`, out of memory) Chromium may lose cookie
  changes from its last 30 seconds or so; local storage and everything older
  are kept.

The Docker `HEALTHCHECK` sends a real MCP `initialize` to
`http://127.0.0.1:8931/mcp` with node (no curl in the image) and closes the
session again. It is healthy only when the MCP server answers.

## Build

```bash
docker build -t palaia-browser:dev .
```

For the other architecture, with buildx:
`docker buildx build --platform linux/arm64 -t palaia-browser:dev-arm64 --load .`.
The Dockerfile has nothing architecture-specific; Playwright downloads the
matching Chromium build.

To move to a newer Playwright MCP, change the version in `package.json`, run
`npm install --package-lock-only` in this directory, check the CLI flags above
against that release's README, check that `mcp-server.cjs` still mirrors
that release's `cli.js`, and rebuild. The smoke test fails if the withheld
tools come back.

## Smoke test

```bash
smoke/smoke-test.sh palaia-browser:dev
```

It needs only Docker. It starts the image under the posture above with a
brand-new volume and no published ports, then, from a second container on
the same network (using the image's own node as the client):

1. waits for `healthy`, checks that `/data` belongs to 1000:1000 and that
   Chromium is already running;
2. runs MCP `initialize` and `tools/list`, and calls `browser_navigate` to
   `https://example.com`, expecting the title "Example Domain" and the page's
   snapshot in the answer, then `browser_click`, expecting the changed page
   and a hint at the console message it caused; Chromium must still be
   running after that session ended;
3. fetches `:6080/vnc.html` (expects 200) and checks that ports 5900 (VNC)
   and 9222 (DevTools) are refused;
4. opens a small website (`smoke/files-fixture.mjs`): a clicked download and
   a PDF's address must be named in the answers, the PDF's text and the file
   itself readable, a file brought in and a downloaded one arrive in an upload
   form, and no file outside the two folders be reachable, even if the AI app
   names the profile as its workspace; a redirect to a sign-in page and an HTTP 401 must be
   named in the answer and the health check, a login box on an open page not,
   and the note must go after the sign-in; the list of requests must not show
   an address's parameters;
5. sets a cookie and a local storage value, restarts the container while the
   browser is open, and reads both back; the downloads must still be there;
   then sets another cookie, saves the cookies as a stop does, kills the
   container so that Chromium writes nothing, and reads that cookie back;
6. checks that `docker stop` takes less than 10 seconds and exits 0;
7. starts it again with site access `listed` and only `example.com`:
   a request from that page to `https://example.org` must fail while one to
   `example.com` loads, `https://example.org` must be refused as a page, and
   neither the policy file nor a new file in its folder can be written from
   inside the container;
8. starts it with `listed` and an empty list and expects it to stop with a
   message saying so.

Step 2 also checks that `browser_run_code_unsafe` is not offered.

```bash
node --test smoke/addresses.test.cjs smoke/route-proxy.test.cjs
smoke/address-test.sh palaia-browser:dev
```

These check which addresses the browser opens. The first covers the ranges and
the setting (`addresses.cjs`) and how the proxy copes with broken answers,
aborted requests and slow readers. The second needs Docker and internet access: from
an open page, a redirect, a link, a frame, a request, a WebSocket, a download,
WebRTC and a name whose address changes must not lead to a private server that
logs every connection; the add-on's own ports stay closed even with every
address entered; entries by name and by range open what they name.

```bash
smoke/route-test.sh palaia-browser:dev
smoke/tailscale-test.sh palaia-browser:dev
```

These check the route. Both put the test website on a network only the
route reaches, give the browser a DNS server that logs every query, and
point every name it answers at a decoy that logs every connection, so a
lookup or a request that bypasses the route shows up.

- `route-test.sh` runs against Squid (HTTP proxy) and go-socks5-proxy
  (SOCKS5), both with a password: the website sees the proxy's address for
  a page and a WebSocket opened through MCP and for the page opened on the
  owner's screen (through Chromium's DevTools, not MCP); with `listed`, an
  unlisted site is refused as a page, a request and a WebSocket; a stopped
  proxy and a wrong password give a plain message and the status
  `unreachable`; nothing was looked up or sent directly (and, as a control,
  the same page without a route is caught by both); the password is in no
  log, health check output or tool result; `file:///proc/1/environ` does
  not open; misconfigurations stop the add-on with a message.
- `tailscale-test.sh` builds a throwaway tailnet (Headscale and the official
  `tailscale/tailscale` image as exit node; it needs internet access for
  Tailscale's public relay servers): the website sees the exit node's
  address; a new container on the same volume signs in again without the
  auth key; a stopped exit node gives "Route unreachable" and the status
  `unreachable`; no name under the test domain was looked up by the
  browser, nothing was sent directly, the auth key is in no log, and
  `docker stop` stays under 10 seconds.

Each test removes its containers, volumes and networks at the end. CI
(`.github/workflows/ci.yml`) runs all three on amd64 and arm64 for every
pull request.

CI also runs `script/check-catalog-entry`: palaia's catalog entry for this
add-on (its starter index on palaia's `main`) must name this image and the
ports and settings `entrypoint.sh` uses, and declare
`"network_route": "settings"` without offering route fields of its own. A
change to either side that breaks that shows up here.

To look at the screen by hand on a development machine, publish the noVNC
port to loopback only, e.g. add `-p 127.0.0.1:6080:6080` to the `docker run`
and open `http://127.0.0.1:6080/`.

## Release

A tag `v<version>` on `main` (an owner action) makes CI build both
architectures as OCI archives, run the smoke tests on the images loaded from
them, and push those archives, with their provenance attestations, as
`ghcr.io/byte5ai/palaia-browser:<version>` (`script/push-image`). Nothing is
built a second time. Every pull request runs the same push against a
throwaway registry (`smoke/push-test.sh`). `VERSION` and `CHANGELOG.md`
are bumped together in the PR before the tag (SemVer: fix = patch, feature =
minor). Images up to 0.1.0 were built from `v3/addons/browser` in palaia and
published as `ghcr.io/byte5ai/palaia-addon-browser`. The run summary shows the
multi-arch digest; palaia's add-on index pins that digest, never the tag.
A version that is already in the registry is never pushed again: a rerun of
the release for it stops after the tag check.
