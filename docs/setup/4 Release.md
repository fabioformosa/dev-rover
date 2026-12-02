# 4 · Release

> Copia generata dalle schermate di `/dev-rover setup` (`src/plugin/setup.ts`). Non è la fonte di verità: le correzioni si fanno nel codice, poi si rigenera con `npm run docs:setup`. Il test `test/plugin/setup-screens.test.ts` fallisce quando queste copie divergono.

> Ogni domanda accetta anche una risposta scritta a mano; le voci elencate sono le opzioni proposte dal modulo.

## Progetto nuovo, valori suggeriti

_Nessun file .dev-rover: dev-rover propone tracker Markdown, CI spenta, release spenta e drive mode eco con i modelli proposti dall'ambiente (`fake/fast`)._

### release adapter

```text
A release publishes something other projects or users can consume, such as a package. Dev-rover publishes only when a work item's plan marks a stage [release]: the task changes several repositories, and a later stage builds against the version just published. A task that changes only one repository just merges its code.
Current: "none" (default).
```

1. ▸ **Keep current: "none"** — Do not publish through dev-rover.
2. ▶️ **command** — Use your existing shell command to publish.
3. 📝 **skill** — Use an installed OpenCode skill to publish.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

## Progetto esistente: Jira, CI GitHub Actions, release da comando

_Il progetto dichiara già tracker Jira, CI GitHub Actions e una release pubblicata da un comando; le domande mostrano i valori correnti di quei file._

### release adapter

```text
A release publishes something other projects or users can consume, such as a package. Dev-rover publishes only when a work item's plan marks a stage [release]: the task changes several repositories, and a later stage builds against the version just published. A task that changes only one repository just merges its code.
Current: "command" (.dev-rover/config.jsonc).
```

1. ▸ **Keep current: "command"** — Use your existing shell command to publish.
2. ✖️ **none** — Do not publish through dev-rover.
3. 📝 **skill** — Use an installed OpenCode skill to publish.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Publish command

```text
The command dev-rover runs to publish an approved release. Use a script that reports the result as JSON to dev-rover. Do not enter credentials. Example: npm run release:publish.
Current: "npm run release:publish" (.dev-rover/config.jsonc).
```

1. ▸ **Keep current: "npm run release:publish"** — Current value: "npm run release:publish".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example npm run release:publish)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Release check command

```text
An optional preflight command that verifies the release can proceed. Exit code 0 means it can. Setup won't run it. Example: npm run release:check.
Current: not set (default).
```

1. ▸ **Keep current: not set** — Current value: not set.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example npm run release:check)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Release preview command

```text
An optional command that prints what would be published so you can review it before approval. It should not publish anything. Example: npm run release:preview.
Current: not set (default).
```

1. ▸ **Keep current: not set** — Current value: not set.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example npm run release:preview)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

## Progetto esistente: GitHub Issues, CI Jenkins, release da skill

_Il progetto dichiara già tracker GitHub Issues, CI Jenkins e una release affidata a una skill OpenCode installata._

### release adapter

```text
A release publishes something other projects or users can consume, such as a package. Dev-rover publishes only when a work item's plan marks a stage [release]: the task changes several repositories, and a later stage builds against the version just published. A task that changes only one repository just merges its code.
Current: "skill" (.dev-rover/config.jsonc).
```

1. ▸ **Keep current: "skill"** — Use an installed OpenCode skill to publish.
2. ✖️ **none** — Do not publish through dev-rover.
3. ▶️ **command** — Use your existing shell command to publish.

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving

### Release skill

```text
The name of an OpenCode skill: a set of instructions that teaches dev-rover your team's release procedure. The skill must be installed. Example: publish-library.
Current: "publish-library" (.dev-rover/config.jsonc).
```

1. ▸ **Keep current: "publish-library"** — Current value: "publish-library".

**What do I do now?**

1. ↩️ **Answer with a number** — `/dev-rover setup answer #1` (`#1`, `#2`, … picks a listed option)
2. ✍️ **Type a value** — `/dev-rover setup answer <value>` for a free-text question (for example publish-library)
3. ✖️ **Cancel** — `/dev-rover setup cancel` exits without saving
