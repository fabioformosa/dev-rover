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

| Less babysitting | Faster delivery | Engineering quality | Token optimization |
| :--- | :--- | :--- | :--- |
| Reclaim your time and attention. | Run independent tasks in parallel. | Make best practices part of the workflow. | Use the right model and reasoning effort for each job. |

Imagine asking your coding agent to implement a feature. It writes the code, but you still find yourself prompting it:

> Now write the tests. Run them. Fix the failures. Review the changes. Address the review findings. Check the CI build.

Skills can improve each of these steps, but they do not necessarily take over the coordination between them.

With dev-rover, approve the specification and let the workflow coordinate development, checks, independent review and rework. While it runs, you can work on something else or delegate another task. You retain the final say on what gets merged.

<!-- TODO: Add a short real-world demo here, showing an actual work item from specification approval through implementation, review and final approval. -->
<!-- TODO: Add a link to a documented real-world run with measured human attention, elapsed time, model usage and review findings. -->

## What do you want from your coding agent?

Different developers have different constraints. Use the same workflow without adopting the same tools, policies or level of automation.

### Deliver more without spending your day chatting with AI

**For independent developers, freelancers and small teams.** Agree on a specification, delegate implementation and review, and get back to other work. Keep work items in local Markdown if you don't need an external tracker. Run independent tasks in parallel without blocking your own checkout.

### Move faster without giving up human review

**For developers and teams that care about quality.** Let agents implement, test and challenge changes independently, while retaining the final decision. Require approval before merge or use a pull request workflow with manual merging. Automation does not have to mean automatic acceptance.

### Make AI development fit your engineering standards

**For tech leads, platform engineers and enterprise teams.** Integrate Jira, Jenkins or GitHub, share configuration, define quality gates and enforce team limits on approval and execution settings. Coordinate changes across repositories and extend the workflow to fit internal tools and release processes.

<!-- TODO: Insert the scenario illustration here once added to docs/. -->

## Match the workflow to the task

A small bug fix does not need the same orchestration as a cross-repository feature.

- **Small, well-defined changes:** start from an existing work item or capture a short description, approve a focused plan and run it. Skip optional exploration. Use the default `eco` drive mode or select the reviewers appropriate to the task, within team limits.
- **Complex initiatives:** explore alternatives, break the work into dependent or independent items, coordinate multiple repositories and run independent work concurrently. Allow more capable models when needed.

