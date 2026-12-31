# Check latency baseline and CI gate map

Baseline for issue #129 (parent initiative #126, "Test sustainability before standalone migration").
It records the local check latency before test selection changes and maps every local facet to the CI
gate that enforces it. Re-run the commands in this document at the head revision before rolling out
affected local gates (#134), and re-check the map after any workflow change.

## Reproduce and compare

Run the baseline on a clean checkout so the pinned revision, content fingerprint and cache outcomes
describe one exact tree (the script refuses a dirty tree unless `--allow-dirty` is passed):

```sh
npm run check:baseline
# or write the machine-readable report and the Markdown tables:
node scripts/check-baseline.ts --json baseline.json --markdown baseline.md
# targeted comparison between two revisions (same machine, same flags):
node scripts/check-baseline.ts --scenario web,engine --mode cold,warm --json head-web.json
npm run check:ci-map
node scripts/check-ci-map.ts --json
```

The runner uses an isolated temporary `DEV_ROVER_CACHE_DIR` and `DEV_ROVER_SLOT_DIR` per scenario and
run, takes the checkout suite lock, records revision, branch, dirty state, Node version, platform, CPU
count, slot budget and the configuration fingerprint, and prints the elapsed wall time, queue time,
critical path and reused results separately. `--scenario` accepts `all` or a comma list of `web`,
`engine`, `adapter`, `shared-types`, `docs` and `full`; `--mode` accepts `all` or a comma list of
`cold`, `warm` and `contended`.

### Modes and fields

| Mode | Cache | Slots and load |
| --- | --- | --- |
| `cold` | fresh isolated folder | full slot budget, no extra workers |
| `warm` | the folder from the `cold` run (run it in the same invocation or `--mode all`) | full slot budget, no extra workers |
| `contended` | fresh isolated folder | a contender holds every slot for `--contention-hold-ms` (default 3000 ms) before releasing them, and `--contention-cpus` (default `floor(cpus/4)`) CPU-bound workers run for the whole measurement |

- `wall` (`wallMs`) is the actual elapsed time for the task, from pickup to completion, including the
  content fingerprint / cache lookup, the slot wait and the command execution.
- `queue` (`queueMs`) is the time spent waiting for a machine-wide check slot before the command
  started. It is separate from execution: a contended run reports the wait as queue time.
- `run` (`durationMs`) is the execution time after the slot was acquired; for a reused task it is the
  cache lookup time, not the old duration.
- `reused` results are reported separately in the JSON report (`reused`) and in the summary and task
  tables. Their old cached duration is kept as `recordedMs` and is never counted as elapsed time.
- `critical path` is the chain of tasks that accounts for the elapsed time: the latest-finishing task
  and the tasks that preceded it before it started, including a task that released a slot the next one
  waited for. `totalMs` in the report is the real elapsed wall time of the whole plan.
- Historical entries in `scripts/test-shard-timings.ts` are balancing weights for shard assignment,
  not elapsed suite time; none of the elapsed numbers below come from that table.

### Representative scenarios

`check:changed` runs `npm run typecheck` first, then `test:changed` maps the changed file to its tests.
The baseline resolves the same mapping without editing the tree and measures the exact commands.

| Scenario | Representative changed file | Selected checks |
| --- | --- | --- |
| `web` | `web/src/api.ts` | `typecheck`, `web/src/api.test.ts` via Vitest |
| `engine` | `src/engine/verdict.ts` | `typecheck`, `test/engine/verdict.test.ts` |
| `adapter` | `src/adapters/local-md.ts` | `typecheck`, `test/adapters/local-md.test.ts` |
| `shared-types` | `src/engine/types.ts` | `typecheck`, full Node suite fallback |
| `docs` | `docs/design.md` | `typecheck` only (`test:changed` runs no test for a docs-only change) |
| `full` | none (all repository checks) | every check in `REPOSITORY_CHECKS` (`check:parallel` plan) |

## Baseline

Measured on 2026-12-31 on one clean checkout of the baseline revision (single sample per cell):

| Pin | Value |
| --- | --- |
| Revision | `11bb76b5fdebeb9dcbdb788509a9aab493a3e362` (clean detached worktree) |
| Content fingerprint | `2cf9d59ecacf74237db34ea5975418fe0cb97bed38050087ea3bc623391203f9` |
| Node.js | `v24.11.1` on `win32` `x64` (Intel i7-1265U, 12 logical CPUs via `availableParallelism()`) |
| Slot budget | `12` per run, fresh isolated `DEV_ROVER_SLOT_DIR` |
| Cache | fresh isolated `DEV_ROVER_CACHE_DIR` per scenario; `warm` reuses the `cold` folder |
| Contention | contender holds all `12` slots with a `3000 ms` `--contention-hold-ms` timer and `3` CPU-bound workers (`floor(12/4)`) run throughout |

The baseline was captured at `11bb76b` where the contender started its hold timer and CPU workers before
acquiring all slots, so the slot-acquisition time under load consumed part of the hold and the recorded
queue waits are the remaining `0.6–1.6 s`; the runner now starts the hold after all slots are held, so a
rerun with the default flags measures the full `3000 ms` wait. Every cell is one run; treat the numbers
as order-of-magnitude latencies, not as tight distributions.

| Scenario | Mode | Total | Critical path | Queue | Reused |
| --- | --- | --- | --- | --- | --- |
| web | cold | 12.4s | typecheck -> test-web | 30ms | - |
| web | warm | 7.36s | typecheck -> test-web | 30ms | typecheck (recorded 5.21s) |
| web | contended | 16.5s | typecheck -> test-web | 901ms | - |
| engine | cold | 8.57s | typecheck -> test-node | 53ms | - |
| engine | warm | 2.37s | typecheck -> test-node | 33ms | typecheck (recorded 5.42s) |
| engine | contended | 10.0s | typecheck -> test-node | 1.52s | - |
| adapter | cold | 7.11s | typecheck -> test-node | 30ms | - |
| adapter | warm | 1.45s | typecheck -> test-node | 13ms | typecheck (recorded 5.26s) |
| adapter | contended | 10.2s | typecheck -> test-node | 1.56s | - |
| shared-types | cold | 984.8s | typecheck -> test-node | 40ms | - |
| shared-types | warm | 2.01s | typecheck -> test-node | 19ms | typecheck (recorded 4.89s) |
| shared-types | contended | 1124.8s (failed) | typecheck -> test-node | 781ms | - |
| docs | cold | 10.9s | typecheck | 17ms | - |
| docs | warm | 589ms | typecheck | 0ms | typecheck (recorded 9.31s) |
| docs | contended | 11.1s | typecheck | 606ms | - |
| full | cold | 1213.6s | typecheck -> test-rest | 4.77s | - |
| full | warm | 4.89s | typecheck -> lint -> test-plugin -> test-contract -> test-rest -> test-web -> test-e2e-web | 0ms | all 7 checks (recorded 20.1s/520.9s/1145.6s/1161.9s/1187.1s/459.2s/137.6s) |

| Scenario | Mode | Task | Wall | Queue | Run | Cache |
| --- | --- | --- | --- | --- | --- | --- |
| web | cold | typecheck | 5.42s | 10ms | 5.21s | RUN |
| web | cold | test-web | 6.29s | 20ms | 6.26s | RUN |
| web | warm | typecheck | 640ms | 0ms | 640ms | REUSE (recorded 5.21s) |
| web | warm | test-web | 6.70s | 30ms | 6.67s | RUN |
| web | contended | typecheck | 8.01s | 871ms | 6.48s | RUN |
| web | contended | test-web | 7.84s | 30ms | 7.81s | RUN |
| engine | cold | typecheck | 5.95s | 24ms | 5.42s | RUN |
| engine | cold | test-node | 1.81s | 29ms | 1.78s | RUN |
| engine | warm | typecheck | 1.05s | 0ms | 1.05s | REUSE (recorded 5.42s) |
| engine | warm | test-node | 1.31s | 33ms | 1.27s | RUN |
| engine | contended | typecheck | 8.20s | 1.51s | 6.09s | RUN |
| engine | contended | test-node | 1.34s | 17ms | 1.32s | RUN |
| adapter | cold | typecheck | 5.62s | 14ms | 5.26s | RUN |
| adapter | cold | test-node | 971ms | 16ms | 955ms | RUN |
| adapter | warm | typecheck | 564ms | 0ms | 564ms | REUSE (recorded 5.26s) |
| adapter | warm | test-node | 870ms | 13ms | 857ms | RUN |
| adapter | contended | typecheck | 8.48s | 1.54s | 6.37s | RUN |
| adapter | contended | test-node | 1.12s | 19ms | 1.10s | RUN |
| shared-types | cold | typecheck | 5.56s | 22ms | 4.89s | RUN |
| shared-types | cold | test-node | 978.6s | 18ms | 978.6s | RUN |
| shared-types | warm | typecheck | 462ms | 0ms | 462ms | REUSE (recorded 4.89s) |
| shared-types | warm | test-node | 1.50s | 19ms | 1.48s | RUN |
| shared-types | contended | typecheck | 8.46s | 753ms | 6.93s | RUN |
| shared-types | contended | test-node | 1115.1s | 28ms | 1115.1s | RUN (failed, exit 1) |
| docs | cold | typecheck | 9.67s | 17ms | 9.31s | RUN |
| docs | warm | typecheck | 589ms | 0ms | 589ms | REUSE (recorded 9.31s) |
| docs | contended | typecheck | 10.2s | 606ms | 8.40s | RUN |
| full | cold | typecheck | 22.1s | 1.76s | 20.1s | RUN |
| full | cold | lint | 522.7s | 1.45s | 520.9s | RUN |
| full | cold | test-plugin | 1147.1s | 1.13s | 1145.6s | RUN |
| full | cold | test-contract | 1163.1s | 177ms | 1161.9s | RUN |
| full | cold | test-rest | 1188.7s | 28ms | 1187.1s | RUN |
| full | cold | test-web | 463.9s | 98ms | 459.2s | RUN |
| full | cold | test-e2e-web | 141.0s | 119ms | 137.6s | RUN |
| full | warm | typecheck | 797ms | 0ms | 797ms | REUSE (recorded 20.1s) |
| full | warm | lint | 765ms | 0ms | 765ms | REUSE (recorded 520.9s) |
| full | warm | test-plugin | 863ms | 0ms | 863ms | REUSE (recorded 1145.6s) |
| full | warm | test-contract | 686ms | 0ms | 686ms | REUSE (recorded 1161.9s) |
| full | warm | test-rest | 613ms | 0ms | 613ms | REUSE (recorded 1187.1s) |
| full | warm | test-web | 539ms | 0ms | 539ms | REUSE (recorded 459.2s) |
| full | warm | test-e2e-web | 623ms | 0ms | 623ms | REUSE (recorded 137.6s) |

Observations from the baseline:

- **Warm reuse is facet-based, not change-based.** `typecheck` is reused in every warm row (wall
  `0.46–1.05 s` for the fingerprint and lookup, while its `recordedMs` is the old cached duration and is
  not elapsed work). The shared-types full-suite fallback also reuses its `test-node` entry, dropping
  `984.8 s` to `1.5 s`. Targeted Node and web tests run by `test:changed` have no cache facet, so they
  execute again on warm (`web` stays `7.36 s`, `engine` `2.37 s`, `adapter` `1.45 s`).
- **Docs-only changes still pay `typecheck`** (`10.9 s` cold, `0.59 s` warm) because `check:changed`
  runs `npm run typecheck` before `test:changed` short-circuits with no tests.
- **The shared-types fallback dominates local latency**: `984.8 s` cold and `1124.8 s` contended versus
  `7–12 s` for web, engine, adapter and docs changes cold. This is the full Node suite invoked by the
  `test:changed` fallback, and it is the main target of the selection work in #131–#134.
- **Contended runs separate queue time from execution.** The first task waited `0.6–1.6 s` for a slot
  (reported as queue) and ran slower under the CPU workers; e.g. web typecheck went from `5.21 s` to
  `6.48 s` execution, and the web scenario total from `12.4 s` to `16.5 s`. On `shared-types` the
  contended fallback took `1124.8 s` (`+14%`) and **failed with exit 1**: two tests failed under the
  load — `test/plugin/run-review.test.ts` hit a V8 fatal error (`Check failed: node->IsInUse()`) after
  about 511 s, and `test/release/check-orchestrator.test.ts`'s timeout test saw its timed-out
  process marker survive beyond its 4 s wait. The failure is part of the contention baseline: the
  full-suite fallback inherits Node's default worker concurrency and is fragile under machine load.
- **`check:parallel` (`full`) cold passed every check in `1213.6 s` (20.2 min)** with
  `typecheck -> test-rest` on the critical path; `test-rest` (`1187.1 s`), `test-contract`
  (`1161.9 s`) and `test-plugin` (`1145.6 s`) share the shard work while `lint` (`520.9 s`),
  `test-web` (`459.2 s`) and `test-e2e-web` (`137.6 s`) finish earlier. The startup queue
  (`1.13–1.76 s` on the first checks) came from workers contending on the slot pool's internal
  lock, not from a busy slot. The warm plan reused all seven facets in `4.89 s`. `full` was measured
  cold and warm only at this revision; run `--scenario full --mode contended` to extend it.

## Local facet to CI gate map

`npm run check:ci-map` reads `.github/workflows` and `package.json` and flags gates that are missing
from the integration path (push / pull_request), only present in the release workflow, or partially
wired. The map at the baseline revision:

| Facet | Local | CI | Status |
| --- | --- | --- | --- |
| typecheck | `npm run typecheck` | `ci.yml#typecheck` | **COVERED** |
| lint | `npm run lint` | `ci.yml#lint` | **COVERED** |
| test-plugin | `node scripts/test-shard.ts plugin` | `ci.yml#test` | **COVERED** |
| test-contract | `node scripts/test-shard.ts contract` | `ci.yml#test` | **COVERED** |
| test-rest | `node scripts/test-shard.ts rest` | `ci.yml#test` | **COVERED** |
| test-node | `npm test (all Node tests)` | `ci.yml#test` (plugin, contract, rest cover the full Node suite) | **COVERED** |
| test-web | `npm run test:web` | `ci.yml#web` | **COVERED** |
| test-e2e-web | `npm run test:e2e:web` | no CI job | **MISSING** |
| coverage | `DEV_ROVER_COVERAGE=1 shards/web + node scripts/merge-lcov.ts` | `ci.yml#check` merges shard and web lcov artifacts into coverage/lcov.info | **COVERED** |
| packaging | `npm pack` (prepack runs `npm run build`) | `release.yml#check` (not on push/pull_request) | **RELEASE-ONLY** |
| build | `npm run build` (deliberate human act, excluded from repo checks) | `release.yml#check` (not on push/pull_request) | **RELEASE-ONLY** |
| test-budget | `npm run test:budget` | no CI job | **MISSING** |
| changed-selection | `npm run check:affected` / `check:full` | local selector only; CI always runs the complete suite | **LOCAL-ONLY** |

Flagged gaps at the baseline revision:

- **`test-e2e-web` (Playwright) is missing from CI.** `check:parallel` and `.dev-rover/repo.jsonc`
  run `npm run test:e2e:web`, but neither `ci.yml` nor the release workflow runs it; `npm run check`
  also excludes it. This is the gap tracked by #133.
- **Packaging and the build it triggers exist only on release tags.** `npm pack` (whose `prepack`
  runs `npm run build`) is in `release.yml#check`, not in the push/pull_request CI workflow.
- **`test-budget` has no CI job.** It stays a local gate (`npm run test:budget` / `check:budget`).
- **`changed-selection` is local-only by design.** `test:changed` / `check:changed` select affected
  work for the local loop; CI always runs the complete suite (the three shards plus web tests).
- Coverage is covered on the integration path: the three Node shards and the `web` job upload lcov
  artifacts, and `check` merges them into `coverage/lcov.info`. The local equivalent is
  `DEV_ROVER_COVERAGE=1 node scripts/test-shard.ts <shard>` for each shard, `npm run test:web`, then
  `node scripts/merge-lcov.ts coverage/lcov.info coverage/lcov-plugin.info coverage/lcov-contract.info coverage/lcov-rest.info coverage/web/lcov.info`.

## Repeatable comparison

1. Check out the base and head revisions in clean worktrees (no uncommitted or untracked non-ignored
   files), on the same machine and Node version.
2. Run `node scripts/check-baseline.ts --scenario <same scenarios> --mode all --json <revision>.json`
   with the same `--contention-hold-ms`, `--contention-cpus`, `--contention-slots` and `--concurrency`
   values in both worktrees.
3. Compare `totalMs`, per-scenario `criticalPath.taskIds` / `criticalPath.totalMs`, the per-task
   `wallMs`, `queueMs`, `durationMs` and the separate `reused` entries. Do not compare `recordedMs`
   against elapsed time: it is the duration stored in the cache entry, not work done in this run.
4. Run `npm run check:ci-map -- --json` after workflow changes and compare the entries that are not
   `covered`. The command exits non-zero when a `required` facet is not completely covered.

## Complete integration coverage (#133)

`npm run check:ci-map` now classifies every facet as `required` or `optional` and fails when a
required facet has no complete integration gate. The map after #133:

| Facet | Requirement | CI gate |
| --- | --- | --- |
| typecheck | **REQUIRED** | `ci.yml#typecheck` |
| lint | **REQUIRED** | `ci.yml#lint` |
| test-plugin, test-contract, test-rest | **REQUIRED** | `ci.yml#test` matrix `[plugin, contract, rest]`, one coverage artifact per shard |
| test-node | **REQUIRED** | covered by the three shards |
| test-web | **REQUIRED** | `ci.yml#web` + `coverage-web` artifact |
| test-e2e-web | **REQUIRED** | `ci.yml#e2e`: `npx playwright install --with-deps chromium` then `npm run test:e2e:web` |
| coverage | **REQUIRED** | `ci.yml#check` downloads `coverage-*`, merges shard and web lcov into `coverage/lcov.info`, uploads `coverage` |
| packaging, build | optional | release-only (`release.yml#check` on published tags; build is a deliberate human act excluded from repo checks) |
| test-budget | optional | local gate, not part of the repository check plan |
| changed-selection | optional | local-only by design; CI always runs the complete suite |

### Aggregate guard

`ci.yml#check` needs `[typecheck, lint, test, web, e2e]` and runs with `if: always()`. Its first guard
runs `node scripts/check-ci-evidence.ts aggregate` with `NEEDS: ${{ toJSON(needs) }}`: only every
required job having `result: success` passes, so a missing, skipped, cancelled or failed required job
cannot produce a green aggregate. Next `node scripts/check-ci-map.ts` fails if any required facet has
no complete integration gate (including browser setup for E2E). Only then does `check` download and
merge the coverage artifacts, upload `coverage`, and write `ci-evidence.json` as the `ci-evidence`
artifact.

### Stale evidence rejection

The evidence artifact records the candidate `headSha` and `baseSha` (PR head/base SHAs, or the pushed
commit and the previous target tip), the required job results and the required coverage artifact names
(`coverage-plugin`, `coverage-contract`, `coverage-rest`, `coverage-web`, `coverage`). Verify it against
the candidate being integrated:

```sh
gh run download <run-id> -n ci-evidence
node scripts/check-ci-evidence.ts verify --evidence ci-evidence.json --head <head-sha> --base <base-sha>
```

The verifier rejects incomplete evidence (missing, skipped, cancelled or failed required job or a
missing coverage artifact) and stale evidence: a head change or a base change makes the recorded SHAs
mismatch. Evidence only describes the exact head and base it names.

### Direct target push when branch CI is unavailable

When branch CI cannot be awaited, a direct target push still needs the complete local plan
`REPOSITORY_CHECKS` — typecheck, lint, the three Node shards, `test:web` and `test:e2e:web` (Playwright
with its isolated build). After #134 the repository's declared check runs the affected gate
(`node scripts/check-orchestrator.ts --affected`), so the pre-push / protected-publication fallback is the
documented full command `npm run check:full` (`node scripts/check-orchestrator.ts --full`, the same
complete plan as `npm run check:parallel`), or `npm run check:integration` when complete CI evidence is
available. The full gate does not reduce the plan to selection or shadow output. A red check stops the
push or enters the bounded check-fixer loop; a green check is the local fallback proof for that exact head
and base and is invalidated by any head or base change, which reruns the full plan.
`test/release/check-ci-evidence.test.ts` covers a deliberate failing scenario (skipped/failed required job,
stale base) and a successful candidate; `test/release/check-integration.test.ts` covers the branch, direct
push and realignment paths, and also proves the full local plan covers every required local facet.

## Affected local gate rollout (#134)

After #131–#133 the repository's declared check switched from the complete orchestrator to the affected
local gate (`node scripts/check-orchestrator.ts --affected`, `npm run check:affected`). It reports exactly
which checks ran (`full`, `changed-files` or `selected` scope), which green results were reused and which
complete-plan checks were deferred; selected green is not full green. Shared, uncertain, unmapped and
missing-base changes take the complete plan automatically. The documented full command remains
`npm run check:full` / `npm run check:parallel` (`node scripts/check-orchestrator.ts --full`), and
`DEV_ROVER_CHECK_MODE=full` is the rollback switch that forces the complete plan even when the repo
declares `--affected`. Before merge or protected publication `npm run check:integration -- --head <sha>
--base <sha> --evidence <ci-evidence.json>` verifies complete CI evidence for the exact candidate and
otherwise runs the full local gate; branch, direct push and realignment paths are exercised by
`test/release/check-integration.test.ts`. The scenario checks below were re-run with the affected gate
plan (typecheck full, lint on changed files, selected Node/web tests and the E2E rule) and compared with
the #129 baseline.

### Re-run: before and after

Method: same machine and method as the #129 baseline (`win32` x64, Node `v24.11.1`, 12 logical CPUs,
isolated `DEV_ROVER_CACHE_DIR` and slot budget 12, scenario concurrency 1 as recorded for the baseline
scenarios). The re-run happened while another active checkout was running tests on the same machine, so
the absolute wall times include external contention; every cold cell passed. The warm `web` cell failed
because its selected `test-web` run crossed the 10-minute check timeout (`602.5 s`), which is recorded as
a timeout rather than a green result.

| Scenario | Mode | Before #129 | After #134 | After tasks (wall) |
| --- | --- | --- | --- | --- |
| `web` (`web/src/api.ts`) | cold | `12.4 s` | `690.7 s` | typecheck `27.5 s`, lint `38.7 s`, test-web `405.9 s` (13 files), test-e2e-web `210.7 s` |
| `web` | warm | `7.36 s` | `721.0 s` (exit 1) | typecheck REUSE, lint `100.0 s`, test-web TIMEOUT `602.6 s`, test-e2e-web REUSE |
| `web` | contended | `16.5 s` | `693.1 s` | typecheck `60.2 s`, lint `122.1 s`, test-web `318.1 s`, test-e2e-web `179.9 s` |
| `engine` (`src/engine/verdict.ts`) | cold | `8.57 s` | `1001.8 s` | typecheck `15.9 s`, lint `37.7 s`, test-node `893.9 s` (81 files), test-e2e-web `52.5 s` |
| `adapter` (`src/adapters/local-md.ts`) | cold | `7.11 s` | `628.0 s` | typecheck `14.0 s`, lint `20.1 s`, test-node `536.5 s` (71 files), test-e2e-web `56.0 s` |
| `docs` (`docs/design.md`) | cold / warm / contended | `10.9 s` / `589 ms` / `11.1 s` | `0 ms` / `0 ms` / `0 ms` | 0 checks selected; all complete-plan checks deferred |
| `shared-types` (`src/engine/types.ts`) | cold | `984.8 s` | not re-run | complete plan (`REPOSITORY_CHECKS`, 7 checks) with `shared` fallback |
| `full` | cold | `1213.6 s` | not re-run | complete plan (`REPOSITORY_CHECKS`, 7 checks) |

