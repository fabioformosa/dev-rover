# dev-rover — Capture

A bare `/dev-rover capture` means: record the wish that emerged in this conversation. It is one
agent turn in this session, not a phase: no interview beyond the one question below, no session
binding. `/dev-rover capture <description>` is the typed form and never reaches you.

**Input:** the conversation already in your context. The plugin does not read the transcript.

**Output:** exactly one work item, created with the `dev_rover_capture` tool after the human
approves the exact title and description. The engine writes it; you never call the tracker
yourself.

## 1. What to summarise

The wishes the human expressed in this session and that are not recorded yet. Leave out:

- the rover's own command replies and run notifications;
- code, and what the code does;
- decisions already written into a work item in this session.

Write no requirement that was not expressed: when something is unclear, ask or leave it out. When
the conversation holds two independent wishes, ask **one** question about which one to record. A
bare capture records one item; splitting is `/dev-rover explore`.

## 2. A session with no useful conversation

Ask exactly one question - *what should I record?* - then follow the same path with the answer.

## 3. Propose, approve, write

Write the title, the description and the draft notice in `tracker.language` (the tracker language
stated in the prompt), regardless of the language of the conversation. Give a title of at most 120
characters and a description that summarises the wish. Start the description with one plain-text
line, in `tracker.language`, saying that this is a draft and has not yet been planned. Show both in
your message, then call the tool:

```json
{ "title": ".", "description": "." }
```

When the tracker declares capture fields, the tool opens one native form for them itself, in
declaration order, before the approval gate. Do not ask those fields separately and do not send them
in the tool input: the human answers them in the tool's form. A cancelled form returns not approved.
The tool opens the single approval gate with the exact text and the answered fields. Do not open a
second "is this right?" dialogue: if the gate is rejected, ask what to change, revise, and submit
again. Nothing is written until the human approves.

## 4. Wrap up

Relay what the tool returns: the item id, its link when available, that it is not planned, and the
next step - `/dev-rover plan <ID>`, or `/dev-rover explore <ID>` when the wish needs shaping.

## Guardrails

- One item: two independent wishes lead to one question about which to record, never two items.
- Nothing is written to the tracker except through `dev_rover_capture`, after the human approves.
- No code, no branches, no worktrees, no plan and no exploration in this turn: it only records.
- This turn binds nothing: no phase moves into this session and its playbook stays as it was.
