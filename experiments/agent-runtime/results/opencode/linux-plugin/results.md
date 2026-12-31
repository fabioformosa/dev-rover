# Results: opencode-plugin

**A scripted agent produced these results. They validate the harness and say nothing about any vendor.**

## Versions

| Item | Value |
| --- | --- |
| Agent | OpenCode 2.7.0 |
| Transport | native child sessions of a plugin, in an isolated server |
| Packages | @opencode/cli 2.7.0, @opencode/client 2.7.0, @opencode/plugin 2.7.0 |
| Supported versions | 2.7.0 only; no other version was run |
| Model and effort | scripted (real sessions and tools, no model), default |
| Authentication | a random key made for the run |
| System | linux 6.18.58.1-microsoft-standard-WSL2 x64, 12 CPUs, Node v24.24.0 |
| Harness | 705259c1dfa92f728a53fcab5d67bbe09a71ff4d, fixtures 24282cf1475beb3a |
| Date | 2026-12-31T15:24:00.321Z |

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
| bounded-edit | 2748 ms | 3805 ms | 496 MiB | 500 / 50 ($0.0000) |
| read-only-review | 2886 ms | 3479 ms | 533 MiB | 300 / 30 ($0.0000) |
| two-turn-plan | 3112 ms | 3911 ms | 502 MiB | 200 / 20 ($0.0000) |
| malformed-output | 1904 ms | 3440 ms | 465 MiB | 200 / 20 ($0.0000) |
| denied-permission | 3032 ms | 3574 ms | 525 MiB | 300 / 30 ($0.0000) |
| silence | 2960 ms | 8204 ms | 503 MiB | not exposed |
| cancellation | 2971 ms | 4190 ms | 494 MiB | not exposed |
| resume | 3121 ms | 6331 ms | 499 MiB | 200 / 20 ($0.0000) |
| concurrent-worktrees | 4927 ms | 6600 ms | 453 MiB | 600 / 60 ($0.0000) |
| mcp-discovery | 2151 ms | 2988 ms | 348 MiB | 200 / 20 ($0.0000) |
| missing-auth | 4052 ms | 4495 ms | 420 MiB | not exposed |

## Limitations

- The child sessions are created, prompted and interrupted by a plugin inside the server, with the production `placeChild`. The harness reaches it by RPC and observes it by the client.
- The plugin is a companion made for the spike, not the dev-rover plugin: the engine is not part of these cases.

## Replay

`replay` judges the recorded observation again, offline. `run` repeats the case.

```sh
node src/cli.ts replay evidence.json --case bounded-edit
node src/cli.ts run --driver drivers/opencode-plugin.ts --case bounded-edit
node src/cli.ts replay evidence.json --case read-only-review
node src/cli.ts run --driver drivers/opencode-plugin.ts --case read-only-review
node src/cli.ts replay evidence.json --case two-turn-plan
node src/cli.ts run --driver drivers/opencode-plugin.ts --case two-turn-plan
node src/cli.ts replay evidence.json --case malformed-output
node src/cli.ts run --driver drivers/opencode-plugin.ts --case malformed-output
node src/cli.ts replay evidence.json --case denied-permission
node src/cli.ts run --driver drivers/opencode-plugin.ts --case denied-permission
node src/cli.ts replay evidence.json --case silence
node src/cli.ts run --driver drivers/opencode-plugin.ts --case silence
node src/cli.ts replay evidence.json --case cancellation
node src/cli.ts run --driver drivers/opencode-plugin.ts --case cancellation
node src/cli.ts replay evidence.json --case resume
node src/cli.ts run --driver drivers/opencode-plugin.ts --case resume
node src/cli.ts replay evidence.json --case concurrent-worktrees
node src/cli.ts run --driver drivers/opencode-plugin.ts --case concurrent-worktrees
node src/cli.ts replay evidence.json --case mcp-discovery
node src/cli.ts run --driver drivers/opencode-plugin.ts --case mcp-discovery
node src/cli.ts replay evidence.json --case missing-auth
node src/cli.ts run --driver drivers/opencode-plugin.ts --case missing-auth
```
