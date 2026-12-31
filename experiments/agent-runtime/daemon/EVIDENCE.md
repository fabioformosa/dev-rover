# #139 evidence — 2026-12-31

**Result: go for the tested single-owner lifecycle/recovery design; no-go for
promoting this probe as a cross-user-safe, cross-platform runtime.**

Implementation revision: `0cf0abd` on `spike/139-shared-daemon`. The first pass
measured `697a04d` on host A; a second pass on host B found and fixed five more
defects (see [Second pass](#second-pass)).
The reproduction contract is [README.md](README.md); the experiment plan is
[PLAN.md](PLAN.md). This report contains only generated fake task identifiers,
counts and sanitised output, never discovery credentials or bootstrap links.

## Environment and observed output

First pass, host A, revision `697a04d`:

| Item | Observed value |
| --- | --- |
| Native OS | Windows `10.0.26300`, x64 |
| Node / bundled SQLite | `v26.13.1` / `3.54.1` |
| npm | `11.20.0` |
| Browser driver / browser | Playwright `1.66.1` / Chromium `161.0.8219.4` |
| Worker, model, effort | Fake state machine; no vendor, model or effort setting |
| Authentication | Ephemeral local bearer + project-scoped browser session |
| State directory | Disposable user-temp fixture, final runs under `Temp/opencode` |

Executed from `experiments/agent-runtime/daemon`:

```text
npm test
tests 18 · pass 18 · fail 0 · cancelled 0 · skipped 0
duration_ms 13469.9431

npm run probe:browser
1 passed (2.1s)
{
  "platform":"win32",
  "os":"10.0.26300",
  "node":"v26.13.1",
  "sqlite":"3.54.1",
  "chromium":"161.0.8219.4",
  "coldStartAndDuplicateSubmitMs":294,
  "terminalClients":2,
  "replayedApprovalEvents":1,
  "totalBrowserEvents":3,
  "browserConsoleErrors":0
}
```

The 294 ms measurement covers two CLI launches, daemon startup, duplicate
submission and authenticated discovery in one run. It is not a cold disk-cache
benchmark or a performance threshold. Memory/CPU use under real workers was not
measured. The runner emitted a `NO_COLOR`/`FORCE_COLOR` warning; the browser
console had no errors. The screenshot was inspected: one completed task, cursor
5 and exactly `approval`, `writing`, `done` after the saved-cursor replay.

### Second pass

Revision `0cf0abd`. Host B was under heavy unrelated load, so durations are not
comparable with host A.

| Environment | Node / SQLite | Result |
| --- | --- | --- |
| Windows `10.0.26200`, x64 | `v24.11.1` / `3.50.4` | 25 of 25, two complete runs (65.6 s, 82.8 s) |
| Linux container on the WSL2 kernel `6.18.58.1`, non-root, no network | `v24.24.0` / `3.54.1` | 25 of 25, three complete runs (44–53 s) |
| Windows + Chromium `161.0.8219.4` | `v24.11.1` | Browser probe passed, 63 replayed facts, 0 console errors |

Start race on Windows: 12 rounds of 6 simultaneous clients, half with a stale
endpoint, each followed by an explicit `shutdown`:

```text
{"rounds":12,"clients":6,"failedClients":0,"roundsWithSeveralOwners":0,"resurrected":0}
```

This race script was disposable; the committed suite keeps deterministic versions
of each case. No experiment daemon was left after the suites, race or browser probe.

## Capability matrix

“Native” means an exercised OS/storage/transport mechanism. “Emulated” means
implemented in the fixture rather than a production adapter. “Unavailable”
means absent from this probe. “Unverified” means no valid platform evidence.

| Capability | Classification | Evidence / limit |
| --- | --- | --- |
| One owner per state root | Native | Competing processes, held SQLite lock; no PID-only takeover |
| Per-user canonical namespace | Emulated | Explicit root stands in for OS-user/environment discovery |
| Dynamic loopback endpoint | Native | `127.0.0.1:0`, authenticated identity and protocol |
| Discovery negative cases | Emulated | Wrong token, Host, Origin, protocol, identity; no replacement |
| Stale endpoint | Native | Kill owner; stale live PID is ignored; six clients converge on one new owner |
| Submission/task ownership | Emulated | Same request deduplicates; conflicting task request rejected |
| Project separation | Emulated | Commands, snapshots and browser sessions project-scoped |
| Bounded concurrency | Emulated | Two active fake workers across projects; third queues |
| Browser + two terminals | Native | Three clients attached to one instance; real Chromium |
| Detach vs explicit stop | Emulated | Disconnect leaves `running`; stop changes state/releases slot |
| Cursor replay/retention | Native | All 64 retained facts through backpressure; saved cursor; resync |
| Stalled watcher | Native | Overtaken → `resync` on Windows; Linux socket buffers held the full history |
| Concurrent approvals | Emulated | One winner, one rejection, one tracker write |
| Stale approvals | Emulated | Head changes before approval or during downtime reject decision |
| Tracker write recovery | Emulated | Separate committed database; 3 real process-kill boundaries |
| Unknown external outcome | Emulated | Pauses in `reconcile`, preserves one existing write |
| Pending approval recovery | Emulated | Same-head ID restored; changed-head approval invalidated |
| SQLite migration recovery | Native | Killed transaction rolls back DDL/ledger; v1 upgrades to v2 |
| Future schema rejection | Native | v3 refused rather than silently downgraded |
| Reconcile resolution | Unavailable | Head changed before the write: run is held, no command resolves it; untested |
| Windows private ACL | Unavailable | Probe does not set/check DACL; inherited Everyone access on host A, not on B |
| Linux execution | Native | Full suite in a container on the WSL2 kernel, state on its Linux filesystem |
| Node inside a WSL distribution | Unverified | No Linux `node` in the installed distributions |
| Windows/WSL shared state root | Unverified | Not attempted; keep separate namespaces |
| Windows terminal close/logoff | Unverified | CLI-process exit proven, terminal/job-object teardown not tested |
| Vendor workers/worktrees/check slots | Unavailable | No real processes, repositories or machine-wide check pool |

## Crash observations

All three write probes kill the daemon process; none substitutes a thrown
exception or mocks the database transaction.

| Kill point | Before restart | After restart |
| --- | --- | --- |
| Before tracker write | `writing`, no receipt, 0 tracker rows | `done`, matched receipt, 1 row |
| After tracker write | `writing`, no receipt, 1 tracker row | `done`, matched receipt, still 1 row |
| After local receipt | `done`, receipt, 1 tracker row | Still `done`, still 1 row |

Each recovery has exactly one durable `done` event. If observation is unknown,
the daemon records `reconcile`; when observation becomes available after another
restart, it records the existing receipt without another write. The fake tracker
offers authoritative receipt lookup and a stable operation ID; real adapters
must establish equivalent evidence or surface ambiguity.

Migration v2 is killed between `CREATE INDEX` and ledger/version commit.
On reopening: version 1, ledger `[1]`, no new index, original stopped run intact.
After normal startup: version 2, ledger `[1,2]`, `integrity_check = ok`.
This proves transaction/process recovery, not power-loss durability, filesystem
corruption recovery, backup restoration or a risky production migration.

## Windows and WSL findings

1. Detached launch with ignored standard I/O survives both CLI processes exiting.
   The test later reconnects to the same authenticated instance. This does not
   prove survival of a terminal application's job-object teardown or user logoff.
2. SQLite ownership and migration locks release after real Windows termination.
   Discovery publication/replacement and restart succeeded on this local volume.
3. **User-private storage is not proven and failed the environment precondition.**
   `icacls "$env:LOCALAPPDATA\Temp\opencode"` reported inherited entries:

   ```text
   BUILTIN\Administrators: inherited full control
   Everyone: inherited read/write/delete-child
   Everyone: inheritable generic-read/generic-write/delete-child
   ```

   Passing `mode: 0700/0600` does not establish a Windows DACL. The prototype
   accepts a caller-selected root and does not remedy or reject this ACL.
   Consequently its bearer/session checks prove protocol behavior only, not
   protection from another local account reading or replacing discovery state.
   No real content or credentials were used, and all probe daemons were stopped.
   On host B the same directory granted access only to SYSTEM, Administrators and
   the user: privacy depends on the host, so a runtime must set and check it.
4. WSL probe:

   ```text
   wsl --list --quiet
   Ubuntu; docker-desktop-data; docker-desktop

   wsl -d Ubuntu -- sh -lc 'uname -sr; command -v node; node --version'
   Linux 6.18.33.1-microsoft-standard-WSL2
   sh: 1: node: not found
   exit 1
   ```

   No Linux runtime was installed or substituted with Windows `node.exe`.
   On host B the suite ran in a `node:24-bookworm-slim` container on the WSL2
   kernel. That covers Linux locking, signals, POSIX modes and loopback, but not
   Node inside a distribution, or detached lifetime when WSL shuts down. Windows
   and WSL need separate environment namespaces; shared `/mnt/c` ownership was
   not tested.
5. Windows refuses to rename over `endpoint.json` while a client is reading it.
   Publication and reads therefore need a bounded retry; Linux does not.

## Independent review and negative evidence

The independent reviewer inspected committed backend revision `395fca5` and
found three lifecycle defects and one failure-cleanup defect. Added regression
probes failed before the fixes:

| Finding | Red observation | Correction in `697a04d` |
| --- | --- | --- |
| Open stream outlives session | Request deadline, no EOF | Close stream at session deadline |
| Waiting contender resurrects owner | `contender-restarted` after shutdown | Nonblocking ownership acquisition |
| Quiet project ages out | Unexpected `event: resync` | Advance inspected global high-water mark |
| Tampered discovery masks cleanup | Metadata could prevent fixture teardown | `finally` restoration + authenticated fallback |

The second pass started from a `startup-deadline` failure on the slower host B.
Diagnosis and a second independent review of `697a04d` plus the first fix found
the defects below. Each has a regression probe that failed before its fix:

| Finding | Red observation | Correction in `0cf0abd` |
| --- | --- | --- |
| Client meets a departing owner | Its candidate exits, nobody starts: `startup-deadline` | Relaunch after a lost lock; fail fast if startup fails |
| Late candidate outlives `shutdown` | Candidate alive after the client was served | Reap own candidate before using another owner |
| Stale endpoint read during publication | `EPERM` on rename kills the new owner | Bounded retry |
| Stalled watcher | Write after end kills the shared daemon | Pause at the cursor, resume on drain |
| Long replay cut at the socket buffer | Stream ends early; browser shows 3 of 63 facts | Same pause; browser resumes from its saved cursor |

The late-candidate finding means the first-pass claim that a contender could not
resurrect an owner held only for candidates that had already reached the lock.
These final corrections have regression probes but no third independent review.

Three detached daemons left by pre-fix contender races were identified from
their experiment paths and fixture state and terminated. Final process census
after the fixed suite and browser probe: **0 experiment daemons**.

A targeted mutation inverted the approval-ID comparison. The approval unit
test failed with `stale-approval`; the original comparison was restored before
the final green suite. This is one mutation check, not a coverage score.

## Consequences for delivery

- **#143 (runtime):** preserve one nonblocking lifetime owner, fail closed on
  discovery uncertainty, commit facts with state, bind approvals to revisions,
  and reconcile effects against authoritative remote evidence. Add a canonical
  per-user/environment root, Windows ACL creation/validation, native WSL probes,
  real migration fixtures/backups and current policy/check validation first.
  Give `reconcile` an explicit human resolution, and treat the durable log as the
  stream buffer so that one slow client cannot affect the others.
- **#146 (OpenCode slice):** independently prove actual worker child lifetime,
  cancellation, worktree ownership and resume. `interrupted` here deliberately
  does not relaunch a worker; no vendor guarantee follows from fake states.
- **#150 (clients):** keep detach distinct from stop, restore queryable approvals,
  deduplicate ordered facts and resync on gaps. Revalidate open streams at session
  expiry. A daemon restart rotates port/session; automatic browser rediscovery
  is unavailable here and requires a fresh CLI bootstrap. The browser cursor is
  stored per origin, so a new port also loses it.
- **#141 (synthesis):** accept the demonstrated lifecycle model as evidence, not
  a production-ready library. Private Windows storage and in-distribution WSL behavior
  remain delivery gates. Read-only bearer separation, abusive-client quotas,
  real worker resource usage and full user harness behavior remain untested.

## Packaging and test isolation

Root `npm pack --dry-run --ignore-scripts --json`: **159 files**, zero under
`experiments/`. The command inspected existing build artifacts and did not run
`prepack` or rebuild the loaded plugin. Root test discovery paths and TypeScript
include paths exclude this package. The root package/lockfile, CI, exports,
release scripts and changelog are untouched. Full production checks were not
run: #127 explicitly calls for focused isolated probes; promotion needs the
normal production workflow.
