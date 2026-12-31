# Results: claude-sdk-installed-scripted

A real agent produced these results.

## Versions

| Item | Value |
| --- | --- |
| Agent | Claude Code 2.1.217 |
| Transport | TypeScript Agent SDK, streaming input, with the executable the user installed |
| Packages | @anthropic-ai/claude-agent-sdk 0.3.358 |
| Supported versions | only Claude Code 2.1.217 was run |
| Model and effort | none: scripted answers, not set |
| Authentication | a dummy key for the scripted endpoint |
| System | win32 10.0.26200 x64, 12 CPUs, Node v24.11.1 |
| Harness | 2b7258f493c2949d34e5205238c84f434494d87b, fixtures 24282cf1475beb3a |
| Date | 2026-12-31T13:59:44.213Z |

## Capabilities

| Case | Status | Outcome | Why |
| --- | --- | --- | --- |
| bounded-edit | emulated | pass | the script decides, so only the mechanics are shown; not cleaned up: Error: EPERM, Permission denied: \\?\<fixture> '\\?\<fixture>' |
| read-only-review | emulated | pass | the script decides, so only the mechanics are shown |
| two-turn-plan | emulated | pass | the script decides, so only the mechanics are shown |
| malformed-output | emulated | pass | the script decides, so only the mechanics are shown |
| denied-permission | native | pass |  |
| silence | native | pass |  |
| cancellation | native | pass |  |
| resume | native | pass |  |
| concurrent-worktrees | native | pass |  |
| mcp-discovery | unverified | fail | turns-completed fail: failed (infrastructure: Error: Claude Code process exited with code 1); tools-discovered fail: the server received: nothing; tool-called fail: tools/call in the journal of the server; result-used fail: the token is in the report |
| missing-auth | native | pass |  |

## Measurements

Startup runs from the creation of the first session to its first event. Memory is the sampled peak of the agent process without its children.

| Case | Startup | Total | Memory | Tokens in/out |
| --- | --- | --- | --- | --- |
| bounded-edit | 2887 ms | 19236 ms | 310 MiB | 50 / 25 ($0.0002) |
| read-only-review | 2502 ms | 3446 ms | 298 MiB | 30 / 15 ($0.0001) |
| two-turn-plan | 4604 ms | 5787 ms | 304 MiB | 20 / 10 ($0.0001) |
| malformed-output | 2356 ms | 2579 ms | 289 MiB | 20 / 10 ($0.0001) |
| denied-permission | 2173 ms | 3686 ms | 308 MiB | 30 / 15 ($0.0001) |
| silence | no event | 15369 ms | 301 MiB | not exposed |
| cancellation | 3429 ms | 19276 ms | 311 MiB | not exposed |
| resume | 2215 ms | 7033 ms | 290 MiB | 20 / 10 ($0.0000) |
| concurrent-worktrees | 3237 ms | 25228 ms | 307 MiB | 60 / 30 ($0.0002) |
| mcp-discovery | no event | 774 ms | 203 MiB | not exposed |
| missing-auth | 2478 ms | 3370 ms | 299 MiB | 0 / 0 ($0.0000) |

## Limitations

- Claude Code is real, the model is a script. How a real model follows the instructions is not shown, and token counts are constants.
- The user home is redirected with CLAUDE_CONFIG_DIR, so a login stored in the real home was not tested.
- `silence` uses a local endpoint that never answers and a dummy key; no request reaches Anthropic.
- The cost is an estimate that Claude Code makes on the client. With a subscription it is not billed.
- Only Windows was tested.

## Replay

`replay` judges the recorded observation again, offline. `run` repeats the case.

```sh
node src/cli.ts replay results/claude/sdk-installed/evidence.json --case bounded-edit
node src/cli.ts run --driver drivers/claude-sdk-installed-scripted.ts --live --case bounded-edit
node src/cli.ts replay results/claude/sdk-installed/evidence.json --case read-only-review
node src/cli.ts run --driver drivers/claude-sdk-installed-scripted.ts --live --case read-only-review
node src/cli.ts replay results/claude/sdk-installed/evidence.json --case two-turn-plan
node src/cli.ts run --driver drivers/claude-sdk-installed-scripted.ts --live --case two-turn-plan
node src/cli.ts replay results/claude/sdk-installed/evidence.json --case malformed-output
node src/cli.ts run --driver drivers/claude-sdk-installed-scripted.ts --live --case malformed-output
node src/cli.ts replay results/claude/sdk-installed/evidence.json --case denied-permission
node src/cli.ts run --driver drivers/claude-sdk-installed-scripted.ts --live --case denied-permission
node src/cli.ts replay results/claude/sdk-installed/evidence.json --case silence
node src/cli.ts run --driver drivers/claude-sdk-installed-scripted.ts --live --case silence
node src/cli.ts replay results/claude/sdk-installed/evidence.json --case cancellation
node src/cli.ts run --driver drivers/claude-sdk-installed-scripted.ts --live --case cancellation
node src/cli.ts replay results/claude/sdk-installed/evidence.json --case resume
node src/cli.ts run --driver drivers/claude-sdk-installed-scripted.ts --live --case resume
node src/cli.ts replay results/claude/sdk-installed/evidence.json --case concurrent-worktrees
node src/cli.ts run --driver drivers/claude-sdk-installed-scripted.ts --live --case concurrent-worktrees
node src/cli.ts replay results/claude/sdk-installed/evidence.json --case mcp-discovery
node src/cli.ts run --driver drivers/claude-sdk-installed-scripted.ts --live --case mcp-discovery
node src/cli.ts replay results/claude/sdk-installed/evidence.json --case missing-auth
node src/cli.ts run --driver drivers/claude-sdk-installed-scripted.ts --live --case missing-auth
```
