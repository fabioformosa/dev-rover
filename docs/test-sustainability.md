# Moving duplicated workflow permutations below the OpenCode host boundary

Decision record and coverage map for issue #130 (parent initiative #126, "Test sustainability
before standalone migration"). The baseline in `docs/check-latency.md` measured
`test-plugin` at `1145.6 s` cold in the full plan, with `test/plugin/auto-plan.test.ts`,
`test/plugin/chat.test.ts`, `test/plugin/containers.test.ts`,
`test/plugin/placement.test.ts` and `test/plugin/worktree-hook.test.ts` among the largest files.

The rule applied here: a workflow permutation that only decides what the engine, application
service, tracker, gate or store does belongs in an engine or application test with fakes. The
OpenCode host tests keep one full real path for each interaction that only the host provides:
native session placement, permission and form rendering, shell hook evaluation, tool wiring and
narrowing, compaction/generate hooks, cancellation and chat rendering.

## Coverage map

### Worktree hook

Relocated from `test/plugin/worktree-hook.test.ts` (kept: the full host path that blocks a shell
call, retries after the fix, skips unchanged files, keeps reviewer shells unguarded and records
prepare/cleanup context; and the process-wide shared registry assertion):

| Removed host permutation | Assertion | Fast test that now owns it |
| --- | --- | --- |
| check-fixer shell guard and prepare reuse | failing prepare blocks a shell call; tail, exit code and log path are shown; unchanged watched files skip prepare | `test/adapters/worktree-hook.test.ts` - "guards a registered shell call on a failing prepare with tail and log path, and skips prepare while watched files are unchanged" |
| check-fixer loop after a failing prepare | blocking `worktree-hook` check goes to check-fixer; retry runs the check only after prepare succeeds; exhaustion stops with the log path | `test/engine/worktree-hook.test.ts` - existing "routes a failing preparation through the check-fixer loop...", "stops with the hook failure... when check-fixer attempts are exhausted" |
| ci-fixer shell guard and prepare reuse | ci-fixer turn receives the hook descriptor and reuses unchanged preparation | `test/engine/worktree-hook.test.ts` - "hands the hook to ci-fixer turns and reuses preparation while watched files stay unchanged" |
| release skill sessions never guarded | release check/preview/publish turns register no worktree hook | `test/plugin/worker-report.test.ts` - "never registers a release skill session in the worktree hook registry" (fake session, no OpenCode host) |
| shared registry across plugin instances | one process-wide `WorktreeHooks` instance | kept in `test/plugin/worktree-hook.test.ts`; no host call is involved |

### Containers

Relocated from `test/plugin/containers.test.ts` (kept: parallel container run with per-item gates
and rendered summary lines; pause/stop/resume card; `PARTLY DONE` rendering):

| Removed host permutation | Assertion | Fast test that now owns it |
| --- | --- | --- |
| container child Route names a discovered repository | child run completes on the routed repository | `test/engine/container.test.ts` - "runs a container child whose Route names a discovered repository and stops one naming an unknown repository" |
| container child Route names an unknown repository | child stops with `repositories that were not found under repos.discovery.roots` and no workspace for it | same test as above |
| container child unstarted Route leg amended to a discovered repository | resume addresses the Plan amendment, creates the amended repository leg and never the removed one | `test/engine/container.test.ts` - "resumes a container child whose unstarted Route leg was amended to a discovered repository" |

### Placement

Kept real host paths: native child move without moving the parent and resume in a new chat
without reparenting previous workers. A run refusal opening no form is asserted by the retained
chat refusal host path; the missing-check decision and message are owned by engine tests.

