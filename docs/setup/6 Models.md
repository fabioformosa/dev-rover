# 6 · AI Models

> Copia generata dalle schermate di `/dev-rover setup` (`src/plugin/setup.ts`). Non è la fonte di verità: le correzioni si fanno nel codice, poi si rigenera con `npm run docs:setup`. Il test `test/plugin/setup-screens.test.ts` fallisce quando queste copie divergono.

> Ogni domanda accetta anche una risposta scritta a mano; le voci elencate sono le opzioni proposte dal modulo.

## Progetto nuovo, valori suggeriti

_Nessun file .dev-rover: dev-rover propone tracker Markdown, CI spenta, release spenta e drive mode eco con i modelli proposti dall'ambiente (`fake/fast`)._

### Default drive mode

```text
Dev-rover can use different AI models for coding and review. A drive mode sets the highest model tier it can use for a run, trading off cost and capability. New settings go in your user config unless the project already sets them.
Current: "eco" (default).
```

1. ▸ **Keep current: "eco"** — Allow only the eco model: the cheapest tier.
2. ▸ **manual** — Use the current session model and skip routing.
3. ▸ **cruise** — Allow the eco and cruise models.
4. ▸ **expedition** — Allow every mapped model.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### eco model

```text
The AI model used when dev-rover assigns work to the eco tier. Use the model ID as OpenCode shows it, with an optional reasoning variant after #. Example: fake/fast.
Current: "fake/fast" (<user-config>).
```

1. ▸ **Keep current: "fake/fast"** — Current value: "fake/fast".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example fake/fast)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### cruise model

```text
The AI model used when dev-rover assigns work to the cruise tier. Use the model ID as OpenCode shows it, with an optional reasoning variant after #. Example: fake/fast.
Current: "fake/fast" (<user-config>).
```

1. ▸ **Keep current: "fake/fast"** — Current value: "fake/fast".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example fake/fast)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### expedition model

```text
The AI model used when dev-rover assigns work to the expedition tier. Use the model ID as OpenCode shows it, with an optional reasoning variant after #. Example: fake/fast.
Current: "fake/fast" (<user-config>).
```

1. ▸ **Keep current: "fake/fast"** — Current value: "fake/fast".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example fake/fast)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Router model

```text
If the run can use several tiers, this model decides which one to use for each coding or review task. By default it uses the lowest configured tier; “inherit” uses the session model. Example: inherit or fake/fast.
Current: not set (default).
```

1. ▸ **Keep current: not set** — Current value: not set.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example inherit or fake/fast)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving
