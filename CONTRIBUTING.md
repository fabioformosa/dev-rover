# Contributing to dev-rover

Use [GitHub Issues](https://github.com/fabioformosa/dev-rover/issues) for bug reports and proposals. For bugs, include the command you ran, what you expected, and what happened. Remove credentials and private project details from logs.

## Local development

Use Node.js 24+. TypeScript runs directly through Node’s type stripping, with no build step. Stick to erasable TypeScript syntax.

```sh
npm install
npm run test:unit     # quick feedback: levels 1-3, seconds
npm run test:changed  # while editing an adapter or the plugin: only the tests that cover the diff
npm run check         # typecheck and full test suite
```

The workflow engine is independent of OpenCode. Engine tests use in-memory fakes, adapter tests exercise real Git repositories, and plugin tests run in OpenCode with a fake model. Add or update tests alongside behavior changes.

`npm test` goes through `scripts/test-suite.ts`, which removes temp folders left by an interrupted run and refuses to start while a dev-rover worktree has uncommitted changes: a suite running over a tree a run is editing reports reds that are not real. `--force` skips both guards. `npm run test:budget` checks that the fast tier stays fast and large enough (docs/design.md §14.2).

Every fixture creates its temporary directories with `tempDir` from `test/support/temp.ts`, never with a bare `mkdtempSync`: the helper removes them when the process exits.

See the [design](docs/design.md) and [testing strategy](docs/design.md#14-testare-dev-rover) for details.
