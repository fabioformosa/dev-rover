<div align="center">

![dev-rover banner](docs/banner.png)

# Dev Rover

**From AI-assisted coding to agentic software engineering.**

An open-source development workflow for coding agents.

**Delegate development. Stay in control.**

[![Quality gate status](https://sonarcloud.io/api/project_badges/measure?project=fabioformosa_dev-rover&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=fabioformosa_dev-rover)
[![Security Rating](https://sonarcloud.io/api/project_badges/measure?project=fabioformosa_dev-rover&metric=security_rating)](https://sonarcloud.io/summary/new_code?id=fabioformosa_dev-rover)
[![Reliability Rating](https://sonarcloud.io/api/project_badges/measure?project=fabioformosa_dev-rover&metric=reliability_rating)](https://sonarcloud.io/summary/new_code?id=fabioformosa_dev-rover)
[![Maintainability Rating](https://sonarcloud.io/api/project_badges/measure?project=fabioformosa_dev-rover&metric=sqale_rating)](https://sonarcloud.io/summary/new_code?id=fabioformosa_dev-rover)
[![Coverage](https://sonarcloud.io/api/project_badges/measure?project=fabioformosa_dev-rover&metric=coverage)](https://sonarcloud.io/summary/new_code?id=fabioformosa_dev-rover)

[Why dev-rover](#why-dev-rover) · [Quick start](#quick-start) · [Workflow](#workflow) · [Integrations](#integrations) · [Customize](#adapt-it-to-your-needs) · [Reference](docs/reference.md) · [Roadmap](#roadmap) · [Support](#support-the-project)

</div>

## Why an agentic workflow?

**Stop babysitting your coding agent. Start delegating development.**

Your coding agent can implement a feature. But how often do you find yourself staying in a conversation with your AI coding agent to answer questions, request tests, review changes, fix regressions and deal with build failures?

The agent writes the code, but you are still orchestrating the work.

Software development is more than coding. It involves refining ideas, defining requirements, testing, reviewing and delivering changes. What if you could delegate much of that process, rather than just the implementation?

**dev-rover is an agentic development workflow that takes your coding agent from an approved idea to a tested, independently reviewed change, while you stay in control.**

<div>
  <img src="docs/agentic-workflow.svg" width="480" alt="Continuous chat alternates between human and agent. With dev-rover, the human agrees on the spec, the agent handles implementation, checks and review, and the human accepts the result."/>
</div>

<div>
  <img src="docs/agentic-workflow2.svg" width="480" alt="Human and agent interactions during development."/>
</div>

<div>
  <img src="docs/agentic-workflow3.svg" width="480" alt="Agentic development with human control."/>
</div>

## Why dev-rover?

**Skills teach your agent how to work. dev-rover orchestrates the work itself.**

**Imagine asking your coding agent to implement a feature.** It writes the code, but you still find yourself prompting it:

> Now write the tests. Run them. Fix the failures. Review the changes. Address the review findings. Check the CI build.

Skills can improve each of these steps, but they do not necessarily take over the coordination between them.

With dev-rover, approve the specification and let the workflow coordinate development, checks, independent review and rework. While it runs, you can work on something else or delegate another task. You retain the final say on what gets merged.

| Less babysitting | Faster delivery | Engineering quality | Token optimization |
| :--- | :--- | :--- | :--- |
| Reclaim your time and attention. | Run independent tasks in parallel. | Make best practices part of the workflow. | Use the right model and reasoning effort for each job. |

<!-- TODO: Add a short real-world demo here, showing an actual work item from specification approval through implementation, review and final approval. -->
<!-- TODO: Add a link to a documented real-world run with measured human attention, elapsed time, model usage and review findings. -->

## Workflow at a glance

<img src="docs/workflow.png" width="900" alt="Workflow diagram"/>

<img src="docs/workflow-work-item.png" width="900" alt="Workflow Work Item diagram"/>

[See what happens during a run](#what-happens-during-a-run)

## One workflow, different needs

Different developers have different constraints. The dev-rover workflow adapts to yours.

- **Individual developers & small projects:** keep work items in local Markdown when you don't need an external issue tracker, and run independent tasks in parallel without blocking your checkout.
- **Enterprise teams:** fit more complex Git workflows, with human approval before merge or pull requests, and integrate Jira, Jenkins, GitHub, GitLab or Bitbucket.
- **Tech leads & corporate teams:** define quality gates before merge and enforce team limits on approval and execution settings. Coordinate changes across repositories and extend the workflow for internal tools and release processes.

<!-- TODO: Insert the scenario illustration here once added to docs/. -->
<!-- TODO: Insert the task complexity illustration here once added to docs/. -->

## How dev-rover works for you

- **Token-aware model routing:** a built-in model router picks a model and reasoning level for each job to manage token spend. Set a [drive mode](docs/reference.md#run) to cap model capability, or choose `manual` to keep your session model.
- **Any engineering stack:** use the same workflow for web, backend or platform engineering, with checks tailored to your stack.
- **Best practices built in:** spec-driven development, loop engineering and independent code review come standard. Enforce your team's requirements with quality gates and approval policies without having to build your own workflow.

**Current compatibility:** [OpenCode 2.6.4 or newer](https://opencode.ai/docs/) (minimum supported version: 2.6.4) and [Addy Osmani's agent skills](https://github.com/addyosmani/agent-skills) for the full workflow. Other agents and skill collections are on the [roadmap](#roadmap).

**[Try dev-rover → Quick start](#quick-start)**

## Quick start

You need OpenCode 2.6.4 or newer with a working model, Git and a repository with an accessible `origin` and target branch. Older OpenCode releases are not supported. For your first experiment, use a remote you control. No external issue tracker or CI integration is required.

**1. Install the plugin**

Add dev-rover to your project's `opencode.jsonc` (or `opencode.json`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["dev-rover"]
}
```

OpenCode loads the plugin from npm. To enable it across projects, use `~/.config/opencode/opencode.jsonc`. OpenCode Desktop 2.6.4 loads the Psychoscript help plugin from the package's `./gui-experimental` manifest through the global plugin configuration; there is no GUI build step.

Install the required agent skills from your project directory:

```sh
npx skills add addyosmani/agent-skills
```

**2. Set up dev-rover**

Open OpenCode in your project and run:

```text
/dev-rover setup
```

Follow the wizard. For a first experiment, keep the default approval policy, use the local Markdown issue tracker and disable external CI integration.

**3. Plan and run a task**

Use an existing work item or capture a new one, for example:

```text
/dev-rover capture Add CSV export to the users table
```

Approve the work item and use its ID. In a fresh session, run:

```text
/dev-rover plan <TASK ID>
```

Approve the specification, then start another fresh session:

```text
/dev-rover run <TASK ID>
```

dev-rover coordinates implementation, testing and independent review in a separate Git worktree. By default, you approve the result before it is merged.

See the [full list of commands](docs/reference.md#commands) for exploration, progress tracking, configuration and more.

**Don't want to learn another tool? Just ask the rover.**

Open a fresh session and run:

```text
/dev-rover bot
```

Ask in natural language how to get started, configure your workflow or use a command. The bot uses the documentation shipped with your installed version and can explain what changed after an update.

To open the local visual surface, run `/dev-rover-ui` in any session. It starts a loopback-only server, prints a one-time sign-in URL and opens your default browser without starting a model turn. The UI ships with the package, needs no frontend tooling, and opens the Projects home: add local Git repositories or multi-repository hub folders through the host's native folder dialog (Choose folder in the Add-project modal) or the typed-path fallback, inspect canonical path, kind, repository count, depth and configuration presence before confirming, filter your personal list in `projects.json` and switch the active project from the top bar; adding a folder runs bounded inspection off the OpenCode plugin event loop so any folder returns a normal result or structured error without crashing or reloading the plugin, the in-browser folder browser was removed, and if the local server stops or the plugin reloads the UI replaces the shell with a full-screen "Local server unavailable" recovery screen telling you to run `/dev-rover-ui` again and open the fresh sign-in link. All settings opens the editable inventory of every supported setting with its effective value, default baseline, exact source, constraints, consequences and provenance across the Global, Project, Local and Repo layers, with live draft preview, review, diff and confirmed save; secrets stay redacted, unconfigured projects show the defaults inventory and hubs prompt for an explicit repository selection. Workflow opens the five-tab visual designer (Run, PR review, Plan, Capture and Explore) derived server-side from the effective configuration of the shared draft, with lanes, ordered and conditional steps, feedback loops, the draggable and keyboard-movable human checkpoint, a provenance lens, real-key side-panel controls and creation shapes for unconfigured projects, all updating live without saving and going through the same preview and save flow. Its Rehearse a run drawer simulates one work item from the current unsaved draft across server-provided route fixtures and scenarios, playing a deterministic logical-tick timeline with active-step and feedback-loop highlighting on the diagram, leg/repository log context, retry and budget accounting and the final outcome (done, stopped with the real engine reason, or waiting for a manual pull-request merge); an invalid or inapplicable draft blocks rehearsal with structured issues or reasons and setting links without starting a run, saving, writing files or calling model, Git, forge, tracker, CI or release services. Repos lists every discovered repository (the root entry and hub children) with origin, path, kind, effective and detected target branch, detected and configured checks with per-check source, worktree hook, repository/hub overrides and exact owning files, and links repository-specific configuration problems to their setting or read-only layer; discovery settings, target branch, merge-mode tightening, checks, the worktree hook and other repository-schema overrides edit the shared draft/preview/save flow with JSONC-preserving multi-file previews, 409 conflict recovery, explicit hub override mode and layered resets. Connect opens the **Discovered in OpenCode** panel: MCP servers with
connection/sign-in status, tools and required-by context, installed and missing agent skills, model providers/models with configured
drive-mode and router references marked offered or not, and missing prerequisites with actionable guidance, refreshed on demand through
`GET /api/projects/<projectId>/discovery` and `POST /api/projects/<projectId>/discovery/refresh`. The Tracker, Forge / git hosting, CI and Release
cards edit only each port's `adapter` and `options` in `.dev-rover/config.jsonc` from the shared integration catalog, including custom presets found in
`.dev-rover/adapters/` and configured `adapters` locations, with metadata-driven fields, conditional visibility, a raw JSON options editor, reset-to-inherited,
undo after an adapter switch, inline validation, review-and-save with 409 conflict handling, safe read-only connection tests and badges derived from
discovery. Sign-in, credentials and MCP server configuration stay in OpenCode; dev-rover never stores or returns resolved secrets. Work items opens Lifecycle and Templates tabs: Lifecycle maps the six real logical states (`draft`, `ready`, `in_progress`, `in_review`, `done`, `blocked`) to readable effective tracker states with explicit `null` shown as comment-only and inherited values distinguished, separate controls for `tracker.entry_states`, `tracker.finished_states`, `explore.target_state`, `plan.entry_states` and `plan.target_state`, read-only `explored` and `planned` derived steps, free-text tracker state inputs suggesting the configured `tracker.states` values with an explicit note that the selected integration cannot enumerate statuses, integration guidance from the shared catalog, disabled mockup-only modes with explanations and loader property-level validation that blocks save until fixed. Templates lists the eight shipped built-ins read-only and every project Markdown file under `.dev-rover/` (including outside `templates/`) with paths, usage and revisions; it previews draft Markdown server-side with the real parser and plan-scoped acceptance-criteria rule, creates new templates only at `.dev-rover/templates/<safe-name>.md`, creates overrides that re-point referencing keys atomically, resets or removes templates only when unreferenced (reporting remaining references otherwise), and edits the real `plan.templates` and `explore.templates` assignment keys with reset, `null` and required `*` semantics. Every change goes through the shared draft, review modal with exact config and Markdown diffs and per-file revisions, explicit confirmation, atomic multi-file save, 409 conflict handling preserving the draft, post-save reload and doctor; shipped templates and the tracker are never changed. Doctor opens the graphical doctor view with the same findings and suggested actions as `/dev-rover doctor`, separated into blocking errors and warnings, actionable navigation to the matching configuration property in All settings, separate informational discovery panels, a Re-run action and a header health badge with error and warning counts refreshed after Re-run and after a configuration save.

## Workflow

**Built around the software development lifecycle. Designed for adaptability.**

The workflow connects idea exploration, specification, implementation, testing, review, approval and delivery. The issue tracker preserves requirements, decisions, acceptance criteria and progress across agent sessions.

### From idea to delivery

| Phase | Purpose |
| --- | --- |
| [`/dev-rover capture`](docs/reference.md#capture) (optional) | Record an idea, bug or feature request as a work item without interrupting your current work to refine it. |
| [`/dev-rover explore`](docs/reference.md#explore) (optional) | Explore ideas, clarify requirements and break down complex initiatives into manageable work items. |
| [`/dev-rover plan`](docs/reference.md#plan) | Define what to build and how to verify it. Approve the specification and acceptance criteria before implementation. |
| [`/dev-rover run`](docs/reference.md#run) | Turn the approved specification into a tested, independently reviewed change, coordinating quality checks and delivery. |

Start wherever you need to. If a work item already exists in your issue tracker, you can start from planning. Each `explore`, `plan` and `run` phase runs in a fresh session, with the work item preserving context across phases.

When a new idea emerges during a planning or exploration conversation, run `/dev-rover capture` without a description to capture it without leaving that conversation. You approve the proposed title and description before the work item is created.

### What happens during a run?

1. **Start from an issue.** Pass its ID to [`/dev-rover run <ID>`](docs/reference.md#run). dev-rover reads the approved spec and creates a task branch in a separate Git worktree, so independent issues can run in parallel without touching your checkout.
2. **Implement and verify.** The developer agent follows the spec using test-driven development and small increments. dev-rover then runs the configured build, test, lint and quality checks, such as a SonarQube gate.
3. **Review and rework.** Up to three independent reviewers cover code quality and correctness, security, and test coverage. By default, `MUST-FIX` findings send the change back to development. Failed checks and configured task-branch CI also trigger fixes and rechecks, within retry limits.
4. **Control what merges.** By default, you approve before merging into `main`. You can approve before pushing to `origin/main` instead, or rely on the automated reviews if team policy allows skipping human approval. In [pull request mode](docs/reference.md#branch-ci-and-pull-requests), dev-rover opens or reuses a PR or merge request; you merge it and run `/dev-rover resume <ID>`.
5. **Verify after merge.** Once the change lands on `main`, dev-rover polls the CI pipeline if configured. On failure it can stop or attempt a limited number of fixes in direct-merge mode, depending on policy.

[Configure the workflow](docs/reference.md#workflow-configuration) to choose which checks, review gates and approvals block delivery. The engine enforces those steps; agents still use the applicable skills, including your custom skills. Independent repository stages can run in parallel; dependent stages run in order.

Stop with `/dev-rover stop <ID>` and continue from the last checkpoint with [`/dev-rover resume <ID>`](docs/reference.md#resume).

<!-- TODO: Add a tested permissions and recovery guide with concrete failure examples. -->

## Integrations

Use the tools you already have, or keep work tracking local.

| Capability | Built-in options |
| --- | --- |
| Issue tracking | Local Markdown (`local-md`), GitHub Issues, Jira Cloud |
| Continuous integration | GitHub Actions, Jenkins, or disabled |
| Pull requests | GitHub, Bitbucket Cloud, GitLab.com |
| Coding agent | OpenCode 2.6.4+ |
| Engineering skills | Addy Osmani's agent skills |

The local issue tracker stores work items as Markdown files in your project's `tasks/` directory. No external issue tracker or CI integration is necessary for this mode. Model access still depends on your OpenCode configuration.

With the [included integration presets](docs/integration-presets.md), you can map states to your Jira workflow or GitHub labels, select the Jenkins job or GitHub Actions workflow to monitor, and read, review, comment on or decide pull requests on GitHub, Bitbucket Cloud and GitLab.com.

Need another integration? Connect unsupported issue trackers, CI systems and release processes through the [extension mechanism](docs/reference.md#writing-an-extension), using MCP tools, CLI commands or TypeScript/JavaScript adapters where applicable.

## Adapt it to your needs

**Adapt the workflow to your project, not your project to the workflow.**

Every project has its own engineering practices, tools, quality gates and policies. dev-rover provides a ready-to-use workflow with sensible defaults, while allowing you to customize its behavior throughout the lifecycle.

| Customize | Examples |
| --- | --- |
| Quality checks | Build, test and lint commands; failures that block merging |
| Model routing | Model choices and reasoning-effort limits |
| Parallelism | Concurrent work items and independent multi-repository stages |
| Approval | Before merge, before push, or no approval where team policy allows |
| Work items | Different templates for bugs and features |
| Integrations | Issue trackers, CI systems and release commands or skills |

For example, run up to three eligible work items in parallel:

```text
/dev-rover run EPIC-7 --parallel-work-items=3
```

### Configuration for individuals and teams

A project can group one or more repositories that share settings.

- **Project settings:** `.dev-rover/config.jsonc`: shared workflow, integrations, templates and team policies. Managed through `/dev-rover setup`.
- **Repository settings:** `<repo>/.dev-rover/repo.jsonc`: repository-specific exceptions, such as test commands or a required pull request. For repositories your team does not own, use `.dev-rover/repos/<repo>.jsonc` in the project.
- **Personal settings:** `~/.config/dev-rover/config.jsonc` and `.dev-rover/config.local.jsonc`: your cross-project and local preferences.
- **Run flags:** override permitted settings for an individual execution.

Most repositories need no repository-specific configuration: dev-rover reads checks and main-branch information from build files and `origin`. Team limits apply to the effective configuration, regardless of personal settings or run flags.

Configuration precedence, from lowest to highest: built-in defaults, user configuration, shared project configuration, personal project configuration, repository-specific configuration (for repository settings), and run flags. Team limits still apply to the final value.

See the [configuration reference](docs/reference.md#workflow-configuration), [configuration schema](schema/config.schema.json) and [command flags](docs/reference.md#run) for details.

## Questions and troubleshooting

- `/dev-rover bot`: ask questions about the installed version, workflow and recent changes, without starting a work item. It uses the documentation shipped with the package.
- `/dev-rover-ui`: open the embedded local UI on a loopback-only server. It prints a complete one-time URL, opens your default browser best-effort and starts no model turn; the Projects home manages your local project registry and top-bar switcher. See the [local UI reference](docs/reference.md#local-ui).
- `/dev-rover doctor`: check your setup; the local UI Doctor screen shows the same findings with actionable links and a header health badge.
- `/dev-rover config <key>`: inspect an effective configuration value and where it came from.
- `/dev-rover status`: track execution progress.
- `/dev-rover pr <number|url> [decide]`: read a pull request of this repository, whoever opened it, see where its work stands, and have it explained in seven comparable parts ending with the four actions that come next. `decide` asks for one verdict behind a confirmation (approve, request changes, comment, merge or close) instead of the explanation; after the head moved past an earlier verdict it offers the actions again. Choosing "Go on with the reviewers" records the choice and runs the configured reviewers and coordinator on that head in the same turn, returning the review report and the publish follow-up for chat; the same review also runs after a later `/dev-rover pr` when the recorded choice matches the live head. It reviews the head in a throw-away worktree and shows the verdicts and the must-fix, writing nothing to the pull request; a head already reviewed is skipped without running reviewers or creating a worktree. `/dev-rover pr <number|url> publish <selection>` then publishes the approved must-fix as one review on that head: the findings whose line is inside the change as inline comments, the rest in the review body, and the exact texts confirmed before anything is posted. The selection is the finding numbers (`1,3`), `<n>: <text>` to rewrite one, or `summary only`. `/dev-rover pr <number|url> reply [<selection>]` answers the new comments: each is shown with what it asks and what it answers, the session's model drafts a reply, and after you confirm the exact texts dev-rover posts them under `**dev-rover** · on behalf of @<your login>` — in the thread, or as a general comment naming the comment it answers; `skip <numbers>` dismisses an entry instead.

OpenCode Desktop also provides [contextual command help](docs/reference.md#contextual-help-in-opencode-desktop) beside the composer.

For the full [command reference](docs/reference.md#commands), [command flags](docs/reference.md#command-flags), [work item templates](docs/reference.md#work-item-templates), configuration options and extension documentation, see the [reference](docs/reference.md).

## Roadmap

- Support for more skill collections, including Superpowers and Matt Pocock's skills.
- Support for more coding agents, including Claude Code, Pi and Codex.
- More integrations: Linear for issue tracking and CircleCI for CI.
- LLM wiki integration.

## Support the project ❤️

- If dev-rover is useful to you, [star it on GitHub](https://github.com/fabioformosa/dev-rover). ⭐
- Have feedback or an idea? [Share it in GitHub Discussions](https://github.com/fabioformosa/dev-rover/discussions).
- If you try it, [tell us where you got stuck](https://github.com/fabioformosa/dev-rover/issues).
- Want to help build it? See [how to contribute](CONTRIBUTING.md).

dev-rover is open-source software licensed under the [Mozilla Public License 2.0 (MPL-2.0)](LICENSE).
