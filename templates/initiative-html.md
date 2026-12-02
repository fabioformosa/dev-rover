The work item that holds the others. It is the written outcome of an exploration: whoever plans
one of its work items later reads it to understand the whole, so every decision is here with its
reason. It is never developed itself.

This template writes the description in the HTML Atlassian renders on Jira. Write every section as
HTML tags, not Markdown: paragraphs as `<p>…</p>`, lists as `<ul><li>…</li></ul>`, tables as
`<table>` rows. dev-rover writes the `<h2>` headings itself: never write a section heading.

## Summary
3 to 6 lines in plain words for a reader with zero context: the situation, the goal (who gains
what) and what is explicitly out of scope.

## Objective
What is being built and why, who benefits, and how success is recognised: specific, observable
conditions rather than intentions.

## Capability map
<!-- dev-rover: optional -->
Only when the work bundles capabilities that can be built and verified separately. An HTML table
with one row per capability: a stable id, its responsibility, what it depends on. Then the build
order. Dependencies point one way: two capabilities that need each other are one.

## Decisions
The decisions that shape every work item (architecture, contracts, data, security, failure
behaviour), each with its reason. Contracts between capabilities are stated here once.

## Risks
<!-- dev-rover: optional -->
What could go wrong, how likely and how bad, and what reduces it. High-risk work goes first.

## Out of scope
Ideas deliberately left out of this version, one line each: what, and why it is deferred.

## Open questions
<!-- dev-rover: optional -->
What still needs a human decision, and which work items it blocks.
