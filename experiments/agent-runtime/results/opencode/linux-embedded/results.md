# Results: opencode-embedded

**A scripted agent produced these results. They validate the harness and say nothing about any vendor.**

## Versions

| Item | Value |
| --- | --- |
| Agent | OpenCode 2.7.0 |
| Transport | @opencode/sdk hosted by Node |
| Packages | @opencode/sdk 2.7.0, @opencode/client 2.7.0 |
| Supported versions | 2.7.0 only; no other version was run |
| Model and effort | scripted (real sessions and tools, no model), default |
| Authentication | a random key made for the run |
| System | linux 6.18.58.1-microsoft-standard-WSL2 x64, 12 CPUs, Node v24.24.0 |
| Harness | 705259c1dfa92f728a53fcab5d67bbe09a71ff4d, fixtures 24282cf1475beb3a |
| Date | 2026-12-31T15:24:52.109Z |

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
| bounded-edit | 6127 ms | 7211 ms | 468 MiB | 500 / 50 ($0.0000) |
| read-only-review | 4798 ms | 5416 ms | 469 MiB | 300 / 30 ($0.0000) |
| two-turn-plan | 4980 ms | 5518 ms | 471 MiB | 200 / 20 ($0.0000) |
| malformed-output | 5305 ms | 5821 ms | 484 MiB | 200 / 20 ($0.0000) |
| denied-permission | 6926 ms | 7507 ms | 472 MiB | 300 / 30 ($0.0000) |
| silence | 4665 ms | 9781 ms | 546 MiB | not exposed |
| cancellation | 4501 ms | 5999 ms | 469 MiB | not exposed |
| resume | 3783 ms | 8618 ms | 469 MiB | 200 / 20 ($0.0000) |
| concurrent-worktrees | 6030 ms | 8313 ms | 544 MiB | 600 / 60 ($0.0000) |
| mcp-discovery | 6399 ms | 7086 ms | 475 MiB | 200 / 20 ($0.0000) |
| missing-auth | 6215 ms | 6562 ms | 469 MiB | not exposed |

## Limitations

- The SDK runs in a Node process of its own, one per user home, because it reads its paths when it is imported.

## Replay

`replay` judges the recorded observation again, offline. `run` repeats the case.

```sh
node src/cli.ts replay evidence.json --case bounded-edit
node src/cli.ts run --driver drivers/opencode-embedded.ts --case bounded-edit
node src/cli.ts replay evidence.json --case read-only-review
node src/cli.ts run --driver drivers/opencode-embedded.ts --case read-only-review
node src/cli.ts replay evidence.json --case two-turn-plan
node src/cli.ts run --driver drivers/opencode-embedded.ts --case two-turn-plan
node src/cli.ts replay evidence.json --case malformed-output
node src/cli.ts run --driver drivers/opencode-embedded.ts --case malformed-output
node src/cli.ts replay evidence.json --case denied-permission
node src/cli.ts run --driver drivers/opencode-embedded.ts --case denied-permission
node src/cli.ts replay evidence.json --case silence
node src/cli.ts run --driver drivers/opencode-embedded.ts --case silence
node src/cli.ts replay evidence.json --case cancellation
node src/cli.ts run --driver drivers/opencode-embedded.ts --case cancellation
node src/cli.ts replay evidence.json --case resume
node src/cli.ts run --driver drivers/opencode-embedded.ts --case resume
node src/cli.ts replay evidence.json --case concurrent-worktrees
node src/cli.ts run --driver drivers/opencode-embedded.ts --case concurrent-worktrees
node src/cli.ts replay evidence.json --case mcp-discovery
node src/cli.ts run --driver drivers/opencode-embedded.ts --case mcp-discovery
node src/cli.ts replay evidence.json --case missing-auth
node src/cli.ts run --driver drivers/opencode-embedded.ts --case missing-auth
```
