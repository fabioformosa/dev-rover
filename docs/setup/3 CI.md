# 3 · CI

> Copia generata dalle schermate di `/dev-rover setup` (`src/plugin/setup.ts`). Non è la fonte di verità: le correzioni si fanno nel codice, poi si rigenera con `npm run docs:setup`. Il test `test/plugin/setup-screens.test.ts` fallisce quando queste copie divergono.

> Ogni domanda accetta anche una risposta scritta a mano; le voci elencate sono le opzioni proposte dal modulo.

## Progetto nuovo, valori suggeriti

_Nessun file .dev-rover: dev-rover propone tracker Markdown, CI spenta, release spenta e drive mode eco con i modelli proposti dall'ambiente (`fake/fast`)._

### ci adapter

```text
Continuous integration (CI) runs checks on a remote service after you push. If enabled, dev-rover waits for the build for its exact commit. This is separate from the commands run locally before merging.
Current: "none" (.dev-rover/config.jsonc).
```

1. ▸ **Keep current: "none"** — Do not wait for an external CI build; local checks still run.
2. ▶️ **github-actions** — Wait for a GitHub Actions workflow matching the pushed commit.
3. ▶️ **jenkins** — Wait for the Jenkins multibranch job matching the pushed commit.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

## Progetto esistente: Jira, CI GitHub Actions, release da comando

_Il progetto dichiara già tracker Jira, CI GitHub Actions e una release pubblicata da un comando; le domande mostrano i valori correnti di quei file._

### ci adapter

```text
Continuous integration (CI) runs checks on a remote service after you push. If enabled, dev-rover waits for the build for its exact commit. This is separate from the commands run locally before merging.
Current: "github-actions" (.dev-rover/config.jsonc).
```

1. ▸ **Keep current: "github-actions"** — Wait for a GitHub Actions workflow matching the pushed commit.
2. ✖️ **none** — Do not wait for an external CI build; local checks still run.
3. ▶️ **jenkins** — Wait for the Jenkins multibranch job matching the pushed commit.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Workflows to wait for

```text
“triggered” waits for every workflow run the push starts for the commit. Or list the workflow files under .github/workflows, comma-separated: every one must be green. Their push triggers must match the task-branch pattern and the target branch, according to the monitored targets below. The owner and the repository come from origin. Example: triggered, or ci.yml, codeql.yml.
Current: ["ci.yml"] (.dev-rover/config.jsonc).
```

1. ▸ **Keep current: ["ci.yml"]** — Current value: ["ci.yml"].

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example triggered, or ci.yml, codeql.yml)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### GitHub MCP server

```text
The name of the connection OpenCode uses to query GitHub. Enable the actions toolset on that server so dev-rover can read build results. Example: github.
Current: "github" (.dev-rover/config.jsonc).
```

1. ▸ **Keep current: "github"** — Current value: "github".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example github)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### CI targets

```text
By default, dev-rover requires green CI on the pushed task branch before merge and then watches the target branch. The CI pipeline must trigger on pushes to each selected target.
Current: ["branch","main"] (default).
```

1. ▸ **Keep current: ["branch","main"]** — Monitor the task branch before merge and the target branch after merge.
2. ▸ **Task branch and target** — Monitor the task branch before merge and the target branch after merge.
3. ▸ **Target only** — Monitor only after merge; local checks still run before merge.
4. ▸ **Task branch only** — Monitor only before merge.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### CI queue timeout

```text
After pushing, dev-rover looks for a remote build for the commit it just pushed. This is how long to wait for it to appear, even if it hasn't started. Example: 10m (ten minutes).
Current: "10m" (default).
```

1. ▸ **Keep current: "10m"** — Current value: "10m".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example 10m (ten minutes))
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### CI run timeout

```text
Once dev-rover finds the build, this is how long it waits for a result before stopping. Example: 60m (one hour).
Current: "60m" (default).
```

1. ▸ **Keep current: "60m"** — Current value: "60m".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example 60m (one hour))
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### If CI fails on main

```text
Choose what happens after a failed build on the target branch.
Current: "fix-forward" (default).
```

1. ▸ **Keep current: "fix-forward"** — Try to fix the build with a follow-up commit.
2. ▸ **revert** — Revert the change.
3. ▸ **stop** — Stop and leave the diagnosis to a human.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

## Progetto esistente: GitHub Issues, CI Jenkins, release da skill

_Il progetto dichiara già tracker GitHub Issues, CI Jenkins e una release affidata a una skill OpenCode installata._

### ci adapter

```text
Continuous integration (CI) runs checks on a remote service after you push. If enabled, dev-rover waits for the build for its exact commit. This is separate from the commands run locally before merging.
Current: "jenkins" (.dev-rover/config.jsonc).
```

1. ▸ **Keep current: "jenkins"** — Wait for the Jenkins multibranch job matching the pushed commit.
2. ✖️ **none** — Do not wait for an external CI build; local checks still run.
3. ▶️ **github-actions** — Wait for a GitHub Actions workflow matching the pushed commit.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Jenkins jobs

```text
The multibranch jobs of each repository, comma-separated, without the branch: dev-rover adds it. {repo} and {owner} stand for each repository's origin, so one rule can serve every repository; a repository with other jobs names them in its .dev-rover/repo.jsonc. Example: Platform/{repo}, Sonar/{repo}.
Current: ["Platform/{repo}"] (.dev-rover/config.jsonc).
```

1. ▸ **Keep current: ["Platform/{repo}"]** — Current value: ["Platform/{repo}"].

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example Platform/{repo}, Sonar/{repo})
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Search jobs off the rule

```text
When a job of the rule does not exist for a repository, dev-rover can look for the multibranch job that builds that repository's origin, and offer to save it.
Current: not set (default).
```

1. ▸ **Keep current: not set** — Current value: not set.
2. ▸ **Search** — Look for the job when the rule does not match.
3. ▸ **Do not search** — Ask for the job when the rule does not match.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Jenkins MCP server

```text
The name of the connection that gives OpenCode access to Jenkins. Configure authentication in OpenCode, not here. Example: jenkins.
Current: "jenkins" (.dev-rover/config.jsonc).
```

1. ▸ **Keep current: "jenkins"** — Current value: "jenkins".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example jenkins)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### CI targets

```text
By default, dev-rover requires green CI on the pushed task branch before merge and then watches the target branch. The CI pipeline must trigger on pushes to each selected target.
Current: ["branch","main"] (default).
```

1. ▸ **Keep current: ["branch","main"]** — Monitor the task branch before merge and the target branch after merge.
2. ▸ **Task branch and target** — Monitor the task branch before merge and the target branch after merge.
3. ▸ **Target only** — Monitor only after merge; local checks still run before merge.
4. ▸ **Task branch only** — Monitor only before merge.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### CI queue timeout

```text
After pushing, dev-rover looks for a remote build for the commit it just pushed. This is how long to wait for it to appear, even if it hasn't started. Example: 10m (ten minutes).
Current: "10m" (default).
```

1. ▸ **Keep current: "10m"** — Current value: "10m".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example 10m (ten minutes))
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### CI run timeout

```text
Once dev-rover finds the build, this is how long it waits for a result before stopping. Example: 60m (one hour).
Current: "60m" (default).
```

1. ▸ **Keep current: "60m"** — Current value: "60m".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example 60m (one hour))
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### If CI fails on main

```text
Choose what happens after a failed build on the target branch.
Current: "fix-forward" (default).
```

1. ▸ **Keep current: "fix-forward"** — Try to fix the build with a follow-up commit.
2. ▸ **revert** — Revert the change.
3. ▸ **stop** — Stop and leave the diagnosis to a human.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving
