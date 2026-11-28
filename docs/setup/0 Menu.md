# 0 · Menu e avvio

> Copia generata dalle schermate di `/dev-rover setup` (`src/plugin/setup.ts`). Non è la fonte di verità: le correzioni si fanno nel codice, poi si rigenera con `npm run docs:setup`. Il test `test/plugin/setup-screens.test.ts` fallisce quando queste copie divergono.

> Ogni domanda accetta anche una risposta scritta a mano; le voci elencate sono le opzioni proposte dal modulo.

## Progetto nuovo, valori suggeriti

_Nessun file .dev-rover: dev-rover propone tracker Markdown, CI spenta, release spenta e drive mode eco con i modelli proposti dall'ambiente (`fake/fast`)._

### dev-rover setup

```text
You start with a task. Explore can break an idea into tasks; plan defines what a task must deliver; run implements it in a separate checkout, checks and reviews the change, and merges it if your policy allows.

No project configuration found in <project>. Choose the first option for the complete guided setup, or skip straight to a preview of the detected defaults. Nothing is written until you confirm.
```

- `Full setup: all options (Recommended)` — Go through every section step by step: Tracker, Repository, CI, Release, Run, Models, and Templates. You can keep the suggested or current values.
- `Review and save` — Skip the questions and preview the current draft before saving.
- `Tracker` — Where dev-rover reads and updates tickets or Markdown tasks.
- `Repository` — How task branches are named and how they merge. Each repository's main branch and checks are read from it.
- `CI` — Whether dev-rover also waits for checks on a remote build service after a push.
- `Release` — Whether to publish artifacts from stages explicitly marked for release.
- `Run` — When dev-rover waits for you and what must pass before it merges.
- `Models` — Which AI models dev-rover can use to implement and review changes.
- `Templates` — Which sections dev-rover writes or reads when drafting and planning a task.
- `✕ Discard draft` — leave every file unchanged
