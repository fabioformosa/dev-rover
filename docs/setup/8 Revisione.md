# 8 · Revisione e salvataggio

> Copia generata dalle schermate di `/dev-rover setup` (`src/plugin/setup.ts`). Non è la fonte di verità: le correzioni si fanno nel codice, poi si rigenera con `npm run docs:setup`. Il test `test/plugin/setup-screens.test.ts` fallisce quando queste copie divergono.

> Ogni domanda accetta anche una risposta scritta a mano; le voci elencate sono le opzioni proposte dal modulo.

## Progetto nuovo, valori suggeriti

_Nessun file .dev-rover: dev-rover propone tracker Markdown, CI spenta, release spenta e drive mode eco con i modelli proposti dall'ambiente (`fake/fast`)._

### Review setup

```text
These changes are not yet saved. Choose “Save and run doctor” to save them and run doctor:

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

- `Save and run doctor` — Save the draft, then check integrations. Problems are reported afterwards, never blocking the save.
- `Edit another section` — Keep the draft and return to the section menu.
- `Discard draft` — Exit without saving any part of this draft.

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

**What to fix**

- Install the recommended skills.
````
