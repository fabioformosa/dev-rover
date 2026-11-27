# 1 · Tracker

> Copia generata dalle schermate di `/dev-rover setup` (`src/plugin/setup.ts`). Non è la fonte di verità: le correzioni si fanno nel codice, poi si rigenera con `npm run docs:setup`. Il test `test/plugin/setup-screens.test.ts` fallisce quando queste copie divergono.

> Ogni domanda accetta anche una risposta scritta a mano; le voci elencate sono le opzioni proposte dal modulo.

## Progetto nuovo, valori suggeriti

_Nessun file .dev-rover: dev-rover propone tracker Markdown, CI spenta, release spenta e drive mode eco con i modelli proposti dall'ambiente (`fake/fast`)._

### tracker adapter

```text
A tracker is where dev-rover reads the work to do, records progress and marks completed tasks. Choose what your team already uses; Markdown works without a service.
Current: "local-md" (.dev-rover/config.jsonc).
```

- `Keep current: "local-md"` — Current value: "local-md".
- `jira` — Use Jira Cloud issues through the Atlassian MCP server.
- `github-issues` — Use GitHub Issues through the GitHub MCP server with issue_dependencies enabled.

### Markdown directory

```text
Dev-rover reads and writes one Markdown file per task here. A relative path starts at the project root. Use “Type your own answer”. Example: docs/work-items.
Current: "tasks" (.dev-rover/config.jsonc).
```

- `Keep current: "tasks"` — Current value: "tasks".

### Work item ID prefix

```text
The prefix makes IDs recognizable in commands and Git branches; APP creates IDs like APP-1. Use “Type your own answer”. Example: APP.
Current: "DR" (.dev-rover/config.jsonc).
```

- `Keep current: "DR"` — Current value: "DR".

### Initial status

```text
Status written to a newly created Markdown task before explore moves it to its configured draft status. Keep the default unless your project needs a different initial value. Use “Type your own answer”. Example: new.
Current: "new" (default).
```

- `Keep current: "new"` — Current value: "new".

### Test tracker (optional)

```text
Try reading one existing task before your first run. You'll see its status and how many requirements for completing the task (acceptance criteria) dev-rover recognizes. Enter its ID or skip; nothing is written. Example: DR-1.
```

- `Skip test` — Do not fetch a work item now.

## Progetto esistente: Jira, CI GitHub Actions, release da comando

_Il progetto dichiara già tracker Jira, CI GitHub Actions e una release pubblicata da un comando; le domande mostrano i valori correnti di quei file._

### tracker adapter

```text
A tracker is where dev-rover reads the work to do, records progress and marks completed tasks. Choose what your team already uses; Markdown works without a service.
Current: "jira" (.dev-rover/config.jsonc).
```

- `Keep current: "jira"` — Current value: "jira".
- `local-md` — Store work items as Markdown files; no external service required.
- `github-issues` — Use GitHub Issues through the GitHub MCP server with issue_dependencies enabled.

### Jira site

```text
The Jira Cloud site where dev-rover looks up issues. Use its hostname, URL, or cloud ID, not a credential. Use “Type your own answer”. Example: acme.atlassian.net.
Current: "acme.atlassian.net" (.dev-rover/config.jsonc).
```

- `Keep current: "acme.atlassian.net"` — Current value: "acme.atlassian.net".

### Jira project key

```text
The Jira project where explore files new issues. Use the part before the dash in an issue ID such as APP-42. Use “Type your own answer”. Example: APP.
Current: "APP" (.dev-rover/config.jsonc).
```

- `Keep current: "APP"` — Current value: "APP".

### Atlassian MCP server

```text
MCP is the connection OpenCode uses to talk to Jira. Enter the connection's name in OpenCode; set it up and sign in via /mcps. Use “Type your own answer”. Example: atlassian-jira.
Current: "atlassian-jira" (.dev-rover/config.jsonc).
```

- `Keep current: "atlassian-jira"` — Current value: "atlassian-jira".

### New Jira issue type

```text
Jira needs a type for each new issue. Dev-rover uses this one if no type is provided when creating a task. Use “Type your own answer”. Example: Story.
Current: "Story" (default).
```

- `Keep current: "Story"` — Current value: "Story".

### Jira container types

```text
These issue types group smaller tasks instead of being implemented directly. Enter a comma-separated list using your Jira type names. Use “Type your own answer”. Example: Epic, Initiative.
Current: ["epic"] (default).
```

- `Keep current: ["epic"]` — Current value: ["epic"].

### Jira: draft

```text
When an idea has been written up but not planned, dev-rover can move the issue to a Jira status. Enter the exact status name or “none” to leave Jira's status unchanged. Use “Type your own answer”. Example: To Do.
Current: not set (default).
```

- `Keep current: not set` — Current value: not set.

### Jira: ready

```text
When the plan is approved and the task can be implemented, dev-rover can move the issue to a Jira status. Enter the exact status name or “none” to leave Jira's status unchanged. Use “Type your own answer”. Example: Ready for Development.
Current: "Selected for development" (.dev-rover/config.jsonc).
```

- `Keep current: "Selected for development"` — Current value: "Selected for development".

