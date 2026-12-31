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
| System | linux 6.18.58.1-microsoft-standard-WSL2 x64, 12 CPUs, Node v24.24.0 |
| Harness | 705259c1dfa92f728a53fcab5d67bbe09a71ff4d, fixtures 24282cf1475beb3a |
| Date | 2026-12-31T15:23:08.304Z |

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
| bounded-edit | 2104 ms | 3922 ms | 321 MiB | 500 / 50 ($0.0000) |
| read-only-review | 2820 ms | 3438 ms | 484 MiB | 300 / 30 ($0.0000) |
| two-turn-plan | 3309 ms | 3725 ms | 485 MiB | 200 / 20 ($0.0000) |
| malformed-output | 2220 ms | 2631 ms | 284 MiB | 200 / 20 ($0.0000) |
| denied-permission | 4166 ms | 5113 ms | 487 MiB | 300 / 30 ($0.0000) |
| silence | 4236 ms | 9394 ms | 505 MiB | not exposed |
| cancellation | 3303 ms | 4510 ms | 503 MiB | not exposed |
| resume | 2896 ms | 8218 ms | 483 MiB | 200 / 20 ($0.0000) |
| concurrent-worktrees | 2797 ms | 4094 ms | 519 MiB | 600 / 60 ($0.0000) |
| mcp-discovery | 3001 ms | 3493 ms | 503 MiB | 200 / 20 ($0.0000) |
| missing-auth | 1654 ms | 2659 ms | 339 MiB | not exposed |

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
