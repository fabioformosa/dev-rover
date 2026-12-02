A work item sketched by an exploration. It says what the slice is and where its edges are; plan
turns it into a developable work item later, with the human. A slice is vertical (end to end, not
a layer) and small enough for one run: if its acceptance criteria do not fit in three items, or it
touches two independent parts of the system, it is two slices.

This template writes the description in the HTML Atlassian renders on Jira. Write every section as
HTML tags, not Markdown: paragraphs as `<p>…</p>`, lists as `<ul><li>…</li></ul>`.
dev-rover writes the `<h2>` headings itself: never write a section heading.

## Summary
3 to 6 lines in plain words: what this slice delivers and which larger piece of work it serves.

## Scope
What is in and what is out of this slice, the parts of the system it touches, and the decisions
of the parent work item it relies on.

## Acceptance criteria
<!-- dev-rover: optional, acceptance-criteria -->
A first sketch, one criterion per `<li>` item inside a `<ul>`. Plan makes them complete and verifiable.
