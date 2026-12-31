# dev-rover — design draft

> Status: draft 0.7 — targeting **OpenCode V2**, minimum supported version **2.6.4**. The plugin runs in OpenCode with real Git,
> shell checks, and the [integration presets](integration-presets.md). See §2.6 for branch CI,
> manual pull-request merges, and local-only task branches. Other sections retain earlier design
> notes; see the [reference](reference.md) for current configuration.
>
> New in 0.7: **repository settings are derived, not written**
> (§5.3). The project file holds only project settings; `checks` and `vcs.main_branch` leave it.
> Each repository setting comes from the repository's `repo.jsonc`, what the repository itself
> shows (build files, `origin`), or a project rule; a value found by a search or given by a human
> is saved only after confirmation. `policy` becomes `run` (§11). CI waits for several
> **pipelines** per SHA (§6.4). Checks are not repeated on unchanged content, whoever launches them
> inside a run (§7); pre-push hooks are never bypassed: a refusal is a red check. `/dev-rover setup`
> gains a **Migrate** mode for incompatible changes (§5.11). Still to do: GitHub's `required`
> pipelines (§6.4) and the questions of a container run (§5.3).
>
> New in 0.6: a work item can span multiple repositories and be delivered in **legs** along a
> **route**, with a human gate at every leg or only the first (`run.legs`: `halt` | `nonstop`).
> The main session and tracker show a summary of the legs (§2.4). Intermediate releases use
> external logic through the `release` port, with parameters passed through unchanged
> (`--release.<name>=<value>`, §5.10, §6.5).
>
> New in 0.5: three phases, **explore**, **plan**, and **run** (§2); a work item hierarchy with
> containers and dependencies (§2.1, §5.9); the `draft` logical state; resuming from the tracker,
> with local state as a cache (§12); and `Plan amendment` (§2.2).
>
> New in 0.4: dev-rover gains a plan phase separate from development, and work item templates.
>
> New in 0.3: a single `/dev-rover` command (§4); integrations defined through configuration,
> with generic adapters and presets (§5.8, §6.1); a test strategy for the harness (§14); and a user
> guide in [getting-started.md](getting-started.md). A local spike verified the V2 APIs (results in §4).

---

---

<a name="2-tre-fasi-explore-plan-e-run"></a>

## 2. Capture and the three phases: explore, plan, and run

`capture` quickly records one work item without binding the session. dev-rover also has three
separate phases: launch each one independently, **in its own session**:

| Phase | Command | Question | Who does the work | Result | Required? |
|---|---|---|---|---|---|
| **capture** | `/dev-rover capture <description>` | *What should we record for later?* | session model + engine + human approval | one unplanned work item | no: use when quickly recording a request |
| **explore** | `/dev-rover explore new [<idea>]` · `/dev-rover explore <ID>` | *What should we do, and how should we split it?* | main session + human | nothing (discarded idea), a draft work item, or a container with its draft work items and their order — `Explored` comment | no: for ideas, oversized work items, or containers |
| **plan** | `/dev-rover plan <ID>` | *How do we implement and verify this piece?* | main session + human | the work item refined to match the template and ready to run — `Planned` comment | **yes**: run rejects a work item without `Planned` |
| **run** | `/dev-rover run <ID>` | — | engine + fresh worker sessions | code on main, green CI, closed work item | — |

Each phase hands off **only what it wrote to the tracker**: the work item and its container.
The work item's state follows the phases. Markers prove that a phase took place: they are
append-only, so nobody can move them by accident.

```
              capture or explore            plan                     run
 idea ───────────────────────▶ work item ─────────────────▶ ready ──────────────▶ in_progress → in_review → done
                              explore may add Explored     marker Planned
```

| Key | Default | Meaning |
|---|---|---|
| `explore.target_state` | `draft` | target state always used by capture, and by explore when the current state is not accepted by plan; must be in `plan.entry_states` |
| `plan.entry_states` | `draft`, `ready`, `in_progress`, `blocked` | states plan accepts (`ready` = re-plan before a run; `in_progress`/`blocked` = re-plan after a STOP) |
| `plan.target_state` | `ready` | state plan leaves the work item in; must be in `tracker.entry_states` |
| `tracker.entry_states` | `ready`, `in_progress` | states run accepts |

The resolver rejects configurations in which one phase would leave a work item in a state the
next phase does not accept. Explore and plan leave the state unchanged if the next phase already
accepts it; capture leaves the item in the mapped `explore.target_state`.

**How this maps to Osmani's skills.** In `spec-driven-development` and
`planning-and-task-breakdown`, “plan” means *breaking work into tasks*. Here, **explore** does that
(scope check, capability map, overall spec, dependency graph, vertical slices). Our **plan** is the
Specify step for a single slice: acceptance criteria, testability, and decisions. The spec lives
in the tracker (container and work item), not in repository files. The skill allows this when the
project already has a system for specs.

### Capture: quick work-item creation

`/dev-rover capture <description>` uses the OpenCode session's model to prepare a concise title, a
faithful description, and an explicit unplanned-draft notice for the description. All three use
`tracker.language` (default `en`), with no separate copy of the original request in the issue.
The engine shows the exact title and description for approval; failed preparation or rejection
writes nothing. The approved item uses the tracker's default type and the mapped
`explore.target_state`. If the state change fails after creation, capture reports the item ID and
warns not to repeat the command.

Without a description, `/dev-rover capture` is one agent turn in the current session: the agent
summarises the wish the conversation raised, writes the title, description and draft notice in
`tracker.language`, and submits them through `dev_rover_capture`; the same gate approves the exact
text. A bare capture binds no phase.

The capture fields of a tracker contract (`capture.fields`) are asked through OpenCode's native
session form (`ctx.session.form`, available to server plugins since 2.4.5 and rendered in TUI and
Desktop on 2.6.4). `src/plugin/capture-questions.ts` is the single adapter: it subscribes to
`form.replied` / `form.cancelled` before creating the form, waits for the matching event and
reconciles with `session.form.get` so a missed event cannot hang. Both bare `/dev-rover capture`
(via `dev_rover_capture`) and typed `/dev-rover capture <description>` supply that adapter to the
engine. Each declaration maps in order to one string form field (`key`, `prompt` as `title`,
`required`, `default`, `pattern`, and `values` as options `{ value, label: value }`) under the form
title `dev-rover capture`; answers return keyed by field key with empty optional answers omitted,
and the engine applies defaults and validates `required`, `values` and `pattern`, re-asking an
invalid field in a new one-field form. Cancelling the form returns not approved with no approval
gate and nothing written; aborting the tool call cancels the form best-effort and fails without
writing; a form creation or transport error fails before the gate and write. A declared `default`
is applied to every creation, not only to capture: `explore` and its containers get it too, and an
explicit value wins.

`/dev-rover setup` stays a chat wizard by choice, one question at a time; each question is a normal
command reply, and the answer comes back through `/dev-rover setup answer`.

Capture does not interview, refine, split, or implement the request. The item has no Planned marker
and cannot be run until `plan <ID>` replaces its draft description with the spec. Use `explore <ID>`
first if the scope needs shaping.

### The run loop

```
 /dev-rover run <TASK-ID>
   │
   ▼
 0 FETCH         tracker.fetch → normalized task; echo + effective config table → confirmation
   │             entry check: session not used by another phase, no open run (here or on the
   │             tracker), not a container, allowed state, "Planned" comment, AC present,
   │             no open blockers — otherwise STOP with instructions on what to do
   │             repository settings of the route resolved (§5.3); missing ones asked here
   ▼
 1 SETUP         worktree + branch from up-to-date origin/<main>; tracker → in_progress
   ▼
 2 DEV (turn n)  dev session: TDD, incremental implementation, only the tests that cover the change
   │             an alignment with main is a turn too: it advances n but is not charged to
   │             max_dev_turns, and repeated conflicts that make no progress stop the run
   ▼
 3 CHECKS        every check of the repository, full (§7); skipped if already green on this content
   │             red → check-fixer (up to run.max_check_fixes) → still red → STOP
   │             run.local_checks: off skips this step
   ▼
 4 REVIEW (n)    selected reviewers in parallel (code / security / test) → coordinator
   │             read-only: no build or test, only read-only git; the brief's `verified` block is
   │             the evidence of every declared check already green on this content (§7)
   │             each verdict recorded on the work item ("Reviews") as soon as the reviewer answers,
   │             the previous review, a GO included, is the anchor: verify its findings, read the delta
   ├── review gate blocks  &&  dev turn < max_dev_turns ──▶ 2 DEV (charged)
   ├── review gate blocks  &&  dev turn = max_dev_turns ──▶ STOP (blocked)
   ▼ GO
 5 [GATE before-merge]
   ▼
 6 MERGE         fetch; fast-forward or merge commit onto <main> (local) | merge the PR
   │             a merge commit changes the content: the checks run again on it
   │             a conflict ──▶ 2 DEV (alignment: not charged, bounded by progress)
   ▼
 7 [GATE before-push]   (local-merge mode only)
   ▼
 8 PUSH          push <main> to origin (never force); "Merged" comment
   ▼
 9 CI            deterministic wait tied to the SHA, for every pipeline of the repository (§6.4)
   │             — zero tokens while waiting
   ├── green ──▶ 10
   ├── red  &&  fixes left ──▶ FIX (ci-fixer) → CHECKS → REVIEW the delta → [gate] → PUSH → 9
   └── red  &&  budget exhausted ──▶ STOP (report red main first)
   ▼
10 CLOSE         tracker → done; closing comment; worktree and branch cleanup
```

The loop shows post-merge CI. See [§2.6](#26-branch-ci-and-merge-workflows) for the
pre-merge CI gate, manual pull-request workflow, and local-only task branches.

A work item spanning multiple repositories follows the same loop **one leg at a time**: steps 1–9
for the leg's repositories, then the release if needed, then the next leg. CLOSE happens only after
the last leg (§2.4).

STOP leaves the task, code, and branch in a consistent state, records the reason on the tracker,
and explains how to resume. `/dev-rover resume <TASK-ID>` picks up **from any machine** at the
latest checkpoint on the tracker without repeating a merge or push. It rereads the work item and
acts on any `Plan amendment` added in the meantime (§2.2, §12).

### 2.1 Explore

```
 /dev-rover explore new [<idea>]             /dev-rover explore <ID>
   │                                            │
   ▼                                            ▼
 0 OPEN          session not used by another phase; no active run on the work item
   │             echo the idea │ the work item (and its children if it is a container)
   ▼
 1 INTERVIEW     idea-refine (diverge → converge) and interview-me, one question at a time
   ▼
 2 SCOPE CHECK   with the human, before drafting: discard │ one work item │ container +
   │             work items (capability map: ID, responsibility, dependencies; build order)
   ▼
 3 DRAFT         container (initiative template): objective, capability map, decisions, risks,
   │             out of scope, open questions · work items (draft template): vertical slices,
   │             one per run, with the order expressed as "blocks" links
   ▼
 4 SUBMIT        plugin tool: { outcome, note?, container?, items[] }
   │             engine checks templates, keys, references, cycles ── problems ──▶ back to 3
   ▼
 5 [GATE explore] the human sees the tree and exact text ── no ──▶ back to 3
   ▼
 6 WRITE         container → work items (parent) → "blocks" links → draft state → "Explored"
   │             on the container, with the index; saves each step, so resubmitting creates no duplicates
   ▼
 7 FINISH        "Plan each work item with /dev-rover plan <ID>, each in a new session"
```

| Outcome | From an idea | From a work item | From a container |
|---|---|---|---|
| `discard` | writes nothing | `Explored` comment with the reason | `Explored` comment with the reason |
| `single` | creates the work item in `draft` | only an `Explored` comment: “plan it” | not allowed |
| `split` | creates a container and work items | creates the container; the work item can remain as one of the slices (`source` key) and move under the container | adds work items to the container, including ones blocked by existing children |

- **Two-level hierarchy**: container → work item. A container holds the overall spec; it is not
  planned or developed. Tasks inside a work item remain a checklist, not separate work items.
  Container types are configurable (§5.9); without any, `split` is unavailable.
- **Dependencies**: `A blocks B` means B can only be developed once A is `done`. Run checks this
  at startup.
- **Drafts, not refined work items**: explore does not write testability guidance or complete
  acceptance criteria. Each work item gets its own plan in a separate session. Interviewing for
  an entire initiative and refining every leaf in one session would bloat the context, and every
  plan must start from what explore *wrote*.

### 2.2 Plan

```
 /dev-rover plan <TASK-ID>
   │
   ▼
 0 OPEN          session not used by another phase; no active run; not a container
   │             (→ explore); state in plan.entry_states
   │             fetch + compare with template → echo: refined / partial / empty
   │             context: container, sibling work items, and blockers
   │             stopped run on the tracker → the plan is an amendment, with the STOP reason
   ▼
 1 INTERVIEW     main session + human: context from code, one question at a time until
   │             ~95% confidence, reversible verification, consequential actions only with explicit
   │             approval, autonomy check (decisions made, tools and access, verification without a human)
   ▼
 2 SUBMIT        plugin tool: { title, sections, amendment? }
   │             engine validates against the template ── problems ──▶ back to 1 with the list
   ▼
 3 [GATE plan]   the human sees exactly what will be written ── no ──▶ back to 1
   ▼
 4 WRITE         update the work item
   │             first plan → plan.target_state (unless run already accepts its state) → "Planned"
   │             amendment → state unchanged → "Plan amendment" (reason, decisions, changed sections)
   ▼
 5 FINISH        "/dev-rover run <ID> in a new session" │ "/dev-rover resume <ID>"
```

- **The main session handles judgment calls** because they require a human. The playbooks are in
  [`skills/dev-rover/phases/`](../skills/dev-rover/phases/). **Code handles the rest**: opening the
  phase, validating against the template, gating, writing, transitions, and audit records.
  The planner never calls the tracker directly, and nothing is written before the gate.
- **One plan, one work item.** If the work item turns out to be too big for one run, the planner
  stops and suggests `explore`: breaking up work is explore's job.
- **Check readiness before the gate.** The plan tool requires a `repos` list: every repository the
  change modifies, with or without a Route section. The engine runs `checkReadiness` for each on the
  base branch before the plan gate. A `missing`, `derived`, `stale` or `uncommitted` repository
  rejects the plan with the guide: the developer fixes the `.dev-rover/repo.jsonc` in the main
  checkout and commits it on the base branch. A Route is optional and only orders the merge; the
  run's recon role discovers the repositories when the work item has no route (§7).
- **Self-contained.** Run reads only the work item, not the container. The plan puts any relevant
  decisions from the container in the Context section.
- **Proof of planning** is the `[dev-rover] Planned` comment, written last. It lives on the
  tracker so run can verify it from any machine. It is written even with `tracker.comments: "none"`,
  as are `Explored` and `Plan amendment`.
- **Plan amendment.** Use `/dev-rover plan <ID>` again to address a stopped run (for example, a
  worker blocked by a missing decision). Since development has already started, the plan writes a
  **`Plan amendment`**, not a new `Planned` comment. It records which STOP it resolves, the
  decisions made, and the sections changed. On `resume`, if the amendment is newer than the run's
  latest checkpoint:
  - Before merge, the run returns to DEV with the amendment as a change request. The worker gets
    the delta, not the full text again, because code already exists. That turn **does not count**
    against the rework budget: the requirement changed, not the quality of the code.
  - After merge, the run stops: the change is a new work item.

### 2.3 Why each phase has its own session

Separate sessions keep the **context** correct:

1. **The tracker is the only handoff.** Run workers start in fresh sessions and see only the work
   item. Planners see the work item and its container. A decision made in conversation but not
   written down for the next phase does not exist for that phase. If the next phase started in the
   same session, the main session (which handles gates, questions, and resuming) would know the
   decision and silently fill the gap. A fresh session exposes the gap as a question or STOP, so
   it is corrected in the tracker and available to anyone resuming from another machine.
2. **The previous conversation is noise.** Broad exploration (discarded alternatives, unrelated
   modules) is noise when detailing a work item. The interview is noise for every development turn.
3. **It works the other way too.** Plan or explore in a session that hosted a run would start from
   what the run investigated and tried, not from the tracker and the human.

How this is enforced: the first phase started in a session **binds** it to that phase (`explore`,
`plan`, or `run`, stored in `ctx.storage` with the session ID). Commands from another phase are
rejected in that session with this explanation. A phase rejected at startup does not bind the
session. `resume` is part of run; `status`, `init`, `doctor`, `config`, and `help` work anywhere.

### 2.4 Legs: one work item across multiple repositories

A work item can touch multiple repositories. Sometimes they can be merged together as one unit
of work (a backend and its frontend). Sometimes they cannot: a library must be merged, and often
published, before the repository that uses it, or the consumer's CI will never go green. Or the
same change needs to be applied to several repositories and is better reviewed one at a time.
In all these cases, there is **still one work item**: the smaller units are **legs** of the run,
not separate work items.

| Term | Meaning |
|---|---|
| **leg** | a group of repositories merged together: one review, one gate, and merge and CI for every repository before moving on |
| **route** | the work item's legs, in order. Plan writes it as a section of the work item |
| **`[release]`** | the leg must be **published** (not just merged) before later legs: the run calls external release logic (§6.5) |
| **`run.legs`** | `halt` (default): a human gate at every leg · `nonstop`: one gate at the first leg, with approval covering the entire route |
| **leg board** | a summary of each leg's progress, in the main session and on the tracker |

**The route in the work item.** The `builtin:work-item` template has an optional `Route` section
marked `<!-- dev-rover: route -->` (a team template can name it anything). List one entry per leg,
in order:

```markdown
## Route

1. billing-model [release]: adds currency to the invoice model
2. billing-service, web-portal: display and export the currency
```

- Format: `<repo>[, <repo>…] [release]: <what the leg delivers>`. Repository names are the ones
  discovery found; a repository can appear in only one leg.
- Without a route, the run's **recon** role discovers the repositories it must modify: a read-only
  turn in the project root, before any worktree, names them; the check gate (§7) then applies to each
  discovered repository. A missing route is **not** a request to work on the project/hub. The target
  is lazy discovery at the file level: a worktree opens only when the dev worker first modifies a
  repository; today the recon fixes the set first, so the set is known before any worktree. A one-leg
  route with multiple repositories is the backend + frontend case: one gate, no board.
- Plan validates the format and the repository names before the gate; run rechecks them at startup.
- A chain (library → consumer) and a rollout (the same change across N repositories) use the same
  format: a chain marks some legs `[release]`, whereas a rollout marks none.

**The run, leg by leg.**

```
 FETCH ── entry check + route: format, repositories, release adapter for [release] legs,
   │      release.check (release logic fails early if it cannot proceed), freeze parameters
   ▼
 for each leg n:
   SETUP          leg without a route (hub): RECON names the repositories in the project
   │              root, read-only; then checkReadiness for every repository — a blocking
   │              check stops before any worktree — then the worktree for each; tracker →
   │              in_progress; "Started" (leg n)
   DEV … CI       as in §2, for this leg's repositories; review their combined diff;
   │              one gate per leg (see below); merge, push, and wait for CI on each repository
   │              red CI in one repository → fix forward only in that repository
   RELEASE        for [release] legs only: release.publish for each repository, on the green SHA
   │              failed → STOP, never retry automatically
   ARRIVE         clean up the leg's worktrees; "Leg done" with the board; leg n+1
   ▼
 CLOSE            after the final leg: done, "Closed" with the board and release notes
```

- **Per-leg counters.** `max_dev_turns` and `ci.max_fix_turns` apply to each leg. Each leg is a
  complete workflow with its own independent review and coordinator.
- **Worker brief.** The worker gets the full work item, the **leg** to work on (number,
  repositories, deliverable; other legs are not part of the assignment), and **upstream** details:
  the SHA on main and published artifacts for each repository in earlier legs (e.g.
  `billing-model 2.1.0-SNAPSHOT`), so it can update the dependency without guessing the version.
  In a rollout, upstream serves as an example of the same change already merged elsewhere.
- **The tracker** goes back to `in_progress` at each leg and reaches `done` only after the last.
- **Not atomic.** Repositories in a leg are pushed one at a time. If the second push fails, the
  first is already on main. The checkpoint records that, so resume picks up from the second.

**Stopping at legs: `run.legs`.** `human_review_point` determines *when* the gate occurs in a
leg (before merge or push); `legs` determines *which legs* have a gate:

| `legs` \ `human_review_point` | `before-merge` / `before-push` | `never` |
|---|---|---|
| **`halt`** (default) | gate in every leg, at the chosen point | gate before merge in every leg: the pause was explicitly requested |
| **`nonstop`** | gate only in the first leg; the message says approval covers the route | no gate |

- Every leg **always** has worker review and a coordinator: `nonstop` removes only the human
  pause. MUST-FIX still triggers rework, and BLOCKED still stops the run.
- With one leg, `legs` has no effect: `human_review_point` applies as usual.
- In a `[release]` leg, if the release logic offers `preview`, the gate also shows what will be
  published (version, changelog). One approval covers both merge and release for the leg.
- Set it like any run setting: team config, `config.local`, or `--legs=halt|nonstop`, subject to the
  team's `limits` (e.g. `"run.legs": ["halt"]`). The **startup confirmation** for a multi-leg
  work item shows the route and the `legs` value and its source first. If the value comes only
  from the default, the confirmation explicitly asks the user to choose. Plan does not write
  `legs` into the work item: where to pause is a run decision, not a requirement.

**The leg board.** The same Markdown table appears in the main session and on the tracker; the main
session opens it with the shared route header, while tracker comments keep `**Route of ABC-12**:`:

```
⚑︎ dev-rover▸ route ABC-12 - 1 of 2 legs done · legs: halt

| Leg | Repositories | Delivers | Status |
|---|---|---|---|
| 1 | billing-model [release] | adds currency… | done: billing-model 4f2a9c1, published billing-model 2.1.0-SNAPSHOT |
| 2 | billing-service, web-portal | display and export… | **stopped** at merge |
```

- In the session (a synthetic message, with no model call) at the start of each leg, at every
  gate, at every **STOP** and **resume**, and at the end. Anyone opening a stopped session can
  see the route's progress without asking. `/dev-rover status <ID>` shows it too.
- On the tracker in `Started` (first leg), `Merge ready`, `Leg done`, `Stopped`, and `Closed`
  comments, so the summary is available when resuming from another machine.

**Resume and amendments.** The checkpoint records the frozen route, the current leg, each
repository's state (worktree, merge and push SHAs, green CI, publication), and release parameters.
Resume never repeats a completed leg or a successful release, and it recreates only the current
leg's worktrees. A `Plan amendment` can change legs that have not started. If it changes the
repositories of a completed or in-progress leg, the run stops: that is a new work item.

**Out of scope for now.** Parallel legs; a repository in two legs; skipping a failed rollout leg
and continuing with the others (currently a STOP like any other); a single PR spanning repositories.

### 2.5 Parallelism

There are three independent levels, each with its own concurrency setting. **1 = sequential**,
the default. Set it like any run setting (config, `config.local`, or flags `--parallel-work-items=<n>`,
`--parallel-legs=<n>`, `--parallel-repos=<n>`). The team can cap it with `limits` (e.g.
`"run.parallel.work_items": { "max": 3 }`).

```jsonc
"run": {
  "parallel": {
    "work_items": 1,   // (c) work items in a container developed together, respecting "blocks" links
    "legs": 1,         // (b) route legs that do not depend on one another
    "repos": 1         // (a) repositories in the same leg developed in separate sessions
  }
}
```

```
 (c) work_items          /dev-rover run EPIC-7 ─▶ planned children, in "blocks" order
                          ├─ run ABC-1 ─────────────▶ done ─┐
                          ├─ run ABC-2 ──────▶ done         ├─▶ ABC-4 (blocked by 1 and 3) starts
                          └─ run ABC-3 ───────────▶ done ───┘
 (b) legs                route: 1. lib [release]  2. svc-a (after 1)  3. svc-b (after 1)
                          leg 1 ─▶ leg 2 ┐
                                 └▶ leg 3 ┘ together, each with its own review, gate, merge, and CI
 (a) repos               "backend, frontend" leg: one dev per repository, then one review
                          dev(backend) ┐
                          dev(frontend)┴─▶ per-repo checks ─▶ review of the entire leg
```

**(c) Work items in a container.** `/dev-rover run <CONTAINER>` (and `resume <CONTAINER>`)
orchestrates individual runs (`src/engine/container.ts`):

- Reads the children and explains why it skips any that are already `done`, unplanned, containers,
  running elsewhere, or blocked by open work items **outside** the container.
- Asks for **one confirmation** for the whole batch (list, order, concurrency, run settings); each work
  item keeps its own merge gates.
- Starts up to N runs, and starts a child only when its blockers inside the container are `done`.
- Runs each child normally, with its own worktree, markers, checkpoint, and gates. A previously
  stopped child is **resumed** (`resume`), not restarted.
- If a child hits STOP, in-progress children keep going, but no new ones start. The session gets
  a summary of what finished, stopped, or did not start (and why). `/dev-rover resume <CONTAINER>`
  picks up from there.
- `/dev-rover stop <CONTAINER>` stops all of them; `stop <child>` stops only that run.
- The session title beacon (§ below on worker sessions) shows `n of m done` and which children are in progress.

**(a) Repositories in a leg.** With `repos > 1` and a multi-repository leg, the development turn
splits into one session per repository (up to N at once), each with its own worktree, the full
work item, and `parallel.repos` in the brief: the other repositories being developed concurrently
by other workers. Checks still run per repository, with **one review** for the whole leg. In
rework, each finding goes to the repository it names (`<repo>: …` in the location, or `in <repo>`
in the title). Findings that name none go to all repositories; a repository with nothing to fix
does no work. Backend/frontend drift is a known risk from `super-dev-loop`. To address it, plan
writes the **contract** between repositories in the same leg into the Context section. The dev
playbook says to stop with a question (BLOCKED) if the contract leaves a required decision open,
rather than making one up. The first BLOCKED stops the run.

**(b) Legs.** A leg in the route names any earlier legs it depends on: `3. svc-b (after 1): …`.
Without `(after …)` it depends on the previous leg, so existing routes remain unchanged and
sequential. With `legs > 1`, each leg whose dependencies are complete starts its own loop (up to
N at once). Steps, turns, counters, gates, and reviews belong to the leg (`LegProgress.run`, saved
in the checkpoint). With one leg at a time, the loop is part of the run state itself, as before.
The brief's upstream information comes from completed earlier legs. A leg's STOP stops the run:
other legs finish their current step and stop. `resume` picks up all in-progress legs without
repeating completed legs or releases. The run closes (`Closed`) when the last leg completes.

**Git.** Operations on the same repository (fetch, worktree, merge, push, cleanup) run one at a
time, even across runs in the same process. Worktrees share refs and locks, and two concurrent
`fetch` operations can fail.

**Shared across levels.** More pushes to the same main branch make it more likely that main will
move. The merge already handles this (merge again, check the result, up to 3 attempts). Concurrent
gates are separate permission requests, each naming its own work item.

### 2.6 Branch CI and merge workflows

**Default when CI is configured: monitor both the task branch and the target branch.**
Before merging, dev-rover pushes the task branch to `origin` using the name generated by
`vcs.branch` (for example, `dev-rover/ABC-12-export-csv`). Each repository must have a pipeline
that runs **on pushes to task branches matching the configured prefix or branch pattern**.
If the project changes that pattern, it must also update its CI branch filters. A pipeline that
only runs on pushes to main or on pull-request events does not satisfy this branch-CI requirement.

dev-rover waits for CI on the exact pushed branch SHA. If CI fails, it uses the logs to fix the
same task branch, runs the local checks and review again, pushes the fix, and waits for CI on the
new SHA. A green result for an older SHA does not allow the new head to merge. If no matching
run starts before `queue_timeout`, dev-rover stops and points to the
pipeline trigger and branch filters; it does not skip the gate or treat a missing run as a
code failure. Post-merge CI checks the exact commit on the target branch separately. Here and
in `run.ci.run_on`, `main` means the configured target branch (`vcs.main_branch`).

| Workflow setting | Behavior |
|---|---|
| `run.ci.run_on: ["branch", "main"]` | Default for an enabled CI adapter: require green task-branch CI before merge and also monitor the target branch after merge. |
| `run.ci.run_on: ["main"]` | Explicit opt-out of task-branch monitoring: local checks still run before merge, but dev-rover monitors remote CI only after merge on the target branch. This does not disable any checks enforced by the forge. |
| `vcs.merge.mode: "local-merge"` | Merge locally and push the target branch, which must allow direct pushes. This works with either a published task branch or a local-only one. The deprecated `local-push` value remains supported. |
| `vcs.merge.mode: "pull-request"` | Publish the task branch and use a forge preset that can open or find a PR from that branch to the configured target. Keep the PR URL in the run status and checkpoint. Never bypass the PR by pushing directly to the target. |
| `vcs.push_branch: false` | Never push the task branch, including at checkpoints. Incompatible with branch CI and PR mode; use target-branch-only CI or no CI. Resume a stopped local-only run on its original machine. |

CI remains optional: `ci.adapter: "none"` disables monitoring. `doctor` flags incompatible
settings, identifies the repository and branch pattern that need a trigger, and reports a missing
or invalid forge preset. It does not verify the pipeline's trigger. The pipeline must also run on updates to
the target branch if post-merge CI is enabled. In multi-repository workflows these requirements
apply to each participating repository with the corresponding workflow enabled.

**Several pipelines.** A push can start more than one pipeline (GitHub workflows, several Jenkins
jobs). dev-rover waits for every pipeline of the repository on that SHA (`ci.options.pipelines`,
§6.4): CI is green only when all are green, and the ci-fixer receives the logs of the red ones. A
Jenkins **multibranch** job covers both phases with one entry: it creates a sub-job per branch,
and dev-rover adds the branch to the path, so `Platform/billing-service` serves the task branch
before merge and `master` after it. Its branch discovery must include the `vcs.branch` pattern.

**No startup probe of the CI.** The repository-entry gate (§7) reads the check file, not the remote
CI: it makes no network call and the start of a run never waits on a CI API. A rule the CI does not
have is still waited for, and its timeout names the pipeline and points to `ci.options.pipelines`, so
a wrong name fails with its own name instead of a silent pass. `doctor` stays the offline place to
inspect the CI configuration.

**Capability map.** These changes can be scoped and verified independently:

| Capability | Responsibility | Depends on |
|---|---|---|
| `task-branch-publication` | Control whether the task branch is pushed; enforce local-only mode at every checkpoint and report its resume limitations. | — |
| `branch-ci` | Monitor the pushed task SHA, run fixes on the same branch before merge, and support explicit target-branch-only monitoring. | `task-branch-publication` |
| `pull-request-workflow` | Use a forge preset to open or reuse a PR from the published task branch and track its merge status. | `task-branch-publication` |

**The run never merges a PR by itself.** The bundled `github` preset uses the GitHub CLI and derives
the repository from `origin`. The run pauses with a link; after the person merges the PR, `resume`
checks its reviewed head and verifies the resulting commit on the target branch. If target CI
fails, the run stops instead of bypassing the PR workflow with a direct fix push. A person may close
the review themselves with `/dev-rover pr`: the decision stage offers the actions the adapter
declares and performs only the one they confirm.

Custom forge presets extend `script` or `mcp`, and implement `ForgePort.open` and
`ForgePort.read`, and may implement `actions` and `verdict`; see
[`src/engine/types.ts`](../src/engine/types.ts). An `mcp` forge derives its actions from the
operations its preset maps, and a Server origin the preset cannot serve is refused when the forge is
created. `open` must be idempotent for the source branch, target branch, and reviewed SHA. A forge
declares the verdict actions it performs, in presentation order, and the engine offers exactly that
list: an engine-side enum would lie on the forges where approve and approve & merge differ, or where
request changes does not exist. One `verdict` operation carries the action and its payload (the text
for approve, request changes and comment; the merge method for merge); the engine writes the record
only after the call succeeds. The one exception is the part of a compound verdict the forge reports
as applied before a later step failed — an approval that stands when its merge did not — which the
record keeps. A merge is pinned to the confirmed head and is not retried.

---

## 3. Architecture

```
 ┌───────────────────────────── OpenCode V2 server ─────────────────────────────┐
 │  "dev-rover" plugin (server side)                                            │
 │  ┌────────────────────────────────────────────────────────────────────────┐  │
 │  │ config resolver ── layering, schema, sources, freeze per run           │  │
 │  │ engine ─────────── state machine, counters, gates, resume (code)       │  │
 │  │ ports ──────────── tracker · forge · ci · checks · release             │  │
 │  │   └ adapters ───── built-in + local (.dev-rover/adapters) + npm        │  │
 │  │ session driver ─── creates worker sessions, gets model/effort from     │  │
 │  │                    router, limits access to worktree, awaits report    │  │
 │  └────────────────────────────────────────────────────────────────────────┘  │
 │        │ creates/awaits                  │ registers                         │
 │        ▼                                 ▼                                   │
 │  worker sessions (LLM)           /dev-rover command, dev-rover-* agents,     │
 │  dev · check-fixer · reviewer*   dev-rover skill (playbook + brief)          │
 │  coordinator · ci-fixer          + Addy Osmani's agent-skills                │
 └──────────────────────────────────────────────────────────────────────────────┘
        ▲ status board, human gates (permission.assert), questions
        │
   main session (TUI / Desktop): where you launch /dev-rover
```

- **Engine implemented in code.** It chooses the next step, counts turns, enforces policies,
  calls adapters, and opens gates. The main session does not have to remember the process:
  it displays the status board and collects human decisions.
- **Explore and plan in the main session.** These are the only phases where the main session's
  LLM does substantive work: it interviews the human and submits the result to a plugin tool.
  The engine still validates and writes the result (§2.1, §2.2).
- **LLM workers.** A fresh session for every phase or turn. Workers get a compact brief and
  return a JSON report that the engine validates. A turn that ends without one is asked again in the
  same session, up to twice; only then does the malformed report stop the run.
- **Ports and adapters.** The core knows only the abstract operations. Integrations are
  interchangeable modules (§6).

---

## 4. Targeting OpenCode V2: plugin API usage

Verified in the 2026-11-18 spike on OpenCode 2.3.2, then with the actual plugin (`src/index.ts`)
hosted in OpenCode 2.3.2 in the `test/plugin/` tests (2026-11-19); the current plugin targets the
2.6.4 minimum supported release:

| dev-rover feature | V2 API | Result |
|---|---|---|
| `/dev-rover` command with subcommands (see below) | `ctx.command.transform` | ✅ The caller **awaits** the executor. `run` and `resume` only post the request: the next model turn is given a single tool, `dev_rover_run`, and the run lives inside that call, so the session is busy until it stops or is done. `setup` asks its questions in chat, one at a time |
| Worker sessions | `ctx.session.create({ parentID, model, permissions, metadata })` → child `move` if needed → `wait` for the move → `get` to verify placement → `prompt` → `wait` → `context` | ✅ Fresh native children of the invoking session. The parent never moves; native child navigation works even when the child's directory differs. |
| Model and effort per tier (drive mode) | `model: { providerID, id, variant }` when creating the session | ✅ The variant reaches the provider request (e.g. `reasoning_effort: "high"`) |
| Context injected into the worker | `ctx.session.instructions.entry.put` | ✅ Role playbook, role skills (§10), and brief, in `skills/dev-rover/roles/` |
| Tools restricted by role | `deny` rules in session `permissions` | ✅ Reviewers and the coordinator have no `edit`; no worker has `question`, `subagent`, `git push`, or `git reset --hard`. Shell rules are best-effort, not a guarantee (`git -C . push` gets through). Real enforcement comes from branch protection on the remote |
| Workers that do not hang | `permission.evaluate` hook + turn timeout | ✅ In a worker session (identified by `metadata.devRover`), requests that would prompt a human are denied immediately, with the reason: nobody is watching. A turn lasting over 60 minutes is interrupted and counts as BLOCKED |
| `dev-rover-*` agents | `ctx.agent.transform` | 🟥 The agent editor can only modify or remove agents, not add them. Workers use the default agent with the session's playbook and permissions |
| Worktree | `git worktree` via the Git adapter, under `vcs.worktrees` (default `../worktrees`) | Chosen over `ctx.worktree.create`, which creates a detached HEAD and chooses the directory itself. The Git adapter controls the branch and path and is tested with real repositories |
| Human gates | `ctx.permission.assert({ action: "dev-rover.merge", resources, metadata, save: ["*"] })` | ✅ The gates are ordinary OpenCode permissions: the agent's baseline policy allows every action, so **no rule or an `allow` proceeds without asking**, `ask` prompts, and `deny` refuses with no prompt. The plugin no longer rewrites the effect: OpenCode's evaluation event carries no rule provenance, so an `allow`→`ask` rewrite could not tell a configured `allow` from the baseline, and it made "allow always" useless. `save: ["*"]` records an "always" for the whole action; the approval line (`🟥 dev-rover▸ approval - <action>[ <ID>]`) and the `waiting` beacon are posted by a `permission.asked` subscription, so they appear only when a prompt really appears. `doctor` warns when no `opencode.json(c)` declares a gate |
| Startup, explore, and plan gates (`dev-rover.run`, `.explore`, `.plan`) with text | `ctx.permission.assert` with the text in metadata; for run, also a message containing the text | ✅ (plan and run in plugin tests) |
| Explore and plan submission tools, in the main session | `ctx.tool.transform`: `dev_rover_plan`, `dev_rover_explore` (`codemode: false`) | ✅ The model calls the tool; the engine validates, asks for approval at the gate, and writes |
| Session → phase binding (explore, plan, run, or bot) | Session ID in the command executor and tools, plus `ctx.storage` | ✅ The bot conversation binds its session too: `explore`, `plan`, `run` and `resume` are refused in it, and `bot` is refused in a phase session |
| Command responses | `ctx.session.prompt` and the `context` hook for reports | The command and response stay in the history. `explore`, `plan`, `bot` and a bare `capture` open a dialogue; for other commands the model gets only the plugin report and has no tools. |
| Status board | the `progress` of the `dev_rover_run` tool call | No model call. The tool card carries the progress while the call is open, but a custom plugin tool has no renderer of its own in Desktop, so the card is not a reliable surface there. A run therefore also posts each stage line as a `ctx.session.synthetic` notice: a notice is promoted at a step boundary, and the open run call is one step, so the lines reach the transcript when it closes, before the closing card. The card and its log keep the same lines. The session title is the immediate surface during a run: the beacon names each step (development turn, checks, review, merge, push, CI, release, closing) as it starts. Live messages in the main session share one grammar, `<glyph> dev-rover▸ <title> - <fact>`, with a closed palette: state emoji (`▶️` running/start, `✅` done/success, `⚠️` attention/warning, `🟥` waiting/error/blocked, `⏸️` paused) and single-width monochrome glyphs for everything else (`≡`, `▸`, `▤`, `◎`, `✚`, `▦`, `+`, CI wait `⧗`, never `⏳`). Closing, error and container cards use uppercase kinds (`✅` DONE, `⏸️` PAUSED and NOT STARTED, `🟥` for ACTION, DECISION, BUDGET, RED MAIN, ANALYSIS GAP, STOPPED, PARTLY DONE, DID NOT START and BROKEN OFF); capture failures (`🟥 dev-rover▸ capture - failed · <error>`), approval prompts (`🟥 dev-rover▸ approval - <action>[ <ID>]`), parameters notes (`≡ dev-rover▸ parameters <ID> - <N> flags`), route blocks (`⚑︎ dev-rover▸ route <ID> - <done> of <total> legs done · legs: <policy>` above the table), automatic-plan transcripts (`▤ dev-rover▸ transcript - <ID> automatic plan`, `🟥` on failure) and setup questions (`? dev-rover▸ setup - <section>`) keep their markdown bodies unchanged below the first line; action rows and setup options use only monochrome glyphs or the state emoji `⚠️`/`🟥`, with `▸` as fallback. Acknowledgements use the command name as title; tracker and CI lines use the configured adapter name as title (with `ci.adapter` `none` suppressing CI lines and live entries); worker turn titles are `<role> turn #<n>` (`ci-fixer fix turn #<n>`) and container lines use title `run <container>▸<child>`. The card has three blocks: a fixed header (the work item, its Summary, the run parameters as `--flag=value (source)`, defaults included; on resume, the ones frozen at the launch, with the values its own flags set again), the live block `▶️ <what> · <elapsed>` (the turn, the checks, the CI being waited for with its link), and the latest log lines. The log traces every step: worktree and branch, the router's model per turn, the turns with their bound (`dev turn #2 of 3`), their duration and why they start, the checks run and the ones not run again with their durations and the pass total, the check-fixer attempts, each reviewer's verdict and the review's (`NO-GO · 2 MUST-FIX · 1 note`), every push with its branch and reason, the CI with the link of each pipeline run as soon as it is found, the state changes and the reason of every tracker comment, the cleanup. Inside a turn the card also says when a check is answered with its green result, when a worker is asked again for its report, and when a silence is about to end the turn; after ten minutes without a line it writes `… dev-rover▸ run <ID> - <what> still going (<elapsed>)`. The card's progress is an **ephemeral** event (`session.tool.progress`): it is never stored, so a tab opened later, a client that was not subscribed, or a resumed run would show an empty card. Every line is therefore also appended to one file per work item, `%TEMP%\dev-rover\runs\<ID>.log`, whose path the header names, and a resume starts its card with the last lines of the turn it goes on with. Its gates are permission requests attached to the tool call. When the run stops or is done, the call answers with a card in the shape of a developer-attention turn card (first line: 🟥/⏸️/✅ and the kind of wait; then where, what happened, what to do; when done, the repositories, the commits that reached the target branch and the time), rendered verbatim by one tool-free model turn; worker reports queued during the call are left out of that turn. Run status also appears in the session **title** as a beacon (⚙️ works · 🟥 waits for the human · ⏸️ stopped by the human · ✅ done) via `ctx.session.update`, for the session list. |
| Run state | `ctx.storage` (per project) + marker comments on the tracker | ✅ |
| `mcp` adapter | `ctx.tool.list()` → MCP tool with `execute` → direct call | ✅ In the spike; the adapter has not been written yet |
| Models and skills | `ctx.model.list()`, `ctx.skill.list()` in `/dev-rover doctor`; `ctx.skill.list({ location })` also returns each skill's **content** | ✅ |
| Model router | Same native child placement contract, with project directory and `permissions: [* * deny]` | ✅ One tool-free child per assignment; the decision and reason stay in its transcript. |
| Location unloaded during long waits | `experimental.location_idle_timeout` | ⚠️ Not observed over 12 s with a 3 s timeout. Still a risk; resuming from the tracker provides recovery (§12) |

### The `/dev-rover` command

There is one slash command. The first argument is always a subcommand:

```
/dev-rover explore new [<idea>]    shape an idea into a work item or container + work items, or discard it (§2.1)
/dev-rover explore <TASK-ID>       shape an oversized work item or container (§2.1)
/dev-rover plan <TASK-ID>          refine a work item until a run can develop it (§2.2)
/dev-rover run <TASK-ID> [flag]    develop a planned work item (fetch → confirm → loop)
/dev-rover resume <TASK-ID>        resume a stopped run from its last checkpoint, from any machine
/dev-rover status [<TASK-ID>]      run status board (or list of active runs)
/dev-rover stop <TASK-ID>          stop the run cleanly (Stopped comment, no cleanup)
/dev-rover init [--repo <path>]    configuration wizard (project or single repository)
/dev-rover doctor                  check config, adapters, MCP/CLI, checks, models, skills, templates
/dev-rover config [<key>]          effective config with each value's source
/dev-rover bot                     chat about dev-rover and what is new (installed package only)
/dev-rover help [<topic>]          help
```

- Because the subcommand always comes first, a task ID can be any word. A bare ID
  (`/dev-rover ABC-12`) is an error: dev-rover does not guess the phase and suggests commands.
- `explore` and `plan` have no flags. All text after `explore new` is the idea, with or without
  quotation marks. If there is no idea, the interview starts by asking for it. `plan` always
  takes one work item: `plan new` and free text point to `explore new`.
- Run flags are the config keys in kebab case (`--drive-mode`, `--human-review-point`, `--legs`,
  `--review-gate`, `--max-dev-turns`, …), plus `--yes` to skip startup confirmation. `resume`
  accepts the same run flags and makes them win over the values frozen at the launch; `--yes` and
  `--release.<name>` are launch-only.
- `--release.<name>=<value>` passes a parameter to the release logic (§5.10). dev-rover knows
  neither its name nor its meaning; it passes it through unchanged.
- Team `limits` apply (§5.4): a flag outside the limits is an error, not silently ignored.
- In natural language, “resume” or “continue” in the same session is equivalent to
  `/dev-rover resume` on the active run. *(Not yet implemented: currently the command is required.)*

### The bot session

`/dev-rover bot` answers questions about dev-rover and reports what changed, without starting any
work. It starts one agent turn in the main session, like `capture` and `plan`; the playbook is
`skills/dev-rover/bot.md` under the `dev-rover` instructions entry, and the prompt is one line. The
session is bound to the new `SessionKind` `bot`. The binding and the last-seen version need no
project configuration, so the bot also works in a directory where `.dev-rover/config.jsonc` does not
exist; it opens no project.

The plugin, not the model, computes the delta. `package.json` gives the installed version and
`CHANGELOG.md` gives the released sections, both shipped with the package. The last-seen version is
a global storage key, `bot/last-seen`, because the news is about the product, not the project. On a
first bot it announces the installed version's section. A last-seen older than the installed version
announces every section in between, newest first, and advances the key when the greeting turn is
admitted. An equal last-seen answers in one line that nothing changed; a newer last-seen (a
downgrade) announces nothing and resets the key to the installed version. An installed version with
no section, such as a `-dev` build, or a missing changelog, still greets and says what is new is
unavailable. `CHANGELOG.md` is written at each release (`docs/release.md`) and shipped, so the file
never invents a version: `0.1.0` and `0.1.1` are tags without published notes and have no section.

The model reads the documents through the `dev_rover_docs` tool, not the filesystem, because the
installed package sits outside the project directory the session's file tools may reach. The tool
returns one document at a time from the package root: `README.md`, `CHANGELOG.md`,
`docs/reference.md`, `docs/getting-started.md` and `docs/integration-presets.md`; the README is
automatic in the npm package and the other four are listed in `files`. The playbook tells the model
to name only real commands and settings, to say when the documents do not cover a question, and to
report a release the changelog does not contain as unavailable instead of inventing it. The bot
checks no network and reads no runs, configuration or tracker: `status`, `config` and `doctor` stay
the commands for the project.

Consistent names elsewhere: tools `dev_rover_plan` and `dev_rover_explore`, permission actions
`dev-rover.explore` / `dev-rover.plan` / `dev-rover.run` / `dev-rover.merge` / `dev-rover.push`,
`[dev-rover]` markers on the tracker, and default branch `dev-rover/{id}-{slug}`.

Worker sessions have the title `dev-rover · <id> · <role> turn #<turn>` (a CI fix is `ci-fixer fix turn <turn>`) and `metadata.devRover`
(task, role, turn), so they are easy to find in the session list. The status board in the main
session includes their IDs, and the main session's title is a **beacon**: from the session list
it says whether the run works, waits for the human, or is over, without opening the session.

| Icon | State | Title |
|---|---|---|
| ⚙️ | the run works | `⚙️ ABC-12 · review #1 · Fix login redirect` |
| 🟥 | it waits for the human: a gate, a manual pull request, a stop (red main, broken off, a problem to solve) | `🟥 ABC-12 · merge approval · Fix login redirect` |
| ⏸️ | the run stopped without reaching a gate: `/dev-rover stop`, a launch answered no, the plugin reloading, an interrupted turn; nothing waits | `⏸️ ABC-12 · Fix login redirect` |
| ✅ | done | `✅ ABC-12 · Fix login redirect` |

The checkpoint records **why** it stopped, and the card's `Stopped:` line repeats it:
`stopped with /dev-rover stop` (the command), `the dev-rover plugin reloaded` (the plugin unloaded:
a `/reload`, or a build of `dist/` picked up while a run was working; editing `src/` does not
unload it, because OpenCode runs the plugin from the built artifact — `CONTRIBUTING.md`) or `the
turn was interrupted` (Esc, a cancelled tool call). An abort nobody asked for is therefore not
mistaken for a human stop; a signal aborted without a reason still counts as the human's stop.

The last part is the work item title in at most six words; the middle part, only while the run
works or waits, says what it is doing or waiting for. Only 🟥 is red, and the kind of wait is in
the words, not in more icons. The gate sets 🟥 before it asks, so a session idle on an approval
never looks finished.

---

## 5. Configuration

### 5.1 Principle: separate settings by owner

Putting everything in one file makes ownership unclear. There are four kinds of settings, each
with a different owner and rate of change:

| Type | Examples | Who decides | How often it changes |
|---|---|---|---|
| **Connection** | Jira site, GitHub owner/repo, Jenkins URL, credentials | whoever sets up the environment | almost never |
| **Mapping** | tracker states, work item templates, CI job, build/test commands, branch name | team and repository owner | rarely |
| **Run rules** (`run.*`) | human-review-point, review-gate, max-dev-turns, reviewers, local checks | team, with per-run overrides | sometimes |
| **Models** | drive mode → maximum model/effort | each user (depends on their subscription) | often |

Each type lives in a file controlled by its owner. Credentials **never go in dev-rover files**:
they live in OpenCode's MCP/integration authentication or in environment variables.

### 5.2 Files

| File | Owner | Committed? | Contents |
|---|---|---|---|
| `~/.config/dev-rover/config.jsonc` | you | no | drive mode → models (suggested by `init`); your default preferences |
| `<project>/.dev-rover/config.jsonc` | team | yes | project settings only: tracker, forge, CI and release connection, the rules that find each repository's pipelines, states, explore/plan/run, repository discovery, limits |
| `<project>/.dev-rover/templates/*.md` | team | yes | work item templates when the team does not use the built-in ones (§5.9) |
| `<project>/.dev-rover/config.local.jsonc` | you | no (gitignored) | your overrides for the project |
| `<project>/.dev-rover/repos/<repo>.jsonc` | team | yes, in the project | exceptions for a repository the team cannot commit to (same schema as `repo.jsonc`, except `checks_mode`, which is repository-only and rejected here); hub checks always merge by id over derived checks; not the normal home of a check for a modified repository |
| `<repo>/.dev-rover/repo.jsonc` | repository owner | yes, in the repository | the check contract of a repository the run modifies (a command or `[]`), plus main branch, pipelines, stricter merge rules, a repository-specific release; the developer creates/updates it in the main checkout and commits it on the base branch; the run never writes it (§7) |
| command flags | you, for one run, or for a resume to change it | — | `/dev-rover run ABC-12 --drive-mode=expedition --human-review-point=never --local-checks=off`, then `/dev-rover resume ABC-12 --drive-mode=cruise` |

`opencode.json` contains **only** OpenCode settings: plugin loading, MCP servers (Jira, Jenkins…),
and permissions. dev-rover does not duplicate these settings; an adapter refers to an MCP server
by name.

```jsonc
// Project's opencode.jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["dev-rover"],          // nothing else is required for dev-rover
  "worktree": { "directory": "../worktrees" }
}
```

Why not put everything in the plugin's `options` in `opencode.json`? Three reasons:
- `plugins` entries from different layers are applied in sequence, without a key-by-key merge.
- There is no separate repository layer distinct from the project.
- Repository owners should not have to edit `opencode.json` to declare their build commands.

Format: **JSONC with `$schema`**, as in OpenCode, so the editor provides completion and
validation. Substitutions are the same as in OpenCode: `{env:VAR}` and `{file:path}`.

### 5.3 Two layouts

**A. Single repository** (the most common case: GitHub Issues + Actions). The project and
repository are the same directory: `.dev-rover/config.jsonc` holds the project settings and, only
when something cannot be derived, `.dev-rover/repo.jsonc` sits next to it. The tracker's
`owner`/`repo` are still written in the project file, even when they match `origin`: the tracker
is a project setting, and `setup` proposes them from `origin`.

**B. Workspace hub** (a directory from which you work on many repositories). The project's
`config.jsonc` says **where to look** for clones, not which repositories exist: discovery reads the
disk. A repository needs no file of its own (see below).

```jsonc
// .dev-rover/config.jsonc (hub)
"repos": {
  "discovery": {
    "roots": ["internal", "external", "../repos"],  // relative to the project
    "exclude": ["external/partners"],                 // other teams' code, not part of this project
    "aliases": { "the portal": "web-portal-ui" }      // prose that cannot match a name
  }
}
```

- **The name of a repository is its `origin` slug**, not its folder: moving or renaming a clone does
  not invalidate a work item, and plan and run may happen on different machines. A repository
  without `origin` falls back to its folder name, and `doctor` reports the missing remote.
- **Paths are never committed.** The walk stops at `.git`, so hundreds of clones cost a few
  milliseconds; `descend_into_repos` looks inside them only when clones are nested.
- The walk is bounded by `roots`, `depth` (default 8), `skip` (build and editor directories) and
  `exclude`; that is where the scope of the project is expressed.

In GitHub Issues the repository is implicit (it is the issue's repository), so a single-repository
project needs no `repos` at all.

A work item with a **route** (§2.4) names its own repositories, by `origin` slug. Each repository in
the route has its own repository settings: checks, main branch, pipelines, merge mode, release.
One set of run settings, frozen at startup, applies to the entire run.

**Repository settings: derived, not written.** A project can span hundreds of repositories, often
owned by other teams, so a read-only repository must work without any file of its own. Each repository
setting is resolved, for each repository **of the route** (the ones the run changes), in this order:

```
flag  >  <repo>/.dev-rover/repo.jsonc  >  <project>/.dev-rover/repos/<repo>.jsonc
      >  derived from the repository  >  project rule  >  dev-rover default
```

**Checks are the exception.** A repository the run modifies must have a committed
`.dev-rover/repo.jsonc` with its checks or `checks: []`: that file is the repository-entry contract,
not a derived setting. By default a repository's explicit `checks` array replaces both derived and
hub checks, so a single orchestrator entry does not also run every derived check; setting
`"checks_mode": "merge"` in the repository file opts into per-id merging with derived and hub
checks. An absent `checks` key still inherits lower layers in either mode, and `checks: []` disables
all checks. `checks_mode` is repository-only: user, project, local and hub override files reject it.
The run proposes the derived commands when the file is absent and stops before the worktree (§7).
Read-only repositories need no file.

| Setting | Derived from | Written only when |
|---|---|---|
| `vcs.main_branch` | `origin/HEAD` | the clone has no `origin/HEAD` |
| `forge` | the host of `origin` | self-hosted forges differ within one project |
| `checks` | the build files: `package.json` scripts, Gradle wrapper, Maven, Makefile `test` (§7); explicit repository `checks` replace them by default (`checks_mode: "merge"` opts into per-id merging) | **always for a modified repository**: a command or `[]`, proposed by the run and committed by the developer on the base branch; never for a read-only repository |
| `ci.options.pipelines` | a project rule with `{repo}`, then a search (§6.4) | neither finds the pipeline |
| `vcs.merge.mode` | — (project default) | the repository has branch protection: it can only tighten |
| `vcs.push_branch` | — (project default) | practically never |
| `release` | the project's release logic; the route decides *whether* a repository is published (`[release]`) | the repository publishes differently from the others |

- **Derived values are visible.** The startup confirmation, the `Started` comment and
  `/dev-rover config` show the source of each one (`detected: package.json`, `detected:
  origin/HEAD`, `project rule: Platform/{repo}`). They are resolved at startup and frozen with the
  run, so resume uses the same ones.
- **What is saved, and when.** A value derived for free at every run is not saved as a configuration
  value: saving it would freeze something the repository already states (a new npm script, a renamed
  branch). The check contract is the exception: a modified repository's `repo.jsonc` is created or
  updated by the developer in the main checkout and committed on the base branch, not by the run.
  The run only proposes the content. A value found by a **search** (a Jenkins job outside the project
  rule) or given by a **human** remains a proposal too; the developer writes it.
- **Only repositories the run changes.** A repository read only for context (another service's API,
  a library) needs no worktree, no check and no settings. A modified repository needs its committed
  check file before the worktree exists (§7).
- **Legacy answers.** The launch no longer asks for checks or pipelines; a check comes from the
  committed file and a pipeline from the project rule. `answers` and `pin` in old checkpoints are
  read for compatibility but no longer written; the run never writes `repo.jsonc`.
- `repo.jsonc` is created by the developer, by `/dev-rover init --repo <path>`, or by `setup` →
  Migrate (§5.11). Never by a run.

**Names written in a work item.** The planner submits the repository names exactly as the work item
writes them (`mentions`); the engine resolves them against what discovery found and rewrites only
the ones it can resolve deterministically: an exact name, a name that ends with the mentioned words
after an organizational prefix (`onboarding-service` → `s-onboarding-service`), or a configured
alias. A typo, an ambiguous mention or a name nobody found stops the plan with a question — never an
implicit edit. The mapping is shown at the approval gate and recorded in the `Planned` comment.

### 5.4 How configuration layers merge

Precedence, from lowest to highest:

```
dev-rover defaults
  < ~/.config/dev-rover/config.jsonc           (user)
  < <project>/.dev-rover/config.jsonc           (team)
  < <project>/.dev-rover/config.local.jsonc     (user overrides for the project)
  < derived from the repository                (main branch, forge, checks, pipelines; §5.3)
  < <project>/.dev-rover/repos/<repo>.jsonc     (team exceptions for a repository it does not own)
  < <repo>/.dev-rover/repo.jsonc                (repository-specific keys only)
  < command flags                              (run)
```

- The two repository files accept only repository keys (`schema/repo.schema.json`), with
  `checks_mode` accepted only in `<repo>/.dev-rover/repo.jsonc`; the project
  file no longer accepts `checks`, `vcs.main_branch` or `checks_mode` (nor do user and local files).
- Objects merge by key; **arrays and scalars replace earlier values**; `null` clears a value except in
  an individual `tracker.states` mapping, where it explicitly disables transitions. Checks merge by
  id across derived and hub layers; repository `checks` replace derived and hub checks unless the
  repository sets `checks_mode: "merge"` (an absent `checks` key inherits lower layers either way).
- Adapter `options` merge only when the adapter is the same. If a layer changes `adapter`, the
  inherited options are discarded.
- **Team limits**: the team can restrict the values allowed in higher layers. Users and flags
  cannot override those limits.

```jsonc
"limits": {
  "run.human_review_point": ["before-merge", "before-push"],   // "never" is not allowed in this project
  "drive_mode.default": ["manual", "eco", "cruise"],           // no expedition
  "run.max_dev_turns": { "max": 3 },                           // numeric limits are supported too
  "run.local_checks": ["on"]                                   // nobody may skip the local checks
}
```

- A repository can only **tighten** merge rules (e.g. `merge.mode: "pull-request"` because it has
  branch protection), never loosen them.
- The effective config is **frozen** in run state at startup. File changes during a run take
  effect only on the next run.

### 5.5 Adapter configuration

Every port has the same shape: which adapter to use and its options. The adapter supplies the
`options` schema, and the resolver validates it.

```jsonc
"tracker": {
  "adapter": "jira",
  "options": {
    "mcp": "atlassian-jira",          // connection: MCP server name in opencode.json
    "site": "acme.atlassian.net",
    "project": "ABC"
  },
  "states": {                         // mapping: logical state → actual state
    "draft":       "Draft",
    "ready":       "Ready for Development",
    "in_progress": "In Progress",
    "in_review":   "In Review",
    "done":        "Done",
    "blocked":     null               // null = no transition, just a comment
  },
  "hierarchy": { "container_types": ["Epic"] }
}
```

The **logical states** (`draft`, `ready`, `in_progress`, `in_review`, `done`, `blocked`) are
dev-rover's fixed vocabulary. Each adapter knows how to translate “move to state X” in its system:
- Jira → transition (ID resolved at runtime).
- GitHub Issues → label (`status:in-progress`) or a project's Status field; `done` can close the issue.
- local-md → `status:` field in the front matter.

### 5.6 Complete examples

**Scenario A — single repository, GitHub Issues + GitHub Actions.** One committed file, and no
repository settings at all:

```jsonc
// my-app/.dev-rover/config.jsonc
{
   "$schema": "https://raw.githubusercontent.com/fabioformosa/dev-rover/main/schema/config.schema.json",
  "tracker": {
    "adapter": "github-issues",
    "options": { "owner": "acme", "repo": "my-app" },          // proposed by setup from origin
    "states": { "in_progress": "label:status/in-progress", "in_review": "label:status/review", "done": "close" }
  },
  "forge": { "adapter": "github" },
  "ci":    { "adapter": "github-actions" },                     // every workflow the push triggers
  "run":   { "human_review_point": "before-merge" }
}
```

The checks come from `package.json` (`build`, `typecheck`, `lint`, `test`), the main branch from
`origin/HEAD`. Everything else (review gate, maximum development turns, branch conventions…) uses
the defaults.

**Scenario B — workspace hub, Jira + Jenkins + multiple repositories.**

```jsonc
// hub/.dev-rover/config.jsonc   (team)
{
   "$schema": "https://raw.githubusercontent.com/fabioformosa/dev-rover/main/schema/config.schema.json",
  "tracker": {
    "adapter": "jira",
    "options": { "mcp": "atlassian-jira", "site": "acme.atlassian.net", "project": "ABC" },
    "states": { "ready": "Ready for Development", "in_progress": "In Progress",
                "in_review": "Developer review", "done": "Ready to Test", "blocked": null },
    "entry_states": ["ready", "in_progress"],
    "require_acceptance_criteria": true,
    "comments": "summary",
    "language": "en"
  },
  "forge": { "adapter": "bitbucket-community", "options": { "server": "bitbucket" } },
  "ci":    { "adapter": "jenkins", "options": { "url": "https://jenkins.acme.com",
                                                "token": "{env:JENKINS_TOKEN}",
                                                "pipelines": ["Platform/{repo}"],   // multibranch jobs
                                                "search_if_no_match": true } },
  "repos": { "discovery": { "roots": ["internal", "external"] } },
  "plan": {
    "templates": { "*": "templates/story.md", "bug": "builtin:bug" },
    "target_state": "ready"
  },
  "vcs": {
    "branch": "dev-rover/{id}-{slug}",
    "commit_message": "[{id}] {type}: {summary}",
    "merge": { "mode": "local-merge", "strategy": "ff-or-merge" },
    "cleanup": ["worktree", "local-branch", "remote-branch"],
    "worktrees": "../worktrees"           // default: <worktrees>/<task>/<repository>
  },
  "run": {
    "human_review_point": "before-merge",
    "review_gate": "must-fix",
    "reviewers": ["code", "security", "test"],
    "max_dev_turns": 3,
    "max_check_fixes": 3,
    "local_checks": "on",
    "ci": { "run_on": ["branch", "main"], "on_red_main": "fix-forward", "max_fix_turns": 3,
            "queue_timeout": "10m", "run_timeout": "60m" }
  },
  "limits": { "run.human_review_point": ["before-merge", "before-push"] }
}
```

Most repositories of this hub have no file: Gradle and npm checks come from their build files, the
main branch from `origin/HEAD`, the Jenkins job from `Platform/{repo}`. Only the exceptions do:

```jsonc
// billing-service/.dev-rover/repo.jsonc   (repository owner, in the repository)
{
   "$schema": "https://raw.githubusercontent.com/fabioformosa/dev-rover/main/schema/repo.schema.json",
  "checks": [                                                // `gradlew check` would also run slow integration tests
    { "id": "compile", "run": "./gradlew compileJava compileTestJava" },
    { "id": "test",    "run": "./gradlew test", "targeted": "./gradlew test --tests \"{pattern}\"" },
    { "id": "sonar",   "run": "./gradlew sonar -Dsonar.qualitygate.wait=true" }
  ],
  "ci": { "options": { "pipelines": ["Billing Team/billing-service", "Sonar/billing-service"] } },
  "vcs": { "merge": { "mode": "pull-request" } }             // this repository has branch protection
}
```

```jsonc
// hub/.dev-rover/repos/legacy-gateway.jsonc   (team, for a repository of another team)
{
   "$schema": "https://raw.githubusercontent.com/fabioformosa/dev-rover/main/schema/repo.schema.json",
  "checks": []                                               // answered "none" at a run confirmation
}
```

```jsonc
// ~/.config/dev-rover/config.jsonc   (yours, suggested by /dev-rover init)
{
  "drive_mode": {
    "default": "cruise",                                     // without --drive-mode; defaults to eco if absent
    "eco":        "github-copilot/claude-haiku-5.5#low",     // provider/provider's model ID#effort
    "cruise":     "github-copilot/gpt-6.1-sol#medium",
    "expedition": "github-copilot/claude-opus-5.5#high"
  },
  "escalation": { "enabled": true, "after_failed_turns": 1 },
  "router": { "model": "github-copilot/claude-haiku-5.5#medium" }   // default: the lowest tier's model
}
```

### 5.7 Configuration lifecycle

| Command | What it does |
|---|---|
| `/dev-rover setup` | Repeatable wizard: review all configuration, a single section, or `doctor` warnings. Starts from `init` defaults if config is missing. Asks for details based on the selected tracker, CI, and release options (the tracker's `owner`/`repo` proposed from `origin`), and suggests models. It does not write repository settings into the project. Previews changes, saves on confirmation, and runs `doctor`. Does not edit `opencode.json(c)` or overrides. **Migrate** mode: §5.11. |
| `/dev-rover init` | Generates starter configuration without asking questions or overwriting existing configuration files. |
| `/dev-rover init --repo <path>` | For a single repository's `repo.jsonc` only, when the owner wants one: pins the derived checks as a starting point to edit; the main branch stays derived from `origin`. |
| `/dev-rover doctor` | Validates the schema and checks adapter prerequisites (MCP servers present and authenticated, CLIs installed, environment variables). Reads a task to test the tracker and checks that local check commands are executable, CI is reachable, and models (`ctx.model.list`), skills, agents, and plan templates are available. Reports keys that need **Migrate**, repositories without checks, and pre-push hooks that repeat a check (§7). |
| `/dev-rover config [key]` | Shows the effective config and the **source** of each value, including derived ones (`detected: …`, `project rule: …`). |
| `/dev-rover run <id>` | Resolves and validates the config, resolves the repository settings of the route and asks for the missing ones (offering to save them, §5.3), posts the task title and effective flag values with their sources in chat, asks for native confirmation, and freezes the config for the run. Every lookup before the confirmation is bounded and named on the run card (the tracker read, the CI pipelines of the route), so a server that does not answer cannot hold the launch; a launch stopped before it begins says so, instead of reporting a refusal. |

Example `/dev-rover config` output during a run started with `--drive-mode=cruise`:

```
drive_mode.default         "cruise"       flag --drive-mode
drive_mode.eco             "github-copilot/claude-haiku-5.5#low"   ~/.config/dev-rover/config.jsonc
run.human_review_point     before-merge   .dev-rover/config.jsonc   [limit: before-merge|before-push]
run.review_gate            must-fix       default
run.max_dev_turns          3              default
                                          for billing-service:
checks                     [compile, test, sonar]   billing-service/.dev-rover/repo.jsonc
vcs.main_branch            "master"       detected: origin/HEAD
ci.options.pipelines       ["Billing Team/billing-service", "Sonar/billing-service"]   billing-service/.dev-rover/repo.jsonc
vcs.merge.mode             pull-request   billing-service/.dev-rover/repo.jsonc
                                          for web-portal:
checks                     [build, lint, test]   detected: package.json
vcs.main_branch            "main"         detected: origin/HEAD
ci.options.pipelines       ["Platform/web-portal"]   project rule: Platform/{repo}
```

For the workflow from a dev-rover user's perspective, see [getting-started.md](getting-started.md).

<a name="58-adapter-preset-e-integrazioni-nuove"></a>

### 5.8 Adapters, presets, and new integrations

The principle: **integrations are configuration, not code.** Each port has a few adapters
implemented in code. Specific systems (Jira, Jenkins, YouTrack…) are **presets**: ready-to-use
configurations for a generic adapter. [`presets/`](../presets/) includes **`jira`** (tracker, via
the Atlassian MCP server) and **`jenkins`** (multibranch CI, via the Jenkins MCP server).
*(To do: have `init` suggest mappings; add `--save-preset`.)*

```jsonc
// .dev-rover/config.jsonc
"tracker": {
  "adapter": "jira",
  "options": { "cloudId": "acme.atlassian.net", "project": "ABC", "site": "acme.atlassian.net" },
  "states": { "ready": "Ready for Development", "in_progress": "In Progress", "in_review": "Developer review", "done": "Ready to Test" },
  "hierarchy": { "container_types": ["Epic"] }
},
"ci": { "adapter": "jenkins", "options": { "pipelines": ["Platform And Billing/{repo}"], "search_if_no_match": true } }
// <repo>/.dev-rover/repo.jsonc, only when the job does not follow the rule
"ci": { "options": { "pipelines": ["Platform And Billing/admin-ui"] } }
```

- **jira**: reads with `getJiraIssue` (Markdown, or HTML when `description_format` is `html`),
  finds children with JQL `parent = <id>`, uses the transition that leads to the target state
  (from `listJiraIssueTransitions`), adds `Blocks` links with `createJiraIssueLink`, and reads the
  last 100 comments in Markdown. `tracker.options.description_format` selects `markdown` (the
  default) or `html`: with `html`, `plan` and `explore` write the Atlassian HTML the Jira editor
  renders (panels, task lists) and the preset asks Jira for it in both directions; the reader
  accepts both forms whatever the option says, so a description Jira hands back as HTML still
  matches the template. Comments stay Markdown.
  Status labels are localized to the account's language, so the preset compares status ids and
  resolves every configured state name through `listJiraStatuses`; the committed `tracker.states`
  map works for every account. A status id missing from the issue payload comes from a JQL search
  by key, and the transition destination id from `responseFields`.
- **jenkins**: each entry of `pipelines` is a multibranch job; the branch build is `<job>/<branch>`. The SHA comes from the log (`Obtained [<path>/]Jenkinsfile
  from <sha>`, both root and subfolder Jenkinsfiles) because the build does not report it. Only a build of that SHA counts. If a newer
  build starts for a different commit, the wait times out (`queue_timeout`) rather than taking the
  wrong build. Failed build logs are filtered to the relevant lines.
- Verified against recorded responses from real servers (`test/adapters/presets.test.ts`), but not
  yet in a full run on a real project.

```
"adapter": "jira"
   │ 1. built-in?   tracker: local-md · mcp · command · script
   │                ci:      none · mcp · command · script
   │                release: none · command · skill · mcp · script
   │ 2. preset, at the first location containing <name>/preset.jsonc:
   │      <project>/.dev-rover/adapters/  →  entries in "adapters" (directories or npm packages
   │      with a presets/ directory)  →  dev-rover's presets/
   ▼
preset jira = { port: "tracker", extends: "mcp", options: { server, operations, … } }
   │ config "options" merge over preset options (objects merge by key)
   ▼
 generic "mcp" adapter ──▶ tools from the MCP server configured in OpenCode (ctx.tool, no model)
```

Configuration looks the same for a preset and a coded adapter: use `"adapter": "<name>"`.
`/dev-rover doctor` shows where each adapter comes from and, for MCP adapters, whether the server
offers all the tools the operations use.

**Preset structure**: a `<name>/` directory with `preset.jsonc` (schema:
[`schema/preset.schema.json`](../schema/preset.schema.json)) and, optionally, a `script` module.
Keep it in the project, in a shared directory, or in an npm package.

```jsonc
// .dev-rover/adapters/youtrack/preset.jsonc
{
  "port": "tracker",
  "extends": "mcp",                                   // mcp | command | script (release also supports skill)
  "options": {
    "server": "youtrack",                              // the MCP server name in OpenCode
    "operations": {
      "fetch": {
        "tool": "get_issue", "args": { "issueId": "{id}" },
        "map": { "id": "idReadable", "title": "summary", "status": "customFields.State.name", "description": "description" }
      },
      "transition": { "tool": "update_issue", "args": { "issueId": "{id}", "State": "{state}" } },
      "comment":    { "tool": "add_comment",  "args": { "issueId": "{id}", "text": "{body}" } },
      "comments":   { "tool": "list_comments", "args": { "issueId": "{id}" }, "select": "comments", "map": { "body": "text" } },
      "create":     { "tool": "create_issue", "args": { "project": "{options.project}", "summary": "{title}", "description": "{description}" },
                      "map": { "id": "idReadable" } }
    }
  }
}
```

```jsonc
// .dev-rover/config.jsonc: the project adds only its own settings
"tracker": { "adapter": "youtrack", "options": { "project": "ABC" } }
```

**Operations.** Each operation is a step or a list of `steps`. Each step calls a `tool` (mcp)
or a `run` command (command). Read the result with `select` (what to keep) and `map` (field →
expression, applied to each element of a list). Expressions use **JSONata**.

- `{id}`, `{options.project}`: a value from scope; if it makes up the entire string, it retains its type.
- `{= expression }`: JSONata over the scope, where each entry is also a `$name` variable.
- `as`: adds a step's result to the scope of subsequent steps.

```jsonc
"transition": { "steps": [
  { "tool": "getTransitionsForJiraIssue", "args": { "issueIdOrKey": "{id}" }, "as": "t" },
  { "tool": "transitionJiraIssue",
    "args": { "issueIdOrKey": "{id}", "transition": { "id": "{= t.transitions[to.name = $state].id }" } } }
]}
```

**What each port requires.**

| Port | Operations (scope) | Expected response after select/map |
|---|---|---|
| tracker | `fetch` (id), `children` (id), `create` (type, title, description, parent), `update` (id, title, description, parent), `link` (from, to, kind), `transition` (id, state), `comment` (id, marker, body), `comments` (id) | `fetch`: `{ id?, title, type?, status, url?, description, acceptance_criteria?, parent?, blocked_by? }`; `children`: list; `create`: `{ id, status?, url? }`; `comments`: list of `{ body }` |
| ci | `find` (repo, sha, branch), optional `status` (run), optional `logs` (run) | `[{ id, sha?, status, result?, url? }]`; `logs`: text |
| release | `check`, `preview`, `publish` (taskId, repo, leg, mainBranch, params, worktree, sha) | `{ ok, reason? }`, text, the publication |

- **Tracker**: `fetch`, `transition`, `comment`, and `comments` are required; the others support
  explore and containers. Descriptions are written in the tracker's `description_format` —
  Markdown by default, the Atlassian HTML a Jira project opts into — and read in both forms.
  Without `acceptance_criteria`, the criteria come from the marked section of the template. Checkpoint data
  travels **inside the comment** in a ` ```dev-rover-data ` block so any tracker can preserve it.
  Comments without a `**[dev-rover] …**` marker are ignored.
- **CI**: dev-rover waits without a model. It calls `find` every `poll` seconds (default 30)
  until the run for **that** SHA appears (a run without `sha` counts only if it is the sole run).
  The `run.ci` `queue_timeout` and `run_timeout` apply to each pipeline. On failure it reads `logs`. CI options
  merge with those of the repository settings (e.g. its `pipelines`).
- **command**: only simple words (`{id}`) go on the command line. The entire scope arrives as
  JSON on stdin (or as the text specified by `stdin`), and the response comes from stdout. A value
  with spaces or shell characters is rejected rather than interpolated.
- **script**: `options.module` (relative to the preset or project) default-exports
  `(options, context) => port`; `context` has `projectDir`, `templates`, `callTool(server, tool,
  args)`, `shell`, and `signal`. It loads on first use. Use it when mapping is not enough.

**How to add an integration**, from least to most effort:

1. **MCP available**: a preset with `extends: "mcp"`. *(To do: have `/dev-rover init` list the
   server's tools, suggest a mapping with an LLM, try it on a real task, and save it.)*
2. **CLI available**: a preset with `extends: "command"`.
3. **Neither available**: a preset with `extends: "script"` and its own module.

`/dev-rover doctor` checks resolution and, for MCP, tool availability. *(To do: run the port's
contract suite against the adapter, §14.)*

### 5.9 Explore and plan: templates, hierarchy, and states

```jsonc
"explore": {
  "templates": { "container": "builtin:initiative", "item": "builtin:draft" },   // default
  "target_state": "draft"                     // must be one of plan.entry_states
},
"plan": {
  // Work item type → template. "*" applies to types without their own entry. Type names are
  // case-insensitive. null removes an inherited entry.
  "templates": { "*": "builtin:work-item", "bug": "builtin:bug" },   // default
  "entry_states": ["draft", "ready", "in_progress", "blocked"],       // default
  "target_state": "ready"                     // must be one of tracker.entry_states
},
"tracker": {
  "hierarchy": { "container_types": ["epic"] } // default; explore creates the first type in the list
}
```

**Built-in templates**, in [`templates/`](../templates/):

| Template | Used by | Sections |
|---|---|---|
| `builtin:work-item` | plan | Summary · Context · Acceptance criteria · Out of scope (optional) · Route (optional, §2.4) · Tasks · Testability (Preconditions / Steps / Cleanup, tags _(revert)_ / _(keep: reason)_) · Open questions (optional) |
| `builtin:bug` | plan, bug type | Summary · Context · Steps to reproduce · Expected vs actual · Acceptance criteria |
| `builtin:initiative` | explore, container | Summary · Objective · Capability map (optional) · Decisions · Risks (optional) · Out of scope · Open questions (optional) |
| `builtin:draft` | explore, draft work item | Summary · Scope · Acceptance criteria (optional, first pass) |

Each has an HTML counterpart with the same sections and directives — `builtin:work-item-html`,
`builtin:bug-html`, `builtin:initiative-html`, `builtin:draft-html` — for a Jira project that sets
`description_format: "html"`; the work-item one shows Summary as an info panel (§5.8).

**A team template** is a Markdown file with a path relative to `<project>/.dev-rover/`:

```markdown
Text before the first heading: guidance for the planner on the whole work item.

## Summary
Guidance for the planner on this section. It is never copied into the work item.

## Acceptance criteria
<!-- dev-rover: acceptance-criteria -->
A list, with one criterion per entry.

## Notes
<!-- dev-rover: optional -->
…
```

- Each `## ` heading is a section of the work item, in that order. Sections are required unless
  marked with the `optional` directive.
- `acceptance-criteria` marks the section with the acceptance criteria. It must contain a list,
  which is where the criteria come from when the tracker has no dedicated field. With
  `tracker.require_acceptance_criteria: true`, every plan template must have a required one.
- `route` marks the section with the legs (§2.4), at most one per template; it is usually also
  `optional`. Plan validates its format and checks the repositories against what discovery found.
- A submission is **rejected** (and the planner corrects it) if a required section is missing,
  a section is empty or contains `TBD`, a section is not in the template, or the acceptance
  criteria are not a list.
- The work item is written in Markdown, with sections in template order. The adapter converts
  it to the tracker's format (e.g. ADF in Jira). Titles and description content use
  `tracker.language`, including for containers and work items created by explore. Template
  section names stay as configured.
- Plan uses the work item's type to select the template and does not change the type. In explore,
  the planner and the human choose the type of each work item.

**Hierarchy.** `container_types` specifies which types contain other work items. They are explored,
not planned or developed. Explore creates at most two levels (container → work item). Running
explore again can add work items to an existing container. Without container types, explore can
only discard or create one work item at a time.

**States.** Explore and plan use logical states, mapped with `tracker.states` like any other
state. The resolver rejects an inconsistent chain: `explore.target_state` outside
`plan.entry_states`, or `plan.target_state` outside `tracker.entry_states`.

<a name="510-tappe-e-rilasci"></a>

### 5.10 Legs and releases

```jsonc
// <project>/.dev-rover/config.jsonc (team)
"run": { "legs": "halt" },                  // default; "nonstop" = one gate, at the first leg
"release": {
  "adapter": "command",                        // mcp | command | script | none (default)
  "options": { "publish": { "run": "./scripts/release.sh" } },
  "params":  { "kind": "snapshot" }            // team defaults, passed through unchanged
},
"limits": { "release.params.kind": ["snapshot"] }   // the team can restrict a parameter too
```

```jsonc
// billing-model/.dev-rover/repo.jsonc (library owner)
"release": {
  "adapter": "gradle-library-release",         // a team preset, §5.8
  "params": { "bump": "minor" }
}
```

```
/dev-rover run ABC-12 --legs=nonstop --release.kind=release --release.bump=patch
```

**Who decides what.** *How* a repository is published (a skill, a command, an MCP job) is usually
one mechanism per team: it lives in the project, and a repository overrides it only when it
publishes differently. *Whether* a repository is published is decided by the route (`[release]`),
not by configuration. *How this time* (`params`) belongs to the run or the project, within
`limits`. A repository that the team's release logic cannot publish is found by `release.check`
at startup, only for the repositories of a `[release]` leg: nothing has to be configured beforehand.

**Why release logic is external.** Snapshots, releases, tags, changelogs, registries: each
technology has its own concepts and steps (Gradle `-SNAPSHOT` published by the main pipeline, npm
dist tags, a Jenkins job triggered by a tag, a release skill with a changelog…). The workflow
cannot know those details. It only knows **when** publication is needed (after the `[release]`
leg is on main and green) and **what** it needs (artifacts for later legs). The `release` port
handles **how** (§6.5) and is configured like the other ports, per project or repository.

**Parameters: dev-rover passes them through.**
- `release.params` is an open-ended object. Release logic decides the names (`[a-z0-9_-]`) and
  values. Values from `--release.<name>=<value>` arrive as strings.
- They follow the same layering as any other key (default < user < team < local < repo < flag),
  with their sources in the startup confirmation table, and are subject to team `limits`.
- They are **frozen** for each repository at startup. `resume` cannot set them again (its release
  flags are refused), and another machine uses the same parameters.
- Release logic receives them unchanged in `check`, `preview`, and `publish`.
- A release preset can declare a parameter schema (`params.schema.json`). The resolver then
  validates parameters, and the startup confirmation asks for any missing required ones.
  Without a schema, parameters pass through unchecked.

### 5.11 Migrations: `/dev-rover setup` → Migrate

A change to the configuration without backward compatibility comes with a **migration**, so the
team never edits old keys by hand. The loader and `doctor` refuse an old key with its migration
named ("`policy` is now `run`: run `/dev-rover setup` → Migrate"); old keys are never silently
accepted.

- **Each migration is a step in code** that recognizes its old shape and rewrites it. Running it
  again changes nothing, so no `version` field is needed in the files.
- **It edits, it does not rewrite**: changes go through `jsonc-parser`, so comments and layout stay.
- **Scope**: the project's `config.jsonc` and `config.local.jsonc`, the hub's `repos/*.jsonc`,
  and the `repo.jsonc` of the repositories discovery finds, one repository at a time.
- **Preview first**: the changes of every file, then one confirmation per file; nothing is written
  without it. Setup offers Migrate before anything else, because the loader cannot read the old
  keys.

| Old | New |
|---|---|
| `policy.*`, and `limits["policy.*"]` | `run.*`, and `limits["run.*"]` |
| `checks` in the project | removed when they equal the derived ones; otherwise moved to `.dev-rover/repo.jsonc` (single repository) or to the repository the human names |
| `vcs.main_branch` in the project | removed when it equals `origin/HEAD`; otherwise moved as above |
| `ci.options.job`, `ci.options.workflow` | `ci.options.pipelines: [<value>]` |
| `vcs.merge.mode: "local-push"` | `"local-merge"` |
| `repos.catalog`, `repos.resolve` | removed (already ignored) |

---

## 6. Ports and contracts

### 6.1 Generic adapters

| Adapter | How it works | What it covers |
|---|---|---|
| `mcp` | maps each operation to one or more tools from an MCP server configured in OpenCode | SaaS systems with MCP (Jira, Linear, YouTrack, Jenkins…) |
| `command` | each operation is a shell command that returns JSON | any system with a CLI (`gh`, `glab`, `az`, internal CLIs) |
| `script` | TypeScript module that implements the contract | logic a mapping cannot express (waits, pagination, specialized APIs) |
| `local-md` | tasks as Markdown files with front matter | users without a tracker; harness tests |
| `none` | no-op | no CI, no forge (Git only) |

The spike confirmed that the plugin calls MCP tools directly (`ctx.tool.list()` includes MCP
tools with their `execute` functions). The `mcp` adapter is deterministic and uses no tokens.

**Reference adapters.** The built-in presets also validate each port's contract against systems
with different models, so no single system dictates the shape of the contract:

| Port | Validated against | Why these |
|---|---|---|
| tracker | `jira` (MCP) · `github-issues` (`gh` CLI) · `local-md` | transitions vs. labels and closure vs. files |
| forge | `github` (CLI) · `none` | with and without PRs / branch protection |
| ci | `github-actions` (CLI with watch) · `jenkins` (polling) · `none` | native waiting vs. polling vs. no CI |

### 6.2 The `tracker` port

| Operation | Normalized output |
|---|---|
| `fetch(id)` | `{id, title, type, status, url, description, acceptance_criteria[], parent?, blocked_by[], labels[]}` |
| `children(id)` | work items whose parent is `id` |
| `create(type?, title, description, parent?)` | `{id, status, url}` — used by explore; the tracker's initial state |
| `update(id, title, description, parent?)` | — used by explore and plan |
| `link(from, to, "blocks")` | — `from` must be closed before `to` can be developed |
| `transition(id, logical_state)` | `{from, to}` |
| `comment(id, marker, body, data?)` | `{url}` — `data` is the machine-readable payload (run checkpoint, explore index) |
| `markers(id)` | comments with dev-rover markers and their `data`, oldest first |

- `description` is written in the tracker's `description_format` — Markdown unless a preset opts
  into HTML, as the Jira preset does — in the sections defined by the template (§5.9). Reading
  accepts both forms, whatever the option says. The adapter asks the tracker for the format and
  passes the content through unchanged; dev-rover emits the headings and never converts a body.
- The adapter stores `data` alongside the comment, out of the reader's way: in Jira, for example,
  in a collapsible block (expand) at the end of the comment; in local-md, in a block in the file.
- Hierarchy and dependencies vary by tracker: in Jira, `parent` is the parent field (Epic → Story)
  and `blocks` is an issue link; in local-md, they are the `parent:` and `blocked_by:` front matter fields.

Other presets (`gitlab-issues`, `azure-boards`, `linear`, `youtrack`…) are just configuration.

#### local-md: IDs and hierarchy (proposal)

- **The ID lives in the front matter** (`id: DR-12`), with a configurable prefix, and is the
  source of truth. The filename `DR-12-export-csv.md` is just for discoverability. Commands take
  the ID (or the path, for convenience). Neither the path nor the slug is the ID: moving the
  file changes the path, and a plan that changes the title changes the slug.
- **Sequential numbers**, assigned at creation by reading existing files. Two parallel branches
  can create the same number; `doctor` flags duplicates.
- **Hierarchy lives in the front matter** (`parent:`, `blocked_by:`), not in directories.
  Changing a parent should not move files. A container is a file like any other, with its own template.
- **Markers live in the file**, after the `<!-- dev-rover:log -->` line. Each entry starts with
  a `<!-- dev-rover:marker {…} -->` comment containing the marker, timestamp, and `data`.
  Only the text before the log is the description. The file stays readable, and HTML comments
  are invisible in rendered Markdown.
- **Who commits the files**: no automatic commits for now. dev-rover edits them in the project
  checkout (`tracker.options.dir`, default `tasks`), and whoever works on the project commits
  them. States not mapped in `tracker.states` are written under their logical names
  (`ready`, `in_progress`, …).

### 6.3 The `forge` port

Git stays generic (fetch, worktree, merge, push). The forge handles PRs, links to diffs, branch
protection detection, and remote branch deletion. `gitlab`, `bitbucket-community`, `atlassian-bitbucket`, and `azure` are presets.
The [PR workflow](#26-branch-ci-and-merge-workflows) requires a forge preset
that can open or reuse a PR from a published task branch to the configured target branch.

The forge also owns the verdicts a human can give on a pull request. `actions()` declares the ones
it performs, in presentation order, and the engine offers exactly that list; `verdict(input)` performs
one of them. On GitHub that is a review with `event: APPROVE` or `REQUEST_CHANGES`, a conversation
comment (`POST .../issues/{n}/comments`, never a review with `event: COMMENT`), a merge
(`PUT .../pulls/{n}/merge` with `merge_method` and the confirmed head as `sha`), or a close
(`PATCH .../pulls/{n}` with `state: closed`). `forge.options.merge_method` is `merge` by default and
the preset validates it (`merge`, `squash`, `rebase`) when the adapter is created. A verdict is keyed
to the head it answered: the same head reports it without asking, a moved head reports it expired.

### 6.4 The `ci` port

| Operation | Notes |
|---|---|
| `find_run(ref, sha)` | the run tied to **the pushed SHA** (never “the latest green run”) |
| `wait(run)` | blocks, subject to `queue_timeout` and `run_timeout` |
| `result(run)` | `success \| failure \| cancelled \| timeout \| unknown` |
| `logs(run, tail)` | writes the full log to a file; returns its tail and path |
| `url(run)` | clickable link |

`gitlab-ci`, `azure-pipelines`, and others are presets.

**Pipelines.** Every CI preset reads `options.pipelines`: the pipelines of a repository that must
be green on a SHA. The wait succeeds only when **all** of them are green; a red one fails it, and
its logs go to the ci-fixer. In the project the entries are **rules** with `{repo}` (the
repository name from `origin`) and `{owner}`; a repository's settings replace the list with literal
values. All pipelines are assumed to start on the pushed SHA.

| Preset | `pipelines` | Without the key |
|---|---|---|
| `github-actions` | `"triggered"`: every run started by the push of that SHA, complete once all have finished and one more look finds no new one · a list of workflow files · *(to do)* `"required"`: the checks the target branch's protection requires | `triggered` |
| `jenkins` | a list of multibranch jobs or rules (`"Platform/{repo}"`), plus `search_if_no_match` | required: Jenkins cannot list the builds started by a SHA |

**Branch protection** is a set of forge rules on a branch (usually main): no direct push, a PR with
N approvals, named checks green before merge. dev-rover would read it for two things: `required`
above, and choosing `pull-request` when direct pushes are refused. *(To do: the GitHub MCP server
offers no tool that reads it; the rulesets API — `GET /repos/{owner}/{repo}/rules/branches/{branch}`,
readable with read access — through `gh api` is the likely way.)*

**Finding a Jenkins job.** For each repository of the route, in order: the repository settings;
each rule of the project, kept if the job exists (`get_item`); with `search_if_no_match`, a search
(`query_items`) whose candidates are kept only if their configuration points to the same `origin`
(`get_item_config`): the candidates whose name holds the repository's name first, and only a single
match counts. A job found by the search, or given by the human when the search finds nothing, is
offered for saving at the run's start (§5.3). The preset declares these as the optional operations
`exists`, `candidates` and `source`, so another CI can offer the same.

### 6.5 The `release` port

Publishes the repositories in a `[release]` leg for later legs to use. This is the only
technology-specific point: the core knows when to call it and what to get, not how to release.

| Operation | When | Output |
|---|---|---|
| `check(repo, leg, main, params)` *(optional)* | at startup, before touching anything | `undefined` if it can proceed; otherwise the run does not start and reports why (e.g. “the main pipeline does not publish snapshots: rerun with `--release.kind=release`”) |
| `preview(repo, leg, worktree, main, params)` *(optional)* | at the leg's gate, read-only | text shown to the human: version, changelog, tag, job |
| `publish(repo, leg, worktree, main, params, sha)` | after merge, push, and green CI for the leg | `{ status: published \| failed, summary, artifacts: [{ name, version, … }], url?, notes? }` |

- **Idempotent per (repo, sha)**: if the SHA has already been published, `publish` returns the
  existing publication instead of repeating it. This makes resuming safe after a mid-release crash.
- **Never retried automatically** after `failed`: tags and versions are usually immutable, and
  only a person knows what happened. The run stops; an explicit `resume` calls `publish` again
  on the same SHA.
- **Evidence, not hope**: `published` means the release actually published for that SHA (the job
  succeeded and the publish stage ran), not “queued” or “some green build.” Verification belongs
  to the adapter, which knows the system.
- `artifacts` goes into briefs for later legs' workers (`upstream`, §2.4). `notes` goes into the
  closing comment (e.g. “billing-service depends on a snapshot: release billing-model and update
  the dependency in a follow-up work item”).
- Adapters work as for other ports (§6.1): `command` (a script that receives JSON on stdin and
  returns JSON), `skill`, `mcp` (e.g. trigger a job on a tag and wait, as with CI), `script`
  (TypeScript).
- **`skill`**: a release that needs judgment (LLM-written changelog, version choice) uses a
  **team skill**, e.g. `pnb-library-release`. For each operation, dev-rover opens an unattended
  session with the `roles/releaser.md` playbook, the skill in context, and the operation in the
  brief, then reads the JSON response. `check` and `preview` are read-only (`edit` denied, no
  push); `publish` can push tags and release commits, never with force. Options: `skill`
  (required), `model` (defaults to the main session's model), `timeout` in minutes (60),
  `check` and `preview` (`false` to skip them). `/dev-rover doctor` verifies that the skill exists.

```jsonc
// s-common/.dev-rover/repo.jsonc
"release": {
  "adapter": "skill",
  "options": { "skill": "pnb-library-release", "model": "github-copilot/gpt-6.1-sol#high" },
  "params": { "kind": "release" }
}
```

### 6.6 The `checks` port

There is no adapter: this is a list of commands from the repository settings (§5.3), derived from
the build files unless `repo.jsonc` names them, each with `id`, `run`, `targeted?`, `when`
(`always` | `before-merge`), and `blocking`. Repository `checks` replace derived and hub checks by
default; `repo.jsonc` `"checks_mode": "merge"` keeps per-id merging with them. `[]` means the
repository has no checks. See §7.

---

## 7. Build, tests, and quality gates: derive, run once, never repeat on the same content

**A check is a repository-entry requirement, not a launch question.** Read-only repositories have
no worktree and no check. A repository the run modifies must have a `.dev-rover/repo.jsonc` committed
on the base branch, declaring its checks or an explicit empty list. The run never writes that file:
it proposes the content, the developer creates or updates it in the main checkout and commits it on
the base branch. The worktree is created only after the check is ready, so the file is inherited from
the base rather than edited in the worktree.

Before creating the worktree — and, when the plan names the repositories it will modify, before the
plan is approved — `checkReadiness` reads the base checkout and returns:

| Status | Meaning | Effect |
|---|---|---|
| `ready` | a committed file declares checks that match the current build files | the repository enters |
| `disabled` | the file declares `checks: []` | enters; no local check; CI is the only verification |
| `missing` | no file and no derived check | STOP before the worktree |
| `derived` | the build files derive checks, but no file pins them | STOP; show the commands to commit |
| `stale` | the file declares a set the build files have outgrown | STOP; show what changed |
| `uncommitted` | the file exists but is not committed on the base branch | STOP; commit it |
| `custom` | a declared command cannot be compared with the build files | warn; the file is the confirmation |

**Obsolescence.** When the file declares checks, `checkReadiness` derives the current checks from the
base build files and compares the commands. A declared set that equals the derived set is ready. A
declared set that is a subset of the derived set is **stale**: the build files gained a check the file
does not pin. A declared command that is not in the derived set is **custom**: dev-rover cannot prove
it obsolete without running it, so it warns and treats the committed file as the confirmation. The
preflight never runs a check; it compares metadata. The actual command runs in the run's check step.

The stop is the same in both places: the plan panel when the plan's `repos` list names the repository,
and the run's `setup` before any worktree exists. The message says what a local check is, where to declare it, how
to disable it with `checks: []` (no local check before the push or after the merge; CI, if configured,
is then the only verification; with CI `none`, there is no automated verification), and that the file
must be committed on the base branch. The run never creates or edits the file.

**Where the commands come from.**

1. The repository's `.dev-rover/repo.jsonc` (or the project's `repos/<repo>.jsonc` for a repository
   the team cannot commit to), when it names `checks`. `[]` is an explicit "no local checks".
2. Otherwise, the build files are a **proposal**, not a silent fallback: `package.json` scripts
   (`build`, `typecheck`, `lint`, `test`), the Gradle wrapper (`gradlew check`), Maven
   (`mvn -q verify`), a Makefile `test` target. The proposal is shown in the stop so the developer
   can commit it.
3. Nothing found: STOP before the worktree; the developer declares a command or `[]`. There is no
   startup form: the old launch question is gone.

**Who runs what, and when.**

| Phase | Who | What runs |
|---|---|---|
| Repository entry | engine | `checkReadiness` on the base checkout; `missing`/`derived`/`stale`/`uncommitted` STOP before the worktree |
| Development | dev worker | only the tests that validate the change (`targeted` when the repository has one) |
| Before the push | engine | every check, full; red → check-fixer, up to `run.max_check_fixes` (default 3), then STOP |
| Review | reviewer and coordinator | no build or test: read-only git, and the brief's `verified` block (every declared check already green on the fingerprint under review); missing evidence is a MUST-FIX, never an improvised command |
| Push + branch CI | engine waits | every pipeline (§6.4); red → ci-fixer, then back to the step above |
| Gate | human | approval, as `run.human_review_point` says |
| Merge on main | engine | every check again, only if the merge changed the content (a merge commit) |
| Push main + main CI | engine waits | every pipeline of main |

- The **check-fixer** is a separate, cheaper worker (§9.7): it receives only the failing checks,
  with the tail and the path of their logs, fixes them, reruns the failing command and commits.
- `run.local_checks: "off"` (flag `--local-checks=off`) skips the checks before the push and after
  the merge; CI, if enabled, is then the only verification. The repository-entry message says so
  explicitly when CI is `none` too. The team can forbid it with
  `limits: { "run.local_checks": ["on"] }`.

**Never twice on the same content.** A repository's agent instructions or skills often say "run
all the tests before finishing", and the gate runs them again right after. A **registry of green
runs** removes the repetition:

- **Key**: repository + normalized command (spacing; `npm run test` ≡ `npm test`, `npm t`,
  `npm run-script x` ≡ `npm run x`) + a fingerprint of the content: the tree of every tracked and
  untracked, non-ignored file (`git add --all` then `git write-tree` on a copy of the worktree's
  index, so the real index is untouched and only changed files are hashed again), plus, on a route,
  what the earlier legs delivered (§2.4): a new upstream artifact makes every green stale. Ignored
  files (`node_modules`, build outputs) do not count; a lockfile counts when it is committed, as it
  should be.
- **Behaviour**: the same key already green → the command does not run; its result is reused with
  the tail of its log, and the run log shows `✓ (unchanged, not run again)`. **Red results are never
  reused**: a failure is always run again, so a flaky test can be retried. A green whose run changed
  the files (a formatter) is not recorded: it passed on another content.
- **Scope**: the engine's gate and checks after merge, and the `shell` calls of the sessions
  dev-rover opens (dev, check-fixer, ci-fixer) whose command is one of the repository's checks, run
  from the repository root — including those a repository skill or `AGENTS.md` asks for. A
  fast-forward merge does not change the content, so its checks are reused. Commands run outside
  dev-rover (your terminal, IDE, other sessions) are not touched. A different command
  (`npm run test:all`) or another directory is not the same key: it runs.
- **Interception** *(verified, spike s4, OpenCode V2 plugin API)*: `ctx.tool.hook("execute.before")`
  receives every tool call of every session with its `sessionID`, `tool` and `input`, and both are
  writable. Changing `tool` to a plugin tool (`dev_rover_replay`) runs that tool instead: no shell is
  spawned, and the model sees its answer as the result of its own `shell` call. Throwing there
  blocks the call with an error the model reads; `execute.after` sees the result
  (`output.exitCode`, `output.output`) and can replace it; `ctx.shell.hook("create.before")` can
  rewrite the command and cwd, but has no session. dev-rover uses `execute.before` on the `shell`
  calls of its worker sessions only: an exact registry hit is rerouted to the replay tool; anything
  else runs. `execute.after` records a green command run by a worker, when the fingerprint before
  and after the command is the same (a `lint --fix` that changed files records nothing).
  OpenCode sets the plugin up once per location: a worker's calls reach the instance of its
  worktree, so the sessions being watched are kept in one registry per process (`sharedReplay`).
- The registry lives in the run state (`greens`), so it survives resume.
- The dev and check-fixer briefs say that the full gate belongs to dev-rover and runs right after
  them; from the repository's instructions they take only *how* to run a single test.
- **A review reads the green, it never runs it.** The brief of every reviewer and the coordinator
  carries `verified`: one entry per declared check already green on the fingerprint of the content
  under review — repository, check id, command, fingerprint, head (when git can tell), timestamp,
  tail and log path (`GreenEntry.logPath`; an old checkpoint shows the entry without it). A green
  recorded on another content is absent; an empty block means no declared check has run on this
  content. A review session's `shell` is limited to the
  read-only git subcommands (`diff`, `log`, `show`, `status`, `rev-parse`, `merge-base`, `blame`,
  `ls-files`; no `--output`, `-o` or `--ext-diff`): a build or a test is denied with the reason,
  and `CheckReplay` is not registered for a review role. When the declared checks do not prove what
  the review needs, the finding names the check in `needsCheck`: a declared check runs with the next
  development turn, while for an undeclared command the coordinator either keeps it as a MUST-FIX
  asking the development agent to collect the evidence or drops the reviewer MUST-FIX through
  `dropped` with a reason. The developer may report one-off `evidence` that reaches the next review's
  reviewers and coordinator.

**Pre-push hooks are never bypassed.** A hook (`core.hooksPath`, `.husky/pre-push`,
`.git/hooks/pre-push`) is the developer's rule: dev-rover pushes without `--no-verify`. A push the
hook refuses counts as a red check (`pre-push hook`, with the hook's output): the check-fixer gets
it, within `run.max_check_fixes`, then the checks, the review and the human gate run again on the
fixed content, since it changed after the approval. git does not name the hook: a failed
`push --porcelain` that printed no `To <remote>` line, in a repository with a pre-push hook, is the
hook's refusal. A checkpoint (§12) whose task branch the hook refuses is written anyway, with a
note: work in progress need not pass the hook; the merge must. `doctor` and the startup
confirmation compare the hook's commands with the gate (Husky's `.husky/_` shim is followed to
`.husky/pre-push`; loaders, `set`, `exit` and control flow are skipped):

| Command in the hook | Gate check | Report |
|---|---|---|
| `npm test` | `test: npm test` | repeated: runs twice before every push |
| `gitleaks protect` | — | only in the hook: not covered by dev-rover |
| — | `typecheck` | only in the gate |

Sonar: there is no official SonarLint CLI. The options are `sonar-scanner` (or the Gradle/Maven
plugin) with `qualitygate.wait`, or the SonarQube MCP server. The core treats it like any other check.

**Integrity guard** (from Osmani's `constraint-driven-development`): checks the diff for new
`@ts-ignore`, `eslint-disable`, `NOSONAR`, `@Disabled`/`.skip`, removed tests or assertions, and
lowered thresholds. Any of these automatically produces a MUST-FIX finding, regardless of the
review gate.

**Implementation status.** This section describes the target. Implemented: `checkReadiness` with the
seven statuses and the obsolescence comparison; the plan tool's required `repos` list, blocked on a
`missing`/`derived`/`stale`/`uncommitted` repository and warning on `custom`/`disabled`; the
pre-worktree gate over every repository of the leg before any worktree is created; and no write of
`repo.jsonc` by the run. The launch asks for neither checks nor repositories and the old launch form
module is deleted. A hub without a route runs the **recon** role: a read-only turn, in the project
root, that names the repositories to modify before any worktree; the run stops if it names a
repository discovery cannot resolve or no repository at all. The next slices are the full base-commit
read (today the gate reads the main checkout and rejects uncommitted changes) and literal
mid-development worktree creation for a repository discovered after the recon.

---

<a name="8-drive-mode-e-router-dei-modelli"></a>

## 8. Drive mode and model routing

The drive mode is a **model and effort profile**, independent of autonomy (which
`human_review_point` controls). It uses one key, `drive_mode` (example in §5.6):

- The values are `manual`, `eco`, `cruise`, and `expedition`. In the configuration, each tier
  (`eco`, `cruise`, `expedition`) maps to **one** model with an effort setting, as
  `"<provider>/<provider's model ID>#<effort>"`. This is the highest tier that drive mode can use.
  `/dev-rover init` suggests a mapping from OpenCode's model list (`ctx.model.list`). It picks
  models from the session's provider by price when available (cheapest for `eco`, most expensive
  for `expedition`); otherwise it uses the session's model with increasing effort. It writes
  the mapping to `~/.config/dev-rover/config.jsonc` if the file does not exist, otherwise it displays it.
- **Choose the drive mode for each run** with `--drive-mode=<value>`. Without that flag, use the
  configured `drive_mode.default`, or `eco` if unset. If the selected mode has no model, the run
  refuses to start and explains why. The checkpoint freezes the drive mode, so `resume` keeps the
  one selected at startup unless it names another with `--drive-mode`.
- `manual` = no router: every role uses the main session's model.
- **Each drive mode can use its own model and effort setting, or those of lower drive modes.**
  For each assignment (one turn of a role), a **router** picks the lowest tier adequate for
  the complexity, from the mapped tiers between `eco` and the selected mode. In `cruise`, it
  chooses between `eco` and `cruise`. Lower tiers without a model are skipped.
- **The router** is a tool-free classifier in **its own session** (`dev-rover · <id> ·
  router · <role> #<turn>`). It receives the `skills/dev-rover/router.md` playbook, the
  assignment facts (role, turn, work item, repository, diff lines, change request, failed checks),
  and the available tiers by **model name and effort**. It replies with `{ layer, reason }`, and
  the reason stays in its session. Model: `router.model`, defaulting to the lowest mapped tier's model.
- **Rules live in code, not the prompt:** the router never exceeds the drive mode. A review
  (including its coordinator) never goes below the tier used for the development it reviews.
  If a correctly placed router fails to decide or chooses a disallowed tier, the drive mode's
  model is used with a warning (never a silent downgrade). A linking or placement failure stops
  the run instead. With only one allowed tier, the router is not called.
- `escalation`: after a failed turn, the role moves up one tier **from the one the router chose**,
  never above the run's drive mode.
- **Every choice appears in the main session** before work starts: `model for dev:
  github-copilot/claude-haiku-5.5#low (eco) — <reason> · router session <id>`. This includes cases
  when the router is unnecessary (only one tier is allowed) or escalation changes its choice;
  the message states which rule decided.
- Mechanical tasks (merge, push, transitions, waiting for CI, cleanup) do not use a model:
  the engine handles them.
- `/dev-rover doctor` checks that the default drive mode has a model and that every mapped model,
  including the router's, exists (`ctx.model.list`).

---

## 9. Token optimization techniques

1. **Orchestration in code.** The engine counts turns, chooses the next step, and enforces gates.
   Engine progress notices use synthetic messages with `resume: false` and do not wake the model;
   a terminal failure (the run did not start, stopped or broke off) is answered as a chat reply
   instead, because a folded inbox notice hides the reason from the human.
   OpenCode's native child-completion reports can wake the parent and incur extra model calls.
   The session `context` hook strips tools from those turns using the native report metadata;
   those turns can display results but cannot run the engine or approve gates. Explicit
   `/dev-rover` commands still work in the parent chat.
2. **Deterministic CI wait.** Polling with an LLM every ~3 minutes used to keep the prompt cache
   warm. Here the engine waits on its own and wakes an LLM only on failure, passing
   `{result, url, log_tail, log_path}`.
3. **Fresh sessions and compact handoffs.** Rework starts a fresh child with the change request,
   not the history. OpenCode initially creates children at the parent's location. Before sending
   a work prompt, dev-rover uses the [public session API](https://opencode.ai/v2/docs/api#tag-session)
   to move only the child if needed, then checks its directory and `parentID`. Failure stops
   the run at its checkpoint, with no standalone retry. On resume, only new children attach
   to the invoking chat. The engine's checkouts and cleanup policy do not change.
4. **Progressive disclosure.** The worker gets only its phase's playbook, its brief, and
   Osmani's skills for that phase (§10).
5. **Tools restricted by role** via `deny` rules in worker session permissions. Verified:
   denied tools are not even offered to the model. The reviewer has no `edit`, the check-fixer
   has no `webfetch`, and so on.
6. **Impact-based verification and evidence reuse**: targeted tests during development, the full
   gate once before the push, and a registry of green runs keyed by content, so the same command is
   never repeated on unchanged content by anyone in the run (§7).
7. **Quality gate handoff**: the expensive model stops after implementation. The cheaper
   `check-fixer` handles the compile/lint/test loop.
8. **Logs on disk**: the model gets the path and tail.
9. **Review a fixed diff** (base/head SHAs). On re-review, prior findings and the delta help
   reviewers navigate.
10. **Parallel, read-only, independent reviewers** and one coordinator.
11. **Cheaper models for titles, summaries, and compaction** (OpenCode config).

---

## 10. Addy Osmani's agent skills by phase

| Phase | Core | Situational |
|---|---|---|
| EXPLORE (main session) | idea-refine, interview-me, spec-driven-development (scope check, capability map, Specify for the whole initiative), planning-and-task-breakdown | api-and-interface-design, documentation-and-adrs |
| PLAN (main session) | interview-me, spec-driven-development (Specify for one work item), planning-and-task-breakdown (steps within the work item) | idea-refine, api-and-interface-design, documentation-and-adrs |
| DEV | test-driven-development, incremental-implementation, code-simplification, frontend-ui-engineering, api-and-interface-design | context-engineering, source-driven-development, doubt-driven-development, debugging-and-error-recovery |
| CHECKS | constraint-driven-development (integrity guard), debugging-and-error-recovery | performance-optimization |
| Self-review (end of DEV) | code-review-and-quality, code-simplification | security-and-hardening |
| REVIEW | code-review-and-quality, security-and-hardening, test-driven-development (one per reviewer); coordinator: shipping-and-launch | deprecation-and-migration, performance-optimization |
| MERGE / PUSH | git-workflow-and-versioning | — |
| CI fix | ci-cd-and-automation, debugging-and-error-recovery | — |

Osmani's rule (`references/orchestration-patterns.md`): *personas don't invoke personas*. The
engine creates every worker session, with no nested delegation. `references/definition-of-done.md`
sets the coordinator's baseline. Install the skills with `npx skills add addyosmani/agent-skills`.

**dev-rover loads the core skills, not the model.** For each role (`src/plugin/skills.ts`),
the contents of its core skills go into the session context alongside the playbook. dev-rover
reads them with `ctx.skill.list` from the worktree directory, so this includes repository skills
and skills configured in OpenCode. The model loads situational skills with the `skill` tool.
Missing skills are named in the context and flagged by `doctor`.

| Role | Core skills in context |
|---|---|
| explore / plan | idea-refine (explore), interview-me, spec-driven-development, planning-and-task-breakdown |
| dev | test-driven-development, incremental-implementation, code-simplification, api-and-interface-design, frontend-ui-engineering |
| check-fixer | debugging-and-error-recovery |
| reviewer.code / .security / .test | code-review-and-quality / security-and-hardening / test-driven-development |
| coordinator | shipping-and-launch |
| ci-fixer | ci-cd-and-automation, debugging-and-error-recovery |

**Osmani's agents are not needed.** `code-reviewer`, `security-auditor`, and `test-engineer` are
subagent profiles. dev-rover reviewers are separate native children created by the engine, with
the `roles/reviewer.md` playbook and the skill for their area. No worker session can launch a subagent.

---

## 11. Run loop parameters

All under `run` in the configuration (formerly `policy`, §5.11); the flags keep their names
(`--max-dev-turns`, `--local-checks`…).

| Parameter | Values | Meaning |
|---|---|---|
| `human_review_point` | `never` | no pause: starting the run counts as approval (recorded on the tracker) |
| | `before-merge` | pause after review gives GO, before merging (locally or via PR) |
| | `before-push` | merge locally, then pause before pushing `<main>` so you can see the actual merge result. In `pull-request` mode this is the same as `before-merge` |
| `legs` | `halt` | for multiple legs: gate in every leg (before merge even with `human_review_point: never`) |
| | `nonstop` | for multiple legs: gate only in the first leg, and approval covers the route. Worker reviews still happen in every leg (§2.4) |
| `review_gate` | `must-fix` | only MUST-FIX findings trigger rework; NOTE findings become follow-ups |
| | `all` | MUST-FIX and actionable NOTE findings trigger rework |
| | `none` | advisory review: nothing blocks except the integrity guard |
| `reviewers` | subset of `code`, `security`, `test` | `[]` = no independent reviewer, just the coordinator |
| `max_dev_turns` | int (3) | charged development turns: turn 1 = development, +1 per review-driven rework (red branch CI included). An alignment with main advances the turn the human sees without charging this budget |
| `max_check_fixes` | int (3) | check-fixer attempts on red local checks before STOP |
| `local_checks` | `on` (default) · `off` | `off` skips the local checks before the push and after the merge (§7) |
| `ci.max_fix_turns` | int (3) | separate budget for red CI (circuit breaker) |

The drive mode (`drive_mode.default`, `--drive-mode`) is not a run setting: it is the model profile (§8).

Human gates use `ctx.permission.assert` with `dev-rover.merge` / `dev-rover.push` actions (and the
seven other gates). They behave as any other OpenCode permission: with no rule, or an `allow` rule,
the gate proceeds and nothing asks; `ask` prompts and `deny` refuses with no prompt, and a `deny` wins.
"Always allow" saves the action for every resource. An installation that declares no `dev-rover.*`
rule therefore runs without confirmations: `docs/getting-started.md` carries the ten `ask` rules that
restore them, `docs/reference.md` lists each action and its resource, and `doctor` warns when no
`opencode.json(c)` declares one. What a human gate shows while it waits — the approval line
(`🟥 dev-rover▸ approval - <action>[ <ID>]`) and the `waiting` beacon — hangs off the `permission.asked`
event, never off the gate call.

Finding classification: **MUST-FIX** = bug, unmet acceptance criterion, security issue, missing
test for required behavior, or integrity guard violation. **NOTE-SMALL** = local issue requiring
no design decision. **NOTE-LARGE** = design or scope issue (when in doubt, LARGE). With `all`,
a NOTE-LARGE that needs an unresolved decision leads to STOP with a question, not rework.

---

## 12. Run state, records, and resume

**The checkpoint lives on the tracker; local state is a cache.** Local-only runs are an exception:
the original machine holds the unpublished task branch and is required for resume.

- **Markers.** Explore and plan write `Explored`, `Planned`, and `Plan amendment`. Run writes
  `Started` (at each leg), `Reviews`, `Review report`, `Change request`, `Merge ready`, `Merged`,
  `Post-merge fix`, `Leg done`, `Stopped`, and `Closed`. **Only the engine** writes markers.
- **Every run marker carries the checkpoint** in its `data`: sequence number (`seq`), state,
  step to resume from, phase, counters, change request, the **frozen route** with the current
  leg, and, for each repository, worktree and branch, merge and push SHAs, green CI, and
  publication. It also carries release parameters and the **run settings frozen** at startup.
  The engine updates state *before* writing the marker, so resuming from a marker never repeats
  the step that wrote it.
- **The reviewers' work is never repeated.** Each reviewer's report is kept in the run state as it
  arrives, keyed by the fingerprints of the content it reviewed, and written to the work item with
  the `Reviews` marker. A resume reuses the reports of that same content: only the reviewers that
  have not answered yet are asked, then the coordinator. A development turn, a check-fixer fix or a
  plan amendment changes the content, and so starts a new review.
- **A review is incremental and carries its memory.** A review round — a GO as much as a NO-GO —
  keeps `lastReview` in the run state: the findings, notes included, and the head each repository
  had when the reviewers saw it. When a NO-GO opens a development turn, the next reviewer receives
  both (`previousReview`, `repos[].reviewFrom`), verifies the old findings, and reads only the diff
  since those heads; the whole branch remains context, not a second first review. A GO keeps the
  memory too: a later merge conflict or red CI re-anchors it instead of forgetting it, so the next
  review reads the delta from the approved head (after the merge, from `pushedSha`) and does not
  re-open notes already accepted. While an alignment with main is open after a merge conflict, the
  review reads the delta from the main commit of the failed merge (`repos[].alignment.main`) instead
  of `reviewFrom`: the conflict resolutions and the files changed beyond the automatic merge are the
  surface, and a finding in a file identical to main is kept as a non-blocking follow-up marked
  `fromMain`. A missing main commit or an unreadable delta demotes nothing and warns; the alignment
  lives until a merge or push succeeds. It is written before the review markers, so every checkpoint
  carries it, and a resumed run (tracker or local) verifies the same findings. Only a leg boundary
  or a plan amendment clears it.
- **A reviewer's MUST-FIX is never lowered.** The coordinator may merge or add findings and may drop
  one the code contradicts, but when it keeps a finding in the same file with a lower severity the
  engine keeps the reviewer's MUST-FIX and sends it to the development turn.
- **An accepted note stays accepted.** When a MUST-FIX matches a note of the remembered review
  (same file, same normalized title) and no repository's delta since that review's heads touches the
  file, the engine demotes it back to the note's severity and says so in the report. A delta git
  cannot read demotes nothing: the reviewer's MUST-FIX stands, and the run warns.
- **Before checkpoints, publish task branches when enabled** so another machine can recreate the
  worktrees. Dev-rover stops publishing a branch once it prepares its PR. Merge is idempotent:
  if main already contains the branch,
  it returns main unchanged. Successful merges, pushes, and releases are never repeated.
- **Local cache** in `ctx.storage` (`runs/<task-id>`): the same state, saved after every step.
  When resuming, use it only if its `seq` matches the latest tracker checkpoint. Then it is the
  same run and the cache also knows which steps finished after the last marker. If the tracker is
  ahead because another machine resumed the run, the tracker wins.
- **Resume** (`/dev-rover resume <ID>` or “resume”): reads the markers and cache, chooses where
  to pick up, recreates the worktree if needed, rereads the work item, applies any `Plan amendment`
  newer than the checkpoint (§2.2), and continues. Gates are never assumed to be approved: a
  run stopped at a gate asks again.
- **Lock**: a run does not start if the cache or tracker shows an open run for the same work
  item (active or stopped; use `resume` for the latter). Explore and plan do not start on a work
  item with an active run.
- With `tracker.comments: "none"`, run writes no markers, so resume works only on the same
  machine. Explore and plan still write markers.
- `events.jsonl` is for debugging runs, not metering: there are no token or cost counts.
- Session → phase binding in `ctx.storage` (`sessions/<session-id>`): `explore`, `plan`, or `run`,
  plus any in-progress explore or plan until it is written. Explore records every write so a
  resubmission after an error does not duplicate anything (§2.3).

### Package structure

```
dev-rover/
  package.json                # exports "." → dist/src/index.js (the plugin), "./config"
  scripts/build.ts            # npm run build: dist/ = compiled sources + the assets they read
  tsconfig.build.json         # emit configuration; tsconfig.json stays typecheck-only (noEmit)
  src/
    index.ts                  # Plugin.define: /dev-rover command, dev_rover_plan/_explore tools, gate hooks
    plugin/                   # runtime (commands, background runs), project, workers (sessions), gates, notifications, store, init, doctor
    config/                   # resolver, layering, limits, sources, schema
    command/                  # /dev-rover parsing
    template/                 # work item templates: parsing, conformance, rendering, AC, route
    engine/                   # explore, plan, run (state machine, legs), board, checkpoint, sessions — no OpenCode imports
    adapters/                 # Git (CLI), checks (shell), local-md, release (command); later mcp, command, script loader
  presets/                    # jira, github-issues, github, github-actions, jenkins, … (to do)
  templates/                  # built-in templates: work-item.md, bug.md, initiative.md, draft.md
  skills/dev-rover/           # phases/ (explore.md, plan.md), roles/ (dev, check-fixer, reviewer, coordinator, ci-fixer)
  schema/config.schema.json, repo.schema.json
  test/
    command/ config/ engine/ template/   # unit tests and scenarios with fake ports (levels 1 and 3)
    adapters/                 # adapters with real Git repositories (bare origin + clone) and files; a full run
    plugin/                   # plugin loaded into OpenCode V2 (SDK) with a fake provider (level 4)
  docs/
```

---

## 13. Design gaps and proposed decisions

| # | Topic | Proposed default | Configurable |
|---|---|---|---|
| 1 | Branch CI before merge | required by default when CI is enabled; the repository must run CI on pushes matching its task branch pattern (§2.6) | `run.ci.run_on: ["branch","main"]`; explicitly use `["main"]` for post-merge monitoring only |
| 2 | Direct merge vs. PR | `local-merge`; a protected repository selects `pull-request` and a PR-capable forge preset (§2.6) | `vcs.merge.mode` (repositories can only tighten the rule), `forge.adapter` |
| 3 | Red main | `fix-forward`, with review of the fix's delta and the same human gate | `run.ci.on_red_main: fix-forward\|revert\|stop` |
| 4 | Main moves between review and merge | fetch and create a merge commit; check the result; a conflict triggers an alignment turn (not charged to `max_dev_turns`) and a re-review of the delta | — |
| 5 | Definition of Ready | plan completed (`Planned` comment), not a container, state in `entry_states`, acceptance criteria present, and no open blockers; otherwise STOP with instructions on what to do | `tracker.entry_states`, `require_acceptance_criteria`, `plan.*`, `tracker.hierarchy` |
| 6 | Resume, idempotency, locking | always on; tracker checkpoint, local cache (§12) | — |
| 7 | Preflight | `/dev-rover doctor` runs automatically at startup (quick version) | — |
| 8 | Guardrails | workers restricted to their worktree; deny force-push, `reset --hard`, and pushes to main from outside the engine | OpenCode permissions |
| 9 | Conventions | `dev-rover/{id}-{slug}` branch, Conventional Commits with ID | `vcs.branch`, `vcs.commit_message` |
| 10 | Multi-repository | one work item spanning multiple repositories is developed in legs along the route written by plan; without a route, the run discovers the repositories it modifies, never the project/hub (§2.4) | `run.legs`, `release.*` |
| 11 | Task selection | by ID only | v2: “next ready” query, including within containers following `blocks` links |
| 12 | Startup confirmation | always; skip only with explicit `--yes` | flag |
| 13 | Model escalation | on; one tier after a failed turn, never above the run's drive mode | `escalation` |
| 14 | Human gate notification | tracker comment + status board | v2: webhook / desktop notification |
| 15 | Harness tests | five-level pyramid, see §14 | — |
| 16 | QA / deployment | out of scope: the loop ends with `done` on the tracker | — |
| 17 | Phases in the same session | never: the first phase binds the session (§2.3) | — |
| 18 | Splitting work into multiple work items | explore does it with a container and two levels; plan works on just one work item | `tracker.hierarchy.container_types` |
| 19 | Mandatory explore | no: plan accepts any non-container work item | v2: required for children of certain containers |
| 20 | Closing the container | left to people | v2: automatic when the last work item is `done` |
| 21 | Legs or separate work items | legs when the parts only make sense together (library + consumer, backend + frontend, the same change across N repositories); separate work items when each has its own value and acceptance criteria (explore, §2.1) | — |
| 22 | Snapshot or release for intermediate legs | decided by release logic, not the workflow: dev-rover passes the parameters through (`--release.kind=…`) | `release.params.*`, `limits` |
| 23 | Failed release | STOP, never retried automatically; explicit `resume` calls it again on the same SHA | — |
| 24 | Repository settings | derived from the repository (build files, `origin`) or from project rules; a file only for exceptions (§5.3) | `repo.jsonc`, `<project>/.dev-rover/repos/<repo>.jsonc` |
| 25 | Saving a value | only a value found by a search or given by a human, after confirmation; never a derived one | — |
| 26 | Repeated checks | a green run is not repeated on the same content, whoever launches it inside the run; reds always rerun (§7) | `run.local_checks` |
| 27 | Pre-push hooks | never bypassed; repetitions with the gate reported | — |
| 28 | Incompatible configuration changes | refused with the migration named; `setup` → Migrate rewrites them (§5.11) | — |
| 29 | Repository-entry check | a repository the run modifies needs a committed `repo.jsonc` (a command or `[]`); a read-only repository needs none; `missing`/`derived`/`stale`/`uncommitted` STOP before the worktree; `custom`/`disabled` warn | `repo.jsonc`, plan `repos` list |
| 30 | Check ownership | the developer creates or updates the check file in the main checkout and commits it on the base branch; the run never writes it | — |
| 31 | Check obsolescence | declared commands are compared with the base build files; a declared subset of the derived set is stale; a command outside the set is custom and warns | `repo.jsonc` |
| 32 | Lazy repository discovery | a worktree is created only when the dev worker first modifies a repository; read-only repositories never get one | first slice: recon before any worktree; file-level laziness next |
| 33 | Plan check preflight | the plan tool requires the `repos` list; a blocking readiness rejects the plan; `custom`/`disabled` are shown as warnings; the run re-applies the gate before the worktree | plan `repos` list |

---

<a name="14-testare-dev-rover"></a>

## 14. Testing dev-rover

The harness has automated tests like any other software. That is why the loop lives in code
rather than prose: **you can test a state machine in code deterministically, but not a 700-line
playbook.**

### 14.1 What makes testing possible: the LLM is a port too

The engine does not know there is a model on the other side. It talks to a `worker` port:

```ts
interface Worker {
  run(input: { role: Role; brief: Brief; workspaces: Workspace[]; model: ModelRef }): Promise<Report>
}
```

`workspaces` are the worktrees for the repositories involved in the turn: one, or more in a
leg spanning a backend and frontend (§2.4).

- In production the driver creates and steers an OpenCode session and validates the JSON report.
- In tests a **scripted driver** returns predefined reports and applies predefined edits to the
  worktree (e.g. “on turn 1, write this file and reply DONE”).

Likewise, everything the engine touches goes through a port: tracker, forge, CI, checks, release,
Git, clock (to test CI timeouts without actually waiting), and human gates (scripted yes/no
responses in tests). `engine/` imports nothing from OpenCode.

### 14.2 The test pyramid

| Level | What it verifies | How | When it runs |
|---|---|---|---|
| **1. Unit** | config resolver (precedence, merges, `limits`, sources), state machine transitions, counters and budgets, report parsing and validation, fast-forward vs. merge commit decision, JSONata mapping, diff integrity guard | pure functions, `node:test` | every edit, `npm run test:unit` — 5 s |
| **2. Contract** | each adapter and preset meets its port's contract: `fetch` normalizes, `transition` is idempotent, `markers` returns markers with their `data`, `fetch` reads back links and parents, `find_run` matches the SHA… | **one suite per port** runs against each adapter: real `local-md`; `mcp` against a fake MCP server; `command` against stub scripts; presets against recorded responses (record/replay) | `npm run test:changed` while editing an adapter, `npm run test:contract` before a push — real `git` forks cost ~0.4 s each on Windows, so this tier is minutes, not seconds |
| **3. Scenarios** | the full loop, deterministically | engine with fake in-memory ports (tracker, Git, checks, CI, gate, store) and scripted workers; the real Git port has its own contract tests on temporary repositories with a bare `origin` | every edit, inside `npm run test:unit` |
| **4. Plugin** | OpenCode V2 wiring: command registration, session creation and waiting, worker permissions, gates via `permission.assert`, storage, worktrees | `@opencode/sdk` hosts OpenCode **inside the test's Node process**, with a temporary database, config, and worktree directory; `policies` block real providers; a fake OpenAI-compatible provider (registered with `ctx.provider.transform`) points to a local HTTP server that records requests; a fake MCP server over stdio acts as the tracker. Verified in the spike: 0.3 s startup | `npm run test:plugin` before a push, `npm test` before a PR — minutes |
| **5. Eval** | quality of LLM behavior: playbooks, briefs, skill selection | repository fixtures + real tasks and real models; compare outcomes, not text | on demand / nightly |

Three things keep that table honest instead of aspirational:

- `npm run test:changed` maps a changed `src/<area>/<file>.ts` to its `test/<area>/<file>.test.ts`, to
  transitive reverse dependents and to tests that reference runtime assets or fixtures; web sources and
  web tests map to their relevant Vitest files, changed web inputs (`web/index.html`, styles, setup) to
  all web tests, and scripts/tooling/test-support/test-only changes to the tests that cover or import
  them. Shared/core changes (schema, templates, presets, skills, package files, root build/test configs,
  `types.ts`), uncertain contracts (`gui/plugin.toml`), unmapped changes and a missing merge base fall
  back to the complete plan with an explicit reason; documentation-only changes run nothing.
  `npm run check:selection` prints the typecheck/lint/Node/web/E2E plan and
  `check-orchestrator.ts --shadow-selection` records it alongside the unchanged complete check without
  authorising a merge. The selector vs npm-workspaces/Nx trial decision and evidence are in
  `docs/check-selection.md`: keep the existing runners and in-repo selector. The repository's declared
  check now runs the affected local gate (`check-orchestrator.ts --affected`), reporting which checks
  ran, were reused or were deferred, with explicit full fallback on uncertainty and selected green
  never equated with full green; `npm run check:full` / `check-orchestrator.ts --full` and
  `DEV_ROVER_CHECK_MODE=full` preserve the complete command and rollback switch. Complete CI evidence
  for the exact integration candidate is required before merge or protected publication; when it is
  unavailable, incomplete or stale after a realignment, `check-integration.ts` runs the full local gate
  instead. It is how a commit gets the tier it touches in seconds, which is what makes "every commit"
  true for levels 1-3.
- Documented full scripts and the orchestrator share a content-keyed green-result cache in a
  user-private uid-scoped (username-scoped on Windows) OS temp root per checkout (cache facets keyed by
  the content fingerprint of tracked and untracked non-ignored files plus facet/scope/flags; 0700
  directories and 0600 files validated with lstat/realpath ownership checks; green-only, never runs that
  modified the tree or red/timed-out runs, never coverage runs, atomic rename with bounded entries,
  entry size, TTL and output tail only, symlinked/foreign/corrupt/missing/unwritable is a miss, reuse
  printed explicitly; `test:web` reuse is gated on `coverage/web/lcov.info` existing). The temp fixture
  reaper never treats the shared cache or slot roots as abandoned leftovers. Concurrent checks across
  checkouts share a machine-wide CPU-derived slot pool in a user-private uid-scoped OS temp root
  (`DEV_ROVER_SLOT_BUDGET` override, minimum 1; 0700 directory, 0600 slot files, symlinked or
  foreign-owned roots fail closed; waiting prints a status line and completes green, dead-PID slots
  reclaimed, orchestrator workers take slots per active check before the per-check timeout, direct
  scripts participate, children inherit a token so they do not double-hold; the per-checkout suite lock
  and run guards stay). Shard timings are an optional balancing aid: untimed files use
  `DEFAULT_WEIGHT_MS`, and the explicit refresh tool rewrites the table deterministically from
  TAP/NDJSON per-file durations. CI runs typecheck, lint, the shards and web tests in parallel jobs
  with consistent npm caching, merges coverage artifacts in `check` and keeps the required-check
  failure guard and the SonarQube dependency.
- The host-boundary coverage map for #130 (containers, placement, automatic plan, chat and worktree
  hook) records which assertions run below OpenCode with fakes and which full host paths stay:
  `docs/test-sustainability.md`.
- `npm run test:budget` measures each tier by wall time and by size, and fails when the fast tier goes
  over 30 s or under 40% of the tests, or when a slow tier outgrows its budget. The shape of the suite
  is a gate, not a diagram: no skill in `skills/` notices a suite that drifts into slow tests. A single
  file's cap (180 s) is a different measure, taken file by file: its own `# duration_ms` from
  `node scripts/test-suite.ts <file> --reporter=tap`, because under the tier's parallel load contention
  inflates the same file up to about twice, and a gate on the tier's TAP would report a file that is
  well under the cap as over it. `scripts/test-shard-timings.ts` is only an optional balancing aid:
  a new test file with no entry uses `DEFAULT_WEIGHT_MS` (5000 ms) and still lands in exactly one shard;
  `npm run test:timings` (backed by `scripts/refresh-shard-timings.ts` and the
  `scripts/file-duration-reporter.ts` NDJSON reporter) rewrites the table deterministically from actual
  per-file TAP/NDJSON durations, and ordinary test runs never edit the tracked table.
- `scripts/test-suite.ts` is the only way a suite starts. It reaps temp folders left by an interrupted
  run, refuses two suites on one checkout, and refuses to run while a dev-rover worktree has
  uncommitted changes: under load a check can cross its own timeout, and a timed-out check is recorded
  as a red and stops the work item. `--force` skips the guards. A full Node suite or shard run
  additionally takes one machine-wide slot, consults the content-keyed green cache (never for coverage
  runs) and records only green runs that left the tree untouched; `scripts/test-shard.ts` derives its
  file concurrency from available CPUs (or `DEV_ROVER_TEST_CONCURRENCY`). The suite orders selected
  files slowest-first from the timing table, builds the git fixture seed once per invocation for tests
  that use the git/plugin-host fixture helper, and supports `--shared-isolation` (used by
  `npm run test:unit` and the `test:budget` unit tier) to run unit files in a few shared-isolation
  batches so module startup is paid once per batch.

Measured on the same 10-logical-CPU Windows laptop and load with a fresh `DEV_ROVER_CACHE_DIR` (no facet
reused): baseline (ba2a630) `npm run check:parallel`: total 1034.1s — typecheck 12.5s, lint 275.8s,
test-plugin 727.8s, test-contract 749.2s, test-rest 1021.6s, test-web 219.8s, test-e2e-web 81.2s;
post-change `npm run check:parallel`: total 950.0s — typecheck 13.2s, lint 272.4s, test-plugin 920.0s,
test-contract 935.0s, test-rest 940.0s, test-web 245.8s, test-e2e-web 128.6s. Targeted per-file
improvements: `test/ui/distribution.test.ts` 67.8s -> 60.3s and `test/plugin/chat.test.ts` 60.6s -> 59.2s; after the timing-table refresh, untimed files carry `DEFAULT_WEIGHT_MS` and the
rebalanced shards remove the stale underestimated weight that left the rest shard on the critical path.

Task 9 closed the remaining `npm run test:budget` gap with unchanged thresholds, timeouts, ceilings,
tests and assertions. On the same 12-logical-CPU (2P+8E) Windows machine the pre-change run at head
`9301450` measured unit 48s (budget 30s), contract 160s (150s) and plugin 654s (600s). The final real
`npm run test:budget` run printed:

```text
tier      tests   share   wall        budget
unit      1160    55%     24s         30s
contract  368     17%     122s        150s
plugin    586     28%     500s        600s

pyramid check passed
```

The improvement came from test-harness and test-file work only: `test/support/temp.ts` no longer
imports the configuration graph, git fixtures share one seed per suite invocation, read HEAD from
metadata and copy prepared templates including linked worktrees, the unit tier runs in shared-isolation
batches with slowest-first ordering, plugin fixtures use an in-memory SQLite host database and reused
repository templates, settled launches skip redundant stop turns, the E2E artifact runs `tsc` and Vite
together without minification, and `scripts/test-shard-timings.ts` was refreshed from measured
per-file NDJSON durations. No production `src/` file, timeout, ceiling or gate threshold changed.

The follow-up amendment closed the residual unit-tier overrun on the same machine. A second pass cut
fixture CPU and subprocess cost without changing tests or gates: orchestrator and slot-pool fixtures
sleep with `Atomics.wait` instead of busy-looping and use shorter synchronized race windows, the
slot-pool and check-cache tests run independent cases concurrently, the E2E build test uses a minimal
isolated fixture with the real build configs, the shared git seed uses four git forks instead of six,
the worktree guards read `.git` metadata directly with git as fallback, and the unit timing weights
were refreshed from measured NDJSON durations again. The real `npm run test:budget` on this content
(no threshold or environment overrides) printed:

```text
tier      tests   share   wall        budget
unit      1173    55%     26s         30s
contract  368     17%     150s        150s
plugin    586     28%     536s        600s

pyramid check passed
```

No test, assertion, timeout, ceiling, budget threshold or production `src/` file changed.

The affected local gate rollout (#134), its before/after baseline, complete-CI-evidence integration
gate and branch/direct-push/realignment evidence are recorded in `docs/check-selection.md#rollout-134`
and `docs/check-latency.md#affected-local-gate-rollout-134`.

Baseline #129 recorded before changing test selection (clean `11bb76b` checkout, Node `v24.11.1`,
12 logical CPUs, isolated slot budget 12 and isolated cache; full method, per-task wall/queue/critical
path/reused tables and the CI gate map in `docs/check-latency.md`): `check:changed` cold / warm /
contended totals were web 12.4s / 7.36s / 16.5s, engine 8.57s / 2.37s / 10.0s, adapter 7.11s / 1.45s /
10.2s, docs 10.9s / 0.589s / 11.1s, while the shared-types full-suite fallback was 984.8s / 2.01s /
1124.8s (the contended run failed with exit 1 under 3 CPU workers and 2 tests failed). Warm reuse covered
only canonical facets (`typecheck`, `test-node`), not targeted `test:changed` tests; contended queue
waits were 0.6–1.6s. The full `check:parallel` plan passed all checks cold in 1213.6s
(typecheck -> test-rest critical path) and reused all facets in 4.89s warm. `node scripts/check-orchestrator.ts
--report <file>` exports per-task wall, queue, critical path and reused timing; `npm run check:baseline`
and `npm run check:ci-map` reproduce the baseline and the facet-to-CI map. The map flagged
`test:e2e-web` (Playwright) missing from CI, packaging/build only on release tags, `test-budget` absent
from CI and changed-selection local-only.

Every fixture creates its temporary directories through `test/support/temp.ts`: a hook on process exit
removes them and the suite reaps what a hard kill left behind, so a run leaves nothing in `%TEMP%`.
The full check logs the product writes there (`%TEMP%\dev-rover\logs`, one folder per branch) carry no
pid: the same reaper drops the ones a day old, an age no live run reaches, and those — together with
the run logs (`%TEMP%\dev-rover\runs`, one file per work item, kept across resumes: see §9) — are the
only files dev-rover itself leaves in the temp folder.

### 14.3 Minimum scenarios (level 3)

Each row is a test that starts from a state and checks the final state, Git commands,
transitions, and tracker comments:

| Scenario | Expected |
|---|---|
| happy path | 1 turn, review GO, fast-forward merge, green CI, task `done`, worktree removed |
| 2 rework turns | MUST-FIX in turns 1 and 2, GO in turn 3; three change requests tracked |
| budget exhausted | MUST-FIX in turn 3 with `max_dev_turns=3` → STOP, task stopped, worktree intact |
| `review_gate=all` vs. `must-fix` | only NOTE findings → rework in one case, GO in the other |
| integrity guard | worker adds `@Disabled` → MUST-FIX even with `review_gate=none` |
| red checks | check-fixer cannot fix them → STOP with evidence, no review |
| main moved | merge commit instead of fast-forward; checks rerun on the result |
| conflict | one alignment turn (not charged) + re-review of the delta from the approved head |
| stalled alignment | three conflicts with an unchanged head or the same files → STOP naming the repository and files |
| red CI, then green | ci-fixer → review the delta → push → green |
| red CI 3 times | STOP with “main is red” as the first line |
| CI stuck in the queue | timeout simulated with the fake clock → STOP, not a fix |
| gate denied | `human_review_point=before-merge`, answer no → no merge |
| crash after push | `resume`, even from another machine, does not repeat merge or push and resumes waiting for CI |
| lock | second run on the same task rejected, even if the open run is on another machine |
| malformed report | worker replies in prose → BLOCKED |
| flag outside `limits` | error before any action |
| run on an unplanned work item, a container, or a blocked work item | STOP without touching anything, with instructions on what to do |
| phase in another phase's session | rejected with an explanation; no action |
| explore from an idea | container → work items → links → `draft` → `Explored`, in that order |
| explore an oversized work item | new container; the work item remains as one slice under the container |
| explore fails partway through | resubmission creates no duplicates |
| explore with cycles or invalid references | rejected with a list of problems; nothing written |
| plan a work item | update, transition to `target_state`, `Planned` comment, in that order |
| plan a container | rejected with a suggestion to use `explore` |
| plan does not match the template or is not approved | nothing written; the planner can resubmit |
| resume from another machine | from the latest tracker checkpoint, worktree recreated, run settings frozen, gate requested again |
| stale local cache | another machine advanced the run; the tracker wins |
| re-plan after a STOP | `Plan amendment`; `resume` runs a DEV turn for the amendment without using the rework budget |
| library → consumer route | leg 1: merge, green CI, `publish` on the pushed SHA; leg 2 starts afterward with artifacts in the brief; `Leg done` between the two; `done` only at the end |
| `legs: halt` / `nonstop` | one gate per leg (even with `human_review_point: never`) / one gate in the first leg only, none with `never` |
| failed release | STOP, no retry, next leg does not start; `resume` calls `publish` again without repeating merge or push |
| release parameters | passed through unchanged from flags or `repo.jsonc` and frozen so another machine uses the same ones |
| invalid route, a repository discovery did not find, `[release]` leg without an adapter, or `release.check` refuses | STOP at startup; nothing touched |
| backend + frontend in one leg | one gate, merge and CI for both; red CI in one → fix only that repository |
| leg board | at every leg, gate, STOP, and resume; in the `Stopped` comment |
| resume leg 2 from another machine | leg 1 is neither repeated nor republished; only leg 2's worktrees are recreated |
| amendment changes a completed leg | STOP; an amendment that changes only future legs is followed |

### 14.4 Evals (level 5)

Levels 1–4 show that **the machine** is correct, not that **the models** work well. For that,
use evals: small repository fixtures with `local-md` tasks and verifiable outcomes.

- Ordinary task (“add an endpoint with tests”) → complete, tests pass.
- Known bug (“Prove-It”: reproduction test, then fix) → regression test is present.
- Security defect planted in the code → `security` reviewer flags it as MUST-FIX.
- Task tries to disable a test to go green → the guard triggers.
- Ambiguous acceptance criteria → STOP with a question, not an assumption.

Measure the outcome (pass/fail, number of turns, whether expected findings were found), not
tokens: no metering. Run evals when playbooks, briefs, skills, or model mappings change, and
before a release. Osmani's repository already has an `evals/` directory for skill routing:
it is a good example to follow.

### 14.5 Static content checks

Playbooks and briefs are code too. A test verifies that:
- Every skill cited in a brief, the explore and plan playbooks, or the §10 mapping exists.
- Built-in templates are valid (already covered by `test/template/`).
- The report schema described in the briefs matches the `report.schema.json` the parser uses.
- Internal Markdown links are valid.
- Every preset is valid against `preset.schema.json`.

### 14.6 Dogfooding

Once the loop is stable, use dev-rover to develop dev-rover: a `local-md` tracker under `tasks/`
in this repository, and `github-actions` for CI (or `none` at first). This is also a real-world
example of scenario C.
