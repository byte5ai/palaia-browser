# Changelog

All notable changes to the palaia browser add-on. Versions follow
[SemVer](https://semver.org/); `VERSION` holds the current one.

## 0.3.1

- The browser opens public internet addresses only. Pages and AI apps can no
  longer use it to reach other services on the server, in the home network or in
  the tailnet, on any route
  ([#24](https://github.com/byte5ai/palaia-browser/issues/24)). To open your
  own, such as a NAS, enter its host name, address or range in the new setting
  "Private addresses the browser may open".
- When a page does not open, the AI app is told why.
- On a route, the browser looks names up through the route at a public resolver
  (Cloudflare, or Google if that does not answer) instead of leaving that to the
  proxy.
- Video calls in the browser need a server that relays them over TCP: WebRTC may
  no longer send UDP past the check. `file://` addresses are closed on every
  route.

## 0.3.0

- Files downloaded in the browser can be used: the answer names each download,
  and AI apps can list, read and delete the files, get the file itself, and
  bring one in for an upload form
  ([#14](https://github.com/byte5ai/palaia-browser/issues/14)).
- When a website asks for a sign-in, the answer says so and the health check
  reports the site
  ([#2](https://github.com/byte5ai/palaia-browser/issues/2)).
- A sign-in from just before a restart or an update is no longer lost if
  Chromium did not write it in time
  ([#21](https://github.com/byte5ai/palaia-browser/issues/21)).
- Uploads can no longer take files from all of `/tmp`, only from the folders
  for files, and an AI app can no longer widen that to the browser's profile
  by naming it as its workspace.
- `browser_network_request` is no longer offered, and
  `browser_network_requests` lists addresses without their parameters. An AI
  app could otherwise read the password the owner typed on the screen from the
  sign-in request.
- PDFs are downloaded instead of being shown on the browser's screen, so AI
  apps can read them.
- Moves to Playwright MCP 0.0.88 with a newer Chromium, and to a newer Node 22
  base image.

## 0.2.1

- After opening a page, clicking or any other action, the AI app gets the
  page's content in the answer instead of a link to a file inside the
  container that it cannot read
  ([#15](https://github.com/byte5ai/palaia-browser/issues/15)). New console
  messages are announced with the tool that returns them, not with a file.
- The README describes how palaia's network route drives the browser's route
  ([#13](https://github.com/byte5ai/palaia-browser/issues/13)).

## 0.2.0

- The browser's traffic can take an owner-chosen route instead of the
  server's own connection: an upstream proxy (SOCKS5 or HTTP, optionally
  with user name and password) or an exit node of the owner's tailnet
  ([#9](https://github.com/byte5ai/palaia-browser/issues/9)). New settings
  `route`, `proxy_url`, `proxy_username`, `proxy_password`,
  `tailscale_auth_key` and `tailscale_exit_node`. Names are resolved
  through the route, nothing falls back to direct when it is down, and
  `site_access` `listed` keeps working. The health check reports the
  route's state. Tailscale 1.106.6 is part of the image.

## 0.1.0

- First release: a headed Chromium driven by Playwright MCP, with a live
  view of its screen in palaia's dashboard, a persistent profile for the
  owner's sign-ins, and an optional list of the only websites it may open
  ([byte5ai/palaia#493](https://github.com/byte5ai/palaia/issues/493)).
- Published as `ghcr.io/byte5ai/palaia-browser:0.1.0` from this repository.
  The same version was first built from `v3/addons/browser` in
  [palaia](https://github.com/byte5ai/palaia) and published as
  `ghcr.io/byte5ai/palaia-addon-browser:0.1.0`; the history of that folder
  came along.
