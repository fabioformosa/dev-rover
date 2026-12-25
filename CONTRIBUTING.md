# Contributing to dev-rover

Use [GitHub Issues](https://github.com/fabioformosa/dev-rover/issues) for bug reports and proposals. For bugs, include the command you ran, what you expected, and what happened. Remove credentials and private project details from logs.

## Local development

Use Node.js 24+. The sources run directly through Node’s type stripping, and the tests import them as they are; OpenCode instead loads the built artifact in `dist/`. That is deliberate: OpenCode watches every file of the plugin’s module graph and reloads the plugin when one changes, which aborts a run in progress — a plugin loaded from `src/` would kill the very run that edits it.

`npm run build` writes `dist/`: the compiled sources, plus the templates, skills, presets and schema the plugin reads from disk. It is never automatic. Run it by hand while no run is active, because the files it rewrites are the ones OpenCode watches, and the reload that follows aborts the runs of that OpenCode instance. The running plugin keeps the previous build until the next `/reload`.

Stick to erasable TypeScript syntax.

```sh
npm install
npm run reinstall     # rm -rf node_modules + npm ci, cross-platform: the cure for a half-installed tree
npm run build         # dist/, the plugin and TUI bundle OpenCode loads
npm run test:unit     # quick feedback: levels 1-3, seconds
npm run test:changed  # while editing an adapter or the plugin: only the tests that cover the diff
npm run check         # typecheck and full test suite
npm run check:parallel # every repository check with bounded parallelism and per-check timing
```

The Desktop contribution is the zero-build Psychoscript plugin folder `gui/`: `gui/plugin.toml`
(contract 1.22, `server-rpc` capability, version kept in sync with `package.json`) and the CommonJS
window entry `gui/init.js` with its local modules. The package maps it as `./gui-experimental` to
`./gui/plugin.toml`; OpenCode Desktop 2.6.4 loads it from the installed package with no GUI build
step. `npm run release:version` updates the manifest version together with the package files.

The workflow engine is independent of OpenCode. Engine tests use in-memory fakes, adapter tests exercise real Git repositories, and plugin tests run in OpenCode with a fake model. Add or update tests alongside behavior changes.

`npm test` goes through `scripts/test-suite.ts`, which removes temp folders left by an interrupted run and refuses to start while a dev-rover worktree has uncommitted changes: a suite running over a tree a run is editing reports reds that are not real. `--force` skips both guards. `npm run test:budget` checks that the fast tier stays fast and large enough (docs/design.md §14.2).

Every fixture creates its temporary directories with `tempDir` from `test/support/temp.ts`, never with a bare `mkdtempSync`: the helper removes them when the process exits.

See the [design](docs/design.md), [testing strategy](docs/design.md#14-testare-dev-rover), and [release guide](docs/release.md) for details.