| Removed host permutation | Assertion | Fast test that now owns it |
| --- | --- | --- |
| router placement failure stops instead of falling back | `WorkerPlacementError` from the router stops the run; no worker fallback; Stopped marker | `test/engine/loop.test.ts` - "stops on a router placement failure instead of falling back to the drive mode model" |
| stop with placement reason and resume | worker placement failure stops with the cause; resume in a new session works | `test/engine/loop.test.ts` - "stops with the placement reason and resumes the work in a new session" (the host reparenting half stays in `test/plugin/placement.test.ts`) |
| missing check stops before the worktree without opening a form | blocking readiness stops before any worktree; message carries the check guidance; launch refusal opens no form | `test/engine/loop.test.ts` - "stops before the worktree when the check is missing"; `test/engine/check-readiness.test.ts`; `test/plugin/chat.test.ts` - refusal host path asserts no form |
| native router children and invalid-answer fallback | router session is a linked child with deny-all tools and title; invalid answer falls back with warning while the reason stays in the router session | `test/plugin/router.test.ts` - "asks its model in a session of its own, with the facts of the assignment and the models it may pick" (fake session, parent/title/tool permission); `test/engine/loop.test.ts` - "takes the drive mode's own layer when the router fails or picks a layer it may not" |

### Automatic plan

Kept real host paths: the full single-item automatic plan with one stable questioner/answerer
pair, completed helper entries, approval gate, write path and store-only log; questioner skills
context; missing directions group before helpers; plain plan unchanged; declined approval gate
summary; interruption during a child turn; compaction filtering; write-tool refusal; and the
successful container batch with fresh helper pairs and final report.

| Removed host permutation | Assertion | Fast test that now owns it |
| --- | --- | --- |
| error stop summary | malformed questioner fails explicitly; terminal summary appears once on the error outcome | `test/engine/auto-plan.test.ts` protocol/bounds tests; `test/application/auto-plan-summary.test.ts` |
| paused/retried summary timing | no summary while a blocking question or draft is pending; one summary at the terminal outcome | `test/application/auto-plan-batch.test.ts` - "shows no summary while paused on a blocking question or holding a draft, then one summary after the terminal plan"; `test/engine/auto-plan.test.ts` bounded-draft tests |
| exchange cap summary | cap stop message and summary count; no tracker write | `test/engine/auto-plan.test.ts` cap tests; `test/engine/auto-plan.test.ts` summary tests; `test/application/auto-plan-batch.test.ts` cap batch stop |
| unreadable recording failure line | one short failure line, no dialogue leak, written outcome untouched, posting failure never throws | `test/engine/auto-plan.test.ts` - "renders a short failure line without dialogue content when the transcript cannot be shown"; `test/application/auto-plan-summary.test.ts` |
| amendment summary and leak guards | amendment draft validation and plan-amendment write path | `test/engine/auto-plan.test.ts` amendment tests; `test/engine/plan.test.ts` amendment tests; `test/application/auto-plan-summary.test.ts` |
| summary shown once on repeated terminal outcome | one-shot guard per project/session/task | `test/application/auto-plan-summary.test.ts` - "posts the short summary line once per work item and plan session" |
| empty log | zero accepted exchanges without a failure line | `test/engine/auto-plan.test.ts` - "renders an empty log as 0 accepted exchanges without error"; `test/application/auto-plan-summary.test.ts` |
| container batch with no eligible child | opening list only, no binding, record, helper sessions, model turn or tracker write | `test/engine/plan-container.test.ts` preflight/classification tests; `test/application/auto-plan-batch.test.ts` - "stops with only the opening list when no child is eligible, touching nothing" |
| plain plan on a container / empty container-type item | refusal and ordinary single path for an empty container type | `test/engine/plan.test.ts` - "refuses a container that holds children and points to explore", "plans a container-typed work item that holds no children"; `test/engine/plan-container.test.ts` |
| declined batch approval gate | batch stops with the declined reason, rest not started, first child unwritten, recording stopped | `test/application/auto-plan-batch.test.ts` - declined gate and individual replan tests; `test/engine/plan-container.test.ts` batch record tests |
| batch cap/dialogue error | batch stops with the engine reason, remaining child not started and unwritten | `test/application/auto-plan-batch.test.ts` - cap/error batch test; `test/engine/auto-plan.test.ts` cap/error tests |
| batch child interruption | interrupted child stops with `the plan was stopped`, rest not started | `test/application/auto-plan-batch.test.ts` - interruption test; `test/engine/auto-plan.test.ts` interruption error test |
| batch activation failure after a prior write | planned first child kept, next stopped with activation reason, last not started | `test/application/auto-plan-batch.test.ts` - activation-after-write test; `test/engine/plan-container.test.ts` `batchPlanned`/`batchStopped` tests |
| batch activation failure before any write | opening + report notices only, no records, helper sessions or tracker writes | `test/application/auto-plan-batch.test.ts` - first activation failure test |
| pre-container checks | directions validate before preflight; active run refused; preflight read failure opens nothing | `test/engine/plan-container.test.ts` active-run/read-failure tests; `test/application/auto-plan-batch.test.ts` pre-container checks test |

