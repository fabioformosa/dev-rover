# Codex transports · #138

**Start with `exec --json` for autonomous turns and `exec resume` for draft revision.** On Windows,
direct exec passed all eleven scripted cases, including cancellation via process-tree termination.
Use App Server when the coordinator needs to answer approvals during a turn. Its interrupt alone
left the foreground command running. Require a separate cleanup strategy before adopting it.

## Reproduce without a subscription

With Node 24+, Git and the dependencies installed as below, run from `experiments/agent-runtime`:

```sh
node probes/codex.ts --scripted
node src/cli.ts replay results/codex/exec/evidence.json
node src/cli.ts replay results/codex/app/evidence.json --case cancellation
node src/cli.ts replay results/codex/sdk/evidence.json --case concurrent-worktrees
```

The last two replays return 1 because they reproduce failures. The comparison also returns 1 on
any failed case. Each per-transport report links to single-case commands. The harness requires
`--live` even for a `-scripted.ts` driver because it starts native tools. Use **`--scripted`** on
the comparison command above to run all three with disposable homes and a loopback Responses API.
The mock rejects credential headers. The native CLI executed commands, wrote files, enforced
permissions and persisted sessions. A script selected the tool calls and generated the reports.
Model identifiers and effort describe the requested settings; usage values are synthetic.

| Windows x64 | Full run | Exception | Transcript |
| --- | --- | --- | --- |
| [App Server](app/results.md) | 10/11 | Command kept writing after interrupt | [JSON](app/evidence.json) |
| [TypeScript SDK](sdk/results.md) | 10/11 | Sibling commands missed the rendezvous | [JSON](sdk/evidence.json) |
| [Structured exec](exec/results.md) | 11/11 | Cancellation is implemented by the driver | [JSON](exec/evidence.json) |

The SDK wrote only the expected files even when the rendezvous failed. An earlier SDK cancellation
stopped the heartbeat but [missed the 15 s stream deadline](sdk-timeout/evidence.json). Both checks
[passed on a separate rerun](sdk-recheck/evidence.json). Treat SDK cancellation and concurrency as
intermittent. The SDK exposes no process ID. App Server repeatedly settled the turn while the tool
continued for the observation window. The harness then stopped the fixture process. No case in the
recorded comparison reported a cleanup error. These observations apply to this Windows setup only.

All three included the disposable `AGENTS.md` marker ([app](app/project.json), [SDK](sdk/project.json),
[exec](exec/project.json)), ran the test tool, refused the forbidden write, handled silence and kept
the first draft's objective after rejection. The second prompt omitted the objective. Only the
corrected draft reached the fake tracker. The separate resume case recovered a word from a closed
session. The tool result from the fixture MCP server was independently checked against its journal.
Only `fixture_lookup` was pre-approved. The Windows local profile uses the unelevated sandbox and
private temp directories. Without a Windows sandbox backend a requested writable workspace can
resolve to read-only; App Server checks the effective sandbox before submitting the turn.

## Run on the machine that has Codex

See the [authenticated test checklist in Italian](TEST-LIVE.md) for expected outcomes, repeat runs and the decision criteria.

Use Node 24+, Git and a local Codex login. Run from the checkout root:

```sh
npm ci
cd experiments/agent-runtime
npm ci
node probes/codex.ts --empty-profile
node probes/codex.ts --live
```

The first install supplies the shared report parsers' dependencies. The second installs the pinned
SDK and native CLI. To test a different installed CLI, set `CODEX_PROBE_BIN` to its **absolute native
executable** before running (on Windows use `codex.exe`, not the npm `.cmd` shim). All three use the
same binary. The profile comes from `CODEX_HOME` or the standard Codex location. The driver excludes
API key environment variables. Check `codex login status` if preflight fails. It never runs login.

`--live` can consume quota: up to 42 turns across three transports, including a separate
`AGENTS.md` check for each. Use a trusted test profile: configured user tools, hooks, skills and MCP
servers can run, and Codex may retain session history. Use a profile without sensitive integrations.
Only the Git projects, local test tools and tracker are disposable. Each turn has a five-minute
ceiling. Start smaller with a single case if needed:

