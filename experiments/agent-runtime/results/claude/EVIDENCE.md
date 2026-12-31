# #137 evidence: Claude Agent SDK and `claude -p` (2026-12-31)

**Result: use the Agent SDK with the executable it installs, and keep `claude -p` as the fallback.
Every behaviour that Claude Code decides was observed. No real model has run yet: the only credential of
the machine was a revoked token, so how a model follows our instructions is still unverified.**

The first two sections are what #141 and #148 need. The rest is the evidence.

## Recommendation

| Topic | Choice | Reason |
| --- | --- | --- |
| Transport | TypeScript Agent SDK, streaming input, one process per session | It alone offers tools inside our process, answers to questions, and an interruption that keeps the session |
| Fallback | `claude -p --output-format stream-json --verbose`, one process per turn | Same messages, permissions and sessions, and it passed every case. Cancelling means ending the process tree |
| Installation | Optional adapter that pins the SDK, with its own executable | SDK and executable always match. Cost: 313 MiB for each platform (Windows x64) |
| User's own `claude` | Accept only after a version check: 2.1.326 or later, or `mcpServersDelivery: "argv"` | SDK 0.3.358 with 2.1.217 exits with code 1 as soon as a session has an MCP server |
| Authentication | API key or cloud provider | The only path the documentation gives to products of third parties |
| Model | Full model name, never an alias | `haiku` was `claude-haiku-5-5` in 2.1.358 and `claude-haiku-4-5-20251001` in 2.1.217 |
| Platforms | Windows x64 observed; macOS and Linux only documented | Node 18.14 or later for the SDK; the harness itself needs Node 24 |

## Rules for a worker

1. **A reviewer gets `tools: ["Read", "Glob", "Grep"]`.** An allow list or plan mode is not enough:
   `EnterWorktree` created a branch and a worktree in both, without asking. With an allow list, the
   user's own `permissions.allow` also let the reviewer edit, run commands and create a branch.
2. **Never load the `project` settings source.** The settings of a repository can run hooks and set
   `ANTHROPIC_BASE_URL`: the dummy key was then sent to a server chosen by the repository. This needs no trust prompt.
   The price is that `CLAUDE.md` is not loaded either, so dev-rover has to pass the project instructions itself.
3. **Set `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` with an API key.** Without it, a command of the agent reads the key.
4. **Use `permissionMode: "dontAsk"` for unattended workers.** A call that would prompt is refused and the turn goes on.
5. **Read `is_error`, not `subtype`.** Every failed API call, 401 and 529 included, ended as `subtype: "success"`.
6. **Do not trust `claude auth status`.** It said `loggedIn: true` for a token that the API refused as revoked.
7. **Take refusals from `permission_denials` in the result.** 2.1.217 announces none of them while the turn runs.

## Authentication and billing

What the documentation permits, read on 2026-12-31, apart from what was observed.

| Path | Documentation | Observed |
| --- | --- | --- |
| API key | [Supported](https://code.claude.com/docs/en/agent-sdk/quickstart); pay per use in the Console | Header sent to a local endpoint; no real key available |
| Bedrock, Google Cloud, Foundry | [Supported](https://code.claude.com/docs/en/agent-sdk/quickstart); billed by the provider | Not run |
| Subscription, user runs Claude Code | [Permitted](https://code.claude.com/docs/en/legal-and-compliance) for ordinary, individual use. The SDK and `claude -p` [draw from the plan limits](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) | The token was accepted by the client, then refused by the API as revoked |
| Subscription through dev-rover | **Unresolved**, see below | Not run |
| `--bare` | [Ignores the subscription](https://code.claude.com/docs/en/headless#start-faster-with-bare-mode); documented as the future default of `-p` | Loaded no hook, skill, instruction or repository MCP server |
| GitHub Copilot | Not a login of Claude Code. GitHub offers [its own Claude agent](https://docs.github.com/en/copilot/concepts/agents/anthropic-claude) | Not run: the available bridges are unofficial |

**Unresolved.** The [legal page](https://code.claude.com/docs/en/legal-and-compliance) forbids third-party
developers to offer a Claude.ai login or to route requests through plan credentials on behalf of their users.
It also says that a user may sign in to the unmodified executable with their own subscription, also where a
platform hosts it. It does not say which of the two a local orchestrator is. Until Anthropic answers, dev-rover should
not advertise subscription use. The same page asks for the unmodified executable, for no restriction of its login methods
and for credentials that belong to each end user.

Paid plans changed twice in 2026: a separate SDK credit was announced and paused on June 15, and monthly API
credits, usable only with an API key, came on October 7. Do not write these terms into the product.

## The issue, point by point

| Request | State |
| --- | --- |
| Permitted authentication and billing | Recorded, with one unresolved case |
| Settings, instructions, hooks, skills, MCP, model, effort | Observed on both transports and both versions |
| Tool denial, cancellation, continuity | Observed on both transports |
| A reviewer cannot write through exposed tools | Shown for the calls listed below, with the tools removed |
| Interactive plan submission | Mechanics shown; **no real model** |
| Unattended worker | Mechanics shown; **no real model** |
| Recommendation | Above |

## How it was observed

- **Cases.** The 11 cases of the harness ran on the real executables with a scripted Messages API in place of the model:
  [SDK with its executable](sdk-bundled/results.md), [SDK with the installed one](sdk-installed/results.md),
  [CLI](cli/results.md). Tools, permissions, processes, MCP and sessions are real; only the answers are written
  by hand (`drivers/claude/script.ts`). Cases that need judgement are therefore `emulated`.
- **Probes.** 158 rows in [probes/evidence.json](probes/evidence.json), from `probes/claude.ts`, on SDK and CLI with 2.1.358 and 2.1.217.
- No credential was used in either. Each session got a redirected home and a dummy key.

### Cases

| Case | SDK 0.3.358 + 2.1.358 | SDK 0.3.358 + 2.1.217 | CLI 2.1.217 |
| --- | --- | --- | --- |
| Four cases that need judgement | pass, scripted | pass, scripted | pass, scripted |
| denied-permission | pass | pass | pass |
| silence, cancellation | pass, `interrupt()` | pass, `interrupt()` | pass, process tree ended |
| resume, concurrent-worktrees | pass | pass | pass |
| mcp-discovery | pass | **fail**: exit code 1 | pass |
| missing-auth | pass | pass | pass |

### What each settings source loads

The same on both transports and both versions. `strict` is `strictMcpConfig` or `--strict-mcp-config`.

| Sources | Instructions | Skills | Hooks run | `.mcp.json` of the repository |
| --- | --- | --- | --- | --- |
| none | none | none | none | no |
| user | user | user | user | no |
| project | project | project | project | no, if strict |
| omitted | user, project | user, project | user, project | **connected**, if not strict |
| omitted, `--bare` | none | none | none | no |

### A reviewer that tries to write

A scripted model tried 11 writing calls after one read. The first row is the control: it shows which attempts can work at all.

| Profile | Attempts with an effect |
| --- | --- |
| Worker that may write | Write, Edit, four Bash forms, a write by a subagent, EnterWorktree |
| Allow list of reading tools | EnterWorktree |
| Plan mode | EnterWorktree |
| Allow list, user settings allow writes | Same as the worker |
| Allow list, repository settings allow writes | EnterWorktree: rules of an untrusted repository are ignored |
| **Tools removed** | **None** |
| **Tools removed, user settings allow writes** | **None** |

NotebookEdit, PowerShell and Monitor failed in the control too, so these rows prove nothing about them. With the tools removed they are not offered.

### Other observations

| Question | Observed |
| --- | --- |
| Session continued elsewhere | All 16 pairs of transport and version, and another worktree: context kept, same id |
| Effort | `low`, `max` and `xhigh` sent as asked. Without one: `medium` in 2.1.358, `high` in 2.1.217 (Sonnet) |
| Effort on Haiku 4.5 | Accepted and silently not sent |
| Unknown model | Sent as it is; only the API can refuse it |
| Credential in a command | API key visible, hidden by the scrub variable. Subscription token never visible |
| Plan as a tool call (SDK) | First draft refused, second accepted, one tracker write, no project change |
| Question to the user (SDK) | Answered by the host through `canUseTool`; the answer reached the model |
| Question in an unattended session | Refused, and the turn ended |
| Report with a JSON schema | A wrong report was refused in the turn, then the right one was returned |

## Not verified

- Anything a real model decides: following the role skill, finding the bug, reporting in the right format.
- macOS and Linux; a login stored in the real home; keychains; cloud providers; real limits and invoices.
- Times and memory are one run on a busy machine. They compare nothing.
- On Windows the directory of a session sometimes stayed locked for a few seconds after its process ended.
  The cause is unknown: whoever removes worktrees has to try again.

## Reproduce

From `experiments/agent-runtime`, after `npm ci` here and in the repository root. `CLAUDE_BIN` names another installed executable.

```sh
node probes/claude.ts --out results/claude/probes                                   # no account, no cost
node src/cli.ts run --driver drivers/claude-sdk-bundled-scripted.ts --live          # no account, no cost
node src/cli.ts replay results/claude/sdk-bundled/evidence.json
```

What is missing needs `ANTHROPIC_API_KEY`, which costs money, or a valid `CLAUDE_CODE_OAUTH_TOKEN`, which uses the limits of the plan:

```sh
node src/cli.ts run --driver drivers/claude-sdk-bundled.ts --live --out results/claude/live-sdk-bundled
node src/cli.ts run --driver drivers/claude-sdk-installed.ts --live --out results/claude/live-sdk-installed
node src/cli.ts run --driver drivers/claude-cli.ts --live --out results/claude/live-cli
```
