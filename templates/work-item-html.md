A work item is refined when someone who was not in the planning conversation can develop it
without asking anything: every required section has real content (no placeholders, no "TBD"), the
acceptance criteria are verifiable, and Testability shows how to verify them.

This template writes the description in the HTML Atlassian renders on Jira. Write every section as
HTML tags, not Markdown: paragraphs as `<p>…</p>`, lists as `<ul><li>…</li></ul>` or
`<ol><li>…</li></ol>`. dev-rover writes the `<h2>` headings itself: never write a section heading.

## Summary
3 to 6 lines in plain words for a reader with zero context on this work item and the ones around
it: the situation, the goal (the outcome: who gains what) and, when useful, what is explicitly out
of scope. No class names, endpoints or jargon; no bare work item keys without saying what they are.
Someone who reads only this section knows why the work item exists.

Show it as an info panel, the coloured box Jira renders best:

```html
<div data-type="panel-info"><p>…</p></div>
```

The panel types are `panel-info`, `panel-note`, `panel-warning`, `panel-success` and `panel-error`;
see https://developer.atlassian.com/cloud/jira/platform/apis/document/nodes/panel for the other
shapes Jira accepts.

## Context
Why the work is needed, the background, the parts of the system it touches, and every decision
taken while planning (contracts, failure behaviour, security), with the reason when it is not
obvious. Open points are written here explicitly, never left for development to discover.

## Acceptance criteria
<!-- dev-rover: acceptance-criteria -->
A list, one criterion per `<li>` item inside a `<ul>`. Each criterion is observable and verifiable
through the Testability steps.

## Out of scope
<!-- dev-rover: optional -->
What this work item deliberately does not do, one line each, with the reason or the work item
that covers it.

## Route
<!-- dev-rover: optional, route -->
Only when the work item changes more than one repository. The legs it is developed in, in order,
one `<li>` per leg inside an `<ol>`, with the number written in the item:
`<li>1. <repo>[, <repo>…] [release] [(after <n>, …)]: <what the leg delivers></li>`. Repositories are the ones discovery
found in the project. Repositories that can be merged together (a backend and its frontend) share
a leg; a repository that another one builds against goes in an earlier leg, marked `[release]`
when the later legs need it published. The same change applied to a list of repositories can also
go one leg per repository, so each one is reviewed on its own. A run reviews and merges every leg
on its own, and starts a leg only when the legs it waits for are on main, green and published: by
default the one before it, or the ones named in `(after …)`.

## Tasks
A checklist of the implementation steps, as an HTML task list: `<ul data-type="task-list">` with one
`<li data-type="task-item" data-checked="false">…</li>` per step. With several steps, slice them vertically:
each one is an end-to-end increment, not a layer. Jira refuses a task list inside a panel: keep the
Tasks section outside every panel.

## Testability
How to verify the acceptance criteria, in three parts:

**Preconditions**: data or configuration to prepare, each tagged _(revert)_ or _(keep: reason)_.
Default is _(revert)_; _(keep: reason)_ only for a precondition other tests will reuse.

**Steps**: numbered, concrete steps (how to reach the feature, what to do) with the expected
observable outcome of each, mapped to the acceptance criteria.

**Cleanup**: the concrete undo action for every _(revert)_ item and for whatever the test creates
(the endpoint, screen or toggle), and what is left in place and why. Never write a cleanup the
environment cannot perform: what cannot be undone is tagged
_(keep: not revertable: what is left behind)_.

## Open questions
<!-- dev-rover: optional -->
What is still undecided, and what the human accepted about it: a run stops on every open question.