### Jira: in_progress

```text
When a run starts implementing the task, dev-rover can move the issue to a Jira status. Enter the exact status name or “none” to leave Jira's status unchanged. Use “Type your own answer”. Example: In Progress.
Current: not set (default).
```

- `Keep current: not set` — Current value: not set.

### Jira: in_review

```text
When the resulting change is being reviewed, dev-rover can move the issue to a Jira status. Enter the exact status name or “none” to leave Jira's status unchanged. Use “Type your own answer”. Example: In Review.
Current: not set (default).
```

- `Keep current: not set` — Current value: not set.

### Jira: done

```text
When the change has been delivered, dev-rover can move the issue to a Jira status. Enter the exact status name or “none” to leave Jira's status unchanged. Use “Type your own answer”. Example: Done.
Current: not set (default).
```

- `Keep current: not set` — Current value: not set.

### Jira: blocked

```text
When the run cannot continue and needs attention, dev-rover can move the issue to a Jira status. Enter the exact status name or “none” to leave Jira's status unchanged. Use “Type your own answer”. Example: Blocked.
Current: not set (default).
```

- `Keep current: not set` — Current value: not set.

### Test tracker (optional)

```text
Try reading one existing task before your first run. You'll see its status and how many requirements for completing the task (acceptance criteria) dev-rover recognizes. Enter its ID or skip; nothing is written. Example: APP-42.
```

- `Skip test` — Do not fetch a work item now.

## Progetto esistente: GitHub Issues, CI Jenkins, release da skill

_Il progetto dichiara già tracker GitHub Issues, CI Jenkins e una release affidata a una skill OpenCode installata._

### tracker adapter

```text
A tracker is where dev-rover reads the work to do, records progress and marks completed tasks. Choose what your team already uses; Markdown works without a service.
Current: "github-issues" (.dev-rover/config.jsonc).
```

- `Keep current: "github-issues"` — Current value: "github-issues".
- `local-md` — Store work items as Markdown files; no external service required.
- `jira` — Use Jira Cloud issues through the Atlassian MCP server.

### GitHub owner

```text
GitHub Issues live in a repository. For github.com/acme/web-app, the owner is the first part of that path. Use “Type your own answer”. Example: acme.
Current: "acme" (.dev-rover/config.jsonc).
```

- `Keep current: "acme"` — Current value: "acme".

### GitHub repository

```text
The repository whose issues dev-rover reads and creates. Use the name without the owner. Use “Type your own answer”. Example: web-app.
Current: "web-app" (.dev-rover/config.jsonc).
```

- `Keep current: "web-app"` — Current value: "web-app".

### GitHub MCP server

```text
Enter the connection's name in OpenCode. Enable the `issues` toolset and the `issue_dependencies` feature. For a remote GitHub MCP server, add `"X-MCP-Features": "issue_dependencies"` to its `headers` in `opencode.json(c)`; if that header already exists, append `issue_dependencies` to its comma-separated list. For a local server, set `GITHUB_FEATURES=issue_dependencies` (or add the feature to the existing list). Use “Type your own answer”. Example: github.
Current: "github" (.dev-rover/config.jsonc).
```

- `Keep current: "github"` — Current value: "github".

### GitHub: draft

```text
Dev-rover uses issue labels to record progress. Enter an existing GitHub label for when an idea has been written up but not planned. Done closes the issue instead. Use “Type your own answer”. Example: status:draft.
Current: "status:draft" (default).
```

- `Keep current: "status:draft"` — Current value: "status:draft".

### GitHub: ready

```text
Dev-rover uses issue labels to record progress. Enter an existing GitHub label for when the plan is approved and the task can be implemented. Done closes the issue instead. Use “Type your own answer”. Example: status:ready.
Current: "status:ready" (default).
```

- `Keep current: "status:ready"` — Current value: "status:ready".

### GitHub: in_progress

```text
Dev-rover uses issue labels to record progress. Enter an existing GitHub label for when a run starts implementing the task. Done closes the issue instead. Use “Type your own answer”. Example: status:in-progress.
Current: "status:in-progress" (default).
```

- `Keep current: "status:in-progress"` — Current value: "status:in-progress".

### GitHub: in_review

```text
Dev-rover uses issue labels to record progress. Enter an existing GitHub label for when the resulting change is being reviewed. Done closes the issue instead. Use “Type your own answer”. Example: status:in-review.
Current: "status:in-review" (default).
```

- `Keep current: "status:in-review"` — Current value: "status:in-review".

### GitHub: blocked

```text
Dev-rover uses issue labels to record progress. Enter an existing GitHub label for when the run cannot continue and needs attention. Done closes the issue instead. Use “Type your own answer”. Example: status:blocked.
Current: "status:blocked" (default).
```

- `Keep current: "status:blocked"` — Current value: "status:blocked".

### Test tracker (optional)

```text
Try reading one existing task before your first run. You'll see its status and how many requirements for completing the task (acceptance criteria) dev-rover recognizes. Enter its ID or skip; nothing is written. Example: 42.
```

- `Skip test` — Do not fetch a work item now.
