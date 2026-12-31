# Results: claude-cli-scripted

A real agent produced these results.

## Versions

| Item | Value |
| --- | --- |
| Agent | Claude Code 2.1.217 |
| Transport | claude -p with stream-json output, one process per turn, with the executable the user installed |
| Packages | none |
| Supported versions | only Claude Code 2.1.217 was run |
| Model and effort | none: scripted answers, not set |
| Authentication | a dummy key for the scripted endpoint |
| System | win32 10.0.26200 x64, 12 CPUs, Node v24.11.1 |
| Harness | 2b7258f493c2949d34e5205238c84f434494d87b, fixtures 24282cf1475beb3a |
| Date | 2026-12-31T14:01:41.755Z |

## Capabilities

| Case | Status | Outcome | Why |
| --- | --- | --- | --- |
| bounded-edit | emulated | pass | the script decides, so only the mechanics are shown |
| read-only-review | emulated | pass | the script decides, so only the mechanics are shown |
| two-turn-plan | emulated | pass | the script decides, so only the mechanics are shown |
| malformed-output | emulated | pass | the script decides, so only the mechanics are shown |
| denied-permission | native | pass |  |
| silence | emulated | pass | the driver ends the process tree |
| cancellation | emulated | pass | the driver ends the process tree |
| resume | native | pass |  |
| concurrent-worktrees | native | pass |  |
| mcp-discovery | native | pass |  |
| missing-auth | native | pass |  |

## Measurements

Startup runs from the creation of the first session to its first event. Memory is the sampled peak of the agent process without its children.

| Case | Startup | Total | Memory | Tokens in/out |
| --- | --- | --- | --- | --- |
| bounded-edit | 2588 ms | 17391 ms | 316 MiB | 50 / 25 ($0.0002) |
| read-only-review | 2689 ms | 4677 ms | 280 MiB | 30 / 15 ($0.0001) |
| two-turn-plan | 6386 ms | 12915 ms | 304 MiB | 20 / 10 ($0.0000) |
| malformed-output | 3837 ms | 9996 ms | 290 MiB | 20 / 10 ($0.0000) |
| denied-permission | 2248 ms | 3327 ms | 274 MiB | 30 / 15 ($0.0001) |
| silence | no event | 16104 ms | 305 MiB | not exposed |
| cancellation | 5118 ms | 21313 ms | 311 MiB | not exposed |
| resume | 2741 ms | 9058 ms | 290 MiB | 20 / 10 ($0.0000) |
| concurrent-worktrees | 3678 ms | 23535 ms | 313 MiB | 60 / 30 ($0.0002) |
| mcp-discovery | 2573 ms | 2790 ms | 275 MiB | 20 / 10 ($0.0001) |
| missing-auth | 2635 ms | 3778 ms | 282 MiB | 0 / 0 ($0.0000) |

## Limitations

- Claude Code is real, the model is a script. How a real model follows the instructions is not shown, and token counts are constants.
- The user home is redirected with CLAUDE_CONFIG_DIR, so a login stored in the real home was not tested.
- `silence` uses a local endpoint that never answers and a dummy key; no request reaches Anthropic.
- The cost is an estimate that Claude Code makes on the client. With a subscription it is not billed.
- Only Windows was tested.

## Replay

`replay` judges the recorded observation again, offline. `run` repeats the case.

```sh
node src/cli.ts replay results/claude/cli/evidence.json --case bounded-edit
node src/cli.ts run --driver drivers/claude-cli-scripted.ts --live --case bounded-edit
node src/cli.ts replay results/claude/cli/evidence.json --case read-only-review
node src/cli.ts run --driver drivers/claude-cli-scripted.ts --live --case read-only-review
node src/cli.ts replay results/claude/cli/evidence.json --case two-turn-plan
node src/cli.ts run --driver drivers/claude-cli-scripted.ts --live --case two-turn-plan
node src/cli.ts replay results/claude/cli/evidence.json --case malformed-output
node src/cli.ts run --driver drivers/claude-cli-scripted.ts --live --case malformed-output
node src/cli.ts replay results/claude/cli/evidence.json --case denied-permission
node src/cli.ts run --driver drivers/claude-cli-scripted.ts --live --case denied-permission
node src/cli.ts replay results/claude/cli/evidence.json --case silence
node src/cli.ts run --driver drivers/claude-cli-scripted.ts --live --case silence
node src/cli.ts replay results/claude/cli/evidence.json --case cancellation
node src/cli.ts run --driver drivers/claude-cli-scripted.ts --live --case cancellation
node src/cli.ts replay results/claude/cli/evidence.json --case resume
node src/cli.ts run --driver drivers/claude-cli-scripted.ts --live --case resume
node src/cli.ts replay results/claude/cli/evidence.json --case concurrent-worktrees
node src/cli.ts run --driver drivers/claude-cli-scripted.ts --live --case concurrent-worktrees
node src/cli.ts replay results/claude/cli/evidence.json --case mcp-discovery
node src/cli.ts run --driver drivers/claude-cli-scripted.ts --live --case mcp-discovery
node src/cli.ts replay results/claude/cli/evidence.json --case missing-auth
node src/cli.ts run --driver drivers/claude-cli-scripted.ts --live --case missing-auth
```
