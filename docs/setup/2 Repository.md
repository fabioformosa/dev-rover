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

1. ▸ **Keep current: "dev-rover/{id}-{slug}"** — Current value: "dev-rover/{id}-{slug}".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example feature/{id}-{slug} → feature/APP-42-fix-login)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Worktree directory

```text
Dev-rover makes a separate Git checkout for each task so it doesn't touch your working files. Choose the parent directory of those checkouts; a relative path starts at the project root. Example: ../worktrees.
Current: "../worktrees" (.dev-rover/config.jsonc).
```

1. ▸ **Keep current: "../worktrees"** — Current value: "../worktrees".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example ../worktrees)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Merge strategy

```text
Choose how Git records each finished task on the target branch.
Current: "ff-or-merge" (default).
```

1. ▸ **Keep current: "ff-or-merge"** — Keep the task commits as they are, adding a merge commit if the target branch has diverged.
2. ▸ **squash** — Combine all commits for the task into one.
3. ▸ **rebase** — Replay the individual task commits on top of the latest target branch.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Merge workflow

```text
Choose how finished changes reach the target branch.
Current: "local-merge" (default).
```

1. ▸ **Keep current: "local-merge"** — Merge locally into the target branch, then push it directly to origin.
2. ▸ **pull-request** — Open a pull request, have a person merge it, then resume the run.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Publish task branch

```text
Branch CI and pull requests need a published task branch. A local-only branch cannot be resumed on another machine.
Current: true (default).
```

1. ▸ **Keep current: true** — Publish the task branch; required for branch CI or pull requests.
2. ▸ **Publish to origin** — Publish the task branch; required for branch CI or pull requests.
3. ▸ **Keep local** — Do not push the task branch. Use direct merge and main-only CI, or disable CI.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Pull request forge

```text
Select GitHub for GitHub.com repositories using pull-request mode (authenticate with gh auth login), atlassian-bitbucket for Bitbucket Cloud through Atlassian's official MCP server, bitbucket-community for a third-party MCP server that mirrors the Cloud API, or GitLab for GitLab.com merge requests through the GitLab MCP server.
Current: "none" (default).
```

1. ▸ **Keep current: "none"** — Do not open pull requests.
2. 🔀 **github** — Open and track pull requests using GitHub CLI.
3. ▸ **atlassian-bitbucket** — Read, review, comment on and decide Bitbucket Cloud pull requests through Atlassian's official MCP server.
4. ▸ **bitbucket-community** — Read, review, comment on and decide Bitbucket Cloud pull requests through a third-party MCP server that mirrors the Cloud API.
5. ▸ **gitlab** — Read, review, comment on and decide GitLab.com merge requests through the GitLab MCP server.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving
