# 4 · Release

> Copia generata dalle schermate di `/dev-rover setup` (`src/plugin/setup.ts`). Non è la fonte di verità: le correzioni si fanno nel codice, poi si rigenera con `npm run docs:setup`. Il test `test/plugin/setup-screens.test.ts` fallisce quando queste copie divergono.

> Ogni domanda accetta anche una risposta scritta a mano; le voci elencate sono le opzioni proposte dal modulo.

## Progetto nuovo, valori suggeriti

_Nessun file .dev-rover: dev-rover propone tracker Markdown, CI spenta, release spenta e drive mode eco con i modelli proposti dall'ambiente (`fake/fast`)._

### release adapter

```text
A release publishes something other projects or users can consume, such as a package. Most tasks just merge code. This setting only applies to stages marked for release in a work item's plan.
Current: "none" (default).
```

- `Keep current: "none"` — Current value: "none".
- `command` — Use your existing shell command to publish.
- `skill` — Use an installed OpenCode skill to publish.

## Progetto esistente: Jira, CI GitHub Actions, release da comando

_Il progetto dichiara già tracker Jira, CI GitHub Actions e una release pubblicata da un comando; le domande mostrano i valori correnti di quei file._

### release adapter

```text
A release publishes something other projects or users can consume, such as a package. Most tasks just merge code. This setting only applies to stages marked for release in a work item's plan.
Current: "command" (.dev-rover/config.jsonc).
```

- `Keep current: "command"` — Current value: "command".
- `none` — Do not publish through dev-rover.
- `skill` — Use an installed OpenCode skill to publish.

### Publish command

```text
The command dev-rover runs to publish an approved release. Use a script that reports the result as JSON to dev-rover. Do not enter credentials. Use “Type your own answer”. Example: npm run release:publish.
Current: "npm run release:publish" (.dev-rover/config.jsonc).
```

- `Keep current: "npm run release:publish"` — Current value: "npm run release:publish".

### Release check command

```text
An optional preflight command that verifies the release can proceed. Exit code 0 means it can. Setup won't run it. Use “Type your own answer”. Example: npm run release:check.
Current: not set (default).
```

- `Keep current: not set` — Current value: not set.

### Release preview command

```text
An optional command that prints what would be published so you can review it before approval. It should not publish anything. Use “Type your own answer”. Example: npm run release:preview.
Current: not set (default).
```

- `Keep current: not set` — Current value: not set.

## Progetto esistente: GitHub Issues, CI Jenkins, release da skill

_Il progetto dichiara già tracker GitHub Issues, CI Jenkins e una release affidata a una skill OpenCode installata._

### release adapter

```text
A release publishes something other projects or users can consume, such as a package. Most tasks just merge code. This setting only applies to stages marked for release in a work item's plan.
Current: "skill" (.dev-rover/config.jsonc).
```

- `Keep current: "skill"` — Current value: "skill".
- `none` — Do not publish through dev-rover.
- `command` — Use your existing shell command to publish.

### Release skill

```text
The name of an OpenCode skill: a set of instructions that teaches dev-rover your team's release procedure. The skill must be installed. Use “Type your own answer”. Example: publish-library.
Current: "publish-library" (.dev-rover/config.jsonc).
```

- `Keep current: "publish-library"` — Current value: "publish-library".