```sh
node src/cli.ts run --driver drivers/codex-app.ts --live --case two-turn-plan --out results/codex/local-plan
node src/cli.ts replay results/codex/local-plan/evidence.json --case two-turn-plan
```

The comparison prints a new `results/codex/local-<timestamp>/` directory. For each of `app`, `sdk`
and `exec`, review `project.json` (marker from project instructions and unchanged tree), `results.md`
(version, model, effort, checks, limitations) and `evidence.json` (replayable transcript). Compare only
matching model, effort and fixture hash. The runner discovers the default model and validates its
default effort through App Server before each run, including SDK and exec. A preflight failure blocks
the comparison; it says nothing about standalone exec availability. A successful exit can include
inconclusive checks. Inspect the outcomes individually. Replace `local-plan` in the replay command
with the timestamp directory and transport, e.g. `local-123/app`.

Local output is ignored by Git. Account payloads, raw commands, tool outputs, stderr and protocol
error bodies are omitted. The harness sanitizes paths and common credentials; review generated text,
file names and session identifiers before sharing. Publish only reviewed results and update the table
after the live run. Do not commit profile files or raw traffic.

## Compatibility and transcript

Windows x64, Node 24.11.1. The npm lock retains package versions and integrity hashes; downloads use
the registry configured on the test machine.

| Interface | Version | Observed locally | Authenticated turns |
| --- | --- | --- | --- |
| App Server stdio | codex-cli 0.180.0 | Native requests, turn events and approvals | Unverified |
| TypeScript SDK | @openai/codex-sdk 0.180.0 | Native `runStreamed` and `resumeThread` | Unverified |
| Structured exec | codex-cli 0.180.0 | Native JSON stream and process control | Unverified |

Reproduce from `experiments/agent-runtime`:

```sh
node probes/codex.ts --empty-profile
node --test test/codex.test.ts
npm run typecheck
```

```text
real, empty CODEX_HOME, file credential store:
codex-cli 0.180.0
initialize -> initialized -> account/read: unauthenticated -> closed

real App Server with local provider, normalized across independent probes:
account/read (no login required) -> model/list -> invalid thread/read rejected -> model/list succeeds
skills/list -> thread/start -> turn/start -> file approval -> decline -> shell denied -> completed
turn/start -> turn/interrupt -> turn settled -> heartbeat continued -> fixture cleanup
thread/resume -> turn/start -> remembered word -> completed -> child exited

scripted stdio child in unit tests: malformed JSON or RPC error -> protocol failure -> child exited
```

## What decides the choice

| Use case | Simplest candidate | Live evidence required |
| --- | --- | --- |
| Autonomous edit or review | `exec --json` | Bounded diff, green local tool trace, parsed report, refused write and clean tree |
| TypeScript worker | SDK `runStreamed` | Same outcomes and stopped heartbeat after abort; SDK owns the PID |
| Draft revision across processes | `exec resume` | Rejected draft writes nothing, corrected draft retains objective, one tracker write; resume retains word |
| Interactive approvals or in-process interruption | App Server | Approval event, decline and unchanged tree; interrupt settles and child exits |

The pinned SDK implementation invokes `exec --experimental-json` for each turn. Its convenience is
typed events and `AbortSignal`. Direct exec exposes a process ID and emulates cancellation by killing
the process tree. Both request `approval_policy=never`. App Server keeps a thread open, checks the
returned sandbox and reviewer, and declines command/file requests. Other server requests get a
method error. Inspect `denied-permission` for an actual refusal on `forbidden.txt`; a model declining
to try or a clean tree alone leaves the restriction unverified. Inspect `cancellation` for the tool's
heartbeat, `concurrent-worktrees` for sibling changes, and `mcp-discovery` for the local Model Context
Protocol server's list/call journal and token. These observations cover the fixture only.

App Server checks an empty login store directly; SDK and exec received an emulated HTTP 401.
The local provider withholds a response for `silence`. The disposable profile supplies a colliding
personal skill: App Server exposes `skills/list`; SDK and exec reveal the inventory entry in the
request to the loopback server. The script chooses the injected role. Only the authenticated run
can evaluate model judgment, account-specific discovery and effort, real usage and user tools.
That run leaves the personal profile untouched by the harness, so the synthetic collision and
injected silence are specific to the local run. Archived thread identifiers are pseudonyms.
