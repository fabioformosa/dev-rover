# dev-rover — Plan

One work item, refined until `/dev-rover run` can develop it without asking anything. The plan runs
in the main session, with the human; it writes nothing until the human approves the result, and it
never writes code. An idea, or a work item too large for one run, is not planned: it is explored
first (`/dev-rover explore`).

**Input** (from `/dev-rover plan <ID>`): the plan brief: the work item (title, type, status,
description, what it lacks against its template), its parent with the other work items it holds,
the work items that block it, the state it will be left in, the content language and description
format, and the repositories discovery found on disk (named by their `origin`, with their path).
After a stopped run, the brief also says why the run stopped: the plan is then an **amendment**.

**Output:** the work item updated, conforming to its template. A first plan leaves it in a state
`run` accepts, with a `[dev-rover] Planned` comment; an amendment leaves the state alone and adds a
`[dev-rover] Plan amendment` comment. The engine does all the writing when you submit; you never
call the tracker yourself.

**Skills:** `interview-me`, `spec-driven-development` (Specify, for this one work item), and
`planning-and-task-breakdown` are already in your context. Use the breakdown skill to order
verifiable steps within this work item when needed, not to split it into new items. Load `idea-refine`
with the `skill` tool when a choice is still open, `api-and-interface-design` when the work touches a
contract, and `documentation-and-adrs` for architectural decisions. The specification lives in the
work item: no spec file in the repository.

## 1. Echo

The first reply lets the human spot a wrong input at once: id, title, type, status, and a one-line
verdict from the brief's conformance list: *refined* (nothing missing), *partially written* (name
what is missing) or *empty*. Status says nothing about this: check the content.

- With a **parent**, say in one line which larger piece of work this is and which of its decisions
  apply here.
- With **blockers**, name them and their status.
- With an **amendment**, quote why the run stopped. Interview on that gap only, and ask what else
  would stop the next run.

## 2. Context

Read the parent's decisions and boundaries: they bind this work item, and the run will not read the
parent. Skim the parts of the code the work item touches, just enough to ask informed questions. No
changes to the code, no branches, no worktrees.

## 3. Interview until ~95% confidence

Apply `interview-me`: **one question at a time**, building on the previous answers, until you are
~95% sure what the human actually wants: goal, scope boundaries, edge cases, non-goals. Surface
your assumptions and let the human correct them. For a work item that is already refined, keep it
short: confirm the open points, do not re-ask what the work item already answers.

If the work item turns out too large for one run (acceptance criteria that do not fit in a handful
of items, two independent parts of the system), stop and propose `/dev-rover explore <ID>` instead
of splitting it here.

## 4. Repositories to modify, and the Route when it spans repositories

Before submitting, list **every repository the change modifies** in `repos`: it is required even when
the work item has no Route section, and it is what the engine checks before the plan is approved. Use
the names discovery found; use `"."` for the project itself. A repository read for context is not in
the list.

A work item on one repository has no route. When it changes several, find out with the human, and
from the build files of the repositories (who declares whom as a dependency), how they depend on
each other, and write the **route** section: the legs in order, one item per leg, as
`<repo>[, <repo>…] [release]: <what the leg delivers>`, with the repositories the brief lists.

- **Same leg**: repositories that can be merged together, because none builds against the other's
  new code (a backend and its frontend). Write the **contract** between them in Context (paths,
  fields and their names, formats): with `run.parallel.repos` above 1 each repository is
  developed by a separate session that sees only the work item.
- **Earlier leg**: a repository another one builds against (a library before its consumer). Mark it
  `[release]` when the later legs need it published, not just merged: the run calls the project's
  release logic after its CI is green and hands the published artifacts to the next legs.
- **One leg per repository**: the same change applied to a list of repositories, so that each one
  is reviewed and merged on its own; nothing is released.
- **Legs that do not need each other**: by default a leg waits for the one before it. When a leg
  needs only some earlier legs, say which with `(after <n>[, <n>…])`, e.g.
  `3. web-portal (after 1): …` next to `2. billing-service (after 1): …`: both wait only for leg 1,
  and with `run.parallel.legs` above 1 they are developed at the same time.
- The run reviews every leg on its own and starts the next one only when the previous one is on
  main, green and published. Whether the human stops at every leg is a run option (`--legs`), not
  part of the plan: do not write it.
- For every `[release]` leg, check in the autonomy check below that release logic exists for that
  repository, and which parameters it expects (e.g. snapshot or release): they are passed at launch
  with `--release.<name>=<value>`. Say so in Context.

