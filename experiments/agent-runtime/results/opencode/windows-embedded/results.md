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
| System | win32 10.0.26200 x64, 12 CPUs, Node v24.11.1 |
| Harness | 705259c1dfa92f728a53fcab5d67bbe09a71ff4d, fixtures 24282cf1475beb3a |
| Date | 2026-12-31T14:57:20.464Z |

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
| bounded-edit | 13418 ms | 17987 ms | 517 MiB | 500 / 50 ($0.0000) |
| read-only-review | 10800 ms | 15173 ms | 516 MiB | 300 / 30 ($0.0000) |
| two-turn-plan | 13417 ms | 17844 ms | 490 MiB | 200 / 20 ($0.0000) |
| malformed-output | 11494 ms | 13819 ms | 455 MiB | 200 / 20 ($0.0000) |
| denied-permission | 12951 ms | 16242 ms | 509 MiB | 300 / 30 ($0.0000) |
| silence | 11091 ms | 17443 ms | 520 MiB | not exposed |
| cancellation | 12234 ms | 16970 ms | 498 MiB | not exposed |
| resume | 10571 ms | 28416 ms | 515 MiB | 200 / 20 ($0.0000) |
| concurrent-worktrees | 15245 ms | 24080 ms | 542 MiB | 600 / 60 ($0.0000) |
| mcp-discovery | 10962 ms | 15231 ms | 535 MiB | 200 / 20 ($0.0000) |
| missing-auth | 9392 ms | 12841 ms | 507 MiB | not exposed |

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
