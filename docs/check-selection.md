# Affected check selection: decision record and shadow trial

Decision record for issue #131 (parent initiative #126, "Test sustainability before standalone
migration"). The selector builds on `scripts/test-changed.ts` and the existing `node:test` / Vitest
runners. The decision is recorded before any new tooling is introduced: **keep the existing runners
and the in-repo selector; do not add Nx or split the repository into npm workspaces now.**

## Decision

- Keep `node:test`, Vitest, Playwright, ESLint and `tsc` as the runners.
- Keep and strengthen `scripts/test-changed.ts` as the selector. Plan typecheck, lint and the Node,
  web and E2E test inputs from merge-base, staged, unstaged, deleted, renamed and untracked files,
  with explicit reasons and a complete-plan fallback on uncertainty.
- Do not introduce Nx affected or npm workspace packages for this repository. The measured trial
  below shows project-granular selection cannot narrow tests inside the single root package, needs
  manual input declarations for dynamic and fixture surfaces, and adds seconds of planning latency
  and a dependency install for no runtime gain.
- Shadow selection is advisory only: `scripts/check-orchestrator.ts --shadow-selection` prints the
  plan and records a report, while the complete check plan still runs every check and decides
  pass/fail. Selection never authorises a merge.
- Revisit Nx only after a real multi-package workspace split exists and a future measurement shows
  the in-repo graph plus `check-cache` cannot cover the needed task boundaries.

## Selector behaviour

`node scripts/check-selection.ts` (also `npm run check:selection`) prints the plan for the current
working tree, an explicit file list (`--files`), or a historical diff (`--base <ref> --head <ref>`).
`--json` writes the machine-readable plan and planning time. `--dry-run` on
`scripts/test-changed.ts` keeps the legacy test-only output with reasons.

What the plan covers:

- **Change discovery.** Merge base with `origin/main`, `main`, `origin/master` or `master`;
  committed, staged and unstaged changes; deletions; renames (`-M`, both old deleted path and new
  renamed path); untracked files. A missing merge base is an explicit `missing-base` full fallback
  instead of silently diffing `HEAD~1` or failing.
- **Mapping.** Same-name tests plus transitive reverse dependencies (static imports, dynamic
  imports, `new URL(..., import.meta.url)` runtime assets and relative path references) for
  `src/**`, web sources, scripts, tooling, support and fixtures. `web/src/styles.css`,
  `web/index.html`, `web/src/test-setup.ts` and web assets select all web tests. `gui/` inputs
  select GUI tests; `gui/plugin.toml` is an uncertain external contract and falls back to full.
  Runtime Markdown under `src/`, `skills/`, `templates/` and `presets/` is content, not
  documentation.
- **Checks.** `typecheck: full` for changed TypeScript/JavaScript; `lint: changed-files` for
  lintable changed files and `lint: full` when a tool configuration or shared surface changes;
  Node and web tests selected as file lists; `e2e: full` for application/web/GUI inputs because
  built journeys have no per-file mapping; documentation-only changes select nothing.
- **Explicit fallback.** `shared` (schema, templates, presets, skills, package files, root
  build/test/typecheck configuration, core types, `.dev-rover/`), `uncertain` (external desktop
  manifest), `unmapped` (any code file with no covering test, even beside mapped files) and
  `missing-base` all select the complete plan: every check runs and the reason is printed.
- **Shadow mode.** `node scripts/check-orchestrator.ts --shadow-selection [--shadow-report <file>]`
  prints planning time, fallback and planned facets before running the unchanged complete check
  plan, then records `authoritative: "complete"` and the complete result. A docs-only selection
  still runs every check; a red complete check stays red and exits non-zero. Tests in
  `test/release/check-selection.test.ts` prove this on a fixture repository.

## Trial and evidence

Machine and runtime: Windows, Node `v24.11.1`, 12 logical CPUs, single sample per cell on
2026-12-31. Selector measurements are on the #131 branch; the Nx trial ran on a temporary copy of
main at `e61d4f8` with the tree's `package.json` (`workspaces: ["tooling/sonar"]`) and TypeScript
`7.0.2`.

