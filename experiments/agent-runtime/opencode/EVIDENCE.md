# #136 evidence: OpenCode transports, 2026-12-31

**Result: go for `@opencode/client` attached to the OpenCode service of the user, with dev-rover's plugin
still loaded in it. No-go for the embedded SDK as the default, and for any second host on the database of
a running one.** The go rests on a service in an isolated home; attaching to the real service of a user is the
first thing to try in the implementation.

How to repeat it is in [README.md](README.md). Everything here was measured on OpenCode **2.7.0** only.

## Recommendation

| Role | Transport | Why |
| --- | --- | --- |
| Default of a standalone runtime | `@opencode/client`, attached to the user's service | Credentials, configuration, skills and session navigation are the user's own; turns outlive the runtime |
| Fallback without a user service, such as CI | A server of our own, with its own state directory **and** database | Same client code. Credentials must come from configuration (tested) or environment (not tested) |
| Shipped today, and rollback | The current plugin with native children | Nothing in it changed |
| Not as default | `@opencode/sdk` in our process | Slow start, about 300 MB of packages, turns end with the process, and the same database dilemma |

The plugin does not go away with the default transport. Three things only work inside the host:

| Needed in the host | Today | With the client |
| --- | --- | --- |
| Denial of requests nobody can answer, and the reviewer's read-only shell | Plugin, by the role in the session metadata | **Works as it is**: the plugin recognises a worker whoever created it |
| Check replay, worktree preparation before a shell call | Plugin, by a registry in memory | Needs an RPC of the plugin to fill the registry; the spike used a companion plugin |
| Drawing in the session, commands, `dev_rover_*` tools | Plugin | Unchanged, not part of this spike |

### Rules for the implementation

1. Never pass `version` to `Service.ensure`. On a mismatch it **stops the running service**, with the user's
   sessions. Read the version from `server.info` and refuse an unsupported one instead.