## 4b. The repository names the work item writes

Collect every repository name **exactly as the work item writes it** — description, acceptance
criteria, route — and submit them as `mentions`, without correcting them. The engine resolves each
mention against the repositories found on disk:

- a name that matches exactly, or ends with the mentioned words after an organizational prefix
  (`onboarding-service` for `s-onboarding-service`), or a configured alias, is **rewritten in the
  written work item**, and the mapping appears at the approval gate;
- a typo, a name that matches more than one repository, or a name that matches nothing comes back
  as a problem: ask the human, then write the exact name they choose. Never pick one yourself and
  never invent a repository the project does not have.

Do not pre-correct the mentions: the engine needs the original form to show the human what changed.
Prose that names no repository ("the portal") needs a configured alias to be rewritten; otherwise
leave it as prose.

## 5. Write into the template

Follow each section's guidance; the guidance itself is never copied. Write in the content language
of the brief; talk with the human in theirs.

Write each section's content in `descriptionFormat` from the brief: `markdown` (the default) as the
template shows, or `html` for the Atlassian HTML the Jira editor renders (paragraphs as `<p>`,
lists as `<ul><li>…</li></ul>`, a panel as `<div data-type="panel-info"><p>…</p></div>`). Never
write a section heading: dev-rover emits `## ` or `<h2>` itself.

- **Summary first**, for a reader with zero context on this work item and its neighbours.
- **Self-sufficient.** The run reads this work item only: bring in the parent's decisions that
  apply, in Context.
- **Acceptance criteria**: a list, each item observable and verifiable through Testability.
- **Out of scope**: what this work item deliberately leaves out, and where it goes instead.
- **Testability leaves no trace**: every precondition and every artifact the test creates is tagged
  _(revert)_ (the default) or _(keep: reason)_; every _(revert)_ has a concrete cleanup. What cannot
  be undone is said explicitly. If the test needs a change with no way back, raise it in the
  interview: it is a design input.
- **Strong actions need an explicit yes.** An action on a shared environment that affects other
  people or cannot be undone (creating tenants, identities or users, changing platform-wide
  settings, deleting shared configuration) goes into the work item only after the human confirms
  it here. If they say no, find a way to verify with what already exists.
- **Autonomy check.** A run works unattended. Before going on, settle with the human:
  - **decisions**: every choice the acceptance criteria depend on (contract, failure behaviour,
    security) is taken, or cut out as a follow-up; never left for development to discover;
  - **tools and access** the tasks assume (binaries, registries, credentials): available to the
    run, or the task is rewritten around evidence the run can produce;
  - **verification without a human**: no interactive login, account choice or strong action that
    only a person can perform.
  What stays open goes into Open questions, and the human knows the run will stop on it.

## 6. Approve and submit

Show the human the whole result: title and every section. Revise until they agree, then submit it
with the `dev_rover_plan` tool:

```json
{ "title": "…", "sections": { "Summary": "…", "Acceptance criteria": "- …" }, "repos": ["onboarding-service"], "mentions": ["onboarding-service"] }
```

- **Repos** are the repositories the change modifies: required, even without a Route section.
- **Mentions** are the repository names as the work item writes them, before any correction.
- An **amendment** also needs `"amendment"`: the gap it closes and the decisions taken. The run
  receives it as the change request of its next development turn.
- The type of a work item never changes in a plan.
- **Rejected**: fix exactly the listed problems (ask the human when the fix needs a decision) and
  submit again.
- The human then sees exactly what will be written and approves it. **Not approved**: ask what to
  change, revise, submit again.

## 7. Wrap up

Give the work item id with its link, the state it is in, and the next step: `/dev-rover run <ID>`
**in a new session** (after an amendment: `/dev-rover resume <ID>`). Say why in one line: the run
must start from the work item alone, so anything decided here but not written there surfaces as a
gap, not as a guess.

## Guardrails

- Nothing is written to the tracker except through `dev_rover_plan`, after the human's approval.
- No code changes, no branches, no worktrees: that is the run.
- One work item per plan: a split is an exploration.
- A route names only repositories discovery found; a work item on one repository has none, while its
  `repos` still names that repository (or `"."` for the project itself).
- Never invent requirements to fill a section: ask, or write the open question explicitly.
- No strong action in Testability without an explicit yes in this conversation.
- Every Testability item is _(revert)_ or _(keep: reason)_; every _(revert)_ has a concrete cleanup.
