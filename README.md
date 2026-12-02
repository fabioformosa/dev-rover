<div align="center">

![dev-rover banner](docs/banner.png)

# Dev Rover

**An Open-Source Agentic Workflow for AI-driven development**

Compatibility: [OpenCode V2](https://opencode.ai/docs/). Requires [Addy Osmani’s agent skills](https://github.com/addyosmani/agent-skills) for the full workflow.

[![Quality gate status](https://sonarcloud.io/api/project_badges/measure?project=fabioformosa_dev-rover&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=fabioformosa_dev-rover)
[![Security Rating](https://sonarcloud.io/api/project_badges/measure?project=fabioformosa_dev-rover&metric=security_rating)](https://sonarcloud.io/summary/new_code?id=fabioformosa_dev-rover)
[![Reliability Rating](https://sonarcloud.io/api/project_badges/measure?project=fabioformosa_dev-rover&metric=reliability_rating)](https://sonarcloud.io/summary/new_code?id=fabioformosa_dev-rover)
[![Maintainability Rating](https://sonarcloud.io/api/project_badges/measure?project=fabioformosa_dev-rover&metric=sqale_rating)](https://sonarcloud.io/summary/new_code?id=fabioformosa_dev-rover)
[![Coverage](https://sonarcloud.io/api/project_badges/measure?project=fabioformosa_dev-rover&metric=coverage)](https://sonarcloud.io/summary/new_code?id=fabioformosa_dev-rover)

[Why dev-rover](#why-dev-rover) · [Quick start](#quick-start) · [Workflow](#workflow) · [Benefits](#what-you-get-with-dev-rover) · [Customize](#adapt-it-to-your-needs) · [Reference](docs/reference.md) · [Roadmap](#roadmap) · [Support](#support-the-project)

</div>

## Why an agentic workflow?
**Stop babysitting your coding agent. Start delegating development.**  

A coding agent can write your code. But software development is more than writing code: it's about refining ideas, defining requirements, testing, reviewing and merging and delivering changes.
If you're still orchestrating all these activities yourself, you're missing out on a significant part of what AI coding can offer. 

Furthermore, when you prompt with a coding agent you may end up in a chat that keeps you on call, forever! Questions arrive mid-implementation, decisions get buried in the thread, and you have to keep prompting for fixes, tests, and review.

**dev-rover is an agentic development workflow that takes your coding agent from an approved idea to a tested, independently reviewed change, while you stay in control.**

<div>
  <img src="docs/agentic-workflow.svg" width="480" alt="Continuous chat alternates between human and agent. With dev-rover, the human agrees on the spec, the agent handles implementation, checks and review, and the human accepts the result."/>
</div>

<div>
  <img src="docs/agentic-workflow2.svg" width="480" alt="Continuous chat alternates between human and agent. With dev-rover, the human agrees on the spec, the agent handles implementation, checks and review, and the human accepts the result."/>
</div>

<div>
  <img src="docs/agentic-workflow3.svg" width="480" alt="Continuous chat alternates between human and agent. With dev-rover, the human agrees on the spec, the agent handles implementation, checks and review, and the human accepts the result."/>
</div>

## Why dev-rover?

**Skills teach your agent how to work. dev-rover orchestrates the work itself.**

It brings skills together into a structured, repeatable development process.
- **Optimize AI costs.** Through a model/effort router, it automatically routes tasks to models with the appropriate capabilities and reasoning effort.
- **Get more done in parallel.** Execute independent work items in isolated Git worktrees and run multiple reviewers concurrently.
- **Adapt it to your environment.** Integrate your existing issue tracker (Jira, Github issues, local MD files), CI system (Jenkins, Github Actions), engineering practices and team policies.
- **Keep control.** Approve specifications and, by default, changes before they reach your main branch.

## See the difference for yourself

You don't need to change the way your team works to give dev-rover a try.

Pick an existing Git repository and a small development task. Let dev-rover handle it and evaluate the result.  
No long and boring documentation, it guides you through a setup wizard.

**[Try dev-rover → Quick Start](#quick-start)**

## Quick start

Try dev-rover on a project, it’s simple to set up. See for yourself whether it delivers tangible benefits.

Prerequisites: Node.js 24+, OpenCode v2

### 1. Install the plugin

OpenCode loads dev-rover from npm as a plugin. Add it to the
`opencode.jsonc` (or `opencode.json`) at the root of the project you want to use it on; create the
file if it isn't there yet. To enable dev-rover on every project instead, put the same entry in the
global config at `~/.config/opencode/opencode.jsonc`. OpenCode Desktop loads the GUI part from
plugins in the global config:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["dev-rover"]
}
```

From your project directory, install the required agent skills:

```sh
npx skills add addyosmani/agent-skills
```

### 2. Let the setup wizard guide you

Open OpenCode in your project and run:

```text
/dev-rover setup
```

The interactive wizard guides you through the configuration, detects your project settings and checks that everything is ready.

**Just want to try it?** Accept the defaults. You can customize everything later.

### 3. Run your first work item

Pick a small improvement and try the workflow:

```text
/dev-rover capture let's add a new menu item to the app in a way that...
/dev-rover explore new this idea is really disruptive, we may do that in a way that... what about implications?
/dev-rover plan <TASK ID>
/dev-rover run <TASK ID>
```

Use the work item ID returned by `capture` and start a fresh session for `plan` and `run`.

Approve the specification, then let dev-rover take care of implementation, testing and review.

By default, nothing is merged into your main branch without your approval.

Run `/dev-rover capture` with no description when the wish surfaces inside a plan or an explore conversation: dev-rover summarises what that session has raised, you approve the title and description, and it records one work item. It binds the session to no phase. When the tracker declares placement fields, the agent asks them in one native question before recording and the answers are listed in the approval summary.

**That's it. You've just run your first agentic development workflow.**

## Workflow

<img src="docs/workflow.png" width="900" alt="Workflow diagram"/>

**Built around the software development lifecycle. Designed for adaptability.**

dev-rover brings established software engineering practices into an agentic workflow, from planning and specification to implementation, testing, review, approval and delivery.

Rather than operating in an isolated coding session, it integrates with the tools and processes your team already uses:

- **Issue tracking systems** to plan work, store specifications and track progress throughout the development lifecycle.
- **Git worktrees** to isolate development activities and enable parallel execution.
- **CI systems** to monitor pipelines and respond to failures.
- **Independent review agents** to challenge the implementation before delivery.
- **Human approval gates** to retain control over critical decisions.

### Integrations

dev-rover comes with built-in integrations for widely used development tools:

- **Issue tracking:** Jira Cloud and GitHub Issues.
- **Continuous Integration:** Jenkins and GitHub Actions.

**Prefer a fully local workflow?** No external integrations are required. Use `local-md`, the built-in issue tracker that stores work items as Markdown files in your project's `tasks/` directory, and disable CI integration.

**Need to integrate other tools?** dev-rover is designed with a pluggable architecture. More integrations are on the [roadmap](#roadmap), but you can already build your own using the [extension mechanism](docs/reference.md#writing-an-extension), without modifying the core workflow.

### From idea to delivery

<img src="docs/workflow-work-item.png" width="900" alt="Workflow Work Item diagram"/>

dev-rover goes beyond code implementation. Its workflow also covers idea exploration, work breakdown, planning and specification refinement.

The issue tracker connects these phases, providing a persistent record of requirements, decisions, acceptance criteria and progress across agent sessions.

The workflow consists of four phases:

- [**`capture [<description>]`**](docs/reference.md#capture) (optional) - Quickly capture an idea, bug or feature request as a work item, without interrupting your current work to refine it. The session model writes a concise title and a faithful description in the tracker language, with a visible unplanned-draft notice, and the exact text is shown for approval before the work item is created. Without a description, it summarises the wish the current conversation has raised and asks the tracker's declared placement fields in one native question.

- [**`explore`**](docs/reference.md#explore) (optional) — Explore ideas, clarify requirements and break down complex initiatives into manageable work items.

- [**`plan`**](docs/reference.md#plan) — Define what to build and how to verify it. The approved specification and acceptance criteria are stored in the work item.

- [**`run`**](docs/reference.md#run) — The development phase. It turns the approved specification into a tested, independently reviewed change, coordinating development, quality checks and delivery.

Start wherever you need to. Each of the `explore`, `plan` and `run` phases runs in a fresh session, with the work item preserving context across phases.

During `run`, dev-rover works in an isolated Git worktree on a dedicated task branch, allowing you to continue working in your own checkout or run multiple independent work items in parallel.

Track execution progress with [`/dev-rover status`](docs/reference.md#commands).

### Ask about dev-rover and what changed

Run `/dev-rover bot` in a fresh session to talk about the workflow instead of starting work. It
greets you with the installed version and the changelog entries this installation has not seen, then
answers your questions from the README and the documents shipped with the package. It reads only the
installed copy, so it works offline and before a project is configured, and it starts no work item,
plan, exploration or run. `explore`, `plan`, `run` and `resume` are refused in a bot session; `bot`
is refused in a session that already hosts a phase.

The what's-new delta comes from `CHANGELOG.md`, which ships with the package and gets one section per
released version. The first bot announces only the installed version's section; a bot whose last-seen
version is older announces every section in between, newest first, then records the installed
version; an equal last-seen version answers in one line that nothing changed; a newer last-seen
version (a downgrade) announces nothing and resets to the installed version. A `-dev` build without
a changelog section, or a package without a changelog, still greets and says what is new is
unavailable. See [`/dev-rover bot`](docs/reference.md#bot).

### Adaptability as a first principle

Every project has its own development practices, quality gates, tools and policies.

dev-rover is designed around this assumption. It provides a ready-to-use development workflow with sensible defaults, while allowing you to configure its behavior throughout the lifecycle.

You can customize quality checks, model routing, parallelism, approval gates, work item templates and integrations.

Through its extension mechanisms, you can also connect unsupported tracking systems, CI tools and custom release processes.

**Adapt the workflow to your project, not your project to the workflow.**

## What you get with dev-rover

- **You spend less attention on the chat.** Settle scope and open questions up front, then switch to other work. You don’t have to keep the whole thread in your head or steer every turn, and you still get the final call by default.
- **You spend fewer tokens on routine work.** The model router judges each assignment and picks the lightest model and reasoning effort it considers adequate. It uses cheaper models for routine work and can choose a frontier model when the task warrants it, within the ceiling you set. Workers get a short brief rather than the whole chat.
- **You work with sound engineering practices.** Define what success looks like before coding, write tests first, and implement in small, verifiable increments.
- **You get a more thoroughly reviewed change.** Independent, adversarial review challenges the implementation on five axes: correctness, readability, architecture, security, and performance.
- **You get results sooner when work can run in parallel.** Reviewers run concurrently, and independent work items and multi-repo stages can do the same.
- **You make the workflow fit your project.** [Adapt checks and policies, or add an integration](#adapt-it-to-your-needs) without changing the workflow itself.

## Adapt it to your needs

Already use an in-house issue tracker (for example, an internal ticket portal with its own API)?
You can [connect it](docs/reference.md#writing-an-extension) without changing the workflow.

Want the final say on a change? Choose when the rover asks for
[human approval](docs/reference.md#run): before merging into `main`, after the local merge but
before pushing to `origin/main`, or not at all if your team allows it.

- **Command parameters.** Change a single run without editing a file: choose a drive mode, work on
  several independent issues at once, or change when the rover pauses for your approval. In OpenCode
  Desktop, a contextual help pill appears beside the composer while a `/dev-rover` command is in the
  draft; it shows each argument and flag, compares a draft value with the effective configured value,
  and can insert a value without sending the command. See the
  [commands and their parameters](docs/reference.md#commands) and
  [contextual help in OpenCode Desktop](docs/reference.md#contextual-help-in-opencode-desktop).
- **Workflow configuration.** Choose which build, test, and lint commands run and which failures
  block a merge. Give bugs and features different
  [work item templates](docs/reference.md#work-item-templates). Run independent stages in parallel
  while keeping dependent stages in order, so a library can be published before its consumers are
  updated. See the [workflow configuration reference](docs/reference.md#workflow-configuration).
- **Interoperability.** Connect an issue tracker such as Jira or GitHub Issues and a CI system such
  as Jenkins or GitHub Actions. With the [included presets](docs/integration-presets.md),
  you can map states to your Jira workflow or GitHub labels, and choose the Jenkins job or GitHub
  Actions workflow to monitor. You can also keep work items in local Markdown and run without CI.
- **Extensibility.** Connect an unsupported issue tracker or CI system by mapping the rover’s
  operations to MCP tools or CLI commands. When a mapping isn’t enough, write a TypeScript or
  JavaScript adapter for the issue tracker, CI, or release. You can also plug in your team’s release
  command or skill. See [Writing an extension](docs/reference.md#writing-an-extension).

### Where do I make changes?

Here, a **project** is a grouping of one or more repositories that share settings.

- **One run:** `/dev-rover run EPIC-7 --parallel-work-items=3` lets up to three eligible work items
  run at once. See the [command flag reference](docs/reference.md#command-flags).
- **Shared project settings:** [`/dev-rover setup`](docs/reference.md#setup) creates or updates
  `.dev-rover/config.jsonc`. Commit it to share the settings that apply across the whole project:
  its issue tracker, work item templates, approval policy, and limits.
- **Repository settings:** checks and the main branch are read from each repository (its build
  files and `origin`), so most repositories need no file. `<repo>/.dev-rover/repo.jsonc` holds only
  the exceptions—for example, test commands the build files don't state, or a required pull
  request. For a repository your team doesn't own, the project can keep them in
  `.dev-rover/repos/<repo>.jsonc`.
- **Your preferences:** use `~/.config/dev-rover/config.jsonc` for defaults across projects, such as
  your model choices, and `.dev-rover/config.local.jsonc` as your personal local project config.

### How do team settings and personal settings interact?

Suppose the team defaults to approval before merging into `main`. If it also allows approval
before pushing to `origin/main`, you can choose that in your personal local project config or use
`--human-review-point=before-push` for one run. If the team requires approval, neither a file nor
a flag can skip it.

When the same setting appears in more than one place, a later layer takes precedence:

1. Built-in defaults
2. Your user config (across projects)
3. The team’s shared project config
4. Your personal local project config (one project)
5. Repository config (only for repository-specific settings, such as test commands)
6. [Run flags](docs/reference.md#run) (one run)

Team limits apply to the final value. Use [`/dev-rover config <key>`](docs/reference.md#commands) to
see that value and where it came from, or [`/dev-rover doctor`](docs/reference.md#doctor) to check
your setup. See the [configuration schema](schema/config.schema.json) for all project settings.

## Roadmap

- **Support for more skill collections**, including Superpowers and Matt Pocock’s skills.
- **Support for more coding agents**, including Claude Code, Pi, and Codex.
- **More integrations:** Linear for issue tracking and CircleCI for CI.
- **LLM wiki integration.**

<a name="support-the-project"></a>

## Support the project ❤️

- If dev-rover is useful to you, [star it on GitHub](https://github.com/fabioformosa/dev-rover). ⭐
- Have feedback or an idea?
  [Share it in GitHub Discussions](https://github.com/fabioformosa/dev-rover/discussions).
- If you try it,
  [tell us where you got stuck](https://github.com/fabioformosa/dev-rover/issues).
- Want to help build it? See [how to contribute](CONTRIBUTING.md).
