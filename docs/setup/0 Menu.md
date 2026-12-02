# 0 · Menu e avvio

> Copia generata dalle schermate di `/dev-rover setup` (`src/plugin/setup.ts`). Non è la fonte di verità: le correzioni si fanno nel codice, poi si rigenera con `npm run docs:setup`. Il test `test/plugin/setup-screens.test.ts` fallisce quando queste copie divergono.

> Ogni domanda accetta anche una risposta scritta a mano; le voci elencate sono le opzioni proposte dal modulo.

## Progetto nuovo, valori suggeriti

_Nessun file .dev-rover: dev-rover propone tracker Markdown, CI spenta, release spenta e drive mode eco con i modelli proposti dall'ambiente (`fake/fast`)._

### dev-rover setup

```text
This is the dev-rover setup wizard: it writes the project configuration in .dev-rover/config.jsonc when you save. You can commit that file and edit it by hand; personal overrides for this project live in .dev-rover/config.local.jsonc (gitignored). Nothing is written until you confirm.
```

1. ▸ **Full setup: all options (Recommended)** — Go through every section step by step: Task Tracker, Repository, CI, Release, Run, AI Models, and Task Templates. You can keep the suggested or current values.
2. ▸ **Review and save** — Skip the questions and preview the current draft before saving.
3. ➕ **Task Tracker** — Where dev-rover reads and updates tickets or Markdown tasks.
4. 🔀 **Repository** — How task branches are named and how they merge. Each repository's main branch and checks are read from it.
5. 📊 **CI** — Whether dev-rover also waits for checks on a remote build service after a push.
6. ▶️ **Release** — Whether to publish artifacts from stages explicitly marked for release.
7. ▶️ **Run** — When dev-rover waits for you and what must pass before it merges.
8. 🧭 **AI Models** — Which AI models dev-rover can use to implement and review changes.
9. 📝 **Task Templates** — Which sections dev-rover writes or reads when drafting and planning a task.
10. ▸ **✕ Discard draft** — leave every file unchanged

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving
