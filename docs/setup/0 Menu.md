# 0 · Menu e avvio

> Copia generata dalle schermate di `/dev-rover setup` (`src/plugin/setup.ts`). Non è la fonte di verità: le correzioni si fanno nel codice, poi si rigenera con `npm run docs:setup`. Il test `test/plugin/setup-screens.test.ts` fallisce quando queste copie divergono.

> Ogni domanda accetta anche una risposta scritta a mano; le voci elencate sono le opzioni proposte dal modulo.

## Progetto nuovo, valori suggeriti

_Nessun file .dev-rover: dev-rover propone tracker Markdown, CI spenta, release spenta e drive mode eco con i modelli proposti dall'ambiente (`fake/fast`)._

### dev-rover setup

```text
This is the dev-rover setup wizard: it writes the project configuration in .dev-rover/config.jsonc when you save. You can commit that file and edit it by hand; personal overrides for this project live in .dev-rover/config.local.jsonc (gitignored). Nothing is written until you confirm.
```

- `Full setup: all options (Recommended)` — Go through every section step by step: Task Tracker, Repository, CI, Release, Run, AI Models, and Task Templates. You can keep the suggested or current values.
- `Review and save` — Skip the questions and preview the current draft before saving.
- `Task Tracker` — Where dev-rover reads and updates tickets or Markdown tasks.
- `Repository` — How task branches are named and how they merge. Each repository's main branch and checks are read from it.
- `CI` — Whether dev-rover also waits for checks on a remote build service after a push.
- `Release` — Whether to publish artifacts from stages explicitly marked for release.
- `Run` — When dev-rover waits for you and what must pass before it merges.
- `AI Models` — Which AI models dev-rover can use to implement and review changes.
- `Task Templates` — Which sections dev-rover writes or reads when drafting and planning a task.
- `✕ Discard draft` — leave every file unchanged
