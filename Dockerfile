# palaia add-on: managed browser (byte5ai/palaia#493, palaia ADR-008).
#
# One container with a virtual display, a headed Chromium driven by
# Playwright MCP (streamable HTTP on :8931/mcp), and a noVNC view of that
# display (:6080/vnc.html). The VNC server itself listens on 127.0.0.1 only.
# See README.md next to this file for the ports, the volume and the runtime
# posture the add-on supervisor applies.
#
# Build context: the repository root.
#
# The base image is pinned by tag and digest, like palaia's own v3/deploy/Dockerfile. To
# refresh it, resolve the digest again, e.g.
# `docker buildx imagetools inspect node:22-trixie-slim`, and update tag and
# digest together. The digest is the multi-arch index, so the same line
# builds for linux/amd64 and linux/arm64.
# Tailscale, for the optional route through an exit node of the owner's
# tailnet (byte5ai/palaia-browser#9). Only the two static binaries reach the
# image. Pinned by version and by the SHA-256 Tailscale publishes next to each
# tarball (https://pkgs.tailscale.com/stable/<file>.sha256). To move to a
# newer release, change the version and both sums together.
FROM node:22-trixie-slim@sha256:8aab0e10f343ab58893adc2250a47ec2bd1d3bf0d255e2d971a3045abbaea4e1 AS tailscale
ARG TARGETARCH
ARG TAILSCALE_VERSION=1.106.6
RUN set -eu; \
    case "${TARGETARCH:-}" in \
      amd64) sum=c5913f5e0ffe507759df6bdc318c6668b808dd798dd48ccdb085403c3b702eb7 ;; \
      arm64) sum=76acc25127c51ea02241030e996e986144d8b9e1097140bba84bd37853ed0c28 ;; \
      *) echo "no Tailscale build pinned for architecture '${TARGETARCH:-}' (build with BuildKit)" >&2; exit 1 ;; \
    esac; \
    name="tailscale_${TAILSCALE_VERSION}_${TARGETARCH}"; \
    node -e 'fetch(process.argv[1]).then(async (r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); require("node:fs").writeFileSync(process.argv[2], Buffer.from(await r.arrayBuffer())); })' \
      "https://pkgs.tailscale.com/stable/${name}.tgz" /tmp/tailscale.tgz; \
    echo "${sum}  /tmp/tailscale.tgz" | sha256sum -c -; \
    mkdir /out; \
    tar -xzf /tmp/tailscale.tgz -C /out --strip-components=1 "${name}/tailscale" "${name}/tailscaled"

FROM node:22-trixie-slim@sha256:8aab0e10f343ab58893adc2250a47ec2bd1d3bf0d255e2d971a3045abbaea4e1

ARG DEBIAN_FRONTEND=noninteractive

# Browsers live in the image, not in HOME, so the read-only root filesystem
# holds everything the browser needs to start.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    NODE_ENV=production

WORKDIR /opt/palaia-browser

# Playwright MCP, pinned exactly through package.json and package-lock.json.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
 && npm cache clean --force

# Display stack, VNC, noVNC, the init process and pdftotext (the text of
# downloaded PDFs, files.cjs), then Playwright's Chromium
# with its OS dependencies. `--no-shell` skips the headless shell: this image
# only runs the headed browser. The entrypoint starts it from a fixed path,
# `/usr/local/bin/palaia-chromium`, linked here to the one revision Playwright
# installed (the build fails unless there is exactly one; the folder is
# chrome-linux64 on amd64 and chrome-linux-arm64 on arm64), and Playwright MCP
# attaches to it over CDP.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      tini \
      xvfb \
      x11vnc \
      novnc \
      websockify \
      poppler-utils \
 && ./node_modules/.bin/playwright-core install --with-deps --no-shell chromium \
 && set -- /ms-playwright/chromium-*/chrome-linux*/chrome \
 && [ "$#" -eq 1 ] && [ -x "$1" ] \
 && ln -s "$1" /usr/local/bin/palaia-chromium \
 && rm -rf /var/lib/apt/lists/* /root/.cache /root/.npm /tmp/*

# noVNC's index page is a directory listing on Debian; send the root to the
# viewer instead, with automatic connect and scaling to the window.
RUN printf '%s\n' \
      '<!DOCTYPE html>' \
      '<meta http-equiv="refresh" content="0; url=vnc.html?autoconnect=1&resize=scale">' \
      > /usr/share/novnc/index.html

COPY entrypoint.sh /usr/local/bin/palaia-browser-entrypoint
COPY healthcheck.mjs /opt/palaia-browser/healthcheck.mjs
COPY mcp-server.cjs files.cjs sign-in.cjs cookies.cjs /opt/palaia-browser/
COPY route-proxy.cjs /opt/palaia-browser/route-proxy.cjs
COPY --from=tailscale /out/tailscale /out/tailscaled /usr/local/bin/

# Chromium (Chrome for Testing) reads managed policies from this directory.
# The root filesystem is read-only, so it points into /tmp, where the
# entrypoint writes the site-access policy at every start and then makes it
# read-only. Nothing else in /etc/opt/chrome_for_testing exists or can be
# created at runtime.
RUN mkdir -p /etc/opt/chrome_for_testing/policies \
 && ln -s /tmp/chromium-policies /etc/opt/chrome_for_testing/policies/managed

# /data is the add-on's named volume. Docker fills a new, empty named volume
# from this directory, ownership included, so it must exist and belong to
# uid/gid 1000 (the `node` user of the base image). It stays empty in the
# image: the browser profile is created at runtime under /data/profile.
RUN chmod 0755 /usr/local/bin/palaia-browser-entrypoint \
 && mkdir -p /data \
 && chown 1000:1000 /data \
 && chmod 0700 /data

# Every runtime write goes to /tmp (tmpfs) or /data (volume); the root
# filesystem is mounted read-only.
ENV HOME=/tmp/home \
    XDG_CACHE_HOME=/tmp/home/.cache \
    XDG_CONFIG_HOME=/tmp/home/.config \
    XDG_RUNTIME_DIR=/tmp/runtime \
    DISPLAY=:99

USER 1000:1000
WORKDIR /tmp

VOLUME ["/data"]
EXPOSE 8931 6080

HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "/opt/palaia-browser/healthcheck.mjs"]

# tini reaps zombies (Chromium leaves orphans) and forwards SIGTERM to the
# entrypoint script. `-s` registers it as a subreaper, so it also reaps when
# docker's own init (`--init`, `Init: true`) is PID 1 above it.
ENTRYPOINT ["/usr/bin/tini", "-s", "--", "/usr/local/bin/palaia-browser-entrypoint"]
