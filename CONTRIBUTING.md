# Contributing to dev-rover

Use [GitHub Issues](https://github.com/fabioformosa/dev-rover/issues) for bug reports and proposals. For bugs, include the command you ran, what you expected, and what happened. Remove credentials and private project details from logs.

## Local development

Use Node.js 24+. TypeScript runs directly through Node’s type stripping, with no build step. Stick to erasable TypeScript syntax.

```sh
npm ci --ignore-scripts
npm run test:fast  # quick feedback
npm run check      # typecheck and full test suite
```

The workflow engine is independent of OpenCode. Engine tests use in-memory fakes, adapter tests exercise real Git repositories, and plugin tests run in OpenCode with a fake model. Add or update tests alongside behavior changes.

Only the TUI fixture needs `node-pty`'s native setup. After the frozen, script-disabled install
above, review the pinned `node-pty` install and postinstall scripts, then explicitly opt in:

```sh
npm rebuild node-pty --ignore-scripts=false
npm run test:tui
```

Use OpenCode V2 CLI 2.3.2 on `PATH`, or set `OPENCODE_TUI_BIN` to the absolute path of that
executable. If needed, unpack the published platform package into a temporary directory; do not install
it globally. The test starts an isolated loopback server and drives the real
TUI through a pseudoterminal, checking the rendered screen with a local fake model, disposable
Git repository, and tracker. It does not use your account or need manual approvals.

See the [design](docs/design.md) and [testing strategy](docs/design.md#14-testare-dev-rover) for details.
