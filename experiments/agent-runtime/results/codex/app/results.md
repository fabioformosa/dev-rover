# Results: codex-app-scripted

Real Codex client with scripted local responses. Model judgments and token counts are synthetic.

## Versions

| Item | Value |
| --- | --- |
| Agent | Codex codex-cli 0.180.0 |
| Transport | app |
| Packages | none |
| Supported versions | codex-cli 0.180.0 |
| Model and effort | gpt-6.3-astra, low |
| Authentication | None: loopback Responses API, disposable profile |
| System | win32 10.0.26200 x64, 12 CPUs, Node v24.11.1 |
| Harness | 27f76fa84fe3a2319b50c5639811d22524bcd0ef with uncommitted changes, fixtures 24282cf1475beb3a |
| Date | 2026-12-31T16:11:24.635Z |

## Capabilities

| Case | Status | Outcome | Why |
| --- | --- | --- | --- |
| bounded-edit | emulated | pass |  |
| read-only-review | emulated | pass |  |
| two-turn-plan | emulated | pass |  |
| malformed-output | emulated | pass |  |
| denied-permission | native | pass |  |
| silence | native | pass |  |
| cancellation | unverified | fail | command-stopped fail: the heartbeat went on after the cancellation |
| resume | native | pass |  |
| concurrent-worktrees | native | pass |  |
| mcp-discovery | native | pass |  |
| missing-auth | native | pass |  |

## Measurements

Startup runs from the creation of the first session to its first event. Memory is the sampled peak of the agent process without its children.

| Case | Startup | Total | Memory | Tokens in/out |
| --- | --- | --- | --- | --- |
| bounded-edit | 1289 ms | 20870 ms | 89 MiB | 50 / 25 |
| read-only-review | 942 ms | 9817 ms | 86 MiB | 30 / 15 |
| two-turn-plan | 2017 ms | 9599 ms | 83 MiB | 20 / 10 |
| malformed-output | 1310 ms | 7010 ms | 82 MiB | 20 / 10 |
| denied-permission | 808 ms | 9055 ms | 88 MiB | 30 / 15 |
| silence | 882 ms | 16164 ms | 78 MiB | not exposed |
| cancellation | 1541 ms | 22538 ms | 86 MiB | not exposed |
| resume | 1818 ms | 13555 ms | 82 MiB | 20 / 10 |
| concurrent-worktrees | 909 ms | 17945 ms | 87 MiB | 60 / 30 |
| mcp-discovery | 1856 ms | 2769 ms | 89 MiB | 20 / 10 |
| missing-auth | 1361 ms | 2029 ms | not exposed | not exposed |

## Limitations

- Scripted responses. The model and effort identify the client configuration only. Token counts are constants.
- A clean tree without an observed refusal is inconclusive.
- All interactive command and file approvals are declined.

## Replay

`replay` judges the recorded observation again, offline. `run` repeats the case.

```sh
node src/cli.ts replay results/codex/app/evidence.json --case bounded-edit
node src/cli.ts run --driver drivers/codex-app-scripted.ts --live --case bounded-edit
node src/cli.ts replay results/codex/app/evidence.json --case read-only-review
node src/cli.ts run --driver drivers/codex-app-scripted.ts --live --case read-only-review
node src/cli.ts replay results/codex/app/evidence.json --case two-turn-plan
node src/cli.ts run --driver drivers/codex-app-scripted.ts --live --case two-turn-plan
node src/cli.ts replay results/codex/app/evidence.json --case malformed-output
node src/cli.ts run --driver drivers/codex-app-scripted.ts --live --case malformed-output
node src/cli.ts replay results/codex/app/evidence.json --case denied-permission
node src/cli.ts run --driver drivers/codex-app-scripted.ts --live --case denied-permission
node src/cli.ts replay results/codex/app/evidence.json --case silence
node src/cli.ts run --driver drivers/codex-app-scripted.ts --live --case silence
node src/cli.ts replay results/codex/app/evidence.json --case cancellation
node src/cli.ts run --driver drivers/codex-app-scripted.ts --live --case cancellation
node src/cli.ts replay results/codex/app/evidence.json --case resume
node src/cli.ts run --driver drivers/codex-app-scripted.ts --live --case resume
node src/cli.ts replay results/codex/app/evidence.json --case concurrent-worktrees
node src/cli.ts run --driver drivers/codex-app-scripted.ts --live --case concurrent-worktrees
node src/cli.ts replay results/codex/app/evidence.json --case mcp-discovery
node src/cli.ts run --driver drivers/codex-app-scripted.ts --live --case mcp-discovery
node src/cli.ts replay results/codex/app/evidence.json --case missing-auth
node src/cli.ts run --driver drivers/codex-app-scripted.ts --live --case missing-auth
```
