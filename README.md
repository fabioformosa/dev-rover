![dev-rover banner](docs/banner.png)

# dev-rover — An Open-Source Agentic Workflow for AI Coding

Compatibility: [OpenCode V2](https://opencode.ai/docs/). Requires [Addy Osmani’s agent skills](https://github.com/addyosmani/agent-skills) for the full workflow.

## Why should we use an agentic workflow?
**Prompting with a coding agent, you may end up in a chat that keeps you on call, forever!** Questions arrive mid-implementation, decisions get buried in the thread, and you have to keep prompting for fixes, tests, and review.

**dev-rover turns that chat into a well-designed workflow where you take decisions and stay in control while the coding agent speeds up.** Agree on scope and acceptance criteria up front. Then step away while dev-rover implements, tests, and gets the change independently reviewed. By default, you approve the merge.

<img src="docs/human-agent-workflow.png" width="680" alt="Continuous chat alternates between human and agent. With dev-rover, the human agrees on the spec, the agent handles implementation, checks and review, and the human accepts the result.">


## Outline ##
[Workflow](#workflow) · [Benefits](#what-you-get-with-dev-rover) · [Get started](#get-started) · [Customize](#adapt-it-to-your-team) · [Roadmap](#roadmap) · [Support](#support-the-project)


## Workflow

```mermaid
flowchart LR
   spec["Spec Defining +<br/>Scope + acceptance criteria"] --> plan["Plan<br/>& track in work items"]
   plan --> dev["Dev Phase<br/>(w/ git worktree)"]
   dev --> qa["Test & QA<br/>(build, tests, lint)"]
   qa --> review["Adversarial review via agents"]
   review --> ci["CI<br/>If configured"]
   ci --> human["Human approval & merge to main branch"]
   human --> done["Done"]
   qa -.->|Failing checks| dev
   review -.->|Changes requested| dev
   ci -.->|Fix-forward| dev
```

| Connect | Built in / preset | Via a custom adapter |
|---|---|---|
| **Work items** | Markdown, Jira | GitHub Issues |
| **CI** | Jenkins | GitHub Actions |

**`explore` → `plan` → `run`.** Shape or split an idea (optional), agree on the spec (required), then launch. Like a rover mission, you plan before launch and check progress on the status board. Use a fresh session for each phase; the work item holds the decisions and the run checkpoint.

## What you get with dev-rover

- **You spend less attention on the chat.** Settle scope and open questions up front, then switch to other work. You don’t have to keep the whole thread in your head or steer every turn, and you still get the final call by default.
- **You spend fewer tokens on routine work.** The model router judges each assignment and picks the lightest model and reasoning effort it considers adequate. It uses cheaper models for routine work and can choose a frontier model when the task warrants it, within the ceiling you set. Workers get a short brief rather than the whole chat.
- **You work with sound engineering practices.** Define what success looks like before coding, write tests first, and implement in small, verifiable increments.
- **You get a more thoroughly reviewed change.** Independent, adversarial review challenges the implementation on five axes: correctness, readability, architecture, security, and performance.
- **You get results sooner when work can run in parallel.** Reviewers run concurrently, and independent work items and multi-repo stages can do the same.
- **You make the workflow fit your team.** [Adapt templates, checks, policies, and integrations](#adapt-it-to-your-team) without rebuilding the workflow.

## Get started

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

2. **Generate and verify the config** in OpenCode:

   ```text
   /dev-rover init
   /dev-rover doctor
   ```

   `init` sets up Markdown work items and detects checks. Review the target branch and check commands before running.

3. **Try a small change.** Start a **new session for each command** and pass the ID from `explore` to `plan` and `run`:

   ```text
   /dev-rover explore new Add one usage example to the README
   /dev-rover plan <ID>
   /dev-rover run <ID>
   ```

   Approve the draft and spec, then confirm the run. To preview the result without pushing, decline the merge.

See the [setup guide](docs/getting-started.md) for troubleshooting and integration examples.

## Adapt it to your team

Start with the defaults. Swap the parts you need without rebuilding the workflow.

| Customize | What you can change |
|---|---|
| **Specs and task flow** | Explore templates for initiatives and drafts, plan templates by work item type, tracker states, acceptance criteria requirements, and which types group multiple work items. |
| **Models and effort** | Map models and reasoning effort to `eco`, `cruise`, and `expedition`; set the router model and escalation rules, or use `manual`. |
| **Checks and approval** | Set check commands and when they run, choose reviewers and which findings block progress, cap rework, and decide where human approval is required, including whether to pause at every stage of multi-repo work. |
| **Git and CI** | Set the target branch, branch and commit naming, worktree location, merge strategy, cleanup, and what to do when CI fails. |
| **Trackers, CI, and releases** | Keep Markdown or use presets such as Jira and Jenkins. Add integrations through MCP tools, CLI commands, or script adapters. Use your own release command or skill. |
| **Multi-repo work and parallelism** | Define a repository catalog and an ordered route, release a dependency before its consumers, and set concurrency for work items, independent stages, or repositories in a stage. |

Set defaults per user, project, or repo; override them locally or per run within team limits. `/dev-rover config <key>` shows where a value came from.

[Customization examples](docs/getting-started.md#personalizzare-opzionale) · [Config schema](schema/config.schema.json) · [Adapter presets](presets/README.md) · [Design and architecture](docs/design.md)

## Roadmap

- **npm registry release** so you can install without a local checkout.
- **GitHub adapter** for GitHub Issues and GitHub Actions without custom adapter configuration.

## Support the project

If dev-rover is useful to you, a [star on GitHub](https://github.com/fabioformosa/dev-rover) is a small way to support its continued development. ⭐

If you try it, [tell us what worked or where you got stuck](https://github.com/fabioformosa/dev-rover/issues).

[How to contribute](CONTRIBUTING.md)
