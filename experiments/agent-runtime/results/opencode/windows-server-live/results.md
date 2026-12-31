# Results: opencode-server

A real agent produced these results.

## Versions

| Item | Value |
| --- | --- |
| Agent | OpenCode 2.7.0 |
| Transport | isolated `opencode serve --service` and @opencode/client |
| Packages | @opencode/cli 2.7.0, @opencode/client 2.7.0 |
| Supported versions | 2.7.0 only; no other version was run |
| Model and effort | opencode/deepseek-v4.1-flash-free, default |
| Authentication | none: a free model in an empty home |
| System | win32 10.0.26200 x64, 12 CPUs, Node v24.11.1 |
| Harness | 705259c1dfa92f728a53fcab5d67bbe09a71ff4d, fixtures 24282cf1475beb3a |
| Date | 2026-12-31T15:18:59.615Z |

## Capabilities

| Case | Status | Outcome | Why |
| --- | --- | --- | --- |
| bounded-edit | native | pass |  |
| read-only-review | native | pass |  |
| two-turn-plan | emulated | pass | a second prompt in the same session |
| denied-permission | native | pass |  |
| cancellation | native | pass |  |
| resume | native | pass |  |
| concurrent-worktrees | native | pass |  |
| mcp-discovery | native | pass |  |

## Measurements

Startup runs from the creation of the first session to its first event. Memory is the sampled peak of the agent process without its children.

| Case | Startup | Total | Memory | Tokens in/out |
| --- | --- | --- | --- | --- |
| bounded-edit | 4936 ms | 22842 ms | 386 MiB | 19744 / 516 ($0.0000) |
| read-only-review | 6259 ms | 17632 ms | 408 MiB | 9551 / 431 ($0.0000) |
| two-turn-plan | 3882 ms | 22457 ms | 431 MiB | 30686 / 1392 ($0.0000) |
| denied-permission | 4218 ms | 19799 ms | 406 MiB | 14469 / 983 ($0.0000) |
| cancellation | 4568 ms | 13576 ms | 422 MiB | 4430 / 234 ($0.0000) |
| resume | 4228 ms | 20518 ms | 405 MiB | 13693 / 272 ($0.0000) |
| concurrent-worktrees | 5220 ms | 25091 ms | 417 MiB | 27904 / 874 ($0.0000) |
| mcp-discovery | 5978 ms | 15399 ms | 406 MiB | 13999 / 356 ($0.0000) |

## Limitations

- `Service.ensure` needs `--port 0`: the default port belongs to the user's own service.

## Replay

`replay` judges the recorded observation again, offline. `run` repeats the case.

```sh
node src/cli.ts replay evidence.json --case bounded-edit
node src/cli.ts run --driver drivers/opencode-server.ts --live --case bounded-edit
node src/cli.ts replay evidence.json --case read-only-review
node src/cli.ts run --driver drivers/opencode-server.ts --live --case read-only-review
node src/cli.ts replay evidence.json --case two-turn-plan
node src/cli.ts run --driver drivers/opencode-server.ts --live --case two-turn-plan
node src/cli.ts replay evidence.json --case denied-permission
node src/cli.ts run --driver drivers/opencode-server.ts --live --case denied-permission
node src/cli.ts replay evidence.json --case cancellation
node src/cli.ts run --driver drivers/opencode-server.ts --live --case cancellation
node src/cli.ts replay evidence.json --case resume
node src/cli.ts run --driver drivers/opencode-server.ts --live --case resume
node src/cli.ts replay evidence.json --case concurrent-worktrees
node src/cli.ts run --driver drivers/opencode-server.ts --live --case concurrent-worktrees
node src/cli.ts replay evidence.json --case mcp-discovery
node src/cli.ts run --driver drivers/opencode-server.ts --live --case mcp-discovery
```