Warm rows for `engine` and `adapter` were not re-run after the cold cell: the selected `test-node`
command is a targeted file list with no verified cache facet, so a warm cell would repeat the same
`893.9 s` / `536.5 s` run; only the canonical facets (`typecheck`, full `lint`, `test-e2e-web`) reuse.
The declared orchestrator can overlap checks with bounded parallelism, unlike the baseline's scenario
concurrency 1, so a real `check:affected` wall time can be lower than the serialized critical path; the
selected Node/web test work still dominates.

### Miss investigation and target evaluation

- **Misses: 0 in the seeded matrix.** `test/release/test-changed.test.ts` still proves same-name,
  reverse dependency, relative fixture and runtime asset regressions are selected and fail when run;
  web inputs select all web tests; shared, uncertain (`gui/plugin.toml`), unmapped and missing-base
  changes take the complete plan. The selector was not weakened to improve the numbers.
- **False positives explain the regression against #129.** The #129 baseline predates the #131
  reverse-dependency selector. Re-running the same scenario files with the affected gate selects 81
  Node test files for `src/engine/verdict.ts`, 71 for `src/adapters/local-md.ts` and 13 web test files
  for `web/src/api.ts`, plus full E2E for source/web inputs. The old `check:changed` baseline selected
  only the same-name tests and no E2E. Targeted Node/web runs also have no verified cache facet, so
  warm reuse covers the full facets only; under the concurrent load of the re-run the warm web cell
  even timed out instead of reusing `test-web`.
- **The sub-three-minute ordinary-change target is not met; coverage was not reduced.** The rollout
  keeps complete-plan fallback, explicit deferred reporting, verified-input reuse for canonical facets
  and the full local gate / CI evidence integration proof. Narrowing the reverse-dependency fan-out
  and extending verified-input reuse to targeted selections are follow-up evaluation items; the
  measured evidence is published here rather than treating the target as achieved.
