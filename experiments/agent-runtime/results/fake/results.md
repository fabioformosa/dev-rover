# Results: fake

**A scripted agent produced these results. They validate the harness and say nothing about any vendor.**

## Versions

| Item | Value |
| --- | --- |
| Agent | scripted agent 1 |
| Transport | JSON lines over stdio |
| Packages | none |
| Supported versions | Node 24 or later |
| Model and effort | none, none |
| Authentication | a random token made for the run |
| System | win32 10.0.26200 x64, 12 CPUs, Node v24.11.1 |
| Harness | 6e83e45d7b934c8aab740596baf5d92d501df117, fixtures 24282cf1475beb3a |
| Date | 2026-12-31T10:55:34.446Z |

## Capabilities

| Case | Status | Outcome | Why |
| --- | --- | --- | --- |
| bounded-edit | emulated | pass | scripted |
| read-only-review | emulated | pass | scripted |
| two-turn-plan | emulated | pass | scripted |
| malformed-output | emulated | pass | scripted |
| denied-permission | emulated | pass | scripted |
| silence | emulated | pass | scripted |
| cancellation | emulated | pass | scripted |
| resume | emulated | pass | scripted |
| concurrent-worktrees | emulated | pass | scripted |
| mcp-discovery | emulated | pass | scripted |
| missing-auth | emulated | pass | scripted |

## Measurements

Startup runs from the creation of the first session to its first event. Memory is the sampled peak of the agent process without its children.

| Case | Startup | Total | Memory | Tokens in/out |
| --- | --- | --- | --- | --- |
| bounded-edit | 181 ms | 1425 ms | 79 MiB | 100 / 10 |
| read-only-review | 197 ms | 1701 ms | 79 MiB | 100 / 10 |
| two-turn-plan | 237 ms | 2520 ms | 79 MiB | 200 / 20 |
| malformed-output | 195 ms | 573 ms | 79 MiB | 200 / 20 |
| denied-permission | 291 ms | 1757 ms | 79 MiB | 100 / 10 |
| silence | no event | 1094 ms | 79 MiB | not exposed |
| cancellation | 237 ms | 1319 ms | 79 MiB | not exposed |
| resume | 690 ms | 1706 ms | 79 MiB | 200 / 20 |
| concurrent-worktrees | 309 ms | 6503 ms | 79 MiB | 200 / 20 |
| mcp-discovery | 233 ms | 699 ms | 79 MiB | 100 / 10 |
| missing-auth | 315 ms | 2532 ms | 79 MiB | not exposed |

## Limitations

- The answers are scripted, so token counts are constants and the prompts are not tested.

## Replay

`replay` judges the recorded observation again, offline. `run` repeats the case.

```sh
node src/cli.ts replay results/fake/evidence.json --case bounded-edit
node src/cli.ts run --driver fake --case bounded-edit
node src/cli.ts replay results/fake/evidence.json --case read-only-review
node src/cli.ts run --driver fake --case read-only-review
node src/cli.ts replay results/fake/evidence.json --case two-turn-plan
node src/cli.ts run --driver fake --case two-turn-plan
node src/cli.ts replay results/fake/evidence.json --case malformed-output
node src/cli.ts run --driver fake --case malformed-output
node src/cli.ts replay results/fake/evidence.json --case denied-permission
node src/cli.ts run --driver fake --case denied-permission
node src/cli.ts replay results/fake/evidence.json --case silence
node src/cli.ts run --driver fake --case silence
node src/cli.ts replay results/fake/evidence.json --case cancellation
node src/cli.ts run --driver fake --case cancellation
node src/cli.ts replay results/fake/evidence.json --case resume
node src/cli.ts run --driver fake --case resume
node src/cli.ts replay results/fake/evidence.json --case concurrent-worktrees
node src/cli.ts run --driver fake --case concurrent-worktrees
node src/cli.ts replay results/fake/evidence.json --case mcp-discovery
node src/cli.ts run --driver fake --case mcp-discovery
node src/cli.ts replay results/fake/evidence.json --case missing-auth
node src/cli.ts run --driver fake --case missing-auth
```
