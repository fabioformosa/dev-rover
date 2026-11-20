# dev-rover - An Agentic Development Workflow for OpenCode

OpenCode V2 harness that carries work from an idea to a green main branch, in three separate phases,
each in a session of its own:

- **explore**: shapes an idea, or a work item too large for one run, into nothing, one work item, or
  a container holding draft work items in order;
- **plan**: refines one work item through an interview with the human and a configurable template,
  leaving it in the state run starts from. Mandatory before a run;
- **run**: development in a worktree, checks, independent review, rework turns, merge, CI and task
  closure. Its checkpoint lives on the tracker, so it resumes from any machine. A work item that
  spans several repositories is developed in **legs**, one after the other, each reviewed and
  merged on its own; a leg other legs build against can be published in between through the
  project's own release logic.

Built on [Addy Osmani's agent skills](https://github.com/addyosmani/agent-skills).

> Status: early development. The OpenCode plugin works end to end with work items as markdown files
> (`local-md`), real git (worktrees, merge, push to the remote main), checks run from the shell,
> release logic as shell commands or as a skill of the team, a model router when the drive mode is
> not manual, adapters as configuration (generic `mcp`, `command` and `script` adapters and presets,
> for trackers, CIs and releases, with Jira and Jenkins presets), and parallel runs of a
> container's work items, of independent legs and of the repositories of a leg. Still design: pull
> requests and the interactive `init`.

- [Getting started](docs/getting-started.md) — how a developer sets it up
- [Design](docs/design.md) — architecture, configuration, loop, testing strategy

## Try it

In a git repository with a remote `origin`, add the plugin to the project's `opencode.jsonc` (a
local path until it is published):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["C:/repos/github/dev-rover"]
}
```

then in OpenCode: `/dev-rover init`, `/dev-rover doctor`, and a work item in `tasks/` through
`/dev-rover explore new <idea>`, `/dev-rover plan <ID>` and `/dev-rover run <ID>`, each in a new
session.

## Development

Requires Node.js 24 or later. TypeScript runs directly through Node's type stripping, so there is
no build step; use only erasable syntax (no enums, namespaces or constructor parameter properties).

```sh
npm install        # uses the public npm registry, see .npmrc
npm test           # node:test, all suites (git and OpenCode suites take about a minute)
npm run test:fast  # without the adapter and plugin suites
npm run typecheck
npm run check      # typecheck and all tests
```

| Path | Contents |
|---|---|
| `schema/` | JSON Schemas of the configuration files (also used by editors) |
| `templates/` | Built-in templates: `work-item`, `bug` (plan), `initiative`, `draft` (explore) |
| `skills/dev-rover/` | Playbooks run by an LLM: `phases/` (explore, plan, in the main session), `roles/` (the worker sessions of a run) |
| `src/index.ts` | The OpenCode plugin: the `/dev-rover` command, the `dev_rover_plan` and `dev_rover_explore` tools, the gates |
| `src/plugin/` | Wiring to OpenCode: commands, the detached run, worker sessions, gates as permissions, notifications, storage, init, doctor |
| `src/adapters/` | git (CLI), checks (shell), `local-md` tracker, release as shell commands |
| `src/config/` | Configuration layers, merge, sources, team limits, validation, model mapping |
| `src/command/` | Parsing of `/dev-rover` arguments |
| `src/template/` | Work item templates: parsing, conformance, rendering, acceptance criteria, route (legs) |
| `src/engine/` | Explore, plan, the run loop (state machine, legs, route board), tracker checkpoints, sessions, ports, report validation, integrity guard. No OpenCode import |
| `test/` | Unit tests and scenarios with in-memory fakes (`test/support/fakes.ts`); adapters on real git repositories; the plugin hosted in OpenCode with a fake model (`test/plugin/`) |