### Selector overhead and seeded failures

- Cold dependency graph build and first plan: `507 ms` in-process; subsequent per-file plans take
  `25-37 ms` for source changes and `0.06 ms` for docs-only; CLI JSON `planningMs` is
  `533-632 ms`, total CLI wall time about `2.1-2.9 s` including Node startup and containment.
- Seeded regressions (all four Node cases executed with `node --test`, each failed as expected and
  was included in the selection): same-name `src/calc.ts` -> `test/calc.test.ts`; reverse
  dependency `src/helper.ts` -> `test/consumer.test.ts`; relative fixture reference
  `test/fixtures/data.json` -> `test/reader.test.ts`; runtime asset `src/comms/rules.md` ->
  `test/comms.test.ts`. Web input `web/src/styles.css` planned all `14` web test files; dynamic
  `skills/dev-rover/SKILL.md` and uncertain `gui/plugin.toml` selected the complete plan;
  unmapped `misc/data.bin` selected the complete plan with its reason.
- Misses: `0` in the seeded matrix. False positives are deliberate and measured: reverse
  dependencies are transitive and include type-only or incidental importers (for example
  `src/adapters/local-md.ts` selects `69` Node tests where only its same-name test is directly
  named; `src/adapters/containment.ts` selects `135`). Path mentions also catch the selector's own
  tests that quote a fixture path. The mitigation is the complete fallback and shadow mode, not a
  silent skip.

### Historical diffs from main history

| Commit | Change class | Selected plan | Fallback |
| --- | --- | --- | --- |
| `e61d4f8` | `src/adapters/containment.ts` + test | typecheck full, lint changed, `135` node tests, e2e full | none (reverse deps) |
| `d4216fb` | `src/ui/server/folders.ts` + test | typecheck full, lint changed, `37` node tests, e2e full | none |
| `4394080` | `test/support/plugin-host.ts` | typecheck full, lint changed, `17` node tests, e2e none | none |
| `ac4fde8` | deleted stray `console.log(Object.keys(m).slice(0` | every check full | `unmapped` (explicit reason) |
| `3be9154` | config + `schema/repo.schema.json` + web | every check full | `shared` (schema) |
| `3125537` | `test/release/docs-scope.test.ts` | typecheck full, lint changed, `1` node test, e2e none | none |
| `1e1a2d5` | `test/plugin/auto-plan.test.ts` | typecheck full, lint changed, `1` node test, e2e none | none |

The historical samples confirm that shared infrastructure and unmapped deletions take the complete
fallback, test-only edits stay narrow, and ordinary source edits include reverse dependencies
without selecting the whole suite. They do not replace seeded failure evidence: a historical diff
alone cannot prove the absence of a miss.

### npm workspaces + Nx affected trial

Setup in a temporary copy of main: `npm install --no-save --legacy-peer-deps nx@24.2.1` after the
first attempt failed because Nx 24.2.1 declares peer `typescript ^5.9 || ^6` while this repository
pins `typescript 7.0.2`. The install took `86.6 s` (fresh copy) and produced `529 MB` of
`node_modules`; the Nx package alone is `30.4 MB`. `NX_DAEMON=false` was used to measure a bounded
CLI invocation.

| Measurement | Result |
| --- | --- |
| `nx show projects` cold / warm | `7.48 s` / `5.46 s` |
| `nx show projects --affected ... --files=...` | `4.83-8.02 s` per invocation |
| Projects discovered | `dev-rover` (root `.`), `sonar-lint` (`tooling/sonar`) |
| Default Nx config: `docs/design.md` | `dev-rover` affected -> all Node targets (false positive) |
| Default Nx config: `tooling/sonar/eslint.config.js` | `[]` -> **misses** root `check-config.test.ts` |
| Refined inputs: `skills/dev-rover/SKILL.md` | `[]` -> **misses** dynamic skill change |
| Refined inputs: `tooling/sonar/eslint.config.js` | `[]` -> **misses** root tool-config test |
| Refined inputs: `test/fixtures/jira-issue-html.json` | `dev-rover` -> all `192` Node tests (`2` selected by selector) |
| Refined inputs: `src/comms/rules.md` | `dev-rover` -> all `192` Node tests (`20` selected by selector) |
| Refined inputs: `src/ui/contracts/index.ts` | all Node tests and all web tests (`49` + `13` selected by selector) |
| Refined inputs: `web/src/errors.ts` | `dev-rover` web target -> all `14` web tests (`12` selected by selector) |

