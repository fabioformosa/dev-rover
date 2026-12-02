# 8 · Revisione e salvataggio

> Copia generata dalle schermate di `/dev-rover setup` (`src/plugin/setup.ts`). Non è la fonte di verità: le correzioni si fanno nel codice, poi si rigenera con `npm run docs:setup`. Il test `test/plugin/setup-screens.test.ts` fallisce quando queste copie divergono.

> Ogni domanda accetta anche una risposta scritta a mano; le voci elencate sono le opzioni proposte dal modulo.

## Progetto nuovo, valori suggeriti

_Nessun file .dev-rover: dev-rover propone tracker Markdown, CI spenta, release spenta e drive mode eco con i modelli proposti dall'ambiente (`fake/fast`)._

### Unsaved changes

```text
These changes are not saved yet. Pick one:

Create .dev-rover/config.jsonc
  + tracker.adapter: "local-md"
  + tracker.options.dir: "tasks"
  + tracker.options.prefix: "DR"
  + ci.adapter: "none"
  + vcs.worktrees: "../worktrees"
  + run.human_review_point: "before-merge"
Create .gitignore
  + .dev-rover/config.local.jsonc
Create <user-config>
  + drive_mode.eco: "fake/fast"
  + drive_mode.cruise: "fake/fast"
  + drive_mode.expedition: "fake/fast"

Local and repository overrides are not edited.
```

1. ▸ **✓ Save and run doctor** — writes the files, then checks them
2. ▸ **← Edit another section** — keep the draft, back to the sections
3. ▸ **✕ Discard draft** — exit, nothing is written

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

## Report finale

Il messaggio mostrato dopo il salvataggio e le verifiche di doctor.

````text
**dev-rover setup**

Project directory: `<project>`

Saved:
- `.dev-rover/config.jsonc`
- `.gitignore`
- `<user-config>`

**Doctor**

```text
✓ config        configuration valid
⚠ skills        test-driven-development not installed
```

**What do I do now?**

1. ⚠️ **Skills** — Install the recommended skills.
````