### Chat

Kept real host paths: one permission poller, tool-free worker wakes (including empty tools
omission), chat setup wizard with doctor, init summary reply, custom session title, status route
block, run refusal rendering, doctor skills report, explore conversation start, PR explanation
tool narrowing with brief lifecycle, step-actions restriction and PR decision language.

| Removed host permutation | Assertion | Fast test that now owns it |
| --- | --- | --- |
| setup wizard cancel and repeat | cancel discards unsaved changes; repeat reposts the current question | `test/plugin/setup-chat.test.ts` - repeat/cancel tests; `test/plugin/setup.test.ts` setup cancel coverage; host full wizard path kept in `test/plugin/chat.test.ts` |
| init result when model returns no text | fallback synthetic line carries the init report | `test/application/chat-commands.test.ts` - "reports the init result even when the model returns no text" |
| help/config/status/stop/plan chat replies | one tool-free reply per command with the expected text and acknowledgement line | `test/application/chat-commands.test.ts` - the five command tests, title and acknowledgement tests |
| config credential redaction | resolved `{file:}` and `{env:}` credentials stay `[redacted]` | `test/application/chat-commands.test.ts` - "does not send resolved credentials in the config report" |
| doctor broken configuration | configuration failure renders as a doctor report | `test/application/chat-commands.test.ts` - "shows a broken configuration as a doctor report" |
| resume refusal in chat | `DID NOT START` card with the refusal and next action | `test/application/chat-commands.test.ts` - "reports a resume that cannot start as a visible card" |
| chat.language outside phase turns | ordinary chat and fixed reports carry no directive; init summary gets it; explore/directive stays | `test/plugin/chat-language.test.ts` fake-runtime tests; `test/plugin/prompts.test.ts`; host explore and decision paths kept in `test/plugin/chat.test.ts` |
| explanation turn every request narrowed | later requests after tool results keep the narrowed set, including a background notice between them | `test/plugin/chat.test.ts` - the retained background-notice test; pure prompt helpers in `test/plugin/prompts.test.ts` |
| action recorded after the explanation ended | all four actions record the head from the stored turn record and never write to the forge | `test/plugin/pr-command.test.ts` - "records a choice made with no head after the turn, resolving it from the record, for all four actions"; host brief removal tests kept in `test/plugin/chat.test.ts` |

## Regression demonstration

A representative regression from the relocated set: the automatic-plan terminal summary guard is
removed, so the same plan publishes the summary twice when two terminal outcomes occur.

- Fast test: `test/application/auto-plan-summary.test.ts` (fake store, no host) fails in the
  duplicate-summary assertion.
- Host path: the retained boundary rule and the mapping above; the same mutation in the baseline
  `test/plugin/auto-plan.test.ts` duplicate-outcome test was run on the same machine for runtime
  comparison.

## Runtime and flakiness comparison

