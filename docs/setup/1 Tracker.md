# 1 · Task Tracker

> Copia generata dalle schermate di `/dev-rover setup` (`src/plugin/setup.ts`). Non è la fonte di verità: le correzioni si fanno nel codice, poi si rigenera con `npm run docs:setup`. Il test `test/plugin/setup-screens.test.ts` fallisce quando queste copie divergono.

> Ogni domanda accetta anche una risposta scritta a mano; le voci elencate sono le opzioni proposte dal modulo.

## Progetto nuovo, valori suggeriti

_Nessun file .dev-rover: dev-rover propone tracker Markdown, CI spenta, release spenta e drive mode eco con i modelli proposti dall'ambiente (`fake/fast`)._

### tracker adapter

```text
A tracker is where dev-rover reads the work to do, records progress and marks completed tasks. Choose what your team already uses; Markdown works without a service.
Current: "local-md" (.dev-rover/config.jsonc).
```

1. ▸ **Keep current: "local-md"** — Store work items as Markdown files; no external service required.
2. ➕ **jira** — Use Jira Cloud issues through the Atlassian MCP server.
3. ➕ **github-issues** — Use GitHub Issues through the GitHub MCP server with issue_dependencies enabled.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Markdown directory

```text
Dev-rover reads and writes one Markdown file per task here. A relative path starts at the project root. Example: docs/work-items.
Current: "tasks" (.dev-rover/config.jsonc).
```

1. ▸ **Keep current: "tasks"** — Current value: "tasks".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example docs/work-items)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Work item ID prefix

```text
The prefix makes IDs recognizable in commands and Git branches; APP creates IDs like APP-1. Example: APP.
Current: "DR" (.dev-rover/config.jsonc).
```

1. ▸ **Keep current: "DR"** — Current value: "DR".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example APP)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Initial status

```text
Status a newly created Markdown task gets. Keep the default unless your project needs another starting value. Example: new.
Current: "new" (default).
```

1. ▸ **Keep current: "new"** — Current value: "new".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example new)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Finished states

```text
States that count as finished when dev-rover checks what depends on it: a blocker or a child in one of these is treated as done, so the work that waits on it can start. The configured done state is always included, so list only the other states a person moves an accepted item to. Enter comma-separated state names, or “none”. Example: Accepted, Closed.
Current: [] (default).
```

1. ▸ **Keep current: []** — Current value: [].

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example Accepted, Closed)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Test tracker (optional)

```text
Read one existing task before your first run to test the connection. Dev-rover shows its status and how many acceptance criteria (the checks that say when the task is done) it finds. Enter its ID or skip; nothing is written. Example: DR-1.
```

1. ▸ **Skip test** — Do not fetch a work item now.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example DR-1)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

## Progetto esistente: Jira, CI GitHub Actions, release da comando

_Il progetto dichiara già tracker Jira, CI GitHub Actions e una release pubblicata da un comando; le domande mostrano i valori correnti di quei file._

### tracker adapter

```text
A tracker is where dev-rover reads the work to do, records progress and marks completed tasks. Choose what your team already uses; Markdown works without a service.
Current: "jira" (.dev-rover/config.jsonc).
```

1. ▸ **Keep current: "jira"** — Use Jira Cloud issues through the Atlassian MCP server.
2. 📝 **local-md** — Store work items as Markdown files; no external service required.
3. ➕ **github-issues** — Use GitHub Issues through the GitHub MCP server with issue_dependencies enabled.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Jira site

```text
The Jira Cloud site where dev-rover looks up issues. Use its hostname, URL, or cloud ID, not a credential. Example: acme.atlassian.net.
Current: "acme.atlassian.net" (.dev-rover/config.jsonc).
```

1. ▸ **Keep current: "acme.atlassian.net"** — Current value: "acme.atlassian.net".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example acme.atlassian.net)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Jira project key

```text
The Jira project where explore files new issues. Use the part before the dash in an issue ID such as APP-42. Example: APP.
Current: "APP" (.dev-rover/config.jsonc).
```

1. ▸ **Keep current: "APP"** — Current value: "APP".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example APP)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Atlassian MCP server

```text
MCP is the connection OpenCode uses to talk to Jira. Enter the connection's name in OpenCode; set it up and sign in via /mcps. Example: atlassian-jira.
Current: "atlassian-jira" (.dev-rover/config.jsonc).
```

1. ▸ **Keep current: "atlassian-jira"** — Current value: "atlassian-jira".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example atlassian-jira)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### New Jira issue type

```text
Jira needs a type for each new issue. Dev-rover uses this one if no type is provided when creating a task. Example: Story.
Current: "Story" (default).
```

1. ▸ **Keep current: "Story"** — Current value: "Story".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example Story)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Jira container types

```text
These issue types group smaller tasks instead of being implemented directly. Enter a comma-separated list using your Jira type names. Example: Epic, Initiative.
Current: ["epic"] (default).
```

1. ▸ **Keep current: ["epic"]** — Current value: ["epic"].

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example Epic, Initiative)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Jira status: draft

```text
Jira status for issues that are drafted but not planned. Enter the exact name, or “none” to leave the status unchanged. Example: To Do.
Current: not set (default).
```

1. ▸ **Keep current: not set** — Current value: not set.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example To Do)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Jira status: ready

