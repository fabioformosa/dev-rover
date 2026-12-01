# Changelog

All notable changes to dev-rover are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/). Each released version has one section, written when the
release is made and shipped with the package.

## [0.9.0] - 2026-12-02

Covers everything since 0.1.2; versions 0.2.0 through 0.8.0 were never released.

### Added

- `/dev-rover bot`: chat about dev-rover in a session of its own, without starting any work item,
  plan, exploration or run. Its first reply announces the installed version and the changelog
  sections this installation has not seen, and later answers come from the documents shipped with
  the package through the `dev_rover_docs` tool. It needs no network and no project configuration.
- Capture field defaults: a `capture.fields` entry can declare a `default`, applied when the form is
  not shown or its answer is left empty, and to every creation that names no value for that key,
  including `explore` and the containers it writes. An explicit value always wins.
- GitHub Issues milestone placement: the adapter accepts a `milestone` capture key and resolves its
  title to the number `issue_write` needs through `options.milestones`; `assignee` is accepted too.
- Documented operation contracts: what each tracker, CI and release operation receives and answers,
  with a worked example of a two-step create.
- Setup asks its questions in chat, one at a time, with `/dev-rover setup chat` to repeat the current
  question and `/dev-rover setup answer <value>` to answer it; `#1`, `#2`, and so on select a listed
  option. Setup prepares the starter configuration when `.dev-rover/config.jsonc` is missing, so
  `init` is no longer a prerequisite.
- `npm run release:version` for the release commit.
- SonarQube/SonarCloud analysis in CI, including the quality-gate wait and coverage upload, with the
  quality, security, reliability, maintainability and coverage badges in the README.

### Changed

- The npm package now ships `CHANGELOG.md`, `docs/reference.md`, `docs/getting-started.md` and
  `docs/integration-presets.md`, so the bot can read them from the installed copy.
- Reviewers and the coordinator receive the green check evidence (`Brief.verified`): every declared
  check, its command, fingerprint, head, timestamp, tail and log path. The review shell accepts only
  read-only git (`diff`, `log`, `show`, `status`, `rev-parse`, `merge-base`, `blame`, `ls-files`);
  builds, tests, chained commands and writing arguments are denied. Check replay is limited to the
  dev, check-fixer and ci-fixer roles.
- Jira statuses are matched by id: the adapter resolves each configured state name to its id and
  selects transitions by destination id, so the configuration keeps working when an account displays
  statuses in another language. A localized name still works for that account.
- Schema `$id`s now point at the schemas' raw GitHub URLs instead of the dead `dev-rover.ai` URLs,
  including the presets, this repository's configuration and the GUI bundle.
- The committed Desktop GUI bundle moved from `dist/` to `gui/` (exported as `./gui-experimental`):
  `dist/` is generated, wiped by `npm run build` and no longer tracked.
- `/dev-rover doctor` names each adapter's origin and preset, reports missing MCP tools with the
  configuration that provides them, and ends with a "What to fix" list.

### Fixed

- A typed `/dev-rover capture <description>` no longer waits for a placement form no client can draw:
  it creates the item with the declared defaults applied and reports `placement not asked (…)` for
  the optional fields, refusing before writing when a required field has no default.
- Malformed operation results are handled safely instead of being read as valid data.
- Jira work items whose status is displayed in a localized language no longer make `plan` refuse the
  item.
- SonarQube and SonarJS findings, and CI hardening around the generated bundle.

### Security

- The review shell policy is quote-aware: it decodes the command before matching git words and
  rejects variable expansions, command substitutions, backslashes outside single quotes, quote
  splicing, shell escapes and chained commands, so a declared check cannot be smuggled past the
  read-only rule.

## [0.1.2] - 2026-11-29

First release.

### Added

- `/dev-rover capture [<description>]`: record one unplanned work item, prepared in the tracker
  language and approved before it is created.
- `/dev-rover explore`: shape an idea, or an oversized work item, into draft work items.
- `/dev-rover plan <ID>`: refine one work item until a run can develop it, and save the approved
  specification and acceptance criteria in the work item.
- `/dev-rover run <ID>` and `/dev-rover resume <ID>`: develop a planned work item through setup,
  local checks, independent review, merge and CI, in an isolated Git worktree on a task branch.
- Local checks derived from the repository, run once per content and answered from the green result
  when the files did not change.
- Independent reviewers for code, security and tests, with a configurable review gate.
- Human approval gates before merging into `main`, before pushing, or none, as the project allows.
- Drive modes and a model router that picks a model per assignment within the configured ceiling.
- Parallel work items in a container, parallel legs of a multi-repository route, and parallel
  repositories within a leg.
- Integrations for Jira Cloud, GitHub Issues, Jenkins and GitHub Actions, plus the built-in
  `local-md` tracker and projects without CI.
- `/dev-rover setup`, `/dev-rover init`, `/dev-rover doctor`, `/dev-rover config`,
  `/dev-rover status`, `/dev-rover stop` and `/dev-rover help`.
- Work item templates, repository checks and the project, user and local configuration layers.
- The OpenCode Desktop help pill for `/dev-rover` commands and their parameters.
