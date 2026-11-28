# Contributing to dev-rover

Use [GitHub Issues](https://github.com/fabioformosa/dev-rover/issues) for bug reports and proposals. For bugs, include the command you ran, what you expected, and what happened. Remove credentials and private project details from logs.

## Local development

Use Node.js 24+. TypeScript runs directly through Node’s type stripping, with no build step. Stick to erasable TypeScript syntax.

```sh
npm install
npm run test:fast   # quick feedback
npm run build:gui   # rebuild dist/gui-experimental.cjs after GUI changes
npm run check       # typecheck, build the Desktop GUI bundle, and run the full test suite
```

The Desktop GUI contribution is a separate CommonJS bundle, `dist/gui-experimental.cjs`, built with
Vite from `src/gui.tsx`. It is committed because OpenCode Desktop loads it from the installed
checkout; rebuild it whenever the GUI or the command help changes.

The workflow engine is independent of OpenCode. Engine tests use in-memory fakes, adapter tests exercise real Git repositories, and plugin tests run in OpenCode with a fake model. Add or update tests alongside behavior changes.

See the [design](docs/design.md) and [testing strategy](docs/design.md#14-testare-dev-rover) for details.
