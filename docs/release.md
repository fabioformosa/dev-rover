# Releasing dev-rover

Releases are made by a maintainer. This change does not cut the first release.
Until 1.0, normal releases advance the minor version; patches are for hotfixes
cut from a release tag. Main carries the next target as a `-dev` version
(for example, `0.2.0-dev.0` after `0.1.0`), not a number incremented per
commit. Main remains `0.0.0` until the first release commit.

## First publication

The package must exist on npm before a trusted publisher can be configured.
The maintainer prepares the first stable version and publishes it manually
from a clean, reviewed checkout when no OpenCode run is active:

```sh
# Add the 0.1.0 section to CHANGELOG.md first (see Changelog below).
npm version 0.1.0 --no-git-tag-version
git add CHANGELOG.md package.json package-lock.json gui/plugin.toml
git commit -m "Release 0.1.0"
git push origin main
npm ci
npm run check
npm login
npm publish --access public --provenance=false
```

The manual first publication disables provenance because it is not running
in the supported CI environment. Publishing invokes `prepack` and builds the
plugin and TUI artifacts only; the Desktop plugin is the zero-build `gui/`
folder. Verify the version on npm, then tag the release commit and
create its GitHub Release:

```sh
git tag -a v0.1.0 -m "Release 0.1.0"
git push origin v0.1.0
gh release create v0.1.0 --verify-tag --generate-notes
```

This release triggers the workflow, whose existing-version guard refuses to
republish it; this is expected. Then make a commit on main setting the next
target to `0.2.0-dev.0`.

## Configure trusted publishing

After the first publication, configure the package on npm under Settings →
Trusted publishing. Select GitHub Actions and enter these exact,
case-sensitive fields:

- Organization or user: `fabioformosa`
- Repository: `dev-rover`
- Workflow filename: `release.yml`
- Environment name: `npm-release`
- Allowed actions: explicitly enable **Allow npm publish**.

A newly configured publisher must complete its first successful publish
within two days; otherwise delete it and recreate it before trying again.
Schedule configuration accordingly. The workflow uses a GitHub-hosted runner,
Node 24, npm 11.5.1 or later, OIDC and provenance, without a permanent publish token.
After verifying trusted publishing works, restrict token publishing in npm
settings and revoke unused publish tokens. See
[npm's trusted publishing documentation](https://docs.npmjs.com/trusted-publishers/).

## Changelog

`CHANGELOG.md` at the package root describes what each release changed, in Keep a Changelog style.
It is not written at release time: unreleased changes accumulate under one fixed heading,
`## [NEXT-VERSION]`, while the work is developed. The `changelog` project skill
(`.opencode/skills/changelog/SKILL.md`) is the writing guide. Its reader is a human deciding whether
to upgrade, so an entry says whether the change affects them, what changed and what to do: new
features with their usage, fixes with the symptom and who was affected, breaking changes with the
migration. Only what an installed user can observe belongs in the file: internal refactors, tests,
CI, release tooling and contributor docs get no entry, however large they are for the team.

On release day, `npm run release:version <x.y.z>` does the mechanical part: it replaces
`## [NEXT-VERSION]` with `## [<x.y.z>] - <date>`, bumps `package.json`, `package-lock.json` and
the version in `gui/plugin.toml`, commits the files as `Release <x.y.z>` and creates the local
annotated tag `v<x.y.z>`. It refuses a dirty tree, a version that is not a stable `x.y.z`, a
missing or duplicated marker, an empty section, an existing section for that version and an
existing tag; `npm run release:version -- <x.y.z> --dry-run` prints what it would do without
changing anything.

Never edit a released section, never guess a version, and never rename the marker. The file ships
with the package (it is listed in `files`), so `/dev-rover bot` reads it from the installed copy: a
first bot announces the installed version's section, and a bot whose last-seen version is older
announces every section in between. A version with no section, such as a `-dev` build, is reported
as unavailable. `README.md` ships automatically, so the bot can read it too.

## Subsequent release flow

1. On main, cut the release commit and its local tag. The section is already written; the command
   replaces the marker, bumps the version in the package files and `gui/plugin.toml`, commits them
   and creates the annotated tag `v0.10.0`:

   ```sh
   npm run release:version 0.10.0
   ```

2. Push main and the tag, then publish a GitHub Release:

   ```sh
   git push origin main v0.10.0
   gh release create v0.10.0 --verify-tag --generate-notes
   ```

3. Make a second commit on main for the next target:

   ```sh
   npm version 0.11.0-dev.0 --no-git-tag-version
   git add package.json package-lock.json
   git commit -m "Start 0.11.0 development"
   git push origin main
   ```

Subsequent releases use the same three commands (`npm run release:version <v>`,
`git push origin main v<v>`, and `gh release create --verify-tag --generate-notes`) with the
appropriate versions. For a hotfix, start from the relevant tag, land the release commit on main
before tagging, and use a patch version.

Publishing the GitHub Release starts the `npm-release` workflow. It checks out
the tag with full history, verifies a stable matching version, fetches main
and checks ancestry, and verifies the version is not on npm. A failed lookup
stops the release; only npm's E404 means the version is absent. The check job
then runs `npm ci`, `npm run check`, and `npm pack`. Packing runs `prepack`,
which builds the plugin and TUI artifacts; the Desktop plugin is the committed
zero-build `gui/` folder. Only after that job succeeds does a separate job
receive OIDC permission and publish the packaged artifact with
`npm publish --ignore-scripts --provenance`. Dependency and package lifecycle
scripts do not run in the publishing job.

Do not run a build while an OpenCode run is active: it rewrites files OpenCode
watches and aborts the run. At release time, inspect the local package with
`npm pack --dry-run` only when no run is active. After the first publish,
`npm pack dev-rover@0.1.0 --dry-run` should list `dist/src/index.js`,
`dist/tui.js`, `gui/plugin.toml` and `gui/init.js`.

## Trust boundary and recovery

The release workflow itself may come from the tagged commit, so its checks
are not independent of the tag. Code already merged into main is trusted in
this personal project, where only the maintainer creates releases. Revisit
this design if tag creation or repository write access expands; an independent
trusted validator and administrative restrictions may then be needed.

A GitHub Release can remain visible when npm publishing fails. Check the
Actions result and the npm registry before recovery. If the version is absent,
fix the cause and retry as appropriate; if it is already published, it is
immutable and the guard will reject a retry. Fix the problem and publish a new
version instead. Do not assume a failed or interrupted job means npm did not
publish.

## Manual repository hardening

These settings require repository administrator access:

- Require the `check` job in main branch protection.
- Restrict repository write access and protect `v*` tags with a ruleset so
  only the maintainer can create or change release tags.
- Protect the `npm-release` environment with appropriate deployment rules and
  required reviewers where available.

The dev-rover CI adapter remains `none` until its GitHub token can read
Actions; enabling it without that permission would stall runs.
