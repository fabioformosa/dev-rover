# 2 · Repository

> Copia generata dalle schermate di `/dev-rover setup` (`src/plugin/setup.ts`). Non è la fonte di verità: le correzioni si fanno nel codice, poi si rigenera con `npm run docs:setup`. Il test `test/plugin/setup-screens.test.ts` fallisce quando queste copie divergono.

> Ogni domanda accetta anche una risposta scritta a mano; le voci elencate sono le opzioni proposte dal modulo.

## Progetto nuovo, valori suggeriti

_Nessun file .dev-rover: dev-rover propone tracker Markdown, CI spenta, release spenta e drive mode eco con i modelli proposti dall'ambiente (`fake/fast`)._

### Task branch name

```text
Dev-rover creates this branch to develop a task; it is not the branch that receives the merge. Change the prefix or the whole pattern. {id} is the task ID and {slug} is a short Git-friendly version of its title. Keep {id} so tasks with similar titles get different branches. Example: feature/{id}-{slug} → feature/APP-42-fix-login.
Current: "dev-rover/{id}-{slug}" (default).
```

- `Keep current: "dev-rover/{id}-{slug}"` — Current value: "dev-rover/{id}-{slug}".

### Worktree directory

```text
Dev-rover makes a separate Git checkout for each task so it doesn't touch your working files. Choose the parent directory of those checkouts; a relative path starts at the project root. Example: ../worktrees.
Current: "../worktrees" (.dev-rover/config.jsonc).
```

- `Keep current: "../worktrees"` — Current value: "../worktrees".

### Merge strategy

```text
Choose how Git records each finished task on the target branch.
Current: "ff-or-merge" (default).
```

- `Keep current: "ff-or-merge"` — Keep the task commits as they are, adding a merge commit if the target branch has diverged.
- `squash` — Combine all commits for the task into one.
- `rebase` — Replay the individual task commits on top of the latest target branch.

### Merge workflow

```text
Choose how finished changes reach the target branch.
Current: "local-merge" (default).
```

- `Keep current: "local-merge"` — Merge locally into the target branch, then push it directly to origin.
- `pull-request` — Open a pull request, have a person merge it, then resume the run.

### Publish task branch

```text
Branch CI and pull requests need a published task branch. A local-only branch cannot be resumed on another machine.
Current: true (default).
```

- `Keep current: true` — Publish the task branch; required for branch CI or pull requests.
- `Publish to origin` — Publish the task branch; required for branch CI or pull requests.
- `Keep local` — Do not push the task branch. Use direct merge and main-only CI, or disable CI.

### Pull request forge

```text
Select GitHub for GitHub.com repositories using pull-request mode. Authenticate with gh auth login.
Current: "none" (default).
```

- `Keep current: "none"` — Do not open pull requests.
- `github` — Open and track pull requests using GitHub CLI.