Nx affected selects projects and targets, not individual test files: with this repository as one
source package, any root change affects the root project and runs its whole target. Splitting into
projects or per-test targets would require workspace/package restructuring and manual `inputs`
for fixtures, dynamic registrations, runtime assets, tool configuration and lockfiles; the wiki's
decision procedure says to keep the simpler solution when the measured benefit is marginal. The
selector's graph plus explicit fallback already covers those surfaces with no new dependency,
no install step and sub-second planning.

## Reproduce

```sh
node scripts/check-selection.ts --json --files=src/adapters/local-md.ts
node scripts/check-selection.ts --json --base=<sha>^ --head=<sha>
node scripts/check-orchestrator.ts --shadow-selection --shadow-report=shadow.json
node --test test/release/test-changed.test.ts test/release/check-selection.test.ts
```

For the Nx trial, copy a clean checkout to a temporary directory, add `nx.json`, a root
`project.json` with command targets and `tooling/sonar/project.json`, install
`nx@24.2.1` with `--legacy-peer-deps`, set `NX_DAEMON=false`, and run
`node node_modules/nx/dist/bin/nx.js show projects --affected --withTarget=test-node --files=<file> --json`
with default `{projectRoot}/**/*` inputs and again with explicit `src/**`/`test/**`/`web/**` inputs.

## Verified-input reuse (#132)

The green-result cache now binds each entry to a verified task identity instead of the whole checkout
fingerprint (`scripts/check-inputs.ts`, `scripts/check-cache.ts`, entry version `2`). The identity includes
the task, canonical command (with facet arguments), relevant transitive source closure, configuration,
Node/tool versions, lock inputs and an allow-listed declared environment. Only SHA-256 digests are stored:
raw environment values and secrets never reach the cache entry, and undeclared secrets or per-run
suite/slot tokens do not change it.

- **Declared inputs per facet.** `typecheck` covers the repository code files and imported assets;
  `lint` covers non-documentation, non-ignored files; `test-web` covers `web/` plus the closure of web
  tests; `test-e2e-web` covers web, source, GUI, E2E tests, build/config scripts and shared dynamic
  surfaces; Node tests and shards cover the union of their test files' forward imports, runtime assets,
  literal path references (including directory prefixes of template literals) and shared dynamic
  surfaces (`skills/`, `templates/`, `presets/`, `schema/`, `.dev-rover/`). A closure that cannot be
  declared completely (no tests, import leaving the checkout) scopes to repository content.
- **Full invalidation on uncertainty.** When the selector reports `shared`, `uncertain`, `unmapped` or
  `missing-base` for the current change set, every facet scopes its inputs to the whole checkout content
  and prints/reports the uncertainty reason in the scope analysis. The repository-wide fingerprint stays
  the safe fallback.
- **Never reuse incomplete work.** Only green runs that left the tree unchanged (content and
  modification snapshot) are recorded, with an explicit `outcome: "passed"`. Failed, timed-out,
  cancelled/signalled, incomplete/old-format, coverage and tree-modifying runs are never reused;
  `test:web` still requires `coverage/web/lcov.info`, and full-suite/shard satisfaction remains.
- **Resource limits preserved.** Checkout suite locks, machine-wide slots, process containment, log
  tails, per-check timeouts and the existing trust/privacy rules for cache and slot folders are
  unchanged; cache hits still skip taking a slot, misses take one before running contained.
