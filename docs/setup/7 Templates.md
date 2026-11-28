# 7 · Task Templates

> Copia generata dalle schermate di `/dev-rover setup` (`src/plugin/setup.ts`). Non è la fonte di verità: le correzioni si fanno nel codice, poi si rigenera con `npm run docs:setup`. Il test `test/plugin/setup-screens.test.ts` fallisce quando queste copie divergono.

> Ogni domanda accetta anche una risposta scritta a mano; le voci elencate sono le opzioni proposte dal modulo.

## Progetto nuovo, valori suggeriti

_Nessun file .dev-rover: dev-rover propone tracker Markdown, CI spenta, release spenta e drive mode eco con i modelli proposti dall'ambiente (`fake/fast`)._

### Explore container template

```text
When explore breaks a large idea into tasks, a parent item records the big picture. Choose the Markdown template for that parent: a built-in name or a path relative to .dev-rover. Choose one of the templates listed, or type another value.
Current: builtin:initiative
```

- `Keep current: builtin:initiative` — The parent item that holds the others: the outcome of an exploration, never developed itself.
- `builtin:bug` — The standard spec plus how to reproduce the problem, expected and actual.
- `builtin:draft` — A short sketch written by explore, before anyone plans the implementation.
- `builtin:work-item` — The standard spec: summary, context, acceptance criteria, tasks, testability.

### Explore draft template

```text
Explore writes short drafts before anyone plans the implementation. Choose their required sections with a built-in template or a path relative to .dev-rover. Choose one of the templates listed, or type another value.
Current: builtin:draft
```

- `Keep current: builtin:draft` — A short sketch written by explore, before anyone plans the implementation.
- `builtin:bug` — The standard spec plus how to reproduce the problem, expected and actual.
- `builtin:initiative` — The parent item that holds the others: the outcome of an exploration, never developed itself.
- `builtin:work-item` — The standard spec: summary, context, acceptance criteria, tasks, testability.

### Default plan template

```text
Plan turns a draft into a specification: what to change and how to tell it is done. Choose the template for task types without their own template. Choose one of the templates listed, or type another value.
Current: builtin:work-item
```

- `Keep current: builtin:work-item` — The standard spec: summary, context, acceptance criteria, tasks, testability.
- `builtin:bug` — The standard spec plus how to reproduce the problem, expected and actual.
- `builtin:draft` — A short sketch written by explore, before anyone plans the implementation.
- `builtin:initiative` — The parent item that holds the others: the outcome of an exploration, never developed itself.

### Bug plan template

```text
A bug plan can ask for extra information, such as how to reproduce the problem. Choose the template used for work items of type Bug. Choose one of the templates listed, or type another value.
Current: builtin:bug
```

- `Keep current: builtin:bug` — The standard spec plus how to reproduce the problem, expected and actual.
- `builtin:draft` — A short sketch written by explore, before anyone plans the implementation.
- `builtin:initiative` — The parent item that holds the others: the outcome of an exploration, never developed itself.
- `builtin:work-item` — The standard spec: summary, context, acceptance criteria, tasks, testability.
