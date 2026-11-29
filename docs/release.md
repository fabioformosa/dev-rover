# Releasing dev-rover

Releases are made by a maintainer. This change does not cut the first release.
Until 1.0, normal releases advance the minor version; patches are for hotfixes
cut from a release tag. Main carries the next target as a `-dev` version
(for example, `0.2.0-dev.0` after `0.1.0`), not a number incremented per
commit. Main remains `0.0.0` until the first release commit.

## Release flow

1. On main, make a release commit changing the version in both package files:

   ```sh
   npm version 0.1.0 --no-git-tag-version
   git add package.json package-lock.json
   git commit -m "Release 0.1.0"
   git push origin main
   ```

2. Tag that commit and publish a GitHub Release:

   ```sh
   git tag -a v0.1.0 -m "Release 0.1.0"
   git push origin v0.1.0
   gh release create v0.1.0 --verify-tag --generate-notes
   ```

3. Make a second commit on main for the next target:

   ```sh
   npm version 0.2.0-dev.0 --no-git-tag-version
   git add package.json package-lock.json
   git commit -m "Start 0.2.0 development"
   git push origin main
   ```

Subsequent releases use the same three commands (`npm version <v>
--no-git-tag-version`, `git tag -a`, and `gh release create --verify-tag
--generate-notes`) with the appropriate versions. For a hotfix, start from
the relevant tag, land the release commit on main before tagging, and use a
patch version.

Publishing the GitHub Release starts the `npm-release` workflow. It checks out
the tag with full history, verifies a stable matching version, fetches main
and checks ancestry, and verifies the version is not on npm. A failed lookup
stops the release; only npm's E404 means the version is absent. It then runs
`npm ci`, `npm run check`, and `npm publish --provenance`. Publishing runs
`prepack`, which builds the plugin first and the GUI bundle second.

Do not run a build while an OpenCode run is active: it rewrites files OpenCode
watches and aborts the run. At release time, inspect the local package with
`npm pack --dry-run` only when no run is active. After the first publish,
`npm pack dev-rover@0.1.0 --dry-run` should list `dist/src/index.js` and
`dist/gui-experimental.cjs`.

## Authentication and recovery

For the first publish (`0.1.0`), put a granular publish-only npm token in
the `NPM_TOKEN` secret of the GitHub `npm-release` environment. Trusted
publishing requires the package to exist first. After `0.1.0`, configure npm
trusted publishing for this repository, workflow `release.yml`, and
environment `npm-release`; remove `NPM_TOKEN` so `0.1.1` and later publish
with OIDC and provenance. After `0.1.1` exists, revoke the token and enable
“Require 2FA and disallow tokens” on npm.

npm versions are immutable. If a publish succeeds and a later step fails,
do not rerun the tag: fix the problem and release a patch instead. Inspect
the registry and workflow logs before deciding how to recover from any
uncertain failure.

## Manual repository hardening

These settings require repository administrator access:

- Require the `check` job in main branch protection.
- Add a tag ruleset protecting `v*`.
- Require reviewers for the `npm-release` environment.

The dev-rover CI adapter remains `none` until its GitHub token can read
Actions; enabling it without that permission would stall runs.
