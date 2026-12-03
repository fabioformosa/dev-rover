# 7 · Task Templates

> Copia generata dalle schermate di `/dev-rover setup` (`src/plugin/setup.ts`). Non è la fonte di verità: le correzioni si fanno nel codice, poi si rigenera con `npm run docs:setup`. Il test `test/plugin/setup-screens.test.ts` fallisce quando queste copie divergono.

> Ogni domanda accetta anche una risposta scritta a mano; le voci elencate sono le opzioni proposte dal modulo.

## Progetto nuovo, valori suggeriti

_Nessun file .dev-rover: dev-rover propone tracker Markdown, CI spenta, release spenta e drive mode eco con i modelli proposti dall'ambiente (`fake/fast`)._

### Explore container template

```text
When explore breaks a large idea into tasks, a parent item records the big picture. Choose the template for that parent: a built-in name or a path relative to .dev-rover. Choose one of the templates listed, or type another value.
Current: builtin:initiative
```

1. ▸ **Keep current: builtin:initiative** — The parent item that holds the others: the outcome of an exploration, never developed itself.
2. ▸ **builtin:bug** — The standard spec plus how to reproduce the problem, expected and actual.
3. ▸ **builtin:bug-html** — The bug spec written in Atlassian HTML, with its Summary as an info panel.
4. ▸ **builtin:draft** — A short sketch written by explore, before anyone plans the implementation.
5. ▸ **builtin:draft-html** — A short sketch written by explore in Atlassian HTML, before anyone plans the implementation.
6. ▸ **builtin:initiative-html** — The parent item that holds the others, written in Atlassian HTML: the outcome of an exploration, never developed itself.
7. ▸ **builtin:work-item** — The standard spec: summary, context, acceptance criteria, tasks, testability.
8. ▸ **builtin:work-item-html** — The standard spec written in Atlassian HTML, with its Summary as an info panel.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Explore draft template

```text
Explore writes short drafts before anyone plans the implementation. Choose their required sections with a built-in template or a path relative to .dev-rover. Choose one of the templates listed, or type another value.
Current: builtin:draft
```

1. ▸ **Keep current: builtin:draft** — A short sketch written by explore, before anyone plans the implementation.
2. ▸ **builtin:bug** — The standard spec plus how to reproduce the problem, expected and actual.
3. ▸ **builtin:bug-html** — The bug spec written in Atlassian HTML, with its Summary as an info panel.
4. ▸ **builtin:draft-html** — A short sketch written by explore in Atlassian HTML, before anyone plans the implementation.
5. ▸ **builtin:initiative** — The parent item that holds the others: the outcome of an exploration, never developed itself.
6. ▸ **builtin:initiative-html** — The parent item that holds the others, written in Atlassian HTML: the outcome of an exploration, never developed itself.
7. ▸ **builtin:work-item** — The standard spec: summary, context, acceptance criteria, tasks, testability.
8. ▸ **builtin:work-item-html** — The standard spec written in Atlassian HTML, with its Summary as an info panel.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Default plan template

```text
Plan turns a draft into a specification: what to change and how to tell it is done. Choose the template for task types without their own template. Choose one of the templates listed, or type another value.
Current: builtin:work-item
```

1. ▸ **Keep current: builtin:work-item** — The standard spec: summary, context, acceptance criteria, tasks, testability.
2. ▸ **builtin:bug** — The standard spec plus how to reproduce the problem, expected and actual.
3. ▸ **builtin:bug-html** — The bug spec written in Atlassian HTML, with its Summary as an info panel.
4. ▸ **builtin:draft** — A short sketch written by explore, before anyone plans the implementation.
5. ▸ **builtin:draft-html** — A short sketch written by explore in Atlassian HTML, before anyone plans the implementation.
6. ▸ **builtin:initiative** — The parent item that holds the others: the outcome of an exploration, never developed itself.
7. ▸ **builtin:initiative-html** — The parent item that holds the others, written in Atlassian HTML: the outcome of an exploration, never developed itself.
8. ▸ **builtin:work-item-html** — The standard spec written in Atlassian HTML, with its Summary as an info panel.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Bug plan template

```text
A bug plan can ask for extra information, such as how to reproduce the problem. Choose the template used for work items of type Bug. Choose one of the templates listed, or type another value.
Current: builtin:bug
```

1. ▸ **Keep current: builtin:bug** — The standard spec plus how to reproduce the problem, expected and actual.
2. ▸ **builtin:bug-html** — The bug spec written in Atlassian HTML, with its Summary as an info panel.
3. ▸ **builtin:draft** — A short sketch written by explore, before anyone plans the implementation.
4. ▸ **builtin:draft-html** — A short sketch written by explore in Atlassian HTML, before anyone plans the implementation.
5. ▸ **builtin:initiative** — The parent item that holds the others: the outcome of an exploration, never developed itself.
6. ▸ **builtin:initiative-html** — The parent item that holds the others, written in Atlassian HTML: the outcome of an exploration, never developed itself.
7. ▸ **builtin:work-item** — The standard spec: summary, context, acceptance criteria, tasks, testability.
8. ▸ **builtin:work-item-html** — The standard spec written in Atlassian HTML, with its Summary as an info panel.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving
