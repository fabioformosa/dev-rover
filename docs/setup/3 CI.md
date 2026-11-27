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

- `Keep current: "none"` — Current value: "none".
- `github-actions` — Wait for a GitHub Actions workflow matching the pushed commit.
- `jenkins` — Wait for the Jenkins multibranch job matching the pushed commit.

## Progetto esistente: Jira, CI GitHub Actions, release da comando

_Il progetto dichiara già tracker Jira, CI GitHub Actions e una release pubblicata da un comando; le domande mostrano i valori correnti di quei file._

### ci adapter

```text
Continuous integration (CI) runs checks on a remote service after you push. If enabled, dev-rover waits for the build for its exact commit. This is separate from the commands run locally before merging.
Current: "github-actions" (.dev-rover/config.jsonc).
```

- `Keep current: "github-actions"` — Current value: "github-actions".
- `none` — Do not wait for an external CI build; local checks still run.
- `jenkins` — Wait for the Jenkins multibranch job matching the pushed commit.

### Workflows to wait for

```text
“triggered” waits for every workflow run the push starts for the commit. Or list the workflow files under .github/workflows, comma-separated: every one must be green. Their push triggers must match the task-branch pattern and the target branch, according to the monitored targets below. The owner and the repository come from origin. Use “Type your own answer”. Example: triggered, or ci.yml, codeql.yml.
Current: ["ci.yml"] (.dev-rover/config.jsonc).
```

- `Keep current: ["ci.yml"]` — Current value: ["ci.yml"].

### GitHub MCP server

```text
The name of the connection OpenCode uses to query GitHub. Enable the actions toolset on that server so dev-rover can read build results. Use “Type your own answer”. Example: github.
Current: "github" (.dev-rover/config.jsonc).
```

- `Keep current: "github"` — Current value: "github".

### CI targets

```text
By default, dev-rover requires green CI on the pushed task branch before merge and then watches the target branch. The CI pipeline must trigger on pushes to each selected target.
Current: ["branch","main"] (default).
```

- `Keep current: ["branch","main"]` — Current value: ["branch","main"].
- `Task branch and target` — Monitor the task branch before merge and the target branch after merge.
- `Target only` — Monitor only after merge; local checks still run before merge.
- `Task branch only` — Monitor only before merge.

### CI queue timeout

```text
After pushing, dev-rover looks for a remote build for the commit it just pushed. This is how long to wait for it to appear, even if it hasn't started. Use “Type your own answer”. Example: 10m (ten minutes).
Current: "10m" (default).
```

- `Keep current: "10m"` — Current value: "10m".

### CI run timeout

```text
Once dev-rover finds the build, this is how long it waits for a result before stopping. Use “Type your own answer”. Example: 60m (one hour).
Current: "60m" (default).
```

- `Keep current: "60m"` — Current value: "60m".

### If CI fails on main

```text
Choose what happens after a failed build on the target branch.
Current: "fix-forward" (default).
```

- `Keep current: "fix-forward"` — Current value: "fix-forward".
- `revert` — Revert the change.
- `stop` — Stop and leave the diagnosis to a human.

## Progetto esistente: GitHub Issues, CI Jenkins, release da skill

_Il progetto dichiara già tracker GitHub Issues, CI Jenkins e una release affidata a una skill OpenCode installata._

### ci adapter

```text
Continuous integration (CI) runs checks on a remote service after you push. If enabled, dev-rover waits for the build for its exact commit. This is separate from the commands run locally before merging.
Current: "jenkins" (.dev-rover/config.jsonc).
```

- `Keep current: "jenkins"` — Current value: "jenkins".
- `none` — Do not wait for an external CI build; local checks still run.
- `github-actions` — Wait for a GitHub Actions workflow matching the pushed commit.

### Jenkins jobs

```text
The multibranch jobs of each repository, comma-separated, without the branch: dev-rover adds it. {repo} and {owner} stand for each repository's origin, so one rule can serve every repository; a repository with other jobs names them in its .dev-rover/repo.jsonc. Use “Type your own answer”. Example: Platform/{repo}, Sonar/{repo}.
Current: ["Platform/{repo}"] (.dev-rover/config.jsonc).
```

- `Keep current: ["Platform/{repo}"]` — Current value: ["Platform/{repo}"].

### Search jobs off the rule

```text
When a job of the rule does not exist for a repository, dev-rover can look for the multibranch job that builds that repository's origin, and offer to save it.
Current: not set (default).
```

- `Keep current: not set` — Current value: not set.
- `Search` — Look for the job when the rule does not match.
- `Do not search` — Ask for the job when the rule does not match.

### Jenkins MCP server

```text
The name of the connection that gives OpenCode access to Jenkins. Configure authentication in OpenCode, not here. Use “Type your own answer”. Example: jenkins.
Current: "jenkins" (.dev-rover/config.jsonc).
```

- `Keep current: "jenkins"` — Current value: "jenkins".

### CI targets

```text
By default, dev-rover requires green CI on the pushed task branch before merge and then watches the target branch. The CI pipeline must trigger on pushes to each selected target.
Current: ["branch","main"] (default).
```

- `Keep current: ["branch","main"]` — Current value: ["branch","main"].
- `Task branch and target` — Monitor the task branch before merge and the target branch after merge.
- `Target only` — Monitor only after merge; local checks still run before merge.
- `Task branch only` — Monitor only before merge.

### CI queue timeout

```text
After pushing, dev-rover looks for a remote build for the commit it just pushed. This is how long to wait for it to appear, even if it hasn't started. Use “Type your own answer”. Example: 10m (ten minutes).
Current: "10m" (default).
```

- `Keep current: "10m"` — Current value: "10m".

### CI run timeout

```text
Once dev-rover finds the build, this is how long it waits for a result before stopping. Use “Type your own answer”. Example: 60m (one hour).
Current: "60m" (default).
```

- `Keep current: "60m"` — Current value: "60m".

### If CI fails on main

```text
Choose what happens after a failed build on the target branch.
Current: "fix-forward" (default).
```

- `Keep current: "fix-forward"` — Current value: "fix-forward".
- `revert` — Revert the change.
- `stop` — Stop and leave the diagnosis to a human.
