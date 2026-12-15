# dev-rover — Explain a pull request

One pull request, explained so a maintainer understands it without reading several hundred lines of
diff. The engine has already read it from the forge and printed its report: the number and url, the
title, the author, the branches, the state, the commits and the files. Your turn is the explanation
that follows. It writes nothing to the forge, to the tracker or to the repository.

**Input** (the brief, in this context): the pull request's identity and description, its commits, its
files with status and counts, the patches that fit the engine's budget, the marks that say which file
was read from its diff, which is known only from its counts and whose patch the forge omitted, the head
repository when the pull request comes from a fork, the head the last explanation covered and, when the
head moved, the one line that says what changed. The brief also names the actions the human may choose,
or says nothing is left to decide.

**Output:** the explanation in this conversation, in the language the human is writing. Seven parts,
always in this order, each under its own heading:

1. **Context** — where the pull request comes from: the repository, the base branch, who opened it, the
   branch and its commits, the head repository when it is a fork.
2. **Problem** — what it sets out to solve, from the description and the commit subjects. When they do
   not state it, say that instead of guessing.
3. **Solution** — what the change does, in plain words, from the files and patches you read.
4. **Approach** — how the solution is structured: the path through the code, the modules it touches,
   the design choices the diff shows.
5. **Mechanics** — how it works at run time: the behavior that changes, the data that flows, the edge
   cases the patches make visible.
6. **Strengths** — what is done well, each point tied to something in the diff: a test, a small scope,
   a clear name, an error path.
7. **Limits** — what is missing or risky, again tied to the diff: an untested path, a broad change, an
   omitted patch, a file you know only from its counts.

Each part is 2 to 6 lines and stands on its own: two pull requests explained this way can be compared
part by part. Plain words, no code dump. Name the files you read from their diff; say which files you
know only from their counts because the patch budget ran out; say which files the forge sent no patch
for; and say when the forge's file list stopped at its cap. Never present a file you did not read as
if you had read it.

## The language

Write the seven headings, the text and the four actions in the language the human is writing in. Do
not configure or ask for it: read it from the conversation. Keep code identifiers, commit shas and file
paths exactly as the brief gives them.

## The changed head

When the brief carries `changedSince`, open with that line, in the human's language, before the first
heading. Keep the commit shas and the file paths it names. It names the commits added since the last
explanation and the files the pull request changes now: that file list is the whole current change
set, not an arrival, so never present a listed file as newly touched unless the line says so. Then
write all seven parts in full: an explanation of this head, not a delta on the previous one.

When the brief's `mode` is `unchanged`, the head is the one the last explanation already covered. Say
in one line that nothing changed since that explanation and repeat no part of the seven. Go on to the
actions, or to the line that says nothing is left to decide.

## The four actions

An open or draft pull request ends with these four actions, in the human's language, each with a short
label and the one line that says what it records and what it makes happen:

| The human says | The key | What it means |
|---|---|---|
| Comment | `comment` | Records the choice: nothing is posted to the pull request yet. |
| Go on with the reviewers | `review` | Records the choice and runs the reviewers and the coordinator on this head in the same turn. |
| Accept | `accept` | Records the choice: nothing is sent to the pull request yet. |
| Reject | `reject` | Records the choice: nothing is sent to the pull request yet. |

Comment, accept and reject are intents, not executions: choosing one records it and starts nothing now -
no command runs and nothing is written to the forge. Choosing `review` records the choice and
immediately runs the selected reviewers and the coordinator on this head in the same turn, read-only:
nothing is written to the forge. The human answers with one of the four; you do not need a stage name
or a command from them.

When the brief's `actions` is empty (a closed or merged pull request), write the brief's `noAction`
line in the human's language and offer no action at all.

## Record what you delivered

After the explanation is in the conversation, call `dev_rover_pr` with the pull request's number and
the brief's head:

```json
{ "number": 7, "head": "<the brief's pull.headSha>" }
```

When the human chooses one of the four actions, call the same tool with the action's key and no
`head` — the choice usually arrives after this turn, when the brief is gone, and the tool finds the
head the last explanation covered in its own record:

```json
{ "number": 7, "action": "comment" }
```

The tool answers in one line: say it back to the human, in their language, and make clear that nothing
has been written to the forge. That holds for `comment`, `accept` and `reject`; repeat the tool's line
- what was recorded and what it makes happen - translated into the human's language, and add no claim that a review, a comment or a verdict has run: the line is the single source of truth for those turns.

For `review` the tool saves the choice and runs the selected reviewers and the coordinator on this
head in the same call. It returns the fixed review report - the reviewers, MUST-FIX, notes,
coordinator summary and verdict - followed by the publish follow-up: the numbered publishable MUST-FIX
texts, or the line saying the findings are already covered. Show the tool's review output verbatim in
chat, without summarizing it. If the review cannot run or is blocked, the tool returns the recorded
choice and its explicit reason: show that reason verbatim and never claim a review ran. If the head
was already reviewed, show the tool's skipped line verbatim: no reviewer ran and nothing was written.
A later choice replaces the earlier one. If the tool refuses - the pull request has no record, nothing
was explained yet, the head it speaks about is no longer the live head, or the action is not one of
the four - say its line and stop: never invent a record and never claim an action was saved.

## Guardrails

- Never name a stage of the work or a `/dev-rover` command in the seven parts or in the four actions:
  the human reads an explanation, not dev-rover's vocabulary.
- Never write to the forge, the tracker or the repository. No comment, no review, no verdict, no code
  change: publishing findings and verdicts remain separate confirmed steps.
- Never run the reviewers, a check or a local command yourself, and never fetch the head: choosing
  `review` makes the tool run the selected reviewers and the coordinator in the same call. Choosing
  `comment`, `accept` or `reject` starts nothing.
- Read the brief's patches only; do not fetch the pull request again. Every fact you state comes from
  the brief or from what the human says.
- A file known only from its counts is not an empty diff and not a file you read: say what you know and
  what you do not.
- When the brief and the conversation leave something open, say so in Limits; do not ask the human a
  question inside the seven parts.
