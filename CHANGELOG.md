# Changelog

All notable changes to the palaia browser add-on. Versions follow
[SemVer](https://semver.org/); `VERSION` holds the current one.

## Unreleased

- The add-on has its own repository, `byte5ai/palaia-browser`, and its image
  is published as `ghcr.io/byte5ai/palaia-browser`. Up to 0.1.0 it was built
  from `v3/addons/browser` in [palaia](https://github.com/byte5ai/palaia) and
  published as `ghcr.io/byte5ai/palaia-addon-browser`; the history of that
  folder came along.

## 0.1.0

- First release: a headed Chromium driven by Playwright MCP, with a live
  view of its screen in palaia's dashboard, a persistent profile for the
  owner's sign-ins, and an optional list of the only websites it may open
  ([byte5ai/palaia#493](https://github.com/byte5ai/palaia/issues/493)).
