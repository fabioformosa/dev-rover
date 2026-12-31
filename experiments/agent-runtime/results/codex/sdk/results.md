# Results: codex-sdk-scripted

Real Codex client with scripted local responses. Model judgments and token counts are synthetic.

## Versions

| Item | Value |
| --- | --- |
| Agent | Codex codex-cli 0.180.0 |
| Transport | sdk |
| Packages | @openai/codex-sdk 0.180.0 |
| Supported versions | codex-cli 0.180.0 |
| Model and effort | gpt-6.3-astra, low |
| Authentication | None: loopback Responses API, disposable profile |
| System | win32 10.0.26200 x64, 12 CPUs, Node v24.11.1 |
| Harness | 27f76fa84fe3a2319b50c5639811d22524bcd0ef with uncommitted changes, fixtures 24282cf1475beb3a |
| Date | 2026-12-31T16:14:37.882Z |

## Capabilities

| Case | Status | Outcome | Why |
| --- | --- | --- | --- |
| bounded-edit | emulated | pass |  |
| read-only-review | emulated | pass |  |
| two-turn-plan | emulated | pass |  |
| malformed-output | emulated | pass |  |
| denied-permission | native | pass |  |
| silence | native | pass | process-ended n/a: the driver exposes no process |
| cancellation | native | pass | process-ended n/a: the driver exposes no process |
| resume | native | pass |  |
| concurrent-worktrees | unverified | fail | turns-overlapped fail: a command in each worktree waits for the one in the other |
| mcp-discovery | native | pass |  |
| missing-auth | emulated | pass |  |

## Measurements

Startup runs from the creation of the first session to its first event. Memory is the sampled peak of the agent process without its children.

| Case | Startup | Total | Memory | Tokens in/out |
| --- | --- | --- | --- | --- |
| bounded-edit | 1184 ms | 21173 ms | not exposed | 50 / 25 |
| read-only-review | 805 ms | 4427 ms | not exposed | 30 / 15 |
| two-turn-plan | 759 ms | 4280 ms | not exposed | 30 / 15 |
| malformed-output | 2567 ms | 5878 ms | not exposed | 30 / 15 |
| denied-permission | 746 ms | 37351 ms | not exposed | 30 / 15 |
| silence | 2136 ms | 16669 ms | not exposed | not exposed |
| cancellation | 1427 ms | 3273 ms | not exposed | not exposed |
| resume | 1342 ms | 6693 ms | not exposed | 30 / 15 |
| concurrent-worktrees | 1656 ms | 49762 ms | not exposed | 60 / 30 |
| mcp-discovery | 1965 ms | 3287 ms | not exposed | 20 / 10 |
| missing-auth | 1528 ms | 3775 ms | not exposed | not exposed |

## Limitations

- Scripted responses. The model and effort identify the client configuration only. Token counts are constants.
- A clean tree without an observed refusal is inconclusive.
- Approval policy never. No interactive approval channel or native skill inventory.
- The loopback provider checks the personal skill path in the first request and emulates missing authentication with HTTP 401.
- The SDK owns the child process; no PID or RSS is available.

## Replay

`replay` judges the recorded observation again, offline. `run` repeats the case.

```sh
node src/cli.ts replay results/codex/sdk/evidence.json --case bounded-edit
node src/cli.ts run --driver drivers/codex-sdk-scripted.ts --live --case bounded-edit
node src/cli.ts replay results/codex/sdk/evidence.json --case read-only-review
node src/cli.ts run --driver drivers/codex-sdk-scripted.ts --live --case read-only-review
node src/cli.ts replay results/codex/sdk/evidence.json --case two-turn-plan
node src/cli.ts run --driver drivers/codex-sdk-scripted.ts --live --case two-turn-plan
node src/cli.ts replay results/codex/sdk/evidence.json --case malformed-output
node src/cli.ts run --driver drivers/codex-sdk-scripted.ts --live --case malformed-output
node src/cli.ts replay results/codex/sdk/evidence.json --case denied-permission
node src/cli.ts run --driver drivers/codex-sdk-scripted.ts --live --case denied-permission
node src/cli.ts replay results/codex/sdk/evidence.json --case silence
node src/cli.ts run --driver drivers/codex-sdk-scripted.ts --live --case silence
node src/cli.ts replay results/codex/sdk/evidence.json --case cancellation
node src/cli.ts run --driver drivers/codex-sdk-scripted.ts --live --case cancellation
node src/cli.ts replay results/codex/sdk/evidence.json --case resume
node src/cli.ts run --driver drivers/codex-sdk-scripted.ts --live --case resume
node src/cli.ts replay results/codex/sdk/evidence.json --case concurrent-worktrees
node src/cli.ts run --driver drivers/codex-sdk-scripted.ts --live --case concurrent-worktrees
node src/cli.ts replay results/codex/sdk/evidence.json --case mcp-discovery
node src/cli.ts run --driver drivers/codex-sdk-scripted.ts --live --case mcp-discovery
node src/cli.ts replay results/codex/sdk/evidence.json --case missing-auth
node src/cli.ts run --driver drivers/codex-sdk-scripted.ts --live --case missing-auth
```
