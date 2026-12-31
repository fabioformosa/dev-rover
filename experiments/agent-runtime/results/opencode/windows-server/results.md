# Results: opencode-server

**A scripted agent produced these results. They validate the harness and say nothing about any vendor.**

## Versions

| Item | Value |
| --- | --- |
| Agent | OpenCode 2.7.0 |
| Transport | isolated `opencode serve --service` and @opencode/client |
| Packages | @opencode/cli 2.7.0, @opencode/client 2.7.0 |
| Supported versions | 2.7.0 only; no other version was run |
| Model and effort | scripted (real sessions and tools, no model), default |
| Authentication | a random key made for the run |
| System | win32 10.0.26200 x64, 12 CPUs, Node v24.11.1 |
| Harness | 705259c1dfa92f728a53fcab5d67bbe09a71ff4d, fixtures 24282cf1475beb3a |
| Date | 2026-12-31T14:52:39.997Z |

## Capabilities

| Case | Status | Outcome | Why |
| --- | --- | --- | --- |
| bounded-edit | native | pass |  |
| read-only-review | native | pass |  |
| two-turn-plan | emulated | pass | a second prompt in the same session |
| malformed-output | emulated | pass | a second prompt in the same session |
| denied-permission | native | pass |  |
| silence | native | pass |  |
| cancellation | native | pass |  |
| resume | native | pass |  |
| concurrent-worktrees | native | pass |  |
| mcp-discovery | native | pass |  |
| missing-auth | native | pass |  |

## Measurements

Startup runs from the creation of the first session to its first event. Memory is the sampled peak of the agent process without its children.

| Case | Startup | Total | Memory | Tokens in/out |
| --- | --- | --- | --- | --- |
| bounded-edit | 2320 ms | 6485 ms | 482 MiB | 500 / 50 ($0.0000) |
| read-only-review | 2811 ms | 5537 ms | 446 MiB | 300 / 30 ($0.0000) |
| two-turn-plan | 2426 ms | 5091 ms | 438 MiB | 200 / 20 ($0.0000) |
| malformed-output | 1656 ms | 4137 ms | 396 MiB | 200 / 20 ($0.0000) |
| denied-permission | 2409 ms | 4828 ms | 432 MiB | 300 / 30 ($0.0000) |
| silence | 2308 ms | 8281 ms | 434 MiB | not exposed |
| cancellation | 2333 ms | 5631 ms | 421 MiB | not exposed |
| resume | 2253 ms | 7608 ms | 474 MiB | 200 / 20 ($0.0000) |
| concurrent-worktrees | 3104 ms | 9860 ms | 469 MiB | 600 / 60 ($0.0000) |
| mcp-discovery | 2702 ms | 5192 ms | 439 MiB | 200 / 20 ($0.0000) |
| missing-auth | 2562 ms | 5170 ms | 442 MiB | not exposed |

## Limitations

- `Service.ensure` needs `--port 0`: the default port belongs to the user's own service.

## Replay

`replay` judges the recorded observation again, offline. `run` repeats the case.

```sh
node src/cli.ts replay evidence.json --case bounded-edit
node src/cli.ts run --driver drivers/opencode-server.ts --case bounded-edit
node src/cli.ts replay evidence.json --case read-only-review
node src/cli.ts run --driver drivers/opencode-server.ts --case read-only-review
node src/cli.ts replay evidence.json --case two-turn-plan
node src/cli.ts run --driver drivers/opencode-server.ts --case two-turn-plan
node src/cli.ts replay evidence.json --case malformed-output
node src/cli.ts run --driver drivers/opencode-server.ts --case malformed-output
node src/cli.ts replay evidence.json --case denied-permission
node src/cli.ts run --driver drivers/opencode-server.ts --case denied-permission
node src/cli.ts replay evidence.json --case silence
node src/cli.ts run --driver drivers/opencode-server.ts --case silence
node src/cli.ts replay evidence.json --case cancellation
node src/cli.ts run --driver drivers/opencode-server.ts --case cancellation
node src/cli.ts replay evidence.json --case resume
node src/cli.ts run --driver drivers/opencode-server.ts --case resume
node src/cli.ts replay evidence.json --case concurrent-worktrees
node src/cli.ts run --driver drivers/opencode-server.ts --case concurrent-worktrees
node src/cli.ts replay evidence.json --case mcp-discovery
node src/cli.ts run --driver drivers/opencode-server.ts --case mcp-discovery
node src/cli.ts replay evidence.json --case missing-auth
node src/cli.ts run --driver drivers/opencode-server.ts --case missing-auth
```