The baseline is #129's recorded clean-checkout measurement (`11bb76b`, Node `v24.11.1`, 12
logical CPUs, `win32` x64, isolated cache/slot budget 12): `test-plugin` `1145.6 s` cold and the
full plan `1213.6 s`; the contended full-suite fallback failed on host-bound plugin tests
(`test/plugin/run-review.test.ts` V8 `node->IsInUse()` after ~511 s and the
`check-orchestrator` timeout marker). The relocated tests keep that failure surface smaller: they
run no OpenCode host, no child session and no real model provider; the engine/application files
complete in seconds on the same machine and the plugin files keep only their retained host paths.

Measured on this branch checkout, Node `v24.11.1`, `win32` x64, 12 logical CPUs, from the same
machine as the baseline:

| Fast relocated suite | Tests | File duration |
| --- | --- | --- |
| `test/application/auto-plan-summary.test.ts` | 7 | `0.52 s` |
| `test/application/chat-commands.test.ts` | 11 | `2.25 s` |
| `test/application/auto-plan-batch.test.ts` | 9 | `34.5 s` |
| `test/engine/container.test.ts` (routed tests) | 2 | `0.44 s` (suite `1.7 s`) |
| `test/engine/loop.test.ts` (new placement tests) | 2 | `0.99 s` (targeted) |
| `test/adapters/worktree-hook.test.ts` (new shell-guard test) | 1 | `13.3 s` (targeted, includes Windows hook processes) |
| `test/engine/worktree-hook.test.ts` (new ci-fixer test) | 1 | `8.7 s` (targeted) |
| `test/plugin/worker-report.test.ts` (release skill hook test) | 1 | `0.76 s` (file) |

Post-change affected plugin file runtimes, measured on the same machine (`v24.11.1`, `win32`
x64, 12 logical CPUs) one file at a time after the relocations, against the recorded baseline file
weights from `scripts/test-shard-timings.ts` (#129):

| Affected plugin file | Baseline recorded file weight | Post-change measured | Outcome |
| --- | --- | --- | --- |
| `test/plugin/placement.test.ts` | `349.3 s` | `67.8 s` | 2/2 green |
| `test/plugin/worktree-hook.test.ts` | `312.4 s` | `199.3 s` | 2/2 green |
| `test/plugin/containers.test.ts` | `462.9 s` | `212.5 s` | 3/3 green |
| `test/plugin/auto-plan.test.ts` | `344.7 s` | `162.1 s` | 9/9 green |
| `test/plugin/chat.test.ts` | `316.8 s` | `92.5 s` | 14/14 green |

The five affected plugin files drop from `1786.1 s` of recorded file durations to `734.4 s`
measured after relocation (`-1051.7 s`, about 59% less), while the retained host paths stay in
the plugin shard, one per distinct host interaction as mapped above. The eliminated permutations
run in the fast engine/application tests above with no OpenCode host, child session, provider
call or project timeout. They also shrink the host-bound scenario files behind the plugin
shard's largest recorded file weights.

### Regression mutation

On the same machine (`v24.11.1`, `win32` x64, 12 logical CPUs) the summary one-shot guard was
removed from `showAutoPlanSummary` (auto-plan case) and the duplicate-outcome assertion was run
in both layers:

| Test | Revision | Mutation | Result | Elapsed (file run) |
| --- | --- | --- | --- | --- |
| `test/application/auto-plan-summary.test.ts` "posts the short summary line once per work item and plan session" | branch | guard removed from `AutoPlanSummaries.show` | failed in the duplicate-summary assertion (`2 !== 1`) | `1.27 s` (test `5.7 ms`) |
| `test/plugin/auto-plan.test.ts` "shows the summary line only once when the same automatic plan reaches a terminal outcome twice" | baseline `20d3393` | guard removed from `DevRover.showAutoPlanSummary` | failed in the duplicate-summary assertion (`2 !== 1`) | `43.93 s` (test `15.96 s`) |

The cheap test catches the same representative regression in about 1.3 s including Node startup
instead of about 43.9 s through the OpenCode host. No retry or flake was observed in the
post-change runs recorded above.
