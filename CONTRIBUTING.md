# Contributing to dev-rover

Use [GitHub Issues](https://github.com/fabioformosa/dev-rover/issues) for bug reports and proposals. For bugs, include the command you ran, what you expected, and what happened. Remove credentials and private project details from logs.

## Local development

Use Node.js 24+. The sources run directly through Node’s type stripping, and the tests import them as they are; OpenCode instead loads the built artifact in `dist/`. That is deliberate: OpenCode watches every file of the plugin’s module graph and reloads the plugin when one changes, which aborts a run in progress — a plugin loaded from `src/` would kill the very run that edits it.

`npm run build` writes `dist/`: the compiled sources, plus the templates, skills, presets and schema the plugin reads from disk. It is never automatic. Run it by hand while no run is active, because the files it rewrites are the ones OpenCode watches, and the reload that follows aborts the runs of that OpenCode instance. The running plugin keeps the previous build until the next `/reload`.

Stick to erasable TypeScript syntax.

```sh
npm install
npm run reinstall     # rm -rf node_modules + npm ci, cross-platform: the cure for a half-installed tree
npm run build         # dist/, the plugin and TUI bundle OpenCode loads
npm run test:unit     # quick feedback: levels 1-3, seconds
npm run test:changed  # while editing an adapter, web, tooling or the plugin: only the tests that cover the diff
npm run check         # typecheck and full test suite
npm run check:affected # affected local gate: selected checks, explicit deferred checks, full fallback on uncertainty
npm run check:full    # complete repository check plan (also the rollback target and pre-publication full gate)
npm run check:parallel # every repository check with bounded parallelism and per-check timing
npm run check:integration -- --head <sha> --base <sha> --evidence ci-evidence.json # complete CI evidence or full local gate
npm run test:timings  # optional: refresh scripts/test-shard-timings.ts from saved TAP/NDJSON durations
npm run check:baseline # pinned cold/warm/contended check latency baseline (docs/check-latency.md)
npm run check:ci-map   # classify facets required/optional; fail on a missing required integration gate
```

`npm run typecheck`, `npm run lint`, `npm test`, `npm run test:web` and `npm run check:parallel` reuse a green
facet when the verified task identity is unchanged, and print an explicit `reused <facet>: green result ...`
or `REUSE` line. The identity includes the task, canonical command, relevant transitive source closure,
configuration, Node/tool versions, lock inputs and an allow-listed declared environment; only digests are
stored, never raw environment values or secrets. Per-facet closures cover the typecheck code set, linted
files, selected Node/web/E2E tests and their imports/assets/literal references plus shared dynamic surfaces;
selector fallback (`shared`, `uncertain`, `unmapped`, `missing-base`) or an incomplete closure scopes the
identity to the whole checkout content instead, so uncertainty always gets full invalidation. Unrelated
edits therefore keep a green result reusable while dependency/configuration/toolchain/lock/environment
changes and dirty snapshot content invalidate it. Only green results of runs that left the tree untouched
are stored (atomic writes under a user-private uid-scoped OS temp root keyed per checkout, with 0700
directories, 0600 files, bounded entries, a TTL, metadata and a short output tail); failed, cancelled,
timed-out, incomplete or tree-modifying runs are never stored, and symlinked, foreign-owned, oversized,
old-format, corrupt, missing or unwritable entries are misses, never a failed check. The temp reaper and
`npm run test:clean` never touch the shared cache or slot folders. Coverage runs (`DEV_ROVER_COVERAGE=1` or a
coverage option) always execute so lcov artifacts are produced; `test:web` is always coverage-producing, so
its cached green result is reused only while `coverage/web/lcov.info` exists and a deleted artifact forces a
real run. Set `DEV_ROVER_CACHE_DIR` to isolate the cache in a temporary folder.

Concurrent checks from every checkout share a machine-wide slot pool in a user-private uid-scoped root in the
OS temp folder (override `DEV_ROVER_SLOT_DIR`). The slot budget comes from the available CPUs
(`DEV_ROVER_SLOT_BUDGET` overrides it, minimum 1). A check that finds every slot busy waits with
`waiting for a check slot ...` and then runs green; slots whose owner PID is gone are reclaimed, slot files
are 0600, and a symlinked or foreign-owned slot root fails closed instead of trusting planted slots or tokens.
The per-checkout suite lock and run guards are unchanged, and child check processes inherit
`DEV_ROVER_SLOT_TOKEN` so nested suites do not hold a second slot while orchestrator workers still take their
own slots before the per-check timeout starts.

`scripts/test-shard-timings.ts` is an optional balancing aid: a test file without an entry gets
`DEFAULT_WEIGHT_MS` (5 s) and still lands in exactly one shard, so adding a test never fails the shard tests.
Refresh the weights explicitly from real output with
`node --test --no-warnings --test-reporter=./scripts/file-duration-reporter.ts --test-reporter-destination=timings.ndjson <files>`
followed by `npm run test:timings -- timings.ndjson`; ordinary test runs never edit the tracked table.

`npm run check:baseline` records the check latency baseline before changing test selection. It requires a
clean tree (pin the revision, Node version, CPU count, slot budget and cache state in the report), runs the
representative web, engine, adapter, shared-types and docs changes plus the full check plan, and separates
per-task wall time, slot queue time, critical path and reused results. Cold uses a fresh isolated cache,
warm reuses the cold folder, and contended starts cold while a contender holds every machine slot for the
configured hold time and CPU-bound workers load the machine. Use `--scenario`, `--mode`, `--json <file>` and
`--markdown <file>` for a targeted comparison; the recorded baseline lives in `docs/check-latency.md`.
`npm run check:ci-map` reads `.github/workflows` and `package.json` to map every local check facet to its
CI job and flags missing, release-only or partial integration gates (`--json` prints the same map).
`node scripts/check-orchestrator.ts --report <file>` writes the per-check timing summary as JSON.

`npm run test:changed` maps changed `src/<area>/<file>.ts` to `test/<area>/<file>.test.ts`, web sources and
web test files to their relevant Vitest files, runtime assets and fixtures to their importers/referencers,
and scripts/tooling/test-support/test-only changes to the tests that cover or import them (reverse
dependencies and support helpers transitively). Changed web inputs (`web/index.html`, `web/src/styles.css`,
web assets) select all web tests; shared infrastructure (`schema/`, `templates/`, `presets/`, `skills/`,
package files, root build/test configs, core types), uncertain contracts (`gui/plugin.toml`), unmapped files
and a missing merge base select the complete fallback plan with an explicit reason; documentation-only
changes run nothing. `--dry-run` prints the mapping and reasons without running it. `npm run check:selection`
prints the full plan for typecheck, lint, Node/web/E2E checks (`--json`, `--files`, `--base`/`--head`), and
`node scripts/check-orchestrator.ts --shadow-selection` records the plan alongside the unchanged complete
check without authorising a merge. The decision record and trial evidence are in `docs/check-selection.md`.

The repository's declared check runs the affected local gate (`node scripts/check-orchestrator.ts --affected`).
It prints the affected plan and reports exactly which checks ran, which green results were reused and which
complete-plan checks were deferred; shared, uncertain, unmapped and missing-base changes take the complete
plan with an explicit fallback reason. Selected green is never full green: a selected result says deferred
checks were not proven. The documented full command remains `npm run check:parallel` / `npm run check:full`
(`node scripts/check-orchestrator.ts --full`); the rollback switch `DEV_ROVER_CHECK_MODE=full` forces that
complete plan even when `--affected` is configured. Before merging or protected publication, verify complete
CI evidence for the exact candidate head and base with
`npm run check:integration -- --head <sha> --base <sha> --evidence <ci-evidence.json>`; when that evidence is
unavailable, incomplete or stale (for example after a branch head change or a realignment that moves the base),
the command runs the full local gate instead and never accepts selected or shadow output as integration proof.
Tests exercise the branch, direct push and realignment paths in `test/release/check-integration.test.ts`.

CI (`.github/workflows/ci.yml`) runs the required integration jobs — typecheck, lint, the three test
shards, web tests and the Playwright E2E job (which installs Chromium with
`npx playwright install --with-deps chromium` before `npm run test:e2e:web`) — in parallel with consistent
npm install caching; shard test concurrency is derived from the available CPUs
(`DEV_ROVER_TEST_CONCURRENCY` overrides it). The `check` aggregate requires all of them, runs
`node scripts/check-ci-evidence.ts aggregate` (fails when a required job is missing, skipped, cancelled or
failed) and `node scripts/check-ci-map.ts` (fails when a required facet lacks a complete integration gate),
then downloads the shard and web coverage artifacts, merges them into `coverage/lcov.info`, uploads
`coverage`, and writes the `ci-evidence` artifact with the candidate head/base, required job results and
coverage artifact names. `node scripts/check-ci-evidence.ts verify --evidence ci-evidence.json --head
<head-sha> --base <base-sha>` rejects incomplete evidence and stale evidence after a head or base change.
Packaging/build remain optional release-only facets and `test-budget`/`test:changed` optional local gates;
`scripts/check-ci-map.ts` marks each facet required or optional explicitly. Before a direct target push
when branch CI is unavailable, run the documented full local gate `npm run check:full` (`node scripts/check-orchestrator.ts --full`,
the same complete `REPOSITORY_CHECKS` plan as `npm run check:parallel`), not the affected plan; it covers all
required facets including E2E. A red check stops the push and a head or base change invalidates a previous
green run (see `docs/check-latency.md#complete-integration-coverage-133`); the same full gate is the fallback
when `check:integration` has no complete CI evidence for the candidate. SonarQube depends on `check` as before.

The Desktop contribution is the zero-build Psychoscript plugin folder `gui/`: `gui/plugin.toml`
(contract 1.22, `server-rpc` capability, version kept in sync with `package.json`) and the CommonJS
window entry `gui/init.js` with its local modules. The package maps it as `./gui-experimental` to
`./gui/plugin.toml`; OpenCode Desktop 2.6.4 loads it from the installed package with no GUI build
step. `npm run release:version` updates the manifest version together with the package files.

The workflow engine is independent of OpenCode. Engine tests use in-memory fakes, adapter tests exercise real Git repositories, and plugin tests run in OpenCode with a fake model. Add or update tests alongside behavior changes.

`npm test` goes through `scripts/test-suite.ts`, which removes temp folders left by an interrupted run and refuses to start while a dev-rover worktree has uncommitted changes: a suite running over a tree a run is editing reports reds that are not real. `--force` skips both guards. The suite orders the selected files slowest-first from the timing table, builds the git fixture seed once per invocation for tests that use `test/support/git.ts` or `plugin-host.ts`, and supports `--shared-isolation` (used by `npm run test:unit` and the `test:budget` unit tier) to run unit files in a few shared-isolation batches, paying module startup once per batch while running every test and assertion. Plugin tests use an in-memory SQLite host database and copied prepared fixtures (including linked worktrees) where the setup is not what the test exercises. `npm run test:budget` checks that the fast tier stays fast and large enough (docs/design.md §14.2).

Every fixture creates its temporary directories with `tempDir` from `test/support/temp.ts`, never with a bare `mkdtempSync`: the helper removes them when the process exits.

See the [design](docs/design.md), [testing strategy](docs/design.md#14-testare-dev-rover), and [release guide](docs/release.md) for details.
