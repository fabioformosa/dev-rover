# dev-rover

OpenCode V2 harness that carries a task from the tracker to a green main branch: development in a
worktree, checks, independent review, rework turns, merge, CI and task closure. Built on
[Addy Osmani's agent skills](https://github.com/addyosmani/agent-skills).

> Status: early development. The configuration resolver, the command parser and the loop engine
> exist and are tested; the OpenCode plugin, the adapters and the worker sessions do not yet.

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
| `src/config/` | Configuration layers, merge, sources, team limits, validation, model mapping |
| `src/command/` | Parsing of `/dev-rover` arguments |
| `src/engine/` | The loop: state machine, ports, worker report validation, integrity guard |
| `test/` | Unit tests and loop scenarios with in-memory fakes (`test/support/fakes.ts`) |
