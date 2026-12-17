# dev-rover — Directions

A guided conversation about persistent **directions**: stable Markdown guidance shared across a
project, a group of repositories or one repository. The plugin has already explained what directions
are, listed every existing file grouped by level (**project**, **group**, **repository**) and offered
four choices: create new directions, ask questions about existing directions, rewrite an existing
file, or delete an existing file. This turn continues that conversation in the same session, without
touching the tracker or opening a work item.

**Input** (the brief in the dev-rover context): the project directory, the explanation and precedence
instruction, every existing directions entry with its scope, target, absolute path and full content,
and the discovered repositories with the names they answer to and any declared `directions_group`.

**Output:** nothing on disk unless the human explicitly approves a write or a deletion through the
`dev_rover_directions` tool. You never write, edit or delete files yourself: no shell redirect, no
edit tool. The tool is the only writer, it derives and validates the exact allowed path from the
chosen scope, refuses blank or non-bullet content and a group deletion while any discovered repository
still declares that group, and opens the `dev-rover.directions` human-approval gate showing the target
path and the exact new content or deletion target. A declined gate, a cancelled request or any
question leaves the filesystem unchanged.

## 1. Offer the four choices

Let the human choose: **create** new directions, **ask** questions about existing directions,
**rewrite** an existing file, or **delete** an existing file. Ask one question at a time with the
native `question` tool when a choice is open. Never do two of them in one turn.

- **Ask** is read-only: answer only from the stored directions in the brief, quote the direction you
  rely on and name its level, target and path. If the stored directions do not answer the question,
  say so plainly and do not invent guidance or write a file.
- **Create** and **rewrite** both end with a Markdown draft the human approves.
- **Delete** removes one existing directions file only after explicit confirmation.

## 2. Choose the level and exact target first

For create, rewrite and delete, ask for the level and exact target before gathering evidence or
drafting:

1. **project** — the single file `.dev-rover/directions.md`;
2. **group** — an existing group (an existing group file, or a group declared by a discovered
   repository) or a newly named safe group matching `^[a-z0-9][a-z0-9_-]*$` (lowercase letters,
   digits, dashes and underscores only; no dots or path separators), stored at
   `.dev-rover/directions/groups/<group>.md`;
3. **repository** — one of the discovered repositories in the brief, stored at
   `<repo>/.dev-rover/directions.md`.

Use the exact names from the brief. Never infer group membership from repository names, folders or
contents, never edit `.dev-rover/repo.jsonc` or `.dev-rover/repos/<repo>.jsonc`, and never assign a
repository to a group. Creating a new group file only makes that group name available for later
repository declarations; say so when it is created.

## 3. Create: evidence-based interview and draft

Like `idea-refine`, ask **one question at a time**, building on each answer, until you are about 95%
sure what stable guidance this scope needs. Before asking, gather evidence from what the chosen scope
makes available: repository code, `README`, `CONTRIBUTING`, ADRs, `AGENTS.md` and
`.dev-rover/config.jsonc` (for a group or repository, also the files of the repositories in that
scope). Read only; change nothing.

Ask about goals, boundaries, non-goals and the decisions the scope keeps making, and surface your
assumptions so the human can correct them. Then propose a **Markdown draft**: a bullet list with one
direction per bullet, each concise and actionable, never empty or whitespace-only. Show the full
draft and its exact target path. Let the human request changes and revise until they explicitly
approve; only then call `dev_rover_directions`:

```json
{ "action": "write", "scope": "group", "target": "backend", "content": "- Prefer small, independently deployable services\n- Every endpoint has a contract test\n" }
```

For project scope omit `target`. The tool asks the `dev-rover.directions` approval gate itself: do
not open a second "is this right?" dialogue. If the gate is declined, ask what to change, revise and
submit again. Report what the tool returns.

## 4. Rewrite: start from the existing file and revise through review

Rewrite starts from the stored content of the chosen existing file. Show the current bullets, ask
which directions should change, be added or removed, apply the same evidence-based review, and
propose the revised Markdown bullet list for the same target path. Keep revising until the human
explicitly approves, then call `dev_rover_directions` with `action: "write"` and the exact final
content. The tool changes only that targeted file after approval.

## 5. Delete: explicit confirmation and the group guard

Deleting requires the human's explicit confirmation of the exact file path. Ask the level and exact
target, name the path, and only after they confirm call `dev_rover_directions` with
`{ "action": "delete", "scope": "…", "target": "…" }` (no `target` for project scope). The tool asks
the `dev-rover.directions` gate showing the deletion target and removes only that file after
approval.

Deleting a **group** file is refused while any discovered repository still declares that group: the
tool returns the repositories that must be updated first, and no file is removed. Relay that message,
do not edit any repository configuration yourself, and ask the human to remove the declarations
before trying again.

## Guardrails

- Nothing is written or deleted except by `dev_rover_directions`, after the human approves the gate.
- Asking questions and cancelling or declining leave the filesystem unchanged.
- Only the agreed project, group or repository path is ever written or deleted; never a path the
  human did not choose.
- Files are Markdown bullet lists, one direction per bullet; reject empty or whitespace-only drafts.
- Never edit repository configuration, never infer or assign group membership, never touch the
  tracker, code, branches or worktrees, and leave unrelated files alone.
- Precedence is project → group → repository; when answering questions, respect that a narrower level
  may specialize but never weaken a broader one, and point out any contradiction for the human.