- **Evidence.** `test/ui/check-inputs-reuse.test.ts` proves identity components and secret exclusion,
  an unrelated docs edit hitting and an unrelated source edit hitting `test-web` while `test-node`/
  `typecheck` miss, transitive dependency edits and dirty snapshots missing, uncertainty forcing
  repository invalidation, coverage bypass, red/aborted/incomplete runs never cached, two linked
  worktrees with separate per-checkout caches (including concurrent runs and one-worktree edits) and a
  concurrent edit during a check not being cached. `test/release/check-cache.test.ts` proves version-2
  entry validation and component-keyed storage; `test/ui/check-facet.test.ts` proves the documented
  script and orchestrator still reuse each other's green results.

## Rollout (#134)

The repository switched its declared local check to the affected plan only after the selector trial
(#131), verified-input reuse (#132) and CI parity (#133) were in place. The switch is repository
verification configuration only, independent of standalone delivery.

### What runs and how it reports

- `.dev-rover/repo.jsonc` declares `node scripts/check-orchestrator.ts --affected` (also
  `npm run check:affected`). On the current diff it prints the selection reason and planning time,
  then reports three explicit groups: the checks that **ran** (with `full`, `changed-files` or
  `selected` scope), the green results **reused** from the verified-input cache, and the
  complete-plan checks **deferred**. A selected green result prints that selected green is not full
  green; deferred checks are not reported as passed.
- The complete plan stays authoritative on uncertainty: a `shared`, `uncertain` (`gui/plugin.toml`),
  `unmapped` or `missing-base` selection runs every `REPOSITORY_CHECKS` facet (typecheck, lint, the
  three Node shards, web and E2E) and reports `deferred: none`.
- **Documented full command and rollback switch:** `npm run check:parallel` and
  `npm run check:full` (`node scripts/check-orchestrator.ts --full`) run the complete plan unchanged.
  `DEV_ROVER_CHECK_MODE=full` forces the complete plan even when the repository declares `--affected`
  (a `--full` flag does the same); removing the flag or setting the switch back restores the affected
  gate. Both paths use the same suite lock, machine-wide slots, process containment, timeouts and
  green-result cache.
- `node scripts/check-orchestrator.ts --report <file>` adds the `localGate` metadata (`mode`, `scope`,
  `reason`, `fallback`, `planningMs`, `selection`, planned checks) to the per-check timing summary
  and `summary.deferred`.

### Complete proof before integration

- `npm run check:integration -- --head <sha> --base <sha> --evidence <ci-evidence.json>` accepts a
  candidate only with complete CI evidence (`typecheck`, `lint`, `test`, `web`, `e2e` jobs and all
  coverage artifacts) verified against that exact head and base by `scripts/check-ci-evidence.ts`.
- When the evidence is missing, incomplete or stale, the command falls back to the full local gate
  (`check-orchestrator.ts --full`, complete `REPOSITORY_CHECKS` plan), never to an affected or shadow
  selection. A branch head change or a realignment that moves the base rejects the old evidence and
  reruns the full gate for the new candidate.
- `test/release/check-integration.test.ts` exercises the branch path (valid complete CI evidence
  accepted without a local run), the direct push path (no branch CI evidence, affected mode still
  forces the complete local plan, including a deliberate failing gate) and the realignment path
  (stale head/base evidence rejected and full gate rerun).

### Baseline before and after

See `docs/check-latency.md#affected-local-gate-rollout-134` for the re-run baseline scenarios,
before/after latency and miss investigation. The ordinary-change target is under three minutes with
typecheck full, lint on changed files, selected Node/web tests and E2E rules; it is evaluated with
data, not used to drop coverage. The re-run shows 0 misses in the seeded matrix but the target is not
met yet: reverse-dependency fan-out (81 Node tests for the engine scenario, 71 for the adapter, 13 web
tests for the web scenario) and uncached targeted selections dominate wall time. Coverage stays
complete through the explicit full fallback and full CI evidence.
