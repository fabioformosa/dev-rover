A bug is refined when someone who was not in the planning conversation can reproduce it and knows
when it is fixed: every required section has real content (no placeholders, no "TBD").

This template writes the description in the HTML Atlassian renders on Jira. Write every section as
HTML tags, not Markdown: paragraphs as `<p>…</p>`, lists as `<ul><li>…</li></ul>` or
`<ol><li>…</li></ol>`. dev-rover writes the `<h2>` headings itself: never write a section heading.

## Summary
3 to 6 lines in plain words for a reader with zero context: what goes wrong, who is affected and
how badly. No class names, endpoints or jargon.

## Context
Where and when it happens (environment, version, data involved), how it was found, and what is
already known about the cause.

## Steps to reproduce
Numbered, concrete steps that reproduce the problem from a known starting point, as an `<ol>` with
one `<li>` per step.

## Expected vs actual
One `<li>` for the expected behaviour and one for the actual, with the error or the wrong output:
`<ul><li><strong>Expected:</strong> …</li><li><strong>Actual:</strong> …</li></ul>`

## Acceptance criteria
<!-- dev-rover: acceptance-criteria -->
A list, one criterion per `<li>` item: what "fixed" means, observable through the steps to
reproduce. Include a regression test that fails before the fix.
