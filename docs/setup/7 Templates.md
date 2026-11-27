# 7 · Templates

> Copia generata dalle schermate di `/dev-rover setup` (`src/plugin/setup.ts`). Non è la fonte di verità: le correzioni si fanno nel codice, poi si rigenera con `npm run docs:setup`. Il test `test/plugin/setup-screens.test.ts` fallisce quando queste copie divergono.

> Ogni domanda accetta anche una risposta scritta a mano; le voci elencate sono le opzioni proposte dal modulo.

## Progetto nuovo, valori suggeriti

_Nessun file .dev-rover: dev-rover propone tracker Markdown, CI spenta, release spenta e drive mode eco con i modelli proposti dall'ambiente (`fake/fast`)._

### Explore container template

```text
When explore breaks a large idea into tasks, a parent item records the big picture. Choose the Markdown template for that parent: a built-in name or a path relative to .dev-rover. Use “Type your own answer”. Example: builtin:initiative or templates/initiative.md.
Current: "builtin:initiative" (default).
```

- `Keep current: "builtin:initiative"` — Current value: "builtin:initiative".

### Explore draft template

```text
Explore writes short drafts before anyone plans the implementation. Choose their required sections with a built-in template or a path relative to .dev-rover. Use “Type your own answer”. Example: builtin:draft or templates/draft.md.
Current: "builtin:draft" (default).
```

- `Keep current: "builtin:draft"` — Current value: "builtin:draft".

### Default plan template

```text
Plan turns a draft into a specification: what to change and how to tell it is done. Choose the template for task types without their own template. Use “Type your own answer”. Example: builtin:work-item or templates/story.md.
Current: "builtin:work-item" (default).
```

- `Keep current: "builtin:work-item"` — Current value: "builtin:work-item".

### Bug plan template

```text
A bug plan can ask for extra information, such as how to reproduce the problem. Choose the template used for work items of type Bug. Use “Type your own answer”. Example: builtin:bug or templates/bug.md.
Current: "builtin:bug" (default).
```

- `Keep current: "builtin:bug"` — Current value: "builtin:bug".
