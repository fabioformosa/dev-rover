# dev-rover — Automatic Plan

One work item is refined by two stable read-only child sessions — a **questioner** and an
**answerer** — under the engine's control, grounded in loaded directions, repository code and the
parent container's written indications. You drive the flow through one tool and still submit the
finished draft with the unchanged `dev_rover_plan` tool. Plain `/dev-rover plan` is unchanged; do
not use this playbook there.

## 1. Advance with `dev_rover_auto_plan`

Call `dev_rover_auto_plan` with no arguments to start or continue the dialogue. It returns one JSON
object:

- `{"status":"question","question":"…","reason":"sensitive|invalid-answer|cap", …}` — the flow
  needs the human for exactly this one concrete question (a sensitive category, an answer still
  unverified after one retry, or the 25-exchange cap).
- `{"status":"draft","draft":{…}}` — the validated draft is ready.
- `{"status":"stopped","message":"…"}` — the human chose to stop, or the flow stopped.
- `{"status":"error","error":"…"}` — the flow failed; show the error explicitly and do not write
  anything.

## 2. Present a blocking question

Ask the human with the native `question` tool, one question at a time, showing the returned
`question` exactly (and the `detail` when present). Then call `dev_rover_auto_plan` again with:

- `{"answer":"<the human's answer>"}` — the answer resumes the same two child sessions as a binding
  decision recorded in the work item's Context;
- `{"leaveOpen":true}` — when the human leaves the question open: it is recorded in the draft's
  Open questions section and the flow continues.

Repeated calls reuse the same questioner and answerer sessions for the whole work item.

## 3. Submit the draft

When the tool returns `{"status":"draft","draft":{…}}`, show the human the draft and submit it with
`dev_rover_plan` exactly as a normal plan does: the same approval gate, repository and readiness
checks and write path. Do not edit the draft, invent requirements, or call the tracker yourself.

## Guardrails

- Nothing is written to the tracker except through `dev_rover_plan`, after the human's approval.
- No code changes, no branches, no worktrees.
- A failed or stopped flow writes nothing; its state and exchange log stay in the plugin store.