dev-rover introduces **model routing** to select different models and reasoning efforts depending on the job: development, review, coordination or repair. The [drive mode](docs/reference.md#run) sets the maximum capability the router can use: `eco`, `cruise` or `expedition`. Use `manual` to retain the session model instead. Configure reviewer roles, review gates and maximum rework attempts. Workers receive focused briefs, and successful local checks are reused when the files have not changed.

The aim is to spend AI resources where they add value, not to apply maximum reasoning and review to every task. Planning and review still have a cost; actual token usage depends on the task, models and configuration.

<!-- TODO: Insert the task complexity illustration here once added to docs/. -->

The workflow is not tied to an application language. Configure checks for your stack, whether you work on a web app, a Java backend, Python services or infrastructure as code. npm, Maven, Gradle and explicit Makefile test targets can be detected; other checks can be configured.

**Current compatibility:** [OpenCode v2](https://opencode.ai/docs/) and [Addy Osmani's agent skills](https://github.com/addyosmani/agent-skills) for the full workflow. Other agents and skill collections are on the [roadmap](#roadmap).

**[Try dev-rover → Quick start](#quick-start)**

## Quick start

You need OpenCode v2 with a working model, Git and a repository with an accessible `origin` and target branch. For your first experiment, use a remote you control. No external issue tracker or CI integration is required.

**1. Install the plugin**

Add dev-rover to your project's `opencode.jsonc` (or `opencode.json`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["dev-rover"]
}
```

OpenCode loads the plugin from npm. To enable it across projects, use `~/.config/opencode/opencode.jsonc`. OpenCode Desktop loads the GUI part from the global plugin configuration.

Install the required agent skills from your project directory:

```sh
npx skills add addyosmani/agent-skills
```

**2. Set up dev-rover**

Open OpenCode in your project and run:

```text
/dev-rover setup
```

Follow the wizard. For a first experiment, keep the default approval policy, use the local Markdown tracker and disable external CI integration.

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

## Workflow

<img src="docs/workflow.png" width="900" alt="Workflow diagram"/>

**Built around the software development lifecycle. Designed for adaptability.**

The workflow connects idea exploration, specification, implementation, testing, review, approval and delivery. The issue tracker preserves requirements, decisions, acceptance criteria and progress across agent sessions.

### From idea to delivery

<img src="docs/workflow-work-item.png" width="900" alt="Workflow Work Item diagram"/>

| Phase | Purpose |
| --- | --- |
| [`capture`](docs/reference.md#capture) (optional) | Record an idea, bug or feature request as a work item without interrupting your current work to refine it. |
| [`explore`](docs/reference.md#explore) (optional) | Explore ideas, clarify requirements and break down complex initiatives into manageable work items. |
| [`plan`](docs/reference.md#plan) | Define what to build and how to verify it. Approve the specification and acceptance criteria before implementation. |
| [`run`](docs/reference.md#run) | Turn the approved specification into a tested, independently reviewed change, coordinating quality checks and delivery. |

Start wherever you need to. If a work item already exists in your tracker, you can start from planning. Each `explore`, `plan` and `run` phase runs in a fresh session, with the work item preserving context across phases.

When a new idea emerges during a planning or exploration conversation, run `/dev-rover capture` without a description to capture it without leaving that conversation. You approve the proposed title and description before the work item is created.

### What happens during a run?

- **Isolated execution:** dev-rover works on a dedicated task branch in a Git worktree.
- **Implementation and verification:** development is coordinated around the approved specification, with configured build, test and lint checks.
- **Independent review:** reviewers challenge the implementation across five axes: correctness, readability, architecture, security and performance.
- **Delivery:** the workflow coordinates delivery according to your configured approval policy, repository settings and CI integration.

Independent work items can run concurrently. Multi-repository stages can also run in parallel when independent, or in order when one depends on another.

### Engineering best practices, built into the workflow

The workflow encourages specification before implementation, explicit acceptance criteria, test-first development, small verifiable increments and independent review. Instead of remembering to request each practice in every conversation with your AI coding agent, make it part of the repeatable development process. Configure build, test and lint gates to match your repository.

### Staying in control

By default, dev-rover pauses for human approval before merging into the main branch. You can configure a different approval point if your team allows it, including approval before pushing to `origin/main`.

Repository settings can require a pull request. In the supported GitHub PR mode, dev-rover opens or reuses a PR, waits for you to merge it manually, and continues with `/dev-rover resume <ID>`. It does not push directly to the target branch in this mode. See [branch CI and pull requests](docs/reference.md#branch-ci-and-pull-requests). Team policies can prevent personal configuration and run flags from bypassing mandatory approval. Existing Git permissions and branch protection remain relevant; Git worktrees isolate working copies, not agent permissions.

AI review is an additional quality check, not a guarantee of correctness or a replacement for required human review.

See the [run reference](docs/reference.md#run) and [workflow configuration](docs/reference.md#workflow-configuration) for execution and delivery options.

### When something goes wrong

The engine advances the workflow and enforces approval points; agent sessions perform assigned development, review and repair work. Failed checks and review findings can trigger bounded rework. Stop a run with `/dev-rover stop <ID>` and continue from its last checkpoint with [`/dev-rover resume <ID>`](docs/reference.md#resume). See [run flags](docs/reference.md#run) for retry limits and CI failure policies.

<!-- TODO: Add a tested permissions and recovery guide with concrete failure examples. -->

## Integrations

Use the tools you already have, or keep work tracking local.

| Capability | Built-in options |
| --- | --- |
| Issue tracking | Local Markdown (`local-md`), GitHub Issues, Jira Cloud |
| Continuous integration | GitHub Actions, Jenkins, or disabled |
| Coding agent | OpenCode v2 |
| Engineering skills | Addy Osmani's agent skills |

The local tracker stores work items as Markdown files in your project's `tasks/` directory. No external tracker or CI integration is necessary for this mode. Model access still depends on your OpenCode configuration.

With the [included integration presets](docs/integration-presets.md), you can map states to your Jira workflow or GitHub labels and select the Jenkins job or GitHub Actions workflow to monitor.

Need another integration? Connect unsupported trackers, CI systems and release processes through the [extension mechanism](docs/reference.md#writing-an-extension), using MCP tools, CLI commands or TypeScript/JavaScript adapters where applicable.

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
- `/dev-rover doctor`: check your setup.
- `/dev-rover config <key>`: inspect an effective configuration value and where it came from.
- `/dev-rover status`: track execution progress.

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
