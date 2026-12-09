# Contributing to the palaia browser add-on

This repository holds the container image of palaia's managed browser
add-on. palaia itself, including the add-on supervisor that runs this image
and the add-on index that lists it, lives in
[byte5ai/palaia](https://github.com/byte5ai/palaia). A change that needs both
sides (for example a new setting the install form must offer) lands in
palaia first or together with a release here; palaia pins each release of
this image by digest.

## Development setup

```bash
git clone https://github.com/byte5ai/palaia-browser.git
cd palaia-browser
script/setup      # npm ci, and the git hooks in .hooks/
docker build -t palaia-browser:dev .
smoke/smoke-test.sh palaia-browser:dev
```

You need Docker, and Node 22 to update `package-lock.json`. The README
describes the image, its settings, the runtime posture palaia applies and
what the smoke test checks.

## Branches and pull requests

`main` is protected: every change goes through a pull request, the
`ci-required` check (build and smoke test on amd64 and arm64) must pass, and
the branch must be up to date with `main`. Nobody pushes to `main` directly;
the pre-push hook in `.hooks/` refuses it.

- Work on a branch with a conventional prefix (`feat/`, `fix/`, `chore/`,
  `docs/`) and conventional commit messages.
- One logical change per pull request.

## Versions and releases

`VERSION` follows SemVer (fix = patch, feature = minor; a major only after
the maintainers agreed). Bump it together with `CHANGELOG.md` in the same
commit. A release is a tag `v<version>` on `main`, set by a maintainer;
`.github/workflows/release.yml` then builds, smoke-tests and publishes
`ghcr.io/byte5ai/palaia-browser:<version>`.

## Issues

Every issue has a **Type** (Bug, Feature or Task), open issues have exactly
one **Progress** value, optionally a **Priority** (Urgent, High, Medium,
Low) and any number of tags (labels).

- Bug: behaves differently than intended, regressions included.
  Feature: changes what the product can do. Task: everything else.
- Progress: Needs triage (from outside, not looked at yet), Accepted,
  Needs info (waits for the reporter), In progress, Needs maintainer (waits
  for a decision or approval), Blocked (external).
- Whoever sets Needs info, Needs maintainer or Blocked says in a comment
  what is missing.
- Blocked by another issue: set the "blocked by" dependency.
- An issue is declined by closing it as "Not planned" or "Duplicate", with a
  comment.
- Set field values through the API only with `POST …/issue-field-values`,
  never with `PUT`.

Details: engineering-standards, `skills/repo-setup/reference/issues.md`.

## Security

Report a vulnerability privately through GitHub's "Report a vulnerability"
on this repository, not in a public issue.
