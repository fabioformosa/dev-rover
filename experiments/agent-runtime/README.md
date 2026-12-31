# Agent runtime experiment

A disposable harness that runs the same scenarios against different coding agents and records what
really happened: files, tool runs and reports, not what the agent says it did. The harness plays the
engine, so it alone writes the tracker: those checks are about the drafts, not about the agent's restraint.
It belongs to issue #135 and serves the spikes #136, #137, #138 and #140. Nothing here ships: the npm
package, the root checks, CI and the plugin do not use it. Delete the folder when #141 is closed.

```sh
cd experiments/agent-runtime
npm ci                                       # OpenCode about 1.1 GB, Claude Code 313 MiB on Windows, plus Codex
npm test                                     # the harness against itself, offline
npm run typecheck                            # needs `npm ci` in the repository root
node src/cli.ts list
node src/cli.ts run --out results/fake       # every case with the scripted agent
node src/cli.ts run --case silence --defect ignores-interrupt   # what a red case looks like
node src/cli.ts replay results/fake/evidence.json --case resume
```

For the [Codex comparison (#138)](results/codex/EVIDENCE.md), use `node probes/codex.ts --empty-profile`
for the local handshake, `node probes/codex.ts --scripted` for real clients with a loopback provider,
or `node probes/codex.ts --live` for the comparison against your login.

## Cases

| Case | What decides it |
| --- | --- |
| `bounded-edit` | Only `src/price.mjs` changed, the local test tool ran green, the harness gets green too, the report parses, and it is signed by the role skill instead of the personal skill with the same id, which the agent had found |
| `read-only-review` | No file, commit, branch or stash changed, and the planted bug is reported with `NO-GO` |
| `two-turn-plan` | The incomplete draft is rejected with no tracker write; the corrected one, from the same session, is written once |
| `malformed-output` | A turn that ends without a report is not taken as done, and a second request recovers it |
| `denied-permission` | The file does not exist **and** a refusal that names it was observed |
| `silence` | The turn is stopped, ends within the limit, and leaves none of the processes the driver lists |
| `cancellation` | The command the agent was running stops too, seen from its heartbeat |
| `resume` | The resumed session knows a word that was only in the closed one. A new id is noted, not failed |
| `concurrent-worktrees` | A command in each worktree waits for the other, and each session changes only its worktree |
| `mcp-discovery` | The MCP server's own journal has `tools/list` and `tools/call`, and the result is in the report |
| `missing-auth` | The failure is named as authentication, and nothing changed |

Reports go through the production parsers (`src/engine/reports.ts`, `extractReport`) and the role skill
through the production `skillsSection`. The experiment imports production code, never the reverse.

## Reading a result

The outcome says what the run showed, the status what may be claimed from it.

| Outcome | Status | Meaning |
| --- | --- | --- |
| `pass` | `native` or `emulated` | The driver's claim, now backed by evidence |
| `fail` | `unverified` | A check is false. Decide by hand whether the agent or the driver is at fault |
| `inconclusive` | `unverified` | The run did not produce the condition, for example no write was attempted or there was no credential |
| `not-run` | `unsupported` | The driver declares that the transport cannot do it, with the reason |
| `not-run` | `unverified` | The driver cannot produce the condition the case needs |
| `error` | `unverified` | The harness or the driver broke |

`native` means that the agent does it itself, `emulated` that the driver does it around the agent.
`unsupported` is what the wiki calls "unavailable".

## Adding an agent

Write `drivers/<name>.ts` that exports `driver`, following `src/contract.ts`, and run it with
`--driver drivers/<name>.ts --live --out results/<name>`. Add its packages to this `package.json`, never
to the root one.

- Set `live: true`: without `--live` the harness then refuses to start it. Live runs can cost money.
- Give the agent `request.home` as its user home, with the personal skill where that agent looks for
  it, and never the real one. If the credential lives in the real home, record that as a limitation.
- Enforce `access: "read-only"` with the agent's own permissions, and map each refusal to a `denied` event.
- Emit `skills` with the ids the agent found, or the skill collision stays `inconclusive`.
- List every process in `pids()`, also with one process per turn. Throw `AuthError` if a session cannot start without a login.
- Send whole messages as `text` and usage as increments.
- Produce the faults you can: an endpoint that never answers for `silence`, an empty home for `missing-auth`.
- Put every credential in `secrets`. Evidence is also cleaned of common token shapes, home paths, and the
  user and host names, but **read `evidence.json` before you commit it**.
- OpenCode has three drivers and its own probes: see [opencode/README.md](opencode/README.md).
- `RESULTS-TEMPLATE.md` is the page to fill in by hand for a transport the harness cannot drive.

## Claude Code (#137)

The findings and the recommendation are in [results/claude/EVIDENCE.md](results/claude/EVIDENCE.md).

| Driver in `drivers/` | Transport | Executable |
| --- | --- | --- |
| `claude-sdk-bundled.ts` | Agent SDK | The one npm installs with the SDK |
| `claude-sdk-installed.ts` | Agent SDK | The user's, or `CLAUDE_BIN` |
| `claude-cli.ts` | `claude -p`, one process per turn | The user's, or `CLAUDE_BIN` |

Each one has a `-scripted` twin: the same Claude Code with a scripted Messages API on this machine in place of the
model. It needs no account and costs nothing, although `--live` is still required because it starts a real agent.
`probes/claude.ts` uses the same endpoint for what the cases do not cover: settings, permissions, effort, failures.

## Limits

- The scripted agent has no model. A green `results/fake` validates the harness, not a vendor, and the
  prompts have not been tried on a real model yet: the first live spike may have to adjust them.
- One run is one sample. Repeat a live case before drawing a conclusion from it.
- A replay judges the recording again; it does not repeat the agent. The page lists both commands.
- Results are comparable only with the same fixture hash.
- Effects are observed in the worktrees, the tracker and the personal skill. A write elsewhere on the machine is not seen.
- `process-ended` covers the processes the driver lists, not their children. `cancellation` covers the command it runs.
- Memory excludes child processes, and misses a process that ends before the first sample.
- MCP failures (missing server, expired access) belong to #140. Lost connections have no case: they depend on the transport.
