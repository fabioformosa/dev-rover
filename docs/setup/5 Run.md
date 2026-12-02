# 5 · Run

> Copia generata dalle schermate di `/dev-rover setup` (`src/plugin/setup.ts`). Non è la fonte di verità: le correzioni si fanno nel codice, poi si rigenera con `npm run docs:setup`. Il test `test/plugin/setup-screens.test.ts` fallisce quando queste copie divergono.

> Ogni domanda accetta anche una risposta scritta a mano; le voci elencate sono le opzioni proposte dal modulo.

## Progetto nuovo, valori suggeriti

_Nessun file .dev-rover: dev-rover propone tracker Markdown, CI spenta, release spenta e drive mode eco con i modelli proposti dall'ambiente (`fake/fast`)._

### Human approval

```text
Even if build checks and automated review pass, dev-rover can wait for you before updating the target branch. Choose where it pauses for a single-stage run.
Current: "before-merge" (.dev-rover/config.jsonc).
```

- `Keep current: "before-merge"` — Approve before changing the target branch.
- `before-push` — Approve after merging locally, before pushing.
- `never` — No human merge or push gate, if team limits allow.

### Automated review gate

```text
AI reviewers look at the change independently from the AI that wrote it. Choose which findings must be fixed before dev-rover can merge.
Current: "must-fix" (default).
```

- `Keep current: "must-fix"` — Block on findings reviewers mark as must-fix.
- `all` — Block on any finding.
- `none` — Do not block on reviewer findings.

### Independent reviewers

```text
Choose which separate AI reviewers inspect the change: code quality, security, and test coverage. Enter comma-separated roles (code, security, test), or “none” to skip independent review. Example: code, test.
Current: ["code","security","test"] (default).
```

- `Keep current: ["code","security","test"]` — Current value: ["code","security","test"].

### Multi-leg approval

```text
A complex plan can have several stages (legs), for example releasing a library before updating a service that uses it. Decide whether to approve each stage separately.
Current: "halt" (default).
```

- `Keep current: "halt"` — Pause for human approval at each leg.
- `nonstop` — Require human approval only at the first leg.

### Max development turns

```text
A turn is one attempt to implement or fix the change. Review-driven rework counts against this limit; an alignment with main does not. If review keeps finding problems, dev-rover stops at this limit for you to investigate. Example: 3.
Current: 3 (default).
```

- `Keep current: 3` — Current value: 3.

### Stalled turn timeout

```text
A worker turn that produces nothing for this long is stopped: a model that stopped answering, a session stuck. A command that is running counts as work, however long it stays silent. Example: 15m (fifteen minutes).
Current: "15m" (default).
```

- `Keep current: "15m"` — Current value: "15m".

### Longest turn

```text
The hard limit on one worker turn, even while it works, so that an agent busy doing nothing cannot run forever. Keep it well above a normal turn. Example: 6h (six hours).
Current: "6h" (default).
```

- `Keep current: "6h"` — Current value: "6h".
