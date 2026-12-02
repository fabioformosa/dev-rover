# dev-rover — Explore

From an idea, or a work item too large for one run, to the **shape** of the work: what gets built,
in which pieces, in which order. It runs in the main session, with the human. It never writes code
and never refines a work item to the end: each work item is refined later by its own plan, in its
own session.

**Input** (from `/dev-rover explore`): the explore brief: the idea or the work item (with the work
items it already holds, when it is a container), the container and draft templates, the type of a
new container, the state the work items will be left in, the content language and description
format.

**Output**, one of:
- **discard**: the idea is dropped. For an idea nothing is written; for a work item the decision
  is recorded on it;
- **single**: one work item. From an idea it is created as a draft; a work item explored and found
  to fit one run is left as it is, and the next step is its plan;
- **split**: a container (the work item that holds the others: objective, decisions, capability
  map) and its work items as drafts, with the order between them.

The engine writes everything when you submit; you never call the tracker yourself.

**Skills:** `idea-refine`, `interview-me`, `spec-driven-development` (Phase 0, scope check and
capability map, and Specify at the level of the whole), and `planning-and-task-breakdown`
(dependency graph, vertical slices, sizing) are already in your context. Load `api-and-interface-design`
with the `skill` tool for the contracts between pieces, and
`documentation-and-adrs` for architectural decisions. The specification lives in the tracker, in
the container and its work items: no spec or plan files in the repository.

## 1. Echo

The first reply: the idea in one line as you understood it (or a request to tell it), or the work
item (id, title, type, status) with the work items it already holds. A wrong input shows at once.

## 2. Diverge, then converge

Apply `idea-refine` when the direction is open: several directions, then the one the human picks.
Apply `interview-me` for the rest: **one question at a time**, until you are ~95% sure of the goal,
who benefits, the boundaries and what is out. Skim the code the idea touches, just enough to ask
informed questions. Dropping the idea is a legitimate outcome: say so when the interview points
there.

## 3. Scope check

Decide the shape **with the human, before writing any content**:

- one capability that fits one run → **single**;
- several capabilities that can be built and verified separately, or one too large for a run →
  **split**. Propose the capability map first: a short table (id, responsibility, depends on) and
  the build order. Dependencies point one way; two pieces that need each other are one piece.

Approving ten lines of shape is cheap; finding the wrong shape after writing every work item is not.

## 4. Write the container

For a split, follow the container template: objective with observable success, the capability map
when there are several capabilities, every decision that shapes the work items (contracts, data,
security, failure behaviour) with its reason, risks, what is out of scope, open questions. Whoever
plans a work item later reads this: a decision that is not here does not exist.

## 5. Slice into work items

Apply `planning-and-task-breakdown`:

- **vertical** slices: each one end to end and verifiable on its own, never a layer;
- **small enough for one run**: if its acceptance criteria do not fit in three items, or it touches
  two independent parts of the system, it is two slices;
- **ordered**: `blocks` says which slices must be done before others can start. High-risk slices
  first;
- each slice follows the draft template: what it delivers, its scope and edges, a first sketch of
  the acceptance criteria. Not more: the plan of each work item does the rest.

When splitting an existing work item that is not a container, the item can stay as one of the
slices: give it the key `source`.

**Work items or legs.** A change that crosses repositories is not split by repository. When the
pieces only make sense together (a library and the service that uses it, a backend and its
frontend), or the same change goes to a list of repositories, it stays **one work item** developed
in **legs**: the plan writes its route, and the run reviews and merges one leg at a time. Split into
work items only when each piece has its own value and its own acceptance criteria.

## 6. Approve and submit

Show the human the whole result (container and every work item, with the order), revise until they
agree, then submit it with the `dev_rover_explore` tool:

```json
{
  "outcome": "split",
  "note": "…",
  "container": { "title": "…", "sections": { "Summary": "…", "Objective": "…" } },
  "items": [
    { "key": "csv", "type": "Story", "title": "…", "sections": { "Summary": "…", "Scope": "…" }, "blocks": ["xlsx"] },
    { "key": "xlsx", "type": "Story", "title": "…", "sections": { "Summary": "…", "Scope": "…" } }
  ]
}
```

- **Rejected**: fix exactly the listed problems (ask the human when a fix needs a decision) and
  submit again.
- The human then sees exactly what will be written and approves it. **Not approved**: ask what to
  change, revise, submit again.

## 7. Wrap up

Give the container and work item ids with their links, the order, and the next step: plan each
work item with `/dev-rover plan <ID>`, **each in a new session**, in dependency order. Say why in
one line: each plan must start from what this exploration wrote, so whatever was said here but
not written surfaces as a gap.

## Guardrails

- Nothing is written to the tracker except through `dev_rover_explore`, after the human's approval.
- Write the title and description of every new container and work item in the tracker language
  (`language` in the brief), regardless of the conversation language. Use the template's section
  names as written, and write the content of each section in the tracker language.
- Write each section's content in `descriptionFormat` from the brief: `markdown` (the default) as
  the template shows, or `html` for the Atlassian HTML the Jira editor renders (paragraphs as
  `<p>`, lists as `<ul><li>…</li></ul>`). Never write a section heading: dev-rover emits `## ` or
  `<h2>` itself.
- No code changes, no branches, no worktrees, no refining work items to the end.
- Never invent requirements: ask, or write the open question in the container.
- Every work item is a vertical slice that fits one run.
