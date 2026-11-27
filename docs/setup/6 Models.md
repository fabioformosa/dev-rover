# 6 · Models

> Copia generata dalle schermate di `/dev-rover setup` (`src/plugin/setup.ts`). Non è la fonte di verità: le correzioni si fanno nel codice, poi si rigenera con `npm run docs:setup`. Il test `test/plugin/setup-screens.test.ts` fallisce quando queste copie divergono.

> Ogni domanda accetta anche una risposta scritta a mano; le voci elencate sono le opzioni proposte dal modulo.

## Progetto nuovo, valori suggeriti

_Nessun file .dev-rover: dev-rover propone tracker Markdown, CI spenta, release spenta e drive mode eco con i modelli proposti dall'ambiente (`fake/fast`)._

### Default drive mode

```text
Dev-rover can use different AI models for coding and review. A drive mode sets the highest model tier it can use for a run, trading off cost and capability. New settings go in your user config unless the project already sets them.
Current: "eco" (default).
```

- `Keep current: "eco"` — Current value: "eco".
- `manual` — Use the current session model and skip routing.
- `cruise` — Allow eco and cruise models.
- `expedition` — Allow all mapped models.

### eco model

```text
The AI model used when dev-rover assigns work to the eco tier. Use the model ID as OpenCode shows it, with an optional reasoning variant after #. Use “Type your own answer”. Example: fake/fast.
Current: "fake/fast" (<user-config>).
```

- `Keep current: "fake/fast"` — Current value: "fake/fast".

### cruise model

```text
The AI model used when dev-rover assigns work to the cruise tier. Use the model ID as OpenCode shows it, with an optional reasoning variant after #. Use “Type your own answer”. Example: fake/fast.
Current: "fake/fast" (<user-config>).
```

- `Keep current: "fake/fast"` — Current value: "fake/fast".

### expedition model

```text
The AI model used when dev-rover assigns work to the expedition tier. Use the model ID as OpenCode shows it, with an optional reasoning variant after #. Use “Type your own answer”. Example: fake/fast.
Current: "fake/fast" (<user-config>).
```

- `Keep current: "fake/fast"` — Current value: "fake/fast".

### Router model

```text
If the run can use several tiers, this model decides which one to use for each coding or review task. By default it uses the lowest configured tier; “inherit” uses the session model. Use “Type your own answer”. Example: inherit or fake/fast.
Current: not set (default).
```

- `Keep current: not set` — Current value: not set.