2. Never open the database of a running host from a second one (see [Two hosts](#two-hosts-on-one-home)).
3. Before a planned stop of a host, interrupt each turn **and wait for it**, children first. Otherwise a
   turn can start again by itself at the next start.
4. After any restart, look for turns that resumed before starting new ones. The runtime owns its sessions by
   id and must cancel or adopt them: with the client, turns also go on when only the runtime ends.
5. Pass model and variant to every child. Neither is inherited.
6. Create the child, then move it. `session.create` ignores `location` when there is a `parentID`.
7. Catalogs and plugins load after the first use of a directory. Wait for the model, skill or RPC you need.
8. Deny `dev_rover_*` in worker sessions: the user's plugin gives them those tools.

### Rollback

The embedded plugin stays the default until the new transport has parity. `SessionWorker` itself is unchanged and
takes either API as its context. The switch must also select how the guards of a session are registered (in
memory or by RPC) and who reconciles its turns after a restart. With one setting for the three, read when a run
starts, going back is: stop the run (rule 3), change the setting, resume the task. Every worker turn is a fresh
session, so none has to move; an auto-plan in progress stores session ids and has to be finished or restarted.
This path was reasoned from the code, not exercised.

## Shared scenarios

The scripted model answers through real OpenCode sessions, tools and permissions, so the results are about
the transport, not about a model. `two-turn-plan` and `malformed-output` are *emulated*: OpenCode has no
notion of a report, and the driver asks again in the same session.

| Run | Server and client | Plugin children | Embedded SDK |
| --- | --- | --- | --- |
| Windows `10.0.26200`, Node 24.11.1 | 11 of 11 | **10 of 11** | 11 of 11 |
| Linux container (WSL2 kernel 6.18), Node 24.24.0 | 11 of 11 | 11 of 11 | 11 of 11 |
| Windows, a real model (`opencode/deepseek-v4.1-flash-free`) | 8 of 8 | not run | not run |

All from commit `705259c`, fixtures `24282cf1475beb3a`; recordings in
[`results/opencode/`](../results/opencode/). The live run leaves out the two injected faults and
`malformed-output`.

**The failure is real and not explained.** In `concurrent-worktrees` two shell commands are sent at the same
moment and wait up to 60 s for each other. One returned after about 62 s without having met the other. The
second call returned after 120.5 s, consistent with the 120 s after which OpenCode moves a command to the
background. The recording does not show whether or when that command started. Both turns ended as completed.

Seen while working on the spike, and not recorded here: 2 failures in 16 runs of this case on the plugin
transport on Windows, none in 11 on the server, none on the SDK or on Linux, and none in a loop of 37 pairs of
simultaneous first commands with and without the plugin. That is too little to blame the plugin transport. On a
server both transports run their commands through the same OpenCode process daemon, `opencode-pty`. Parallel
workers may see a shell call that never does its work in time.

Times and memory, first session to first event, on a machine that was also doing other work:

| | Server and client | Plugin children | Embedded SDK |
| --- | --- | --- | --- |
| `bounded-edit`, Windows | 2.3 s, 482 MiB | 2.8 s, 451 MiB | 13.4 s, 517 MiB |
| `bounded-edit`, Linux | 2.1 s, 321 MiB | 2.7 s, 496 MiB | 6.1 s, 468 MiB |

## Focused probes

Both hosts, Windows and Linux, one clean run each. The stop and crash probes ran
twice more on Windows with the same outcome, not recorded.
Recordings with commit, date and system of each result:
[`windows.json`](../results/opencode/probes/windows.json), [`linux.json`](../results/opencode/probes/linux.json).
Unless noted, both systems agree.

| Question | Server and client | Embedded SDK |
| --- | --- | --- |
| Start of the host, first and second time | Windows 0.4 and 3.6 s, Linux 0.4 and 0.5 s | Windows 9.1 and 7.4 s, Linux 5.7 and 5.7 s |
| Catalog complete after the start | 1.0 to 2.7 s; the first read is incomplete | 2.1 to 2.5 s; same |
| Model and variant of a child created without them | The default, not the parent's | Same |
| The same for a child created by a plugin | The default, not the parent's | Same |
| Global and project configuration, `AGENTS.md`, personal and project skills | Found; the project's model wins | Same |
| MCP | Found and called, through the `execute` tool | Same |
| Production `SessionWorker`, unmodified, on this API | Works: worktree, inherited model, brief, two nudges, abort | Same |
| A rule that asks, with nobody there | Blocks; the client can refuse by event, a plugin at once | Same |
| Replay, worktree preparation, refusal after a failed preparation | Work, only through a plugin in the host | Same |
| End of a child | Starts a model turn in its parent | Same |
| dev-rover plugin of the user in a worker | Loads. `plugins: ["-dev-rover"]` in the configuration of a host we start keeps it out; when attached, only rule 8 does | Same |
| The client ends during a turn | The turn goes on, another client connects and reads the result | The host is the client |
| Command that was running when the host is **killed** | Ends | **Survives**, while the turn starts again |
| Sessions after stop or kill, and a new start | All kept, and usable | All kept, only with a database file: the default is in memory |
| Turns that were running | Start again by themselves, and call the model | Same |
| Interrupted, host stopped at once | The children stay stopped; the parent, woken by them, runs again | Same on Windows, nothing on Linux |
| Interrupted **and awaited**, host stopped | Nothing runs again | Same |
| Permission request that was pending | Gone; its turn starts again | Same |
| Replay of past events with `session.log` | Nothing: no option of the CLI for it was found | Works with `events: { persist: true }` |
| Processes 2 s after the stop, with MCP and a shell used | None | None |

**What can reconnect.** Any session, by its id, after the client ends, and after the host ends if its
database is a file. Not a live event stream: `event.subscribe` has no replay, so after a gap a client has to
read `session.get`, `session.context` and `permission.list` again.

### Attaching to a running service

The `attach` probe starts a service with the built dev-rover plugin of this repository, opens a session "of
the user" that waits for a permission, and then connects as the runtime would.

| Checked | Seen |
| --- | --- |
| `Service.ensure` without a version | Reuses the running process |
| Production worker | Done, in its worktree, with the model of its parent |
| Worker that asks for a permission | Refused by the shipped plugin |
| Reviewer: `node --version` / `git status --short` | Refused / allowed, by the shipped plugin |
| The user's own pending request | Still pending |
| The same check twice | Ran once, second call replayed; one worktree preparation. By the companion, next to the shipped plugin |

The service was an isolated one: the real service of a user, with its load, version and other plugins, was
not used.

### Two hosts on one home

A second host started next to a first one that is running a command in a turn, on the same home:

| Second host | Turn of the first host | Credentials |
| --- | --- | --- |
| Same database | **Taken over**: the second host calls the model for it while the first is still running it | Available |
| Own database | Left alone | None (`provider.auth`): OpenCode keeps them in the database |

The same happened with a server and with the SDK as the second host. This is why an "isolated server with the
user's login" is not an option, and why the default attaches instead. No tool was seen running twice, but two
hosts driving one session is enough to refuse it.

Also: the `file` option of `Service.ensure` says where to *look*. The service always registers in its state
directory, so an own server needs its own `XDG_STATE_HOME`, and `--port 0`.

## A finding for the shipped plugin

OpenCode evaluates a plugin loaded from a **local path** again for every directory: the entry and all the
modules it imports. A module-level singleton is then not shared between the instances of two directories, in
the same process. For the same package inside `node_modules` it is shared (probe `module-state`, both hosts).

`sharedReplay` (`src/plugin/check-replay.ts`) and `sharedWorktreeHooks` (`src/adapters/worktree-hook.ts`) are
such singletons. When dev-rover is configured by path, as during its development, a worker's shell call
should reach an instance that knows nothing of the run: no replay, no new preparation when the watched files
change, and no error. The engine still prepares the worktree itself. The npm installation should not be affected. This was measured on a small plugin and derived from the code for dev-rover
itself. Keeping the two objects on `globalThis`, as the companion does, avoids it.

## Limits and open points

- Times come from a busy machine. The SDK was slower in every recorded pair, from 2 to 20 times.
- On Windows a fixture sometimes could not be deleted right after the stop (`EPERM`), once in the final probes. No
  process of the host was left. What held it was not found.
- Only 2.7.0 was run. The shipped plugin supports 2.6.4 and later, and the root still pins 2.6.4: a minimum
  version for the client transport is not established.
- macOS was not run. Linux was a container.
- `Service.stop` sends SIGTERM. On Windows that ends the process at once, so there "stop" is a kill, and only
  Linux shows an orderly stop. The outcomes were the same.
- The parent and child links were checked through the API, not by using a TUI or the desktop app.
- The live sample is one run of eight cases with one free model, on the server.
- The worker probe covers the `dev` role. Stalls, the turn ceiling and a full run of the engine on the client
  were not tried.
- The harness prints "a scripted agent produced these results" on the pages of these drivers. Here the model
  is scripted and the agent is the real OpenCode.
- The experiment installs about 1.1 GB, most of it three copies of the CLI. A runtime that attaches needs
  only `@opencode/client` and its two dependencies, about 9 MB.

## Impact on the implementation

- A transport port with two implementations of the same context, `Plugin.Context` and the client: `SessionWorker`
  already runs on both.
- An RPC in the dev-rover plugin to register and release the guards of a session.
- Reconciliation of resumed turns at start (rule 4), together with the daemon of #139.
- The two singletons above, independently of this decision.
