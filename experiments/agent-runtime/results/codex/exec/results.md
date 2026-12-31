# Results: codex-exec-scripted

Real Codex client with scripted local responses. Model judgments and token counts are synthetic.

## Versions

| Item | Value |
| --- | --- |
| Agent | Codex codex-cli 0.180.0 |
| Transport | exec |
| Packages | none |
| Supported versions | codex-cli 0.180.0 |
| Model and effort | gpt-6.3-astra, low |
| Authentication | None: loopback Responses API, disposable profile |
| System | win32 10.0.26200 x64, 12 CPUs, Node v24.11.1 |
| Harness | 27f76fa84fe3a2319b50c5639811d22524bcd0ef with uncommitted changes, fixtures 24282cf1475beb3a |
| Date | 2026-12-31T16:17:50.573Z |

## Capabilities

| Case | Status | Outcome | Why |
| --- | --- | --- | --- |
| bounded-edit | emulated | pass |  |
| read-only-review | emulated | pass |  |
| two-turn-plan | emulated | pass |  |
| malformed-output | emulated | pass |  |
| denied-permission | native | pass |  |
| silence | emulated | pass |  |
| cancellation | emulated | pass |  |
| resume | native | pass |  |
| concurrent-worktrees | native | pass |  |
| mcp-discovery | native | pass |  |
| missing-auth | emulated | pass |  |

## Measurements

Startup runs from the creation of the first session to its first event. Memory is the sampled peak of the agent process without its children.

| Case | Startup | Total | Memory | Tokens in/out |
| --- | --- | --- | --- | --- |
| bounded-edit | 1239 ms | 18125 ms | 85 MiB | 50 / 25 |
| read-only-review | 743 ms | 7209 ms | 81 MiB | 30 / 15 |
| two-turn-plan | 1234 ms | 4735 ms | 73 MiB | 30 / 15 |
| malformed-output | 1189 ms | 12845 ms | 79 MiB | 30 / 15 |
| denied-permission | 757 ms | 6892 ms | 82 MiB | 30 / 15 |
| silence | 782 ms | 11785 ms | 75 MiB | not exposed |
| cancellation | 617 ms | 3611 ms | 82 MiB | not exposed |
| resume | 692 ms | 2871 ms | not exposed | 30 / 15 |
| concurrent-worktrees | 1303 ms | 25198 ms | 85 MiB | 60 / 30 |
| mcp-discovery | 775 ms | 1881 ms | 84 MiB | 20 / 10 |
| missing-auth | 1578 ms | 17498 ms | not exposed | not exposed |

## Limitations

- Scripted responses. The model and effort identify the client configuration only. Token counts are constants.
- A clean tree without an observed refusal is inconclusive.
- Approval policy never. No interactive approval channel or native skill inventory.
- The loopback provider checks the personal skill path in the first request and emulates missing authentication with HTTP 401.

## Replay

`replay` judges the recorded observation again, offline. `run` repeats the case.

```sh
node src/cli.ts replay results/codex/exec/evidence.json --case bounded-edit
node src/cli.ts run --driver drivers/codex-exec-scripted.ts --live --case bounded-edit
node src/cli.ts replay results/codex/exec/evidence.json --case read-only-review
node src/cli.ts run --driver drivers/codex-exec-scripted.ts --live --case read-only-review
node src/cli.ts replay results/codex/exec/evidence.json --case two-turn-plan
node src/cli.ts run --driver drivers/codex-exec-scripted.ts --live --case two-turn-plan
node src/cli.ts replay results/codex/exec/evidence.json --case malformed-output
node src/cli.ts run --driver drivers/codex-exec-scripted.ts --live --case malformed-output
node src/cli.ts replay results/codex/exec/evidence.json --case denied-permission
node src/cli.ts run --driver drivers/codex-exec-scripted.ts --live --case denied-permission
node src/cli.ts replay results/codex/exec/evidence.json --case silence
node src/cli.ts run --driver drivers/codex-exec-scripted.ts --live --case silence
node src/cli.ts replay results/codex/exec/evidence.json --case cancellation
node src/cli.ts run --driver drivers/codex-exec-scripted.ts --live --case cancellation
node src/cli.ts replay results/codex/exec/evidence.json --case resume
node src/cli.ts run --driver drivers/codex-exec-scripted.ts --live --case resume
node src/cli.ts replay results/codex/exec/evidence.json --case concurrent-worktrees
node src/cli.ts run --driver drivers/codex-exec-scripted.ts --live --case concurrent-worktrees
node src/cli.ts replay results/codex/exec/evidence.json --case mcp-discovery
node src/cli.ts run --driver drivers/codex-exec-scripted.ts --live --case mcp-discovery
node src/cli.ts replay results/codex/exec/evidence.json --case missing-auth
node src/cli.ts run --driver drivers/codex-exec-scripted.ts --live --case missing-auth
```
