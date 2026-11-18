# dev-rover

OpenCode V2 harness that carries work from an idea to a green main branch, in three separate phases,
each in a session of its own:

- **explore**: shapes an idea, or a work item too large for one run, into nothing, one work item, or
  a container holding draft work items in order;
- **plan**: refines one work item through an interview with the human and a configurable template,
  leaving it in the state run starts from. Mandatory before a run;
- **run**: development in a worktree, checks, independent review, rework turns, merge, CI and task
  closure. Its checkpoint lives on the tracker, so it resumes from any machine.

Built on [Addy Osmani's agent skills](https://github.com/addyosmani/agent-skills).

> Status: early development. The configuration resolver, the command parser, the work item
> templates, explore, plan and the run engine exist and are tested; the OpenCode plugin, the
> adapters and the worker sessions do not yet.

- [Getting started](docs/getting-started.md) — how a developer will set it up (target behaviour)
- [Design](docs/design.md) — architecture, configuration, loop, testing strategy

## Development

Requires Node.js 24 or later. TypeScript runs directly through Node's type stripping, so there is
no build step; use only erasable syntax (no enums, namespaces or constructor parameter properties).

```sh
npm install      # uses the public npm registry, see .npmrc
npm test         # node:test, all suites
npm run typecheck
npm run check    # both
```

| Path | Contents |
|---|---|
| `schema/` | JSON Schemas of the configuration files (also used by editors) |
| `templates/` | Built-in templates: `work-item`, `bug` (plan), `initiative`, `draft` (explore) |
| `skills/dev-rover/` | Playbooks of the phases run by an LLM (`phases/explore.md`, `phases/plan.md`) |
| `src/config/` | Configuration layers, merge, sources, team limits, validation, model mapping |
| `src/command/` | Parsing of `/dev-rover` arguments |
| `src/template/` | Work item templates: parsing, conformance, rendering, acceptance criteria |
| `src/engine/` | Explore, plan, the run loop (state machine), tracker checkpoints, sessions, ports, report validation, integrity guard |
| `test/` | Unit tests, explore, plan, run and resume scenarios with in-memory fakes (`test/support/fakes.ts`) |