```text
Jira status for issues that are ready to be implemented. Enter the exact name, or “none” to leave the status unchanged. Example: Ready for Development.
Current: "Selected for development" (.dev-rover/config.jsonc).
```

1. ▸ **Keep current: "Selected for development"** — Current value: "Selected for development".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example Ready for Development)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Jira status: in progress

```text
Jira status for issues that are being implemented by a run. Enter the exact name, or “none” to leave the status unchanged. Example: In Progress.
Current: not set (default).
```

1. ▸ **Keep current: not set** — Current value: not set.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example In Progress)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Jira status: in review

```text
Jira status for issues that are under review. Enter the exact name, or “none” to leave the status unchanged. Example: In Review.
Current: not set (default).
```

1. ▸ **Keep current: not set** — Current value: not set.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example In Review)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Jira status: done

```text
Jira status for issues that are delivered. Enter the exact name, or “none” to leave the status unchanged. Example: Done.
Current: not set (default).
```

1. ▸ **Keep current: not set** — Current value: not set.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example Done)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Jira status: blocked

```text
Jira status for issues that are blocked and needing attention. Enter the exact name, or “none” to leave the status unchanged. Example: Blocked.
Current: not set (default).
```

1. ▸ **Keep current: not set** — Current value: not set.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example Blocked)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Finished states

```text
States that count as finished when dev-rover checks what depends on it: a blocker or a child in one of these is treated as done, so the work that waits on it can start. The configured done state is always included, so list only the other states a person moves an accepted item to. Enter comma-separated state names, or “none”. Example: Accepted, Closed.
Current: [] (default).
```

1. ▸ **Keep current: []** — Current value: [].

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example Accepted, Closed)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Test tracker (optional)

```text
Read one existing task before your first run to test the connection. Dev-rover shows its status and how many acceptance criteria (the checks that say when the task is done) it finds. Enter its ID or skip; nothing is written. Example: APP-42.
```

1. ▸ **Skip test** — Do not fetch a work item now.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example APP-42)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

## Progetto esistente: GitHub Issues, CI Jenkins, release da skill

_Il progetto dichiara già tracker GitHub Issues, CI Jenkins e una release affidata a una skill OpenCode installata._

### tracker adapter

```text
A tracker is where dev-rover reads the work to do, records progress and marks completed tasks. Choose what your team already uses; Markdown works without a service.
Current: "github-issues" (.dev-rover/config.jsonc).
```

1. ▸ **Keep current: "github-issues"** — Use GitHub Issues through the GitHub MCP server with issue_dependencies enabled.
2. 📝 **local-md** — Store work items as Markdown files; no external service required.
3. ➕ **jira** — Use Jira Cloud issues through the Atlassian MCP server.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### GitHub owner

```text
GitHub Issues live in a repository. For github.com/acme/web-app, the owner is the first part of that path. Example: acme.
Current: "acme" (.dev-rover/config.jsonc).
```

1. ▸ **Keep current: "acme"** — Current value: "acme".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example acme)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### GitHub repository

```text
The repository whose issues dev-rover reads and creates. Use the name without the owner. Example: web-app.
Current: "web-app" (.dev-rover/config.jsonc).
```

1. ▸ **Keep current: "web-app"** — Current value: "web-app".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example web-app)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### GitHub MCP server

```text
The connection OpenCode uses to reach GitHub Issues. It must expose the `issues` toolset and the `issue_dependencies` feature; `doctor` and docs/integration-presets.md give the exact setting if it is missing. Example: github.
Current: "github" (.dev-rover/config.jsonc).
```

1. ▸ **Keep current: "github"** — Current value: "github".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example github)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### GitHub label: draft

```text
Existing GitHub label for issues that are drafted but not planned. The done state closes the issue instead. Example: status:draft.
Current: "status:draft" (default).
```

1. ▸ **Keep current: "status:draft"** — Current value: "status:draft".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example status:draft)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### GitHub label: ready

```text
Existing GitHub label for issues that are ready to be implemented. The done state closes the issue instead. Example: status:ready.
Current: "status:ready" (default).
```

1. ▸ **Keep current: "status:ready"** — Current value: "status:ready".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example status:ready)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### GitHub label: in progress

```text
Existing GitHub label for issues that are being implemented by a run. The done state closes the issue instead. Example: status:in-progress.
Current: "status:in-progress" (default).
```

1. ▸ **Keep current: "status:in-progress"** — Current value: "status:in-progress".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example status:in-progress)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### GitHub label: in review

```text
Existing GitHub label for issues that are under review. The done state closes the issue instead. Example: status:in-review.
Current: "status:in-review" (default).
```

1. ▸ **Keep current: "status:in-review"** — Current value: "status:in-review".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example status:in-review)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### GitHub label: blocked

```text
Existing GitHub label for issues that are blocked and needing attention. The done state closes the issue instead. Example: status:blocked.
Current: "status:blocked" (default).
```

1. ▸ **Keep current: "status:blocked"** — Current value: "status:blocked".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example status:blocked)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Test tracker (optional)

```text
Read one existing task before your first run to test the connection. Dev-rover shows its status and how many acceptance criteria (the checks that say when the task is done) it finds. Enter its ID or skip; nothing is written. Example: 42.
```

1. ▸ **Skip test** — Do not fetch a work item now.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example 42)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving
