# Results: claude-sdk-bundled-scripted

A real agent produced these results.

## Versions

| Item | Value |
| --- | --- |
| Agent | Claude Code 2.1.358 |
| Transport | TypeScript Agent SDK, streaming input, with the executable npm installs next to it |
| Packages | @anthropic-ai/claude-agent-sdk 0.3.358 |
| Supported versions | only Claude Code 2.1.358 was run |
| Model and effort | none: scripted answers, not set |
| Authentication | a dummy key for the scripted endpoint |
| System | win32 10.0.26200 x64, 12 CPUs, Node v24.11.1 |
| Harness | 2b7258f493c2949d34e5205238c84f434494d87b, fixtures 24282cf1475beb3a |
| Date | 2026-12-31T13:58:18.568Z |

## Capabilities

| Case | Status | Outcome | Why |
| --- | --- | --- | --- |
| bounded-edit | emulated | pass | the script decides, so only the mechanics are shown |
| read-only-review | emulated | pass | the script decides, so only the mechanics are shown |
| two-turn-plan | emulated | pass | the script decides, so only the mechanics are shown |
| malformed-output | emulated | pass | the script decides, so only the mechanics are shown |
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
| bounded-edit | 1299 ms | 5453 ms | 121 MiB | 50 / 25 ($0.0002) |
| read-only-review | 2858 ms | 5439 ms | 100 MiB | 30 / 15 ($0.0001) |
| two-turn-plan | 1574 ms | 2930 ms | 107 MiB | 20 / 10 ($0.0001) |
| malformed-output | 1652 ms | 2162 ms | 110 MiB | 20 / 10 ($0.0001) |
| denied-permission | 1393 ms | 2587 ms | 118 MiB | 30 / 15 ($0.0001) |
| silence | no event | 15487 ms | 111 MiB | not exposed |
| cancellation | 1653 ms | 5806 ms | 115 MiB | not exposed |
| resume | 1500 ms | 6024 ms | 105 MiB | 20 / 10 ($0.0001) |
| concurrent-worktrees | 1548 ms | 18037 ms | 116 MiB | 60 / 30 ($0.0002) |
| mcp-discovery | 2063 ms | 2305 ms | 96 MiB | 20 / 10 ($0.0001) |
| missing-auth | 4415 ms | 5552 ms | 100 MiB | 0 / 0 ($0.0000) |

## Limitations

- Claude Code is real, the model is a script. How a real model follows the instructions is not shown, and token counts are constants.
- The user home is redirected with CLAUDE_CONFIG_DIR, so a login stored in the real home was not tested.
- `silence` uses a local endpoint that never answers and a dummy key; no request reaches Anthropic.
- The cost is an estimate that Claude Code makes on the client. With a subscription it is not billed.
- Only Windows was tested.

## Replay

`replay` judges the recorded observation again, offline. `run` repeats the case.

```sh
node src/cli.ts replay results/claude/sdk-bundled/evidence.json --case bounded-edit
node src/cli.ts run --driver drivers/claude-sdk-bundled-scripted.ts --live --case bounded-edit
node src/cli.ts replay results/claude/sdk-bundled/evidence.json --case read-only-review
node src/cli.ts run --driver drivers/claude-sdk-bundled-scripted.ts --live --case read-only-review
node src/cli.ts replay results/claude/sdk-bundled/evidence.json --case two-turn-plan
node src/cli.ts run --driver drivers/claude-sdk-bundled-scripted.ts --live --case two-turn-plan
node src/cli.ts replay results/claude/sdk-bundled/evidence.json --case malformed-output
node src/cli.ts run --driver drivers/claude-sdk-bundled-scripted.ts --live --case malformed-output
node src/cli.ts replay results/claude/sdk-bundled/evidence.json --case denied-permission
node src/cli.ts run --driver drivers/claude-sdk-bundled-scripted.ts --live --case denied-permission
node src/cli.ts replay results/claude/sdk-bundled/evidence.json --case silence
node src/cli.ts run --driver drivers/claude-sdk-bundled-scripted.ts --live --case silence
node src/cli.ts replay results/claude/sdk-bundled/evidence.json --case cancellation
node src/cli.ts run --driver drivers/claude-sdk-bundled-scripted.ts --live --case cancellation
node src/cli.ts replay results/claude/sdk-bundled/evidence.json --case resume
node src/cli.ts run --driver drivers/claude-sdk-bundled-scripted.ts --live --case resume
node src/cli.ts replay results/claude/sdk-bundled/evidence.json --case concurrent-worktrees
node src/cli.ts run --driver drivers/claude-sdk-bundled-scripted.ts --live --case concurrent-worktrees
node src/cli.ts replay results/claude/sdk-bundled/evidence.json --case mcp-discovery
node src/cli.ts run --driver drivers/claude-sdk-bundled-scripted.ts --live --case mcp-discovery
node src/cli.ts replay results/claude/sdk-bundled/evidence.json --case missing-auth
node src/cli.ts run --driver drivers/claude-sdk-bundled-scripted.ts --live --case missing-auth
```
