![dev-rover banner](docs/banner.png)

# dev-rover - An Open-Source Agentic Workflow for AI-driven development

Compatibility: [OpenCode V2](https://opencode.ai/docs/). Requires [Addy Osmani’s agent skills](https://github.com/addyosmani/agent-skills) for the full workflow.

## Why an agentic workflow?
**Stop babysitting your coding agent. Start delegating development.**  

A coding agent can write your code. But software development is more than writing code: it's about refining ideas, making decisions, defining requirements, testing, reviewing and delivering changes.
If you're still orchestrating all these activities yourself, you're missing out on a significant part of what AI coding can offer.
Prompting with a coding agent, you may end up in a chat that keeps you on call, forever! Questions arrive mid-implementation, decisions get buried in the thread, and you have to keep prompting for fixes, tests, and review.

**dev-rover is an agentic development workflow that takes your coding agent from an approved idea to a tested, independently reviewed change, while you stay in control.**

<img src="docs/agentic-workflow.svg" width="680" alt="Continuous chat alternates between human and agent. With dev-rover, the human agrees on the spec, the agent handles implementation, checks and review, and the human accepts the result."/>    
<img src="docs/agentic-workflow2.svg" width="680" alt="Continuous chat alternates between human and agent. With dev-rover, the human agrees on the spec, the agent handles implementation, checks and review, and the human accepts the result."/>  
<img src="docs/agentic-workflow3.svg" width="680" alt="Continuous chat alternates between human and agent. With dev-rover, the human agrees on the spec, the agent handles implementation, checks and review, and the human accepts the result."/>  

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

## Outline ##
[Workflow](#workflow) · [Benefits](#what-you-get-with-dev-rover) · [Quick start](#quick-start) · [Customize](#adapt-it-to-your-needs) · [Reference](docs/reference.md) · [Roadmap](#roadmap) · [Support](#support-the-project)


## Workflow

```mermaid
flowchart LR
   capture["Capture (optional)<br/>Record one work item"] --> plan["Plan<br/>Write the spec in the work item"]
   capture -.->|Needs shaping| explore["Explore (optional)<br/>Shape and split work"]
   explore --> plan
   plan --> dev["Run: work on a task branch<br/>in a Git worktree"]
   dev --> qa["Test & QA<br/>(build, tests, lint)"]
   qa --> review["Adversarial review via agents"]
   review --> human["Human approval<br/>Before merging into main by default"]
   human --> push["Merge into main<br/>and push to origin/main"]
   push --> ci["CI<br/>If configured"]
   ci --> done["Done"]
   qa -.->|Failing checks| dev
   review -.->|Changes requested| dev
   ci -.->|Fix-forward| dev
```

| Connection | Why it matters | Built-in options |
|---|---|---|
| **Issue tracker** | The work item carries the approved spec, progress, and run checkpoints between sessions. The rover doesn’t have to rely on the previous chat. | [Local Markdown](docs/integration-presets.md#local-markdown), [Jira Cloud](docs/integration-presets.md#jira-cloud), [GitHub Issues](docs/integration-presets.md#github-issues) |
| **CI system (optional)** | The rover monitors CI for the commit it pushed, so it can respond to a failed build before closing the work item. | [Jenkins](docs/integration-presets.md#jenkins), [GitHub Actions](docs/integration-presets.md#github-actions) (one workflow) |

No external issue tracker? Use `local-md`, the built-in tracker that stores each work item as a
Markdown file in the project’s `tasks/` directory by default. For other tools, you can
[add an integration](docs/reference.md#writing-an-extension).

Choose how to start, then use a fresh session for each of the `explore`, `plan`, and `run` phases:

- [**`capture`**](docs/reference.md#capture) (optional) quickly records one unplanned work item
  after approval, without refining or splitting it. Plan it later, or explore it if it needs shaping.
- [**`explore`**](docs/reference.md#explore) (optional) turns an idea into a draft work item or
  breaks a large item, such as an epic, into smaller ones.
- [**`plan`**](docs/reference.md#plan) (required) defines the spec for one work item: what to build
  and how to verify it. Once approved, the spec is saved in the work item’s description.
- [**`run`**](docs/reference.md#run) implements, tests, and reviews the change using that spec.
  Check progress with [`/dev-rover status`](docs/reference.md#commands).

During `run`, the rover works on a dedicated task branch in a **Git worktree**: a separate checkout
of the same repository in its own directory. You can keep working in your checkout while the rover
edits files and runs tests in its own. When the change is ready, the rover merges it into `main`
and pushes the result to `origin/main` (or to the configured target branch).

## What you get with dev-rover

- **You spend less attention on the chat.** Settle scope and open questions up front, then switch to other work. You don’t have to keep the whole thread in your head or steer every turn, and you still get the final call by default.
- **You spend fewer tokens on routine work.** The model router judges each assignment and picks the lightest model and reasoning effort it considers adequate. It uses cheaper models for routine work and can choose a frontier model when the task warrants it, within the ceiling you set. Workers get a short brief rather than the whole chat.
- **You work with sound engineering practices.** Define what success looks like before coding, write tests first, and implement in small, verifiable increments.
- **You get a more thoroughly reviewed change.** Independent, adversarial review challenges the implementation on five axes: correctness, readability, architecture, security, and performance.
- **You get results sooner when work can run in parallel.** Reviewers run concurrently, and independent work items and multi-repo stages can do the same.
- **You make the workflow fit your project.** [Adapt checks and policies, or add an integration](#adapt-it-to-your-needs) without changing the workflow itself.

## Quick start

Try dev-rover on a project—it’s simple to set up. See for yourself whether it delivers tangible benefits.

You’ll need Node.js 24+, a working model in OpenCode, and a Git repo with an `origin` that allows direct pushes to the target branch. No external tracker or CI setup is needed.

1. **Install from a local checkout.**

   ```sh
   git clone https://github.com/fabioformosa/dev-rover.git
   cd dev-rover
   npm install
   ```

   In the project’s `opencode.jsonc`, append the checkout path to `plugins`:

   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": ["/absolute/path/to/dev-rover"]
   }
   ```

   From the project directory, install the required skills:

   ```sh
   npx skills add addyosmani/agent-skills
   ```

2. **Configure the project** in OpenCode:

   ```text
   /dev-rover setup
   ```

   Look for **dev-rover setup started** in the chat, then answer the form in the same session.
   Choose the first option, **Full setup: all options (Recommended)**, to go through every
   section. To skip the questions and accept the detected defaults, choose **Review and save**,
   then **Save and run doctor**.
   You don't enter test or build commands: each run reads them from the repository's build
   files—for example, `./gradlew check` (`gradlew.bat check` on Windows)—and its main branch
   from `origin`. Pin different ones in `.dev-rover/repo.jsonc` only if needed. After you confirm, the
   [`doctor`](docs/reference.md#doctor) report ends with what to fix and how. Run setup again
   to change one section or work through warnings.

   **No form in Desktop?** Run `/dev-rover setup chat` in the same session and follow the
   numbered prompts. To skip the wizard entirely, run `/dev-rover init` and then
   `/dev-rover doctor`.

3. **Try a small change.** Capture it, then start a **new session for each phase** and pass the
   [work item ID](docs/reference.md#work-item-ids) to `plan` and `run`:

   ```text
   /dev-rover capture Add one usage example to the README
   /dev-rover plan <ID>
   /dev-rover run <ID>
   ```

   Approve the captured item and spec, then confirm the run. If the work needs shaping or splitting
   first, use `explore` instead. To preview the result without pushing to `origin/main`, decline
   approval to merge into `main`.

See the [setup guide](docs/getting-started.md) for troubleshooting and integration examples.

## Adapt it to your needs

Already use an in-house issue tracker (for example, an internal ticket portal with its own API)?
You can [connect it](docs/reference.md#writing-an-extension) without changing the workflow.

Want the final say on a change? Choose when the rover asks for
[human approval](docs/reference.md#run): before merging into `main`, after the local merge but
before pushing to `origin/main`, or not at all if your team allows it.

- **Command parameters.** Change a single run without editing a file: choose a drive mode, work on
  several independent issues at once, or change when the rover pauses for your approval. See the
  [commands and their parameters](docs/reference.md#commands).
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

- **npm registry release** so you can install without a local checkout.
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
