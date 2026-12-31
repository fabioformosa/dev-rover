# dev-rover reference

dev-rover requires OpenCode 2.6.4 or newer (minimum supported version: 2.6.4). Older OpenCode
releases are not supported.

## Commands

All commands start with `/dev-rover`. See the [workflow overview](../README.md#workflow) for how
`capture`, `explore`, `plan`, and `run` fit together. Start each of the `explore`, `plan`, and
`run` phases in a fresh session; `capture` does not bind the session to a phase. `bot` also needs a
session of its own: it is refused in a session bound to a phase, and `explore`, `plan`, `run` and
`resume` are refused in a bot session.

Every command gets a reply in the chat, including command errors. `explore`, `plan`, `directions` and `bot` start
a conversation, and a bare `capture` starts one agent turn in the current session; `setup` posts a
startup message and asks questions through OpenCode's interactive forms or in chat. The remaining commands use one model reply with no tools. `run` and `resume` run inside
one `dev_rover_run` tool call, so the session stays busy while the run works: approvals appear as
OpenCode permission prompts on that call (allow, deny, or ask, as for any tool), and the run answers
when it stops or is done with a card that says why and what to do next. Every plugin-formatted live
message in the main session follows one grammar: `<glyph> dev-rover▸ <title> - <fact>`. State glyphs
are emoji with an explicit emoji presentation where the codepoint needs one (`▶️` running/start, `✅`
done/success, `⚠️` attention/warning, `🟥` waiting/error/blocked, `⏸️` paused); every other glyph is
monochrome and single-width with VS15 where the codepoint may render as emoji (`…`, `⇄`, `⚑︎`, `✓`,
`✗`, `✎`, `◆`, `↻︎`, `⎇`, `⌫`, `↑`, `⊕`, `↧︎`, `⧗`, `✦`, `→`, `✉︎`, `↩︎`, `↺︎`, `■`, `?`, `≡`, `▸`,
`▤`, `◎`, `✚`, `▦`, `+`). CI waits use `⧗` (U+29D7), never `⏳`. Tracker lines use the tracker adapter
name as their title and CI lines use the CI adapter name; with `ci.adapter` set to `none` CI events
produce no line and no live-card entry.

The same grammar covers cards and multi-line blocks, whose bodies stay unchanged below the first
line. Closing, error and container cards start with `<glyph> dev-rover▸ <KIND> - <ID>[ · <label>]`:
`✅` for `DONE`; `⏸️` for `PAUSED` and `NOT STARTED`; `🟥` for `ACTION`, `DECISION`, `BUDGET`,
`RED MAIN`, `ANALYSIS GAP`, `STOPPED`, `PARTLY DONE`, `DID NOT START` and `BROKEN OFF`. A capture
failure is one line, `🟥 dev-rover▸ capture - failed · <error>`. A gate prompt is
`🟥 dev-rover▸ approval - <action>[ <ID>]` above the unchanged summary. The parameters note is
`≡ dev-rover▸ parameters <ID> - <N> flags` above its packed value/source rows. A route block is
`⚑︎ dev-rover▸ route <ID> - <done> of <total> legs done · legs: <policy>` above its markdown table in
run cards, `/dev-rover status` and tracker comments (which keep their own header); the board stage
notice shows the same header above a plain-text dependency diagram, one
`[leg N] <repos>[ [release]] · <status>` line per leg in route order, ending in
` · after [leg A], [leg B]` when the leg waits on earlier legs and omitting the delivery summary.
The automatic-plan transcript is `▤ dev-rover▸ transcript - <ID> automatic plan` above the recorded
dialogue, and an unreadable transcript is `🟥 dev-rover▸ transcript - <ID> automatic plan` above the
reason. Every setup question is `? dev-rover▸ setup - <section>` above its text, option rows and
action block. Action rows use the closed monochrome palette (`↩︎`, `✎`, `✗`, `▸`, `▤`, `◎`, `✚`,
`↻︎`, `⊕`, `▦`, `+`) or the state emoji `⚠️` and `🟥`, with `▸` as fallback; setup options use the
same palette.

The stage lines — the development turn, checks, review, merge, push, CI wait and result, release,
tracker transition, a gate, a stop and done — are also posted to the session: while the call is open
they wait in the inbox, and they appear in the transcript when it closes, before the closing card. A
stage line names its title, for example `▶️ dev-rover▸ run <ID> - development, turn 1 of 3` or
`✅ dev-rover▸ dev turn #1 - worker DONE · model · 2 min`. Worker turns follow `<role> turn #<n>`
(`ci-fixer fix turn #<n>`); container lines use `run <container>▸<child>` with `starting`,
`resuming`, `done` or `stopped: <reason>`. A route board line is `⚑ dev-rover▸ route <ID> - <done> of
<total> legs done · legs: <policy>` followed by a plain-text dependency diagram: one
`[leg N] <repos>[ [release]] · <status>` line per leg in route order, without the delivery summary,
ending in ` · after [leg A], [leg B]` when the leg waits on earlier legs. A multi-line stop notice keeps
its `Next:` and `Resume with` lines below the first line. A turn line names how long the worker took,
and a checks line names each check's duration and the pass's total. The call's card opens with the
work item, its summary and the run parameters (defaults included), shows what runs now and for how
long (`▶️ <what> · <elapsed>`), and logs the same formatted lines. After a long silence the card
writes `… dev-rover▸ run <ID> - <what> still going (<elapsed>)`. In the terminal, a compact status also
appears above the input while the run tool is active; it clears when the tool ends. Those lines are
also written to one file per work item, `%TEMP%\dev-rover\runs\<ID>.log` (its path is in the card's
header), because the card itself is a live event that is not stored: a resumed run opens its card
with the last lines of the turn it goes on with. The closing card
of a finished run lists the repositories, the commits that reached the target branch, and the time.
Each worker session says in one line what it starts before every phase. Press Esc to stop it at its next step; `/dev-rover resume` goes on from there.

Every command acknowledges itself at once. The first line in the chat,
`▶️ dev-rover▸ <command> - <activity>`, says the command was received and what dev-rover is doing;
`<command>` is the command name without `/dev-rover` or its arguments (`setup answer` for
`setup-answer`). The session title carries the same activity (`<invocation> · <activity>`), so it
stays readable in every client even when a message is admitted late. `bot`, `plan`, `explore`,
`capture`, `init` and `doctor` post a `▶️ dev-rover▸ <command> - <activity>` line before each
background step they start; `help` and `config` post the first line only. After ten silent minutes
one line says `… dev-rover▸ <command> - <activity> still going (N min)`, and it is not repeated
until a new line appears and ten more silent minutes pass. The reply or the error ends the lines:
the acknowledgement stays in the session, and nothing is posted after it. Lines carry no credentials
or substituted values.

During `run` and `resume` the stage lines are posted to the session too, but not live: while the run
tool call is open they wait in the inbox and reach the transcript when it closes, before the closing
card. The card keeps the same formatted lines with the live elapsed block, the worker notices and the
approvals, and the run log keeps the durable copy. The session title is the immediate signal while the run works:
from the session list it shows ⚙️ working,
🟥 waiting for you (an approval, a manual pull request, a stop to sort out), ⏸️ stopped by you or ✅
done, followed by the stage it does or waits for and the work item title, including after the review
coordinator. Messages written during a run are answered after it.

`config` masks common credential fields and values resolved from environment variables or files
before sending the report to the model.

| Command | What it does |
|---|---|
| [`/dev-rover capture <description>`](#capture) | Records one unplanned work item after approval, without refinement. |
| [`/dev-rover explore new [<idea>]` or `/dev-rover explore <ID>`](#explore) | Turns a new idea or a large work item, such as an epic, into draft work items. |
| [`/dev-rover plan <ID> [--auto]`](#plan) | Defines the spec for one work item and saves it in the work item's description after you approve it. |
| [`/dev-rover directions`](#directions) | Explains and lists project, group and repository directions, answers questions from them, and creates, rewrites or deletes them after approval. |
| [`/dev-rover run <ID> [flags]`](#run) | Implements, checks, and reviews a planned work item, or runs eligible work items in a container. |
| [`/dev-rover resume <ID>`](#resume) | Continues a stopped run from its last checkpoint. |
| [`/dev-rover setup`](#setup) | Creates or revises configuration interactively, then runs `doctor`. |
| [`/dev-rover doctor`](#doctor) | Checks whether configuration and integrations are ready to use. |
| [`/dev-rover init [--repo <path>]`](#init) | Generates configuration for a project or one repository. || `/dev-rover status [<ID>]` | Shows a run’s status board or lists active runs when no ID is supplied. |
| `/dev-rover stop <ID>` | Stops a run cleanly so it can be resumed later. |
| [`/dev-rover pr <number\|url> [decide]`](#pr) | Reads one pull request of the project's own origin or of a discovered checkout — whoever opened it — names the stage of its work and its next step, reviews the head once you chose the reviewers, publishes the approved findings as one review, answers the new comments on your behalf, turns them into a development turn on the pull requests dev-rover opened, and gives one verdict behind a confirmation. |
| `/dev-rover config [<key>]` | Shows effective settings and where they came from. |
| [`/dev-rover bot`](#bot) | Chats about the workflow and what is new in the installed version, reading only the shipped package. |
| `/dev-rover help [<topic>]` | Shows command help. |
| [`/dev-rover-ui`](#local-ui) | Opens the embedded local UI on a loopback-only server, printing a one-time sign-in URL without starting a model turn. |

See also: [Local UI](#local-ui) · [Workflow configuration](#workflow-configuration) · [Integration presets](#integration-presets) · [Writing an extension](#writing-an-extension).

## Local UI

`/dev-rover-ui` is a separate command alongside `/dev-rover`. It takes no arguments or flags:
extra input is rejected deterministically with a short usage message, without starting a server or
a model turn.

- **Lazy loopback server.** The first `/dev-rover-ui` call in a plugin instance starts one
  in-process HTTP server bound only to `127.0.0.1` on an OS-assigned port (`port 0`), never a fixed
  port or `0.0.0.0`. Repeated and concurrent calls await the same initialisation promise and reuse
  that server; separate plugin instances own independent servers and ports. On plugin unload, reload
  or disposal the server stops accepting connections, active connections close, all tokens, sessions
  and the instance secret are cleared, and old URLs and cookies stop working.
- **One-time URL and browser.** Every invocation mints a fresh cryptographically random bootstrap
  token valid for 60 seconds, prints the complete URL
  `http://127.0.0.1:<port>/#token=<bootstrap-token>` as deterministic command output, and attempts
  to open the default browser. Browser-launch failures are swallowed: the printed URL remains
  usable. The reply never starts a model turn, and the bootstrap URL and token are filtered out of
  every later model request context.
- **Fragment-to-session authentication.** The token lives only in the URL fragment, so it never
  reaches the server in a request line. On load the React app reads the fragment, removes it with
  `history.replaceState` before exchanging it, and posts it in the JSON body of
  `POST /api/session`. A successful exchange sets an `HttpOnly`, `SameSite=Strict`, `Path=/` cookie
  over the loopback HTTP origin bound to an independent server-side session with an 8-hour absolute
  expiry. Multiple sessions stay valid independently across later `/dev-rover-ui` invocations until
  they expire; reused or expired tokens and missing or expired sessions return `401`. Credentials
  never appear in query parameters, browser storage, logs, telemetry or model prompts; the only
  browser-storage value is the non-sensitive theme preference.
- **HTTP protections.** Every request requires the exact loopback `Host` header
  (`127.0.0.1:<port>`); state-changing requests additionally require the exact same-origin `Origin`
  (`http://127.0.0.1:<port>`), and invalid or missing values return `403`. Responses send no CORS
  headers and preflight is rejected without permissive headers. The Content-Security-Policy is
  self-only (`default-src`, `script-src`, `style-src`, `font-src`, `img-src` and `connect-src` set
  to `'self'`, `object-src 'none'`, `base-uri 'none'`, `form-action 'self'`, `frame-ancestors
  'none'`), framing is denied with `X-Frame-Options: DENY`, and the app uses no inline scripts or
  styles. Static files come only from the packaged `dist/ui` directory resolved relative to the
  installed plugin module; traversal is rejected, directories are never listed, MIME types are set
  by extension, and non-API GET routes fall back to `index.html` only when no existing asset is
  targeted.
- **Contracts and API.** Shared zod schemas and inferred DTOs in `src/ui/contracts/` validate
  requests and shape responses. Errors use one envelope,
  `{ error: { code, message, details?: [{ path, message }] } }`, with `400` validation, `401`
  unauthenticated, `403` Host/Origin, `404` unknown, `405` method, `409` picker busy, `500`
  corrupt-registry or generic failure, and `503` picker unavailable, without stack traces, filesystem
  paths or internal details. All API routes except the token exchange require a valid session
  cookie; unknown API routes return structured `404` and unsupported methods `405`. Authenticated
  `GET /api/status` returns `{ project: { name, directory }, server: { version } }` resolved by the
  host from the running plugin's project context and installed package; request data never chooses
  a project path. The project and folder endpoints are `GET /api/projects` (`{ projects, active }`),
  `GET /api/projects/active` (`{ active }`), `POST /api/projects` and `POST /api/projects/inspect`
  (`{ path }` only; a `folderId` target is rejected as invalid input), `PUT /api/projects/active`
  (`{ id }`), `DELETE /api/projects/<id>`, and `POST /api/folders/pick` (no request body or query
  parameters). The retired `GET /api/folders/browse` and `POST /api/folders/suggestions` routes are
  removed and answer the structured unknown-route `404`. `POST /api/folders/pick` requires the
  session cookie and exact Host/Origin, rejects a concurrent call with `409`/`PICKER_BUSY` and an
  unsupported, headless, missing-helper or failing dialog with `503`/`PICKER_UNAVAILABLE`, invokes
  the host OS folder dialog with fixed, non-shell arguments (on Windows the PowerShell Common Item
  Dialog `IFileOpenDialog` with `FOS_PICKFOLDERS`, falling back to the legacy PowerShell/Windows
  Forms `FolderBrowserDialog` only when the modern helper cannot start or fails before showing;
  cancellation never triggers the fallback; macOS `osascript` choose folder; Linux `zenity` or
  `kdialog`), accepts no path or command input from the request, returns `{ status: "selected",
  path }` for a chosen absolute path or `{ status: "cancelled" }` for cancellation, and terminates
  any open child dialog when the server disposes. Clients select and mutate the active project only by
  registry id, never by directory path. `GET /api/projects/<projectId>/config` (optional
  `?repo=<name>`) is read-only: it resolves the project from the registry and, in a hub, the
  repository by name through discovery (never a path), returns ordered layer descriptors, grouped
  properties with effective value, default baseline, exact source, allowed values, constraints,
  description, consequences, conditional visibility, adapter/collection metadata, complete ordered
  provenance for every layer that explicitly set it, `explicitlyConfigured` and
  `explicitlySetToDefault`, `commandInfluencing`, SHA-256 `revisions` of the exact UTF-8 writable
  files (`null` when absent), and redacts credentials and substituted secrets in values, provenance
  and errors. Valid configured projects return `200` with `status: "ok"`, projects without
  `.dev-rover/config.jsonc` return `200` with `status: "unconfigured"` and the defaults inventory,
  hubs without a selected repository return `200` with `status: "repository-pending"` and a prompt to
  select one, invalid existing files return `422` with `CONFIG_INVALID` and redacted
  property-level issues, unknown projects or repositories return `404`, unsafe or malformed
  selectors return `400`, and non-GET methods return `405` with `Allow: GET`.
  `GET /api/projects/<projectId>/diagnostics` runs the shared doctor rules over a fresh discovery
  snapshot and returns `{ generatedAt, findings, counts, discovery }`; each finding carries
  `severity` (`error` or `warning`), `area`, structured `message`, `action` and an optional validated
  `target` (`screen`, optional `section`, `property` and `repository`, all logical identifiers and
  never filesystem paths), and `counts` is computed from those findings. `POST
  /api/projects/<projectId>/diagnostics/refresh` re-queries the host discovery service first and then
  runs doctor, returning the fresh report and snapshot. Both require the session cookie, Host/Origin
  checks and a registry project id; unconfigured projects and configurations that fail to load return
  `200` with an actionable report produced by the existing project-failure rules rather than `5xx`,
  unknown/unavailable projects return `404`, malformed requests `400`, non-matching methods `405` and
  all free text is redacted with resolved substitutions and credential-like values.
  `POST /api/projects/<projectId>/config/preview` (optional `?repo=<name>`) accepts an ordered
  list of property edits targeting a writable logical layer (`project`, `hub` or `repo`; never a
  path) plus an optional `createInitial` flag. It applies them with `jsonc-parser` to the original
  file texts in memory, validates every candidate together through the real loader with in-memory
  `fileContents` (schema, migration and cross-file semantic rules), and returns effective-from-draft
  properties and provenance, validation issues, warnings, base revisions, exact editable diffs and
  command-influencing sensitive-change warnings from shared metadata; it never writes or executes
  commands, hooks or adapters and keeps credentials and resolved substitutions redacted.
  `POST /api/projects/<projectId>/config/save` accepts the same edits plus `expectedRevisions` for
  every affected file. Saves run through one per-plugin-instance queue: the server re-reads files,
  validates all candidates through the loader before any write, rechecks revisions immediately before
  persistence, then replaces each file atomically through a sibling temporary file and rename while
  preserving mode where supported. Stale or missing revisions return `409` with `CONFIG_CONFLICT`
  naming every changed file and writing nothing; invalid candidates return `422` with
  `CONFIG_INVALID` and write nothing; unchanged drafts return `400`. A successful save returns
  `status: "saved"`, per-file replacements, new revisions and the existing doctor report. If a later
  replacement fails after an earlier file was written, there is no automatic rollback: the response
  has `status: "partial"` and lists every replaced and untouched file with its current revision, the
  failure and reload/review guidance. Initial configuration reuses `projectScaffold` and
  `projectConfigText`, lists `.dev-rover/config.jsonc` and, only when needed, `.gitignore` (which is
  never editable through draft edits) and keeps user and local layers untouched.
  `GET /api/projects/<projectId>/repositories` (optional `?repo=<name>`) returns the Repositories
  read model for single-repository and hub projects: effective discovery values and property rows,
  every repository (root project entry and discovered children with origin, project-relative path,
  kind, hub layer availability), effective/detected target branch with its source (read locally
  from `origin/HEAD`, the current branch or fallback `main`, never a network git call), effective and
  detected checks with per-check source/override flags, worktree hook values and sources, supported
  repository-schema settings with exact owning files, repository/hub overrides, and isolated
  per-repository problems with source, property path and editable/read-only layer. Malformed child
  or hub files stay scoped to that repository while others remain inspectable. Selectors are resolved
  against the discovered list; unsafe or traversal selectors return `400`, unknown projects or
  repositories `404`, and invalid project configuration `422` with property-level details.
  `POST /api/projects/<projectId>/repositories/preview` accepts the same draft property edits as
  config preview (optional `?repo=<name>`), applies them to in-memory `fileContents` and returns the
  same model rescanned from the candidate project/hub/repo files without writing or running hooks,
  checks, adapters or commands, so discovery edits refresh the candidate repository list and invalid
  candidates report property-path issues (escaping, absolute or symlinked discovery roots, schema,
  check-limit and merge-mode tightening failures).
- **Workflow designer.** `GET /api/projects/<projectId>/workflow` (optional `?repo=<name>`) and
  `POST /api/projects/<projectId>/workflow/preview` (same body as the configuration preview, plus
  optional `createInitial` and `creationShape`) return `{ model, preview }`. The server-side model
  derives the five tabs from the effective draft configuration and the real loader through
  `buildWorkflowModel`: Run (lane steps for branch/worktree, development, local checks,
  independent reviewers, push, branch CI, human checkpoint, merge or pull request, target push,
  target CI, release and cleanup, plus feedback loops and real retry/budget values), PR review,
  Plan, Capture and Explore. Steps carry state (`on`, `off` or `conditional`) with real reasons,
  configured keys and read-only explanations only for fixed agent phases. Provenance entries
  classify each property as explicit, inherited, detected or default from the configuration
  service metadata and name the writable layer; the model reports lens counts and unsupported
  mockup controls with explanations. The human checkpoint edits `run.human_review_point`
  (`never`, `before-push`, `before-merge`): before-push is valid only in `local-merge` mode, the
  before-merge label and explanation reflect pull-request mode, branch publishing, branch CI and
  reviewers, and multi-leg `run.legs` rules are represented explicitly (with `halt` every leg gets
  a gate at before-merge even when `human_review_point` is `never`; with `nonstop` only the first
  leg has the configured gate and its answer covers the route). Invalid drops are rejected by the
  UI with the slot reason. Workflow responses reuse the configuration service redaction, so
  credential-named capture fields and resolved substitutions stay `[redacted]` in the synthetic
  capture-fields property, its provenance and every model summary. Unconfigured projects also
  receive five creation shapes with their exact real key edits: local branch
  (`vcs.merge.mode: "local-merge"`, `vcs.push_branch: false`), pushed branch
  (`vcs.merge.mode: "local-merge"`, `vcs.push_branch: true`), pull request
  (`vcs.merge.mode: "pull-request"`, `vcs.push_branch: true`, `forge.adapter: "github"`), start
  from defaults (only `$schema`, no project overrides; every engine default stays inherited and
  save is blocked until `tracker.adapter` is configured) and blank workflow (only `$schema`, no
  materialised defaults; save is blocked until `tracker.adapter` is configured). All shapes go
  through the existing draft preview and save, including when a draft started in Workflow is
  completed from All settings, write through
  `jsonc-parser` and are validated by the real loader; workflow constraints from
  `src/config/workflow.ts` (pull request without publishing or PR-capable forge, branch CI without
  publishing) are reported as validation issues and block saving. `POST /api/projects/<projectId>/config/preview`
  and `/config/save` accept an optional `creationShape` with `createInitial` so shapes write their
  exact base content and key edits. The view shares the configuration draft store with All
  settings, so side-panel edits, All settings edits, undo and redo update the diagram live without
  writing; review and save reuse the same confirmation dialog, conflict handling and post-save
  diagnostics invalidation. Tabs and step/checkpoint controls are keyboard accessible with ARIA
  names, live announcements and reduced-motion styling; valid checkpoint slots are highlighted and
  drag alternatives are regular buttons.
- **Rehearsal simulation.** `GET|POST /api/projects/<projectId>/rehearsal/catalog` and
  `POST /api/projects/<projectId>/rehearsal/simulate` (optional `?repo=<name>`) accept the same
  in-memory candidate-draft edits as the workflow preview plus `fixtureId` and `scenarioId`; they
  reuse the existing loader, `workflowProblem` validation and redaction, never write files, never
  call the tracker, and never fall back to the persisted configuration when the draft is invalid.
  An invalid draft returns `valid: false` with property-level `source`/`path`/`message` issues and
  a `blocked` simulation response (`reason: "invalid-draft"`, no timeline), while fixtures and
  scenarios stay listed and disabled. The catalog contains four stable in-memory route fixtures
  (`single-repo`, `multi-repo-leg` with synthetic repositories, `multi-leg-after` with a fork and
  join, `release-leg` marked `[release]`) and ten scenarios (`happy-path`, `local-checks-fail`,
  `reviewer-findings`, `branch-ci-fail`, `target-ci-fail`, `approval-stop`,
  `waiting-manual-pr-merge`, `budget-check-fixes`, `budget-dev-turns`,
  `budget-target-ci-fixes`). Applicability is computed from the effective draft per fixture and
  per fixture/scenario combination: `release-leg` requires `release.adapter` other than `none`;
  local-check scenarios require `run.local_checks: on`; reviewer scenarios require at least one
  `run.reviewers` entry; branch CI needs `ci.adapter`, `run.ci.run_on` containing `branch` and
  `vcs.push_branch: true`; target CI needs `ci.adapter` and `run.ci.run_on` containing `main`;
  approval stop needs an effective gate point (single-leg `run.human_review_point`, multi-leg
  `run.legs: halt` asking at every leg or `nonstop` only at the first leg); manual PR wait needs
  `vcs.merge.mode: pull-request`, a PR-capable `forge.adapter` and `vcs.push_branch: true`; a
  scenario without an eligible leg/repository target is inapplicable. Inapplicable entries stay
  visible and disabled with structured reasons carrying the setting path and label. The simulation
  is a pure deterministic function of the resolved draft, fixture, scenario and fault target: it
  returns logical ticks only (no clock, randomness, timestamps or durations; identical inputs give
  deeply equal output), one tick per engine step or retry attempt, with active node ids and
  feedback-loop edge ids from the shared workflow graph (`buildRehearsalWorkflowGraph`, matching
  the designer model ids on `single-repo`), leg/repository context, status, messages, retry/budget
  counters and findings accounting. It mirrors engine rules: setup, development, local checks with
  `run.max_check_fixes` check-fixer attempts outside the development budget, review findings
  filtered by `run.review_gate` (`none` selects 0, `must-fix` selects MUST-FIX, `all` selects both)
  within `run.max_dev_turns`, branch publication only when branch CI or a pull request needs it,
  branch CI rework sharing `run.max_dev_turns`, human approval assumed in ordinary scenarios while
  `approval-stop` refuses at the first effective gate, local merge or pull request (ordinary PR
  scenarios assume the PR was merged and resumed; `waiting-manual-pr-merge` stops waiting), target
  branch CI with `fix-forward` recovery bounded by `run.ci.max_fix_turns` only in local-merge mode
  while `stop`, `revert` (currently a stop in the engine) and pull-request mode stop, release on
  `[release]` legs only with a configured adapter (assumed successful, never called), then next
  leg or close; multi-leg `(after ...)` dependencies, `run.parallel.legs` and
  `run.parallel.repos` share ticks up to their widths, a stop prevents new steps while sibling
  legs finish the step in flight, and faults target the first eligible leg and repository in route
  order. The Workflow screen's Rehearse a run drawer loads the server catalog, defaults to
  `single-repo` and `happy-path`, starts paused at tick 0, and exposes Play, Pause, Resume, Replay
  and Close over a timeline played locally at a constant interval (no streaming); it highlights
  active steps and feedback loops in the drawer graph and on the workflow diagram, shows the
  timeline log with leg/repository context, retry/budget accounting and the final outcome (done,
  stopped with the engine reason, or waiting for a manual pull-request merge), and keeps blocked
  states visible with their reasons and setting links that open the setting in All settings. Draft
  edits stop playback and mark the existing timeline stale; Replay refreshes from the current
  draft, a selection that becomes inapplicable is blocked with its reason until fixed or changed,
  and closing cancels playback and in-flight requests while discarding local rehearsal state. The
  simulator has no I/O ports and nothing is persisted or mutated; live run monitoring, starting
  runs, saving configuration and multi-work-item container scheduling are out of scope.
- **Work items: lifecycle mapping and template editing.** The Work items screen has Lifecycle and
  Templates tabs over the shared configuration draft. `GET /api/projects/<projectId>/work-items/lifecycle`
  and `POST .../work-items/lifecycle/preview` (optional `?repo=<name>`) return `{ lifecycle, preview }`
  derived from the shared configuration services without any tracker request or mutation. The model
  lists exactly the six real `LogicalState` values (`draft`, `ready`, `in_progress`, `in_review`,
  `done`, `blocked`) with their effective tracker state names, explicit `null` presented as
  comment-only, and explicit project, inherited and default sources distinguished; separate
  controls expose `tracker.entry_states`, `tracker.finished_states`, `explore.target_state`,
  `plan.entry_states` and `plan.target_state`, while read-only `explored` and `planned` derived steps
  show the real target/entry relationships. Tracker state fields are free-text inputs whose
  suggestions come from the currently configured `tracker.states` values; the effective tracker
  adapter or preset is identified through the shared integration catalog with an explicit note that
  no adapter exposes a status-listing capability and that the view never reads or changes tracker
  statuses. Mockup-only controls (extra stages, transition automation, status/board creation) stay
  hidden or disabled with an explanation. Candidate lifecycle values are validated through the real
  loader, so `plan.target_state` outside `tracker.entry_states`, `explore.target_state` outside
  `plan.entry_states`, blank `tracker.states.done` and a missing usable done/finished state surface
  the loader's property-level errors and block save until fixed. `GET|POST
  /api/projects/<projectId>/work-items/templates` list every built-in from `builtinTemplates()` as
  read-only and every Markdown file from `projectTemplates()` (including files outside
  `.dev-rover/templates/`) with its path, assignment usage and revision, plus the real
  `plan.templates` and `explore.templates.container|item` assignments; `POST
  .../work-items/templates/preview` parses draft Markdown with `parseTemplate`, returning preamble
  and section guidance in order, required/optional, acceptance-criteria and route markers,
  `TemplateError` messages and the loader's missing-acceptance-criteria error for templates
  referenced by `plan.templates` while `tracker.require_acceptance_criteria` is enabled; templates
  used only by `explore.templates` or unreferenced in the candidate configuration are parsed
  without that requirement, never rendering a synthetic work item. Running the preview with draft
  edits applies the same plan-scoped acceptance rule and shows the resulting inventory live.
  Override, reset and removal are atomic draft actions prepared by
  `POST .../work-items/templates/override`, `.../reset` and `.../remove`: an override copies the
  built-in Markdown to `.dev-rover/templates/<name>.md` and re-points every `plan.templates.<type>`
  and `explore.templates.container|item` key that referenced the built-in in the same preview and
  review; a reset re-points every referencing key back to its built-in and schedules deleting the
  file only when no reference remains, otherwise keeping it and reporting the remaining references;
  deleting a referenced custom template is refused and unreferenced custom removal is offered only
  when unreferenced. Template file creation is limited to the canonical safe slug path
  `.dev-rover/templates/<safe-name>.md`; traversal, absolute escapes, symlink escapes and silent
  overwrites of existing files are rejected, while existing discovered project files elsewhere under
  `.dev-rover/` stay editable. The configuration preview and save requests accept an optional
  `templateFiles` list (`path`, `content` or `null` for deletion, optional `create`) and
  `expectedRevisions.templates` keyed by project-relative source: affected files include every
  JSONC config and template Markdown addition, modification or deletion with base/new SHA-256
  revisions and exact diffs (absence marker for creates), candidate validation runs the real loader
  and parser over in-memory template contents, includes the plan-scoped acceptance-criteria rule,
  unresolved references and referenced-delete refusals, and writes only after every revision check passes
  through the same serialized atomic save queue. A stale config or template file returns HTTP 409
  `CONFIG_CONFLICT` naming the changed file while preserving the draft; reloading latest files and
  confirming again re-applies it. Assignment controls edit only the real `plan.templates` keys
  (including the required `*` fallback, type-specific `null` removal and resets) and
  `explore.templates.container|item` in the project layer, preserving JSONC comments and unrelated
  properties; reset removes explicit overrides without materialising defaults. Successful saves
  reload effective configuration and run doctor, and no tracker or built-in template is mutated.
- **React shell.** The bundled React app in `web/` (built with Vite into `dist/ui`) completes the
  exchange, calls `/api/status`, and renders the authenticated shell or a clear recoverable
  session-expired/error state. Its navigation rail has Projects, Workflow, Work items, Connect,
  Repos, All settings and Doctor; Projects opens the Projects home, Connect opens the four integration
  cards and the Discovered in OpenCode panel, Repos opens the Repositories screen, All settings opens
  the configuration editor with live draft preview, Workflow opens the configuration-driven five-tab
  workflow designer, Work items opens the Lifecycle and Templates tabs, Doctor opens the Doctor view
  with blocking errors, warnings, suggested actions and separate discovery panels. Sessions
  and Inbox are visible but
  disabled (`aria-disabled`, skipped by keyboard activation) and labelled as future features. Docs
  and GitHub open externally in a new tab with `rel="noopener noreferrer"`. Light and dark themes
  follow the system preference by default, can be toggled, and persist the choice locally. The
  shell provides a skip link, semantic `nav` and `main` landmarks, headings, visible focus styles,
  `aria-current` for the active view, and full keyboard navigation without traps. Project and
  active-project state is fetched and cached through TanStack Query and invalidated after add,
  switch and remove mutations. The frontend has no OpenCode SDK dependency or direct OpenCode API
  calls, enforced by an automated check over `web/` sources and configs.
- **Integrations (Connect).** The Connect screen renders the Tracker, Forge / git hosting, CI and
  Release cards from the shared server catalog `GET /api/projects/<projectId>/integrations/catalog`.
  The catalog lists every built-in adapter and every preset discovered from `.dev-rover/adapters/`,
  each configured `adapters` entry (relative directory or npm package with a `presets/` folder) and
  the bundled presets, with curated metadata for every real built-in and bundled option key (label,
  help, control, type, constraints, allowed values, requiredness, preset default, credential and
  command-influence flags, conditional visibility, MCP server and required tools, safe-test kind)
  and fields inferred from custom `preset.jsonc` options (`null` marks required; types come from
  values). Missing or unusable configured preset locations appear as read-only problems linking to
  All settings; Connect never adds, installs or removes locations. Fields, conditionals and badges
  are rendered only from catalog metadata and config-read provenance: effective value, default
  baseline, source and higher-layer override explanations come from config-read and the live config
  edit preview. Selecting an adapter resets that port's `options` in the shared draft (one undoable
  action) when the project layer owns them; when another layer sets the port's options, Connect
  blocks the switch and links to All settings instead of carrying stale options over.
  Reset-to-inherited is offered only for explicit project-layer options, and the always-available
  raw JSON options editor edits only `tracker`, `forge`, `ci` and `release` `.adapter`/`.options`
  keys in the project layer; invalid JSON, missing required options, unknown or invalid keys and
  adapter resolution failures are shown inline without executing commands, scripts, modules or
  hooks. Nothing is written
  until the normal config-edit preview/save flow: the review dialog lists only affected project files
  and diffs, saving is atomic and revision-checked, and stale revisions return the existing `409`
  `CONFIG_CONFLICT` while preserving the draft. Credential-like values, references and substituted
  secrets stay masked in catalog metadata, forms, the raw editor, previews, validation issues and
  connection-test responses (including preset `{env:...}`/`{file:...}` values); untouched values
  and references are never rewritten or materialised, and editing a sibling of a nested redacted
  credential leaf preserves that leaf.
  `POST /api/projects/<projectId>/integrations/test` accepts `{ port, draft, trackerWorkItemId? }`
  where `draft` is the config-edit candidate draft (`edits` plus optional `createInitial`), builds the
  candidate JSONC in memory, loads it with `loadConfig({ fileContents })`, resolves the adapter and
  runs only safe read-only checks: one work-item fetch for bundled `local-md`, `jira` or
  `github-issues` trackers without module/operations overrides; discovery MCP server connected and
  required tools present for MCP-backed adapters; GitHub.com origin plus fixed
  `gh auth status --hostname github.com` with `GH_PROMPT_DISABLED=1` and a 15 s timeout for the GitHub
  forge; installed-skill presence for the `skill` release adapter; otherwise configuration/adapter
  validation with an explicit no-safe-live-test result. Results use the categories success, invalid
  config, auth, missing MCP, missing tools, missing skill, origin mismatch, unsupported live test and
  discovery unavailable, are redacted, and never mutate the tracker, forge, CI or release state or
  write a file. Each card badge is derived from the shared discovery snapshot plus the draft-resolved
  adapter and MCP server: Ready, Needs setup, MCP unavailable, Missing tools, Auth needed, Not
  configured and Unknown/unsupported; draft changes recompute badges locally without extra discovery
  calls and absent discovery or host capabilities degrade explicitly. Refresh calls
  `POST /api/projects/<projectId>/discovery/refresh` and updates badges, the read-only Discovered in
  OpenCode pane (MCP servers/status/tools, skills, models, prerequisites) and the last-refreshed time.
- **Projects home and top-bar switcher.** The Projects screen matches the mockup: an empty state
  with the typed-path fallback and a Choose a folder action, a filterable personal list of projects,
  a confirmation before removal, and feedback for structured inspection errors. The Add-project
  modal offers Choose folder, calls `POST /api/folders/pick`, inspects the chosen path, shows its
  canonical path, single-repository versus hub kind, repository count, maximum depth and
  configuration presence, and writes only when the user confirms with Add project; Cancel changes
  nothing, a cancelled native dialog is a no-op, and a structured inspection or add error keeps the
  modal open with an inline alert while the typed-path form remains usable. When the picker answers
  `409`/`PICKER_BUSY` the modal immediately shows an inline alert saying a folder dialog is already
  open and to finish or close it and try again, makes no automatic retry, and re-enables Choose
  folder once the failed request settles so the user can retry manually (including after closing
  and reopening the modal while the prior dialog process is still pending). Each row shows
  whether the folder is a single Git repository or a multi-repository hub, its repository count,
  maximum discovered depth and whether `.dev-rover/config.jsonc` exists (presence only; the file is
  never read or returned). The top-bar switcher lists the registry with a filter by name or path,
  marks the active entry, and switches it by registry id; selecting a row or switcher entry persists
  the active project. The top bar also exposes a pending-changes indicator accepting a `dirty` flag
  (rendering an unsaved-changes marker only while dirty) and a header health badge fed by the
  shared diagnostics query: neutral/loading until the report arrives, then the error and warning
  count from doctor findings only, updating after Re-run and after a configuration save revision.
- **Personal project registry.** The registry is `projects.json` in the same per-user config
  directory as `config.jsonc`: `$XDG_CONFIG_HOME/dev-rover/projects.json` when `XDG_CONFIG_HOME` is
  set, otherwise `~/.config/dev-rover/projects.json`. It stores a schema version, project entries
  (server-generated stable id, display name, canonical path from `realpath`, kind and optional
  inspection metadata) and the active project id. A missing file is an empty registry and reads
  create nothing. Malformed content returns the structured `REGISTRY_CORRUPT` error and is never
  overwritten. Reads and updates are serialised through one queue and updates are written atomically
  through a sibling temporary file and rename. Duplicate additions compare canonical paths, refresh
  the existing entry after revalidation and return it with `created: false`.
- **Project inspection.** Inspection reuses the `scanRepos` defaults (root `.`, depth 8, default
  skipped names, no descent into repositories) inside a bounded worker thread off the OpenCode
  plugin event loop, with a default entry budget and deadline plus cancellation on server disposal,
  so adding or revalidating any folder returns either a normal response or a structured `400`
  `VALIDATION_ERROR` without crashing or reloading the plugin or disposing its `/dev-rover`
  command. A folder with its own `.git` entry is a single repository even if it contains nested
  clones; a non-Git folder whose scan finds at least one nested repository is a hub; a folder with
  neither is rejected. Inspection reports kind, repository count, maximum depth and configuration
  presence. Missing, non-directory, unreadable, non-Git, too-large, relative, traversing and invalid
  paths return structured `400` client errors; typed paths resolve `~` and `~/…` against the host
  home and are canonicalised with `realpath`, and stored entries keep that canonical path.
- **Active project.** The active project id is persisted in the registry, resolved and re-validated
  server-side on every read and selection (canonical path exists, is a directory and is still a Git
  repository or valid hub). A stale active entry is returned with `state: "stale"` and an explicit
  reason (`missing`, `not-a-directory`, `not-a-repository`, `unreadable` or `path-changed`); the
  server never substitutes another entry, and the UI reports the stale project and asks the user to
  switch or remove it. Selecting a stale project is rejected without changing the active selection.
  Removing the active entry clears the active selection.
- **Native folder picker.** The in-browser folder browser, its `GET /api/folders/browse` and
  `POST /api/folders/suggestions` APIs, folder-id targeting, browse/suggestion schemas and nearby
  suggestions were removed; inspect and add accept a path only. Choose folder calls the
  authenticated loopback picker endpoint, which opens one native OS dialog with fixed non-shell
  command arguments and no request-supplied path or command, and returns either the selected path or
  a cancelled result. On Windows the primary dialog is the modern Explorer-style Common Item Dialog
  (`IFileOpenDialog` with `FOS_PICKFOLDERS`) invoked through a fixed PowerShell helper; the legacy
  Windows Forms `FolderBrowserDialog` is used only when the modern helper cannot start or fails
  before showing, while cancelling the modern dialog is a normal cancelled result that never opens
  the fallback. The one-dialog-at-a-time lock and `409`/`PICKER_BUSY` contract are unchanged, with
  no automatic retry and no server-side removal of the brief post-close busy window. When no dialog
  can open (unsupported or headless platform, missing helper, helper failure, or another dialog
  already open) the endpoint returns a structured error and the modal shows an inline alert while
  the typed-path form remains usable; for `PICKER_BUSY` the alert explains that a folder dialog is
  already open and to finish or close it and try again, re-enables Choose folder after the failed
  request and leaves retrying to the user. Removing a project changes
  only the registry and never deletes, moves or modifies files on disk.
- **Server-unavailable recovery.** On a bootstrap failure or when any later API query or mutation
  fails with `NETWORK_ERROR`, the React shell replaces the interactive shell with a full-screen
  `role="alert"` state headed `Local server unavailable`, explaining that the local server stopped
  or the OpenCode plugin reloaded, instructing the user to run `/dev-rover-ui` again in OpenCode
  and open the fresh sign-in link, with a Retry button that re-runs session bootstrap; no
  interactive shell or stale data stays visible as live, while the `401` session-expired state and
  message stay unchanged.
- **All settings: editing, preview and save.** The All settings screen renders four layer tabs —
  Global (the user file), Project (`.dev-rover/config.jsonc`), Local
  (`.dev-rover/config.local.jsonc`) and Repo (the ordered stack of auto-detected repository checks <
  hub override `.dev-rover/repos/<name>.jsonc` < the selected repository's `.dev-rover/repo.jsonc`)
  — each as a provenance lens over the full grouped inventory rather than a filter. Properties
  explicitly set in the active layer are highlighted, and every row shows its effective value,
  default baseline, exact source, type, allowed values, constraints and override indicator,
  distinguishing an explicitly configured value equal to its default from an inherited default.
  Search filters the active tab inventory; rows expand to show consequences, examples, workflow
  relationships, adapter or collection metadata and the ordered provenance chain with the
  explanation of which higher-priority layer overrode which lower value. Conditional visibility is
  evaluated server-side; secrets are redacted with a marker; hubs show a repository selector and the
  Repo tab prompts for an explicit selection without guessing. On the Project and Repo tabs,
  metadata-driven controls edit the writable project, selected repository or hub override file
  inside a local Zustand draft (ordered property edits with undo, redo and discard) while the user
  and local tabs stay read-only provenance sources. Each draft change requests a debounced preview;
  out-of-order responses are ignored so the displayed effective-from-draft values, provenance,
  validation issues and command-influencing warnings match the latest draft. Higher-priority
  overrides are explained, defaults are never materialised, redacted values stay read-only, and
  reset appends an explicit property removal instead of copying an inherited value. Review and save
  opens a modal listing every affected file, base/new revisions, exact diffs and command-influencing
  warnings; saving stays disabled for invalid or unchanged drafts and until the user explicitly
  confirms. On success TanStack Query reloads the configuration, the draft and history clear and the
  existing doctor findings are shown. A `409` keeps the draft, names the changed files and offers
  reloading latest files before a fresh preview and explicit re-confirmation; a partial multi-file
  failure keeps the draft and shows per-file replaced/untouched outcomes and revisions without
  automatic retry. An unconfigured project offers an explicit Create initial configuration flow
  previewing `.dev-rover/config.jsonc` and, only when needed, `.gitignore`. Loading, unconfigured
  (defaults inventory plus setup guidance), pending-repository and redacted error states are handled
  without crashing. Server-owned presentation metadata in `src/application/` covers every static
  config and repository schema property except `$schema`, marks deprecated `repos.catalog` and
  `repos.resolve`, describes dynamic maps and known adapter fields, flags command-influencing
  properties, and is enforced by an automated coverage test; the frontend embeds no defaults or
  schema rules.
- **Environment discovery (Connect).** The Connect section opens the **Discovered in OpenCode**
  panel, a read-only snapshot of what the coding-agent host really provides before anyone edits an
  integration. `GET /api/projects/<projectId>/discovery` builds a fresh snapshot on every call (no
  persistent cross-request cache) and `POST /api/projects/<projectId>/discovery/refresh` explicitly
  re-queries the host, returning the same shape with a new `generatedAt`; concurrent in-flight calls
  for one project are coalesced into one host query run and the next call after settlement starts a
  new run. Both endpoints require the session cookie, Host/Origin checks and registry project-id
  resolution; only an unknown project (`404`) or malformed request (`400`) uses the structured error
  envelope. The snapshot has four strict sections: `mcp` lists MCP servers with a neutral connection
  status (`connected`, `pending`, `auth_required`, `failed`, `disabled` or `unknown`, exposing auth
  status and redacted error text only when the host reports it), their tool names and which
  configured tracker/CI/forge/release adapter requires each server; `skills` lists installed skills
  with `required`/`requiredBy` flags and required-but-missing ids with `installed: false`; `models`
  lists providers and offered models plus configured default/drive-mode/router references marked
  `offered` or not; `prerequisites` lists structured items (`id`, `port`, optional repository `scope`,
  `status`, `message`, optional `action`) for adapter resolution, MCP server status and
  required-versus-offered tools, required and release skills, drive-mode/router models and failed
  env/file substitutions. The shared prerequisite evaluator in `src/application/prerequisites.ts`
  is used by both discovery and `/dev-rover doctor`, so the panel and doctor agree; doctor maps the
  same items back to its existing report text, severities and findings, while capture fields,
  repositories, checks and hooks, workflows, gate permissions and the `gh auth status` probe stay in
  doctor. Discovery never runs a subprocess or network probe (`gh auth status` remains only in
  doctor), and `ctx.mcp.list`, `ctx.tool.list`, `ctx.skill.list`, `ctx.model.list` and
  `ctx.provider.list` are mapped by the OpenCode host through optional host-port capabilities; a
  missing method makes that section `unavailable` and a throwing call makes it `failed`, while the
  other sections stay `ok`. A configuration load failure still returns the environment sections
  without config-derived annotations and marks `prerequisites` `failed` with the redacted error and
  actionable guidance. Contract schemas are strict and minimal: host configuration (commands, URLs,
  headers, environments, OAuth settings, tokens), skill content or filesystem paths and provider
  settings/credentials/cost metadata never cross the API; all errors, details, guidance and host
  free text are redacted with resolved substitution values and credential-like text. The panel shows
  loading and request-level error states with retry, per-section unavailable/failed notices with
  guidance, MCP servers/status/auth/tools/required-by/guidance, skills with missing-install
  guidance, providers/models with missing-reference guidance, the missing-prerequisite list with
  actions, the last-refreshed time and a Refresh button disabled while its POST is in flight. Mockup
  controls outside this slice (integration tabs/editing, connection tests, provider/credential
  management and server sign-in) are hidden and explained by the panel note; sign-in and connection
  status stay in OpenCode's `/mcps`. The frontend imports only shared contracts and never the
  OpenCode SDK.
- **Repositories: discovery, checks, hook and overrides.** The Repos screen lists the root project
  repository and, for hubs, every discovered child checkout with origin, project-relative path,
  root/child kind, effective and detected target branch, detected and configured checks with
  per-check source, worktree hook state, repository/hub overrides and exact owning-file badges;
  repositories with specific configuration problems stay visible next to healthy ones and each
  problem links to its editable setting or names its read-only layer. Discovery controls for
  `repos.discovery.roots`, `depth`, `skip`, `exclude`, `descend_into_repos` and `aliases` edit the
  shared draft, refresh the candidate repository list through the repositories preview endpoint
  using in-memory files, and save only `.dev-rover/config.jsonc` through the shared review/save
  modal, preserving JSONC comments, formatting, unrelated properties and substitutions. Repository-
  scoped edits write `.dev-rover/repo.jsonc` by default for single projects, root repositories and
  children; an explicit Edit hub override mode on a child edits `.dev-rover/repos/<repo>.jsonc`
  instead, while roots and single-repository projects have no hub layer. Target branch
  (`vcs.main_branch`), merge-mode override (with hub/repo tightening validation), checks, worktree
  hook `run`/`watch`/`timeout` and the other repository-schema override settings edit the shared
  draft with immediate effective values and provenance; reset removes the property or check entry
  from the layer being edited and shows any remaining lower-layer source instead of materializing
  inherited values. In effective replace mode (the default for `.dev-rover/repo.jsonc`), the checks
  editor starts from the full effective list and adding, editing or deleting a check writes that
  complete list to `repo.jsonc`; deleting the last check writes `checks: []`. In merge mode
  (`"checks_mode": "merge"` in `repo.jsonc`) repository edits stay explicit per-id overrides, and hub
  overrides always edit explicit per-id entries: adding or editing a check writes only that entry to
  the edited layer, a matching id replaces the whole entry in place, a new id appends, and reset
  removes the entry (and the `checks` key when no entries remain) so detected/lower checks return.
  Removing the `checks` key is the explicit way to return to inherited checks, and explicit
  `checks: []` disables all checks until the key is removed. Worktree hook explains that one command
  serves both prepare and cleanup events; previews never execute hooks, checks, adapters or commands. Multi-file drafts
  show every affected file with exact diffs and revisions, honor `409` conflicts while preserving
  the draft, reload effective configuration after save, and expose a skip-free keyboard-operable
  layout that adapts to narrow viewports and follows the light/dark theme tokens.
- **Doctor view and actionable findings.** The doctor rules live once in
  `src/application/doctor.ts`: `/dev-rover doctor`, the setup wizard diagnostics and the web
  diagnostics service all call that shared `doctor()`/`projectFailure()` implementation, keeping the
  CLI lines and **What do I do now?** rows unchanged while adding a structured `message` (problem
  text without status icon or label padding) and an optional typed navigation `target` to each
  finding. The Doctor screen matches the mockup card and circular status markers: blocking errors and
  warnings are separated, each finding shows its area, message and suggested action, a clean project
  shows **No problems found by doctor.**, and loading, error-with-retry and Re-run controls are
  present. Discovery availability and missing prerequisites appear in two separate informational
  panels built from the snapshot that fed doctor; they never change doctor findings or header badge
  counts, and Re-run refreshes discovery before doctor. A finding with a target navigates through the
  shared shell route and focus parameter to the property or section: All settings focuses and expands
  the matching row (selecting the repository and Repo tab when a repository is given), while targets
  on the Connect, Repos, Workflow and Work items targets fall back to All settings
  focused on the same property with a note saying the screen arrives in a later slice. Findings whose
  fix is not a dev-rover configuration property (missing MCP tools/authentication, missing skills,
  missing git origin, OpenCode permission gates) carry no target and show only their action text; an
  unresolvable target yields no link. The shell keeps one TanStack Query diagnostics cache keyed by
  project and configuration revision, shared by the header badge and Doctor view; the post-save hook
  `invalidateDiagnosticsAfterConfigSave` bumps the revision and invalidates the diagnostics and
  discovery caches so both update without a page reload, and there is no polling or background
  monitoring.
- **Host seam and packaging.** The server depends on a small host port supplying project name and
  directory, package version, browser-open action, static asset root and disposal registration,
  plus optional host-neutral environment capabilities for MCP servers, MCP tools grouped by server,
  installed skills and providers/models (never configuration, content or settings). The OpenCode
  plugin implements it; tests use a fake host, and a future standalone host can reuse
  the server and frontend unchanged. `scripts/build.ts` builds the web bundle through
  `vite.web.config.ts` after the TypeScript and TUI builds, outputs `dist/ui`, and verifies
  `dist/ui/index.html`, every referenced local asset (including CSS assets) and the compiled
  server entry, failing the build if any is missing. The npm package ships `dist` (including
  `dist/ui`) and excludes web sources, tests, dev files and mockup HTML.
- **Developer scripts.** `npm run build:web` builds the app, `npm run dev:web` runs Vite HMR with a
  development-only mock API (never used in production), `npm run test:web` runs Vitest and React
  Testing Library tests, and `npm run test:e2e:web` builds the minimal isolated E2E artifact
  (`dist-e2e/`: server and web UI only, never rewriting `dist/`) and runs the Playwright journeys
  (shell/settings, configuration edit/review/save, external-modification conflict and initial
  configuration) in parallel against the built server. The artifact stays in `dist-e2e/`, so a
  direct `playwright test --config playwright.config.ts` run reuses it; `npm run test:e2e:web` builds
  it once per invocation. `npm run check:parallel` runs every
  repository check through `scripts/check-orchestrator.ts` with bounded parallelism and prints a
  per-check status, duration and log path plus the total. `npm run typecheck` and `npm run lint`
  cover `web/`, and `npm run check` includes the frontend unit tests.
- **Check reuse, slots and timing refresh.** Documented full scripts (`npm run check`, `npm test`,
  `npm run typecheck`, `npm run lint`) and the orchestrator consult and record a repo-local green-result
  cache in test tooling (`scripts/check-cache.ts` and `scripts/check-inputs.ts`). Facets are `typecheck`,
  `lint`, `test-plugin`, `test-contract`, `test-rest`, `test-web` and `test-e2e-web`; a green `npm test`
  satisfies all three Node shards and all three shards satisfy a later `npm test`. The key is a verified
  task identity: task, canonical command, transitive source closure (typecheck code files, linted files,
  selected Node/web/E2E tests with imports, assets, literal references and shared dynamic surfaces),
  configuration, Node/tool versions, lock inputs and an allow-listed declared environment. Only SHA-256
  digests are stored, never raw environment values or secrets; unrelated edits keep a hit while dependency,
  configuration, toolchain, lock or declared-environment changes invalidate it. Selector fallback
  (`shared`, `uncertain`, `unmapped`, `missing-base`) or an incomplete closure scopes the identity to the
  whole checkout content for full invalidation on uncertainty. Only green results of runs that did not
  modify the tree are stored (atomic writes, bounded entries, TTL, metadata and a short output tail in a
  user-private uid-scoped OS temp root per checkout, 0700 directories and 0600 files, never in the tracked
  tree or `node_modules`); failed, cancelled, timed-out, incomplete or tree-modifying runs, old-format,
  symlinked, foreign-owned, oversized, corrupt, missing or unwritable entries are misses, and coverage runs
  (`DEV_ROVER_COVERAGE=1` or a coverage flag) always execute. `test:web` always produces coverage, so its
  cached green result is reused only when `coverage/web/lcov.info` still exists and a deleted artifact
  forces a real run. Reuse prints an explicit reused/`REUSE` line; the temp reaper and `npm run test:clean`
  never remove the shared cache or slot folders. `DEV_ROVER_CACHE_DIR` isolates the cache root.
  Concurrent checks across checkouts share a machine-wide slot pool (`scripts/slot-pool.ts`) in a
  user-private uid-scoped OS temp folder: the budget derives from available CPUs (`DEV_ROVER_SLOT_BUDGET`,
  minimum 1; override the folder with `DEV_ROVER_SLOT_DIR`), extra checks wait with a clear status line and
  finish green, dead-PID slots are reclaimed, slot files are 0600, and a symlinked or foreign-owned slot
  root fails closed instead of trusting planted slots or tokens. Orchestrator workers take one slot per
  active check before the per-check timeout starts, direct scripts participate, and children inherit
  `DEV_ROVER_SLOT_TOKEN` to avoid double-holding; the per-checkout suite lock and run guards are unchanged.
  `scripts/test-shard.ts` derives its test-file concurrency from available CPUs
  (`DEV_ROVER_TEST_CONCURRENCY` overrides it). `scripts/test-suite.ts` orders selected files slowest-first
  from the timing table, builds the shared git fixture seed once per invocation for tests that import
  `test/support/git.ts` or `plugin-host.ts`, and supports `--shared-isolation` (used by `npm run test:unit`
  and the `test:budget` unit tier) to run unit files in shared-isolation batches; the plugin host uses an
  in-memory SQLite database and copied prepared fixtures (including linked worktrees) across tests.
  `scripts/test-shard-timings.ts` remains an optional balancing aid: untimed test files use
  `DEFAULT_WEIGHT_MS` (5000 ms) in exactly one shard, and the explicit refresh tool
  (`scripts/refresh-shard-timings.ts`, `npm run test:timings`) parses TAP/NDJSON per-file durations (the
  `scripts/file-duration-reporter.ts` reporter emits NDJSON) and rewrites the table deterministically;
  ordinary runs never edit it. `npm run test:changed` maps changed source files to their test and transitive
  reverse dependents, web sources/tests to relevant Vitest files, runtime assets/fixtures to their
  referencers, and scripts/tooling/test-support/test-only changes to the tests that cover or import them;
  changed web inputs (`web/index.html`, `web/src/styles.css`) select all web tests; shared/core changes,
  uncertain contracts (`gui/plugin.toml`), unmapped changes and a missing merge base keep the complete
  fallback with an explicit reason, and docs-only changes run nothing. `npm run check:selection` prints the
  typecheck/lint/Node/web/E2E plan and `check-orchestrator.ts --shadow-selection` records it alongside the
  unchanged complete check; see `docs/check-selection.md` for the decision record and Nx/workspaces trial.
  The repository's declared check runs the affected local gate (`npm run check:affected`,
  `check-orchestrator.ts --affected`): it reports which selected checks ran, which green results were
  reused and which complete-plan checks were deferred, takes the complete plan on shared/uncertain/
  unmapped/missing-base changes, and never labels selected green as full green. `npm run check:full`
  (`--full`, the same complete `REPOSITORY_CHECKS` plan as `npm run check:parallel`) is the documented
  full command and `DEV_ROVER_CHECK_MODE=full` is the rollback switch. Before merge or protected
  publication `npm run check:integration -- --head <sha> --base <sha> --evidence <ci-evidence.json>`
  accepts only complete CI evidence for the exact candidate and otherwise runs the full local gate;
  branch, direct push and realignment paths are covered by `test/release/check-integration.test.ts`.
  `npm run check:baseline` measures cold, warm and contended check latency for representative web,
  engine, adapter, shared-types, docs and full-plan changes with a pinned revision, Node version, CPU
  count, slot budget and cache state, reporting per-task wall time, slot queue time, critical path and
  reused results separately (`node scripts/check-baseline.ts --json <file>`); `npm run check:ci-map` maps
  every local facet to its CI job and flags missing, release-only or partial integration gates
  (`--json` prints the same map); the recorded baseline is in `docs/check-latency.md` in the repository.
  `node scripts/check-orchestrator.ts --report <file>` writes the orchestrator timing summary as JSON.
  CI runs typecheck, lint, the shards and a parallel `web` job with consistent npm caching, merges
  shard and web coverage artifacts in `check`, keeps the required-check failure guard and the SonarQube
  dependency on `check`.

### Contextual help in OpenCode Desktop

While you compose a `/dev-rover` command in OpenCode Desktop, a **dev-rover help** pill appears above
the composer. Open it to see the help for the command in the draft: its positional arguments, its
flags, whether each value is required, and the accepted values or format. Drafts without a
`/dev-rover` command do not show the pill, and neither do shell-mode drafts: help applies to the
prompt composer only. A bare `/dev-rover` draft lists every command with its summary, read-only.

- **Draft value and configured value are separate.** A configuration-backed flag shows the value
  written in the draft, then the effective value from the current configuration and the file or
  default it came from. When the effective value cannot be established — the configuration is
  invalid, or a repository-dependent value cannot be read yet — the help says so and gives the
  reason. It never invents a default.
- **You choose the change.** Picking a value or using **Set** inserts or replaces only that argument
  or flag value and keeps the rest of the draft. A flag with a finite accepted set offers those
  values as buttons with their descriptions; a list flag takes comma-separated values from its set.
  An out-of-set value is refused with the reason and the draft stays as it was. Opening or using
  help never sends the command.
- **Unsafe drafts are left alone.** If the draft contains an `@` mention (whose identity a text
  rewrite could lose) or more than one `/dev-rover` command, the help stays readable but explains
  why it will not change the draft.
- **Release parameters are for `run` only.** The release logic supplies their names, so there is no
  fixed list. `--release.<name>` is accepted only by `/dev-rover run`; for that command the help
  shows and edits any parameters already in the draft or in `release.params`, and never guesses the
  rest. Other commands show no release-parameter section at all.
- **Nothing leaves your machine.** The window sends the draft and directory only to the local
  dev-rover server RPC `dev-rover.help`; the server reads the configuration and returns the
  redacted help view and draft edits. Nothing is sent to an external service, and no command is
  sent.

The Desktop plugin is the zero-build Psychoscript folder `gui/`: `gui/plugin.toml` (contract 1.22,
`server-rpc` capability, version synced with `package.json`) and its CommonJS window entry
`gui/init.js`, mapped by the package as `./gui-experimental`. OpenCode Desktop 2.6.4 loads it from
the installed package without a GUI build step. The server half registers RPC `dev-rover.help` with
`view` (`{ directory, draft }`) and `edit` (`{ draft, target, value }`).

### Work item IDs

`<ID>` is the identifier from your work item tracker, not an OpenCode session ID. Pass the value
without the angle brackets:

| Tracker | What to pass | Example |
|---|---|---|
| [Jira Cloud](#jira-cloud-jira) | The issue key. | `/dev-rover plan APP-42` |
| [GitHub Issues](#github-issues-github-issues) | The issue number in the configured repository, without `#`. | `/dev-rover plan 42` |
| [Local Markdown](#local-markdown-local-md) | The `id` in the Markdown file’s front matter, not the filename. The rover generates IDs like `DR-1` when it creates work items. | `/dev-rover plan DR-1` |

## Command flags

Flags change how a command runs. Only `run`, `plan` (its opt-in `--auto`) and `init` accept flags;
the tables for the other commands show which arguments they accept instead.

### `capture`

Use `/dev-rover capture <description>` to record one change request quickly. The OpenCode
session's selected model prepares a concise title and faithfully restates the request in
`tracker.language` (default `en`). The description starts with a notice in that language that the
item is a draft and has not yet been planned. Capture does not add requirements or include a
separate copy of the original text in the issue.

The rover shows the exact title and description before asking for approval. Rejection or failed
preparation (including an unavailable model) creates nothing. On approval, the rover creates the
item with the tracker's default type and leaves it in the tracker state mapped from
`explore.target_state` by `tracker.states`, even if the initial state already allows planning.
If that mapping is explicitly `null` (comment only), capture stops before creating anything.
If setting the state fails after creation, use the reported item ID to fix its state instead of
repeating capture.

Without a description, `/dev-rover capture` starts one agent turn in the current session: the agent
summarises the wish that emerged in the conversation and submits a title and a description, both in
`tracker.language` and with the same draft notice, through the `dev_rover_capture` tool. The same
approval gate shows the exact text. A bare capture records one item and binds no phase, so a plan
already in progress keeps its playbook.

A tracker preset can declare **capture fields** under `tracker.options.capture.fields`: the fields
that decide where the item belongs, such as its parent, sprint, or assignee. When fields are
declared, both bare `/dev-rover capture` (through `dev_rover_capture`) and typed
`/dev-rover capture <description>` open one native OpenCode session form before the approval gate,
rendered in TUI and Desktop on OpenCode 2.6.4. The form title is `dev-rover capture`; each
declaration maps, in declaration order, to one string field with its `key`, `prompt` as `title`,
`required`, `default`, `pattern`, and `values` as `options` (`{ value, label: value }`). The human
answers in the form and the answers return keyed by field key; empty optional answers are omitted
and the engine applies a declared `default`. The engine keeps validating `required`, `values` and
`pattern`, and re-asks an invalid field in a new one-field form with the reason in its prompt.

Cancelling or dismissing the form returns not approved: no approval gate opens and nothing is
written. Aborting the tool call cancels the form best-effort and writes nothing. A form creation or
transport error fails before the approval gate and write, and reports the reason. The approval
summary lists title, description, and every answered field, and refusing it creates nothing. The
answers reach the tracker's `create` under their own keys; the preset decides where each answer
lands. A `default` is not only for capture: every creation that names no value for the key -
`explore` and the containers it writes included - receives it, and a value given explicitly always
wins. When no form is available to a direct engine caller, optional fields without a default are
left out and named as `capture fields not asked (…)`, and a required one stops the capture.

The adapter is `src/plugin/capture-questions.ts`: it subscribes to `form.replied` and
`form.cancelled` before creating the form, waits for the matching event, and reconciles with
`session.form.get` so a missed event cannot hang.

A field declaration has only these properties:

| Property | Purpose |
|---|---|
| `key` | A lowercase identifier (`^[a-z][a-z0-9_]*$`), unique in the list: the name the answer reaches `create` under. `title`, `description`, `type`, and `options` are reserved. |
| `prompt` | The question shown in the form; required and non-empty. |
| `required` | A boolean; when `true`, an empty answer is asked again. Optional fields may be left empty. |
| `default` | A string applied when the field's answer is left empty. It must be one of `values` and match `pattern`. |
| `values` | A non-empty list of strings: the only accepted answers. Without it the field is free text. |
| `pattern` | A regular expression the answer must match, such as an issue-key format. |

The project configuration can replace a preset's list: arrays replace rather than merge, so set
`tracker.options.capture.fields` to the exact list you want. `/dev-rover doctor` prints the declared
keys (`capture fields (jira): parent, assignee, sprint, board`, or `capture fields: none`) and, for an
operation adapter, warns when no `create` argument cites a declared key.

A tracker whose preset declares no fields asks no questions: capture goes straight from the approved draft to creation.
When `create` reports that part of the fields did not happen although the item exists (for
example, Jira created the issue but could not assign the sprint), `capture` prints each warning
under the created ID and does not retry, since a retry would duplicate the item.

Next, use `/dev-rover plan <ID>` in a fresh session to refine the item and replace the draft
description, or `/dev-rover explore <ID>` if the work needs shaping or splitting.

| Argument | Effect |
|---|---|
| `<description>` | Optional source text for the draft. With it, the session model prepares the localized draft; without it, the agent summarises the current conversation. Quotes and text beginning with `--` are passed as part of the request. |

### `explore`

Use `explore` to decide how to break down the work before writing a detailed spec. Start from a
new idea or give it the [ID of a large work item](#work-item-ids), such as an epic you want to
split into smaller items. The resulting work items are drafts. Titles and descriptions for new
containers and work items use `tracker.language`. `explore` takes no flags.

| Argument | Effect |
|---|---|
| `new [<idea>]` | Starts from an idea. Leave the idea out if you want the rover to ask for it. |
| `<ID>` | Starts from a large, existing work item, such as an epic. |

### `plan`

`explore` asks **how should we split this work?** `plan` asks **what exactly should this one
work item deliver, and how will we verify it?** In a fresh `plan` session, you and the rover
define the spec using a [work item template](#work-item-templates), including scope and acceptance
criteria. Once you approve it, the rover saves the spec in the work item’s **description**: the
issue description in Jira or GitHub, or the description in the work item’s Markdown file with
`local-md`. `run` reads that spec from the work item, not from the chat. Plain `plan` takes no
flags; `--auto` opts that one invocation into automatic planning.

| Argument | Effect |
|---|---|
| `<ID>` | The [ID](#work-item-ids) of one implementable work item, or with `--auto` a container whose direct sub-issues are planned one after another. Plain `plan` on a container is refused. You can plan an existing issue without running `explore` first. |
| `--auto` | Opts into automatic planning: two read-only child sessions (a questioner and an answerer) hold the dialogue grounded in loaded directions, repository code and the parent container's written indications. Only a sensitive category (`contract`, `data`, `security`, `shared-environment`, `irreversible`) or an answer that still fails verification after one retry becomes one concrete question for you. Your answer resumes the same two sessions and is recorded in Context; a question you leave open goes in Open questions. At most 25 exchanges run before you are asked to continue or stop. The draft still goes through the unchanged `dev_rover_plan` approval gate and write path. Missing or unknown `directions_group` files fail before any child session opens. Every exchange is logged in the plugin store keyed to the work item and plan session, never in the tracker or repository. When the dialogue ends - after the gate returns its outcome (written or declined) or when it stops early (error, interruption or human stop) - the plan session automatically shows one read-only transcript of the recorded questions, answers with all their citations and human interventions in order, without a model turn and without touching the work item, tracker, repository, plan record or recording. A plan paused on a blocking question shows no transcript yet, and a retried validation rejection is not an end. A transcript that cannot be read or rendered adds one short failure line and leaves the plan outcome unchanged. On a container, `--auto` plans its eligible direct sub-issues one after another in the same plan session, as described below. |

On a container, `/dev-rover plan <ID> --auto` propagates the automatic plan to the container's
direct sub-issues only, never recursively. Each direct child is skipped with a reason, and gets no
helper sessions, dialogue, draft or gate, when it is finished, is itself a container, already
carries a `[dev-rover] Planned` marker, has an active run, or is outside `plan.entry_states`
(checked in that order). Eligible children are planned one at a time in the dependency order of
their `blocks` links, with cycles and remaining items in tracker order. Before the first dialogue
the engine posts a read-only synthetic opening notice listing the ordered eligible sub-issues and
every skipped child with its reason; when none is eligible it posts only that list and stops
without binding the plan session, opening helper sessions, saving records or starting a model
turn. Otherwise each sub-issue runs the unchanged automatic plan in the same plan session with a
fresh questioner/answerer pair opened when its turn begins, its own record and exchange log keyed
to that sub-issue and the plan session, and its own unchanged `dev_rover_plan` approval gate and
write path acting only on that sub-issue; the container is never changed. After a write the main
model continues with the next eligible sub-issue through `dev_rover_auto_plan` without a new human
command. A declined gate, a human stop at the exchange cap, or a dialogue, validation, activation
or interruption error on a sub-issue stops the batch: the sub-issue is recorded stopped or failed
with its reason, no later sub-issue starts, and the remaining eligible children are listed as
`not started after a stop` and can still be planned individually later; a draft rejected by
validation still retries within its sub-issue. When the batch ends the engine posts one read-only
synthetic final report grouping planned, stopped (with reasons), not started and skipped children,
alongside the existing per-sub-issue automatic-plan summary lines; neither notice adds a model
turn or enters model requests. Missing or unknown directions and an active run on the container
are refused before container handling, and a preflight read failure opens no helper sessions and
writes nothing. Plain `/dev-rover plan <container>` stays refused, and a container-type work item
with no children keeps the ordinary single-item path.

### `directions`

Use `/dev-rover directions` for persistent guidance shared at three levels: the **project**
(`.dev-rover/directions.md`), a **group** of repositories
(`.dev-rover/directions/groups/<group>.md`) and one **repository**
(`<repo>/.dev-rover/directions.md`). The command runs in the current session without tracker
writes. It first explains what directions are, lists every existing directions file grouped by level
as a Markdown bullet list with each target, path and stored content (or says none exist), and offers
four choices: create new directions, ask questions about existing directions, rewrite an existing
file or delete an existing file.

The conversation asks one question at a time. Creating gathers evidence from the chosen scope's
repository code, `README`, `CONTRIBUTING`, ADRs, `AGENTS.md` and `.dev-rover/config.jsonc`, then
proposes a Markdown bullet-list draft; rewriting starts from the existing file and revises it through
the same review. The human can request changes until explicitly approving. Asking questions is
read-only and answers only from the stored directions. Files contain one direction per bullet;
empty or whitespace-only files are rejected. Deleting requires explicit confirmation.

The conversation never writes files itself. The `dev_rover_directions` tool is the only writer: it
derives and validates the exact allowed path for the chosen scope, refuses to delete a group file
while any discovered repository still declares that group (listing the repositories that must be
updated first), and opens the `dev-rover.directions` approval gate showing the target path and
exact new content or deletion target. Nothing is written or deleted when the gate is declined, the
conversation is cancelled or a question is only asked. The command never edits `repo.jsonc` or
assigns repositories to groups; creating a new group file only makes that group name available for
later repository declarations.

A repository may declare one optional `directions_group` safe lowercase name
(`^[a-z0-9][a-z0-9_-]*$`) in its `.dev-rover/repo.jsonc` or in the project's
`.dev-rover/repos/<repo>.jsonc`; project, user and local configuration refuse the key. Membership is
never inferred from names, folders or contents, and a repository without the field has no group
level. Directions precedence is project → group → repository: a narrower level may specialize but
never weaken a broader one, and a contradiction stops to ask the human. Directions are consumed by
automatic planning (`/dev-rover plan <ID> --auto`); plain `/dev-rover plan` is unchanged.

### `run`

Use `run` to implement, check, and review a planned work item or to run eligible work items from
a container. Pass the work item or container ID, followed by any overrides for this run. When the
ID is a container, the flags apply to each work item it starts or resumes.

`run` accepts only a work item whose plan was submitted: its tracker carries the
`[dev-rover] Planned` comment that `plan` writes (with `tracker.dev-rover-signature`, the configured
name appears in place of `dev-rover` and recognition still works). An interview that ended before
submitting leaves no comment, and the run answers in chat that the work item has not been planned.

Before the native launch approval, chat shows the work item or container title and the effective
run parameters as `--flag=value`, with their sources, including defaults. When the run starts, and
again when a resume reads its checkpoint, the session inbox receives the same list as one compact
message: each active parameter with where it comes from (a flag, a configuration file, the default,
or the launch the run goes on with).

The command acknowledges the request and returns while the run continues. Watch progress on the tool
card and in the session title, answer approval requests, and see the outcome in that chat. Use
OpenCode's native child-session navigation to open each development, review, coordination, routing,
or release-skill turn, including turns for work items in a container. OpenCode can make an extra call
to the chat's model when a child finishes.
That automatic turn has no tools: only the engine advances the run, and required approvals still
come from you.

For a new change, the rover starts a task branch from the latest `origin/main` (or the configured
target branch) and checks it out in a separate [Git worktree](../README.md#workflow). It prepares
the merge against the latest target branch in that worktree without switching or updating `main`
in your own checkout, then pushes the result to the target branch on `origin` (`origin/main`
when the target is `main`).

Before the launch approval, `run` asks for the checks of each repository of the work item that
states none: no build file dev-rover recognizes, and no `checks` in its settings. Type the command,
or choose **No checks**. Then choose where to keep the answer: **In the repository** commits
`.dev-rover/repo.jsonc` on the task branch, so it is reviewed and merged with the work; **In the
project** writes `.dev-rover/repos/<repo>.jsonc` in the project for a repository your team doesn't
own (dev-rover doesn't commit it); **This run only** asks again next time. The answer applies to the
whole run, resume included. Nothing is asked with `--local-checks=off`. Runs of a container's work
items don't ask yet: set those checks beforehand.

The invoking chat stays in its original directory. Development and review turns for the same
repository share the run's worktree. The router stays in the project directory; a release skill
checks in the repository and previews and publishes in the worktree. If dev-rover cannot verify
a child's parent or working directory, it stops the run without sending that child a work prompt.

By default, the task branch is `dev-rover/{id}-{slug}`. For example, `APP-42` titled “Fix login
redirect” becomes `dev-rover/APP-42-fix-login-redirect`. Change **Task branch name** under
**Setup → Repository**, or set `vcs.branch` in `.dev-rover/config.jsonc`, for example
`"vcs": { "branch": "feature/{id}-{slug}" }`. `{id}` is the work item ID and `{slug}` is its
normalized title, truncated to 40 characters. Keep `{id}` so tasks with similar titles use
different branches. The merge target is the branch `origin`'s HEAD names (a repository can pin
another with `vcs.main_branch` in its `.dev-rover/repo.jsonc`), so repositories on `main` and repositories still on `master` both work
without per-repository configuration.

Use `--flag=value` or `--flag value` for flags that take a value. Pass comma-separated lists as
one argument. The defaults below apply when no configuration file sets a different value.
The project’s `limits` still apply. `resume` accepts the same flags, except `--yes` and
`--release.<name>`: only the parameters it names change, the others stay as the run was launched with.

| Flag | Values | Effect |
|---|---|---|
| `--drive-mode` | `manual`, `eco` (default), `cruise`, `expedition` | Sets the highest drive mode the router may use. `manual` uses the session’s model instead of the router. |
| `--human-review-point` | `before-merge` (default), `before-push`, `never` | Asks for approval before merging into `main`, after preparing the merge but before pushing to `origin/main`, or not at all. On a multi-stage route, `--legs` also controls when approval is requested. |
| `--legs` | `halt` (default), `nonstop` | On multi-stage routes, `halt` asks at every stage (before merge if the review point is `never`). `nonstop` asks only at the first stage, and that approval covers the route; with `never`, it does not ask. |
| `--review-gate` | `must-fix` (default), `all`, `none` | Makes only must-fix findings, all findings, or no reviewer findings trigger rework. Does not turn off independent checks or human approval. |
| `--reviewers` | Comma-separated `code`, `security`, `test` (default: all three), or `none` | Selects which reviewer roles run. |
| `--max-dev-turns` | Integer `1`–`10` (default: `3`) | Caps charged development turns, including the initial turn: review-driven rework and red branch CI charge it. An alignment with main is a development turn too but does not charge this budget. |
| `--max-check-fixes` | Integer `0`–`10` (default: `3`) | Caps check-fixer attempts on failing local checks before the run stops. |
| `--local-checks` | `on` (default), `off` | `off` skips the local checks before the push and after a merge commit; CI, if enabled, is then the only verification. Projects can forbid it with `limits`. |
| `--check-timeout` | Positive duration, such as `30m` or `2h` | Sets the ceiling of every local check of this run, overriding each check's own `timeout` and `run.check_timeout`. A check killed at its ceiling is a red check that names the timeout; the value is frozen in the checkpoint and a resume keeps it unless the resume passes the flag again. Projects can cap it with `limits`. |
| `--max-fix-turns` | Integer `0`–`10` (default: `3`) | Caps fix-forward attempts after CI fails on the target branch. |
| `--on-red-main` | `fix-forward` (default), `stop`, `revert` | Attempts a fix or stops on failed target-branch CI. `revert` is accepted but currently stops without reverting. |
| `--parallel-work-items` | Integer `1`–`10` (default: `1`) | Limits how many eligible work items from a container run at once. Dependencies still apply. |
| `--parallel-legs` | Integer `1`–`10` (default: `1`) | Limits how many independent stages of a multi-repo route run at once. |
| `--parallel-repos` | Integer `1`–`10` (default: `1`) | Limits how many repositories in a stage have separate development sessions running at once. |
| `--release.<name>` | A value string, e.g. `--release.kind=snapshot` | Passes a parameter to the configured release logic for stages marked `[release]`. Names start with a lowercase letter or digit and may also contain dashes and underscores. The adapter defines their meaning. `run` only: a resume keeps the parameters of the launch. |
| `--yes` | No value | Skips the launch confirmation only, not later approvals. `run` only. |

### `resume`

Use `resume` to pick up a stopped run from its last checkpoint without starting over. The run
settings and the drive mode saved when the run started stay in force; the flags you pass override
only the parameters they name, and from then on the run keeps the new values. `resume` takes no
`--yes` and cannot change `--release.<name>` parameters. `resume` posts its stage lines to the
session like `run`: they wait in the inbox while the tool call is open and appear in the transcript
when it closes. Progress and approvals stay on the tool card, the run log keeps the durable copy, and
the session title carries the current stage. New workers are children of the chat that issued
`resume`; earlier workers remain under the chat that started them.

When `<ID>` is a container, these flags apply to every work item the resume continues, exactly as if
each had been resumed on its own. A work item stopped because its development budget was spent goes
on with the `--max-dev-turns` this resume names, so one container resume continues the children that
stopped.

A run stopped because its development budget was spent refuses to resume until
`run.max_dev_turns` is above the spent value: pass `--max-dev-turns=<spent + 1>` (or a higher value),
and the refusal names that command when the project's `limits["run.max_dev_turns"]` allows it. The
refusal happens before any worker turn.

The target branch of each repository is saved with the rest of the workflow, but a repository whose
worktree was never created is resolved again from its remote when the run resumes: a run that
stopped during setup can continue after the default branch is found, including on the historical
`master`.

| Argument | Effect |
|---|---|
| `<ID>` | The work item or container whose run should continue. |

### `setup`

Run `/dev-rover setup`. The wizard asks its questions in chat, one at a time: pick a numbered
option or type a value with `/dev-rover setup answer`. The setup flow stays a chat wizard on
OpenCode 2.6.4: each question is a normal command reply and always appears. You don't need to run
`init` first: if `.dev-rover/config.jsonc` is missing, setup prepares the same starter configuration.
It never writes repository settings into it: each run reads the checks and the target branch from
the repository.

| Command | What it does |
|---|---|
| `/dev-rover setup` | Start the wizard in chat. |
| `/dev-rover setup chat` | Repeat the current question in the same session, for example after scrolling it away. |
| `/dev-rover setup answer <value>` | Answer the current question. Use `#1`, `#2`, and so on to select a listed option, or type a value for a free-text field. |
| `/dev-rover setup cancel` | Discard the open draft in the current session. |

When the configuration still has keys an earlier version wrote (for example `policy`, now `run`), setup first offers to migrate each file in place, keeping comments; the loader refuses those keys until then.

Don't enter credentials in either mode; configure authentication in OpenCode. In chat mode, the
session model renders the prompts but doesn't decide what gets saved.

Choose **Full setup: all options (Recommended)**, the first option (`#1` in chat), to go
through every section. You can also choose a single section, go directly to the preview, or
(for an existing project) start from `doctor` warnings.
The questions follow your choices: `local-md` asks for a Markdown directory and ID prefix, while
Jira asks for the site, project key and workflow states. Each question explains what the setting
changes, **Keep current** shows the effective value, and free-text fields include an example.
Setup can read an existing work item through a supported tracker to verify its status and
acceptance criteria, without updating it.
The other guided sections cover task branches and merging, CI, release, run rules, drive modes and templates.

Local checks run in the task's checkout to verify changes before merging. Each run derives them
from the repository root without running anything: declared npm scripts (`build`, `typecheck`,
`lint`, `test`), Gradle's `check` task (using the wrapper when available), Maven's `verify`, or an
explicit Makefile `test` target. `doctor` and `/dev-rover config` show them with their source
(`detected: package.json`). Checks merge by id across detected checks, the project's hub override
`.dev-rover/repos/<repo>.jsonc` and the repository's own `.dev-rover/repo.jsonc`. By default a
repository's explicit `checks` array replaces both derived and hub checks: its list is the complete
contract (so a single orchestrator check does not also run every derived check), and `checks: []`
disables all checks. Setting `"checks_mode": "merge"` in `.dev-rover/repo.jsonc` opts into per-id
merging: a matching id replaces that entry in place and a new id appends while unmentioned derived
and hub checks remain. An absent repository `checks` key inherits lower layers in either mode, and
an explicit `[]` disables all lower and detected checks. Hub override checks always merge by id
over derived checks and cannot select replace mode.
`checks_mode` is accepted only in the repository file and is rejected in user, project, local and
hub override files. Each effective check keeps its own source, and the aggregate `sources.checks`
remains the highest layer that supplied checks. Set checks in the repository's
`.dev-rover/repo.jsonc`, or in `.dev-rover/repos/<repo>.jsonc` of the project for a repository your
team doesn't own.

A check that already passed is not run again on the same files, whoever asks for it in the run: the
gate before the push, the check after a merge, or a worker that follows a repository instruction such
as "run all the tests before finishing" (it gets the green result back instead). Any change to the
files, a red result, or a check that changed files while running makes it run again.

Each check runs under a ceiling. Precedence: `--check-timeout` for the run, then the check's own
`timeout` in its repository file, then `run.check_timeout` (default `30m`). A check killed at its
ceiling is still a blocking red check — it consumes check-fixer attempts and can stop the run — but
the live line, the stop reason, the closing card and the tracker comment say it timed out after that
ceiling, with the check id, instead of reporting an ordinary failure. The checks lines and the green
ledger also carry how long each check took; a reused green shows the duration stored with it.
Set a ceiling per check in `.dev-rover/repo.jsonc` or `.dev-rover/repos/<repo>.jsonc`:

```jsonc
"checks": [
  { "id": "test", "run": "npm test" },
  { "id": "e2e", "run": "npm run e2e", "timeout": "45m" }
]
```

Both keys accept only a positive duration (`90s`, `30m`, `2h`). `0s`, `none` and `unlimited` are
refused: there is no "no ceiling". A team can cap every source of a check ceiling from the project's
`limits`, and a value above the cap is refused, never clamped:

```jsonc
{ "limits": { "run.check_timeout": { "max": "2h" } } }
```

`doctor` prints each check as `id (ceiling, source)`, and `/dev-rover config checks` adds a derived
`checks.<id>.timeout` row with the effective value and source.

dev-rover never bypasses a repository's pre-push hook. When the hook refuses a push, its output is
handled like a failing check: the check-fixer repairs it, then checks, review and your approval
come again before the next push. `doctor` and the launch confirmation tell you when the hook repeats
one of the checks (it then runs twice before every push) and which hook commands no check covers.

Setup previews the updated files and writes only after **Save and run doctor**. The save never
refuses a value: a setting that cannot be used — for example a template that does not exist — is
written exactly as typed and listed afterwards under **Saved, with problems**, with the file that
sets it, the setting key and the reason, above the doctor report. The Templates section offers the
built-in names and the Markdown files under `.dev-rover/` as choices, and warns about typed text that
resolves to nothing. Dismissing a form or discarding the draft leaves files unchanged. Setup
preserves unrelated JSONC settings and doesn't edit `config.local.jsonc`, `repo.jsonc`, or
`opencode.jsonc`. If a local or repository override controls a setting, setup tells you where to
edit it. Advanced adapter mappings, per-repository configuration and MCP authentication are still
configured separately.

### `doctor`

Use `doctor` after setup or a configuration change to check settings, integrations, and
prerequisites before starting a run. After the detailed report, **What do I do now?** lists one
numbered row per problem, with the severity icon (⚠️ warning, 🟥 error) and the action to take.
`setup` includes the same report and rows after saving. The local UI Doctor screen and its header
health badge call this same shared doctor implementation over a fresh discovery snapshot, showing
the same findings with actionable navigation and separate discovery panels - see
[Local UI](#local-ui). It also warns when the project's and the global `opencode.json(c)` declare no
`dev-rover.*` permission: the gates would then proceed without asking - see
[Permissions](#permissions).

| Arguments | Flags |
|---|---|
| None | None |

### `init`

Use `init` to generate `.dev-rover/config.jsonc` without answering questions. It never overwrites
an existing configuration file. For guided changes, use [`setup`](#setup). In a multi-repo project, use
`--repo` to generate `.dev-rover/repo.jsonc` for a particular repository instead: it pins the
derived checks as a starting point to edit. `init` never writes checks or the main branch into the
project file.
If the session model returns no text, dev-rover posts the result as a session notice instead.

| Flag | Value | Effect |
|---|---|---|
| `--repo` | Repository path | Configures that repository instead of the project. Use `--repo <path>` or `--repo=<path>`. |

### `pr`

Use `/dev-rover pr <number>` or `/dev-rover pr <url>` — `https://github.com/<owner>/<repo>/pull/<number>` or
`https://bitbucket.org/<workspace>/<repo>/pull-requests/<number>` — to read one pull request of the
project's own origin or of a checkout discovery found under `repos.discovery.roots`, whoever opened
it and wherever the head branch lives.

The url decides which repository, before anything is read, and the whole flow then runs in that
checkout: its forge and its effective configuration (the project's merged with its own
`.dev-rover/repo.jsonc`), its head fetched into `<vcs.worktrees>/pr-<number>/<repo>` under its
catalog name. In a multi-repository project — a folder of clones that is not itself a clone — this is
how a pull request of any of them is read. In order:

1. the url's `owner/repo` is the project's own origin → the project's repository, as always;
2. otherwise the one discovered checkout whose **origin** names that `owner/repo` (compared
   case-insensitively on owner and slug) → that checkout's catalog name. Matching on the origin, not
   on the folder name, is deliberate: a clone named like the repository but connected to another
   remote does not pass, and a clone in a differently named folder does;
3. otherwise the read is refused with one line naming the repository and the discovery roots,
   writing nothing;
4. two or more checkouts whose origin names the same repository are refused as ambiguous, listing
   their paths and writing nothing. The same happens when two checkouts answer to the same catalog
   name: the read is refused listing both rather than guessing one.

A bare number keeps meaning the project's own repository: `/dev-rover pr 7`. In a project with no
origin — a multi-repository hub — a bare number is refused with one line naming the url, because the
url is the only thing that carries a repository; dev-rover never searches the clones for a number.

The read itself is deterministic — no model turn — and writes nothing to the pull request or to the
tracker. It first prints a report and then explains the pull request in the chat. The report names the
number and url, the title, the author, `base ← head` (naming the head repository when the pull request
comes from a fork, and saying so when that repository was deleted), the commits, the files changed
with their additions and deletions, and the state: open, draft, closed or merged. A file whose patch
GitHub omits is marked as such rather than shown as an empty diff, and a list past GitHub's 3 000-file
cap says it is truncated.

After the report, the same session explains the pull request in the language you are writing, in
seven parts, always in this order: **Context**, **Problem**, **Solution**, **Approach**, **Mechanics**,
**Strengths** and **Limits**, each under its own heading with 2 to 6 lines. The explanation names the
files it read from their diff, the files it knows only from their counts, and any file whose patch
GitHub did not send — so a file it did not read is never presented as read. It names no dev-rover stage
and no `/dev-rover` command. Because the brief carries text the pull request's author controls, that
turn can use only `dev_rover_pr` and the read-only tools: no shell, no edit, no web, no run. The
restriction lasts exactly that turn: the brief leaves the session when it ends, so your next message is
answered with no pull-request text in the model's context and with every tool back.

The explanation reads at most 4 000 lines of patch — `forge.options.explain_max_patch_lines` changes
the ceiling — taken file by file in GitHub's order; the files the budget leaves out are known only
from their counts. The description, the commits with their first line and author, the files with
status and counts, the patches that fit and the head repository of a fork all come from the read.

An open or draft pull request ends with five actions whose labels are fixed English, the same in every
language: **Comment**, **Go on with the reviewers**, **Accept**, **Reject**, **Redo the explanation**.
The brief carries each as its `{ key, label }` pair, and the playbook offers the labels verbatim.
Choosing one records `nextAction` and `chosenAt` in the pull request's record through the
`dev_rover_pr` tool, which also records the head the explanation covered in `lastExplainedHead`. A
later choice replaces the earlier one. **Comment**, **Accept** and **Reject** are intents, not
executions: they record the choice, start nothing now and write nothing to the forge. **Go on with the
reviewers** records the choice and runs the selected reviewers and the coordinator on that head in the
same turn, read-only toward the forge (see [Reviewing the head](#reviewing-the-head)). **Redo the
explanation** starts a full seven-part explanation of the live head again, read-only, even when that
head was already explained; on an unchanged head it omits the `changedSince` line and leaves
`lastExplainedHead` at the live head. The tool's answer after a choice is the turn's single source of
truth, naming both the key and the chosen label: it returns the fixed review report plus the publish
follow-up (the numbered publishable MUST-FIX texts, or the line saying the findings are already
covered) for the model to show verbatim, `comment` says that posting is not wired to an invocation yet,
and `accept`/`reject` say that `/dev-rover pr <number> decide` asks the verdict. Every answer ends by
saying that nothing has been written to the forge. A closed or merged pull request is still explained
but offers no action and says that nothing is left to decide.

A head the last explanation already covered is not explained again: the report says nothing changed
and the turn offers the four actions without repeating the seven parts. After a push, the full
explanation comes again, opened by one line naming the commits added since the last explanation and
the files the pull request changes now — the whole current change set, because the read cannot tell
which files the new commits touched — and the record's `lastExplainedHead` becomes the new head.

Each pull request has a record in the plugin storage, keyed by repository and number, so the next read
compares against it:

| The read finds | The report says |
|---|---|
| The same head and the same comment ids | Nothing changed since the previous read. Only the read time is updated. |
| A moved head | How many commits are new, and that the files changed. |
| New comments | How many are new. |

The report also names the stage of the work and the next step. The stage is derived from the record,
never stored:

| Stage | Evidence | Next step |
|---|---|---|
| `identified` | The record exists: the pull request has been read. | `explained` |
| `explained` | `lastExplainedHead` is the live head. | `reviewed` |
| `reviewed` | `lastReviewedHead` is the live head. | `findings agreed` |
| `findings agreed` | `agreed.headSha` is the live head. | `published` |
| `published` | `postedReviewId` and `postedHead` are present, and `postedHead` is the live head. | `decided` |
| `decided` | `verdict.headSha` is the live head. | nothing left |

A stage that speaks about one content — `explained`, `reviewed`, `findings agreed`, `published`,
`decided` — falls back to the highest evidence that still holds when the head moves: after a
force-push a publication of the earlier head is expired, not a claim about the new one. A pull request
whose explanation has not recorded the human's choice reads `identified`, which is the correct stage
and not a placeholder. The next step is a label, not a command.

Every completed `/dev-rover pr` step — explain, review, publish, reply, address or decide — ends with
a restricted model turn that offers the actions valid for the pull request's current state. Its brief
carries only the engine-built action table and state (`step`, number, head, state and the `{ key,
label }` actions), never forge-authored text, and the turn allows only `dev_rover_pr` and the read-only
tools (`read`, `glob`, `grep`, `list`). A failed or blocked step starts no action turn and keeps its own
line; a closed or merged pull request offers no action at all (the explanation keeps its `noAction`
line).

The fixed English labels and keys, in the order each step offers them:

| Step | Offered actions (`key` — fixed label) |
|---|---|
| explain | `comment` — Comment · `review` — Go on with the reviewers · `accept` — Accept · `reject` — Reject · `redo-explain` — Redo the explanation |
| review | `publish` — Publish the findings (only when publishable MUST-FIX exist) · `decide` — Decide · `reply` — Reply · `address` — Address · `redo-review` — Redo the review |
| publish | `decide` — Decide · `reply` — Reply · `address` — Address · `redo-publish` — Redo the publish |
| reply | `publish` — Publish the findings (only with publishable MUST-FIX) · `decide` — Decide · `address` — Address · `redo-reply` — Redo the reply |
| address | `publish` — Publish the findings (only with publishable MUST-FIX) · `decide` — Decide · `reply` — Reply · `redo-address` — Redo the address |
| decide | `redo-decide` — Redo the decision |

**Publish the findings** is offered only when the review of the live head kept publishable MUST-FIX
findings. **Decide**, **Reply** and **Address** are omitted on a closed or merged pull request, which
offers no action at all. The labels are the same in every language and are never translated.

Choosing an action starts that step in the same turn through `dev_rover_pr`, with no new CLI syntax or
flags: `publish`, `reply` and `address` render their numbered publish offer, reply drafts or address
split with no forge write and no charged development turn; `decide` opens the native verdict questions;
`redo-*` actions run the step again. Every forge write stays behind the existing selection,
confirmation and `dev-rover.*` permission gates.

Redo semantics:

- **Redo the explanation** explains the live head in the full seven parts even when `lastExplainedHead`
  equals it (no `unchanged` short-circuit); on an unchanged head it omits `changedSince`, writes
  nothing, and leaves `lastExplainedHead` at the live head.
- **Redo the review** runs the configured reviewers and coordinator on the live head even when
  `lastReviewedHead` equals it (bypassing the skip path), read-only toward the forge; on success it
  overwrites `lastReviewedHead` and `review` in one record write, and a blocked or failed redo writes
  nothing and leaves the previous review intact.
- **Redo the publish**, **Redo the reply** and **Redo the address** re-run the read and re-render the
  numbered publish offer, reply drafts or address split; they never post and never charge a development
  turn. When the findings are already published, the publish offer says the findings are already
  published and posts nothing.
- **Redo the decision** opens the native verdict questions on the live head even when a verdict is
  already recorded, equivalent to `/dev-rover pr <number> decide`.

Executing and redo actions add no stored action value: `nextAction` still holds only the four
explanation keys (`comment`, `review`, `accept`, `reject`), while the record's other fields change only
through the redone step's normal writes.

`dev_rover_pr` is the recorder of the explanation and the runner of the chosen step action: it takes
`{ number, head?, action? }`, where `head` is the head the explanation covered and `action` is any step
action given as its key or its exact fixed English label, trimmed and case-insensitive (`comment`,
`review`, `accept`, `reject`, `redo-explain`, `publish`, `decide`, `reply`, `address`, `redo-review`,
`redo-publish`, `redo-reply`, `redo-address`, `redo-decide` and the labels in the table above). The
`head` may be the full sha or any
case-insensitive hexadecimal prefix of the live head of at least
seven characters — the seven-character form the reports print and a human or a model copies. The
record always stores the full sha in `lastExplainedHead`, never the abbreviation. A value shorter than
seven characters is refused with one line naming the live head; a value that is not a prefix is refused
with one line naming both the value given and the live head, and neither refusal changes the record
byte for byte.
The turn writes both; a choice made after the turn, when the brief has left the session, carries the
action alone and the tool takes the head from the last explanation recorded. The tool receives only
the number, never the url: it finds the record in the project's own repository and in every
discovered checkout, and takes the only match — in a multi-repository project this is how it reaches
a pull request read from a checkout. It refuses, with one actionable line and no write, when no
repository holds a record for that number, when two do (naming both, because a bare number cannot
say which one), when no head was ever explained, when that head is no longer the live head (the pull
request moved), or when `action` is outside the step action table; a stored record is left exactly as
it was and the refusal is one line naming the allowed values. A call carrying verdict `text` or
`delivery` is a verdict rather than a step action, including `comment`, which stays the one label shared
with a verdict action name; a call without them is the explanation or step action. The stage raises to
`explained` once `lastExplainedHead` is the live head; each later slice raises it with its own evidence.

#### Reviewing the head

Choosing **Go on with the reviewers** through `dev_rover_pr` saves the choice (`lastExplainedHead`,
`nextAction: "review"`, `chosenAt`) and runs the review synchronously in the same tool call, returning
the review report and its publish follow-up to the model to show verbatim in chat. The `/dev-rover pr`
review path and the tool share one runner, so the selected reviewer roles, coordinator, throw-away
worktree, record write and cleanup cannot drift. Nothing is written to the forge by the choice or the
review: posting findings remains a separate confirmed step.

A valid choice whose review refuses or fails keeps the recorded choice (`lastExplainedHead` at the
live head, `nextAction: "review"`, `chosenAt` set) with no `lastReviewedHead` for that head, returns
the explicit reason instead of asking for the command again, and can be retried by a later
`/dev-rover pr <number>`: this covers no reviewers configured, a closed or merged pull request, a
blocked reviewer or coordinator, a fetch failure, a head mismatch and a malformed report. An invalid
choice - no record, an ambiguous repository, an unknown, short, moved or non-live head, or an action
outside the four - is refused with the record left unchanged.

After a successful review the record holds `lastReviewedHead` equal to the current head and `review`
written once, while `nextAction: "review"` stays recorded. A later `/dev-rover pr <number>` on that
head enters the review-skip path and reports that the head was already reviewed without running a
reviewer or creating a worktree; repeating the `review` choice on that head returns the same skipped
line. After a completed review — whether it ran or skipped as already reviewed — the restricted action
turn offers **Publish the findings** only when the live head's review kept publishable MUST-FIX,
**Decide**, **Reply**, **Address** and **Redo the review**; a GO review with no MUST-FIX omits
**Publish the findings**. **Redo the review** bypasses the skip path and reruns the reviewers and
coordinator on the live head even when `lastReviewedHead` equals it, read-only toward the forge; the
new `lastReviewedHead` and `review` are written once only when every selected reviewer and the
coordinator answered DONE, and a blocked or failed redo leaves the previous review intact.

The review also runs in the same `/dev-rover pr <number>` invocation, after the report, when the
record already says the live head was explained and the human chose to go on with the reviewers
(`nextAction` is `review`; a moved head is explained again first, and another choice starts nothing).

- The head is materialised, not read from the API. dev-rover fetches the base branch and then, in
  order: the pull ref `refs/pull/<number>/head`; the source branch `refs/heads/<headRef>` when the head
  is not a fork; and the `headSha` itself. A fork is never matched against a same-named branch of the
  base repository, because that branch is another commit. Each candidate lands in a ref of its own
  (`refs/dev-rover/pulls/<number>/<kind>`), is resolved and compared with the `headSha` the forge read
  **before** anything is checked out; the first exact match is checked out detached in a throw-away
  worktree at `<vcs.worktrees>/pr-<number>/<repo>`. The worktree's `baseSha` is the merge-base of the
  base branch and the head, so `git diff baseSha` is exactly the pull request's change and not whatever
  the base branch received meanwhile. GitHub and GitHub forks behave as before: the pull ref is tried
  first and wins when the origin serves it. The worktree is removed at the end of every invocation,
  success or failure, together with every ref the attempt wrote; a leftover from a crash is reused or
  pruned by the next one.
- A head no candidate serves stops the invocation with one line naming the refs and commit it tried,
  with no raw git stderr and no review record, and asks the human to check that the source branch still
  exists and that the origin is reachable. For pull request #7 whose source branch is `feature/x`:

  ```text
  Pull request #7 could not be read as a git change: origin served neither `refs/pull/7/head`, nor `refs/heads/feature/x`, nor the head commit `72a8a09`. Check that the source branch still exists and that origin is reachable, then run `/dev-rover pr 7` again.
  ```

  A candidate that resolved to another commit is reported as a moved head, naming the ref, the commit
  it served and the forge's head.
- The checked-out commit is compared again with the `headSha` the forge read before any turn: a push
  between the fetch and the checkout makes them differ, and the invocation says so and writes nothing
  rather than marking a commit reviewed that no reviewer saw; the record keeps the sha that was
  actually read.
- The reviewer sessions run in the project directory, never in the head's checkout: a session's
  location decides which OpenCode configuration, plugins, agents and `AGENTS.md` load, and whoever
  opened the pull request is not trusted. The brief points at the head's worktree and every git read
  of the change passes that path as the shell's `workdir`, so `git diff baseSha` reads the pull
  request and not the project's own checkout; the checkout's own configuration is content to review,
  not configuration to load.
- The roles come from `run.reviewers` of the effective configuration (`code`, `security`, `test`, or
  none). The reviewers run in parallel and do not see each other; the coordinator receives their
  reports, verifies each finding against the diff, drops contradictions, merges duplicates, adds what
  everyone missed and decides. The engine keeps a reviewer's MUST-FIX from being lowered or silently
  dropped (the coordinator's ledger is the only way to drop one, with a reason), demotes a note
  re-opened on a line the delta did not cover, and computes the verdict: `GO` only when no MUST-FIX
  survives. With no reviewer selected the invocation says so in one line and starts no turn.
- The requirement is the pull request: the reviewers' brief carries its title and description as the
  task, an empty acceptance criterion list, the pull identity (number, url, base ref, head repository),
  an empty `verified` block, and `previousReview` with the recorded findings. Each turn is named
  `<role> PR #<number>`.
- No local check runs on an inbound pull request. A finding that needs runtime proof names the check
  it needs; the report states that no local check ran on this content.
- The previous head is the delta: `reviewFrom` is the recorded `lastReviewedHead`. When it is no longer
  reachable (a force-push dropped it), the review runs from `baseSha` and the report says it is a full
  review, not a delta.
- The record is written once, only when every selected reviewer and the coordinator answered `DONE`:
  `lastReviewedHead`, plus `review` with the head, the per-role verdicts with their counts, the kept
  findings (severity, title, location, detail) and the time. A `BLOCKED` report shows its blocker and
  the step it names, and writes nothing, so the next invocation asks again.
- Asking again on a head already reviewed starts no reviewer turn, creates no worktree and writes no
  review record: the chat says the review was skipped, naming the head and when it was reviewed. A
  closed or merged pull request gets one line and nothing runs.
- The chat report is fixed English: the head, the reviewers' verdicts with their counts, the MUST-FIX
  list and the notes with severity, location and detail, the coordinator's summary, the no-local-check
  line, and the next step label (agreeing the findings) — never a command. The findings stay verbatim
  as the reviewers wrote them. Nothing is written to the forge or the tracker, and the repository is
  not changed.

#### Publishing the agreed findings

A review that kept MUST-FIX findings leaves a numbered offer in the chat. Each entry shows the exact
text that would be published - the fixed marker `<!-- dev-rover:review -->`, the header
`**<signature>** · automated review` (`pr.dev-rover-signature`, default `dev-rover`), then the finding's title and detail - and where it would go: an
inline comment on `path:line`, or the review body. Nothing has been written to the forge yet; a review
is read and published on a later invocation.

Approve with `/dev-rover pr <number|url> publish <answer>`:

| Answer | Effect |
|---|---|
| `1,3` | Publishes findings 1 and 3. A finding left out appears nowhere: neither inline nor in the body. |
| `1 3: <text>` | The same subset, with finding 3's body replaced by `<text>`, applied verbatim with no model turn. A rewrite selects its finding too, so `2: <text>` alone is a valid answer. |
| `summary only` | Puts every selected finding in the review body and posts no inline comment. |
| nothing | Renders the numbered offer again and posts nothing. |

Choosing **Publish the findings** or **Redo the publish** from an action turn re-reads the pull request
and re-renders the numbered offer with no forge write and no record write; when the findings are
already published it reports that line and posts nothing. A rendered offer or a successful post ends
the publish step with its action turn offering **Decide**, **Reply**, **Address** and **Redo the
publish**; a declined, failed or empty-selection stop starts no action turn.

The confirmation is the second render: the final texts only, each with the anchor it will use. It is
the `dev-rover.publish` permission — a team can deny it with a permission rule, and the human answers
the host's usual prompt. Only after it does dev-rover make one call: `POST
/repos/<owner>/<repo>/pulls/<n>/reviews` with `event: COMMENT`, `commit_id` the reviewed head, one
`comments[]` entry per anchored finding and the summary as `body`. `COMMENT` never approves or
requests changes: publishing findings is not a verdict.

An anchor is resolved against the read, never left to the forge. The `location` parses as
`path:line` or `path:<first>-<last>` (anchored on the last line; a range is never sent as a range),
the path must be one of the pull request's changed files, and the line must be on the right side of
one of that file's hunks: a context or added line. Anything else — outside every hunk, a deleted
line, a file the change does not contain, a file whose patch GitHub omitted, a location that does not
parse — goes to the review body, named there with its `path:line`, title and detail under a sentence
saying it could not be anchored. Nothing is dropped silently.

Every published text starts with the marker and the header. The marker is fixed English because
dev-rover recognises its own comments by it. The sentences dev-rover writes itself — the summary's
opening line, the unanchored sentence, the numbered offer, the confirmation and the result lines —
follow `pr.language`: `"en"` by default, `"it"` supported, an unknown language falling back to
English. The findings keep their own words, or the human's rewrite.

After a successful post the record holds `agreed` (each published finding with its exact text and
`inline <path>:<line>` or `summary`), `postedReviewId`, `postedCommentIds` read back from the
review's comments, and `postedHead`. The write happens once and only after the forge returned: a
failed post records nothing. The `published` stage holds only while `postedHead` is the live head.
A second invocation on that head says the findings are already published, names the review and posts
nothing. The publication is refused before any write — one actionable line each — when the pull
request is closed or merged, the record has no review of the live head, the live head is not the one
the review ran on (a new review is required), the review kept no MUST-FIX, or the answer selects
nothing. If GitHub still refuses the review on an inline comment (422), nothing is published, the
line names the anchors GitHub saw and offers `summary only` for the next invocation: no automatic
retry and no silent drop.

#### Answering the conversation

`/dev-rover pr <number|url> reply [<answer>]` reads what arrived on the pull request since the last
answer and proposes one reply per new comment. The read is deterministic; the session's own model
writes what each comment asks, what it answers and the draft, so no reviewer or development turn
runs and no run budget is charged.

The read returns the review threads with their resolution (GitHub reports it through the GraphQL API,
which also names each comment's file and line) and the general comments. A comment is reported when
another author wrote it and it is neither answered nor dismissed. dev-rover recognises its own by the
markers it writes (`<!-- dev-rover:review -->`, `<!-- dev-rover:reply -->`) and by the login the forge
call authenticated as, read once per invocation from `gh api user` — the pull request's own author is
reported like everybody else. Entries come oldest first, each with:

| Line | What it says |
|---|---|
| The heading | `@author`, `path:line` or `general`, and the form: review thread or general comment. |
| The quote | The comment's own words, verbatim. |
| `Asks:` | What the comment requires. |
| `Answers:` | The earlier point it replies to, or that it opens the point. When it replies to a comment of dev-rover's published review, the agreed finding that owns that comment is named too, so the answer reads without the review in front of you. |
| The draft | The exact text that would be posted, marker and on-behalf header included, and the form it takes. |

A resolved thread is not reported: the offer counts its otherwise-new entries instead. A reopened
thread brings back the entries that are neither answered nor dismissed, and a dismissed entry comes
back only when a new comment arrives in its thread.

Approve with `/dev-rover pr <number|url> reply <answer>`:

| Answer | Effect |
|---|---|
| `1,3` | Replies to entries 1 and 3. An entry left out appears nowhere. |
| `1: <text>` | Replaces entry 1's draft with `<text>`, applied verbatim with no model turn. A rewrite selects its entry too, so `2: <text>` alone is a valid answer. |
| `2 general: <text>` | Replaces the text and moves a thread entry to one general comment, which names the comment it answers. |
| `skip 1,3` | Dismisses entries 1 and 3 without answering them. |
| nothing | Renders the numbered offer again and posts nothing. |

A general entry cannot move into a review thread: naming it with `thread` is refused with one line,
because a general comment has no thread to join. The confirmation is the second render — the final
texts only, each with the comment it answers and the form it takes, plus the entries dismissed — and
it is the `dev-rover.reply` permission, which a team can deny on its own. Only after it does
dev-rover post, one call per selected entry in report order:

| Form | GitHub request |
|---|---|
| thread | `POST /repos/<owner>/<repo>/pulls/<n>/comments/<comment_id>/replies` |
| general | `POST /repos/<owner>/<repo>/issues/<n>/comments`, preceded by one line naming the comment it answers |

Every reply starts with the marker `<!-- dev-rover:reply -->` and the header
`**<signature>** · on behalf of @<login>` (`pr.dev-rover-signature`, default `dev-rover`), where the login is the account the forge call authenticated
as, never a configured value; a login that cannot be read stops the invocation before any write. The
prose around them follows `pr.language`. Reading the conversation works in any state of the pull
request; writing to a closed or merged one is refused with one line.

Choosing **Reply** or **Redo the reply** from an action turn re-reads the conversation and re-renders
the reply drafts with no post, no gate and no record write. Rendered drafts or a completed post end
the reply step with its action turn; a declined or failed stop starts none.

The record is written once, after the posts: `conversed.answered` maps each answered comment id to the
id of the reply the forge returned, and `conversed.dismissed` lists the skipped comment ids. A second
invocation over an unchanged conversation reports nothing new and posts nothing. One POST per entry
means a partial failure is possible and is never rolled back: the replies already posted stay, only
the successful ones are recorded, and the closing line says what was posted, what failed, and the
comment id to retry — no automatic retry, nothing silent.

The invocation is refused before any write — one actionable line each — when no forge is configured,
`gh` is missing or unauthenticated, the posting login is unreadable, the project has no record of the
pull request, the pull request is closed or merged, the answer names no entry, the confirmation is
declined, or the forge answers unexpectedly. Nothing else changes: no thread is resolved, no comment
is edited or deleted, no verdict or approval is touched, no code is changed, no development turn is
charged, and neither the tracker nor the run state is written.

#### Developing the new comments

`/dev-rover pr <number|url> address [<answer>]` turns the new human comments into the run's ordinary
development turn, for the pull requests dev-rover itself opened. Posting a reply is a different write
and stays with `reply`: this step never writes a comment, a review or a verdict on the pull request.

Ownership is proven, never guessed from names. The project resolves the work item named by the body
(`Work item: <id>`, written by `forge.open`), loads that work item's checkpoint from the tracker — not
the local cache — and applies three checks in order:

| Check | What it proves | Refused when |
|---|---|---|
| The head lives in this repository | The head branch is a branch of the pull request's own repository, not a fork or another repository. | A fork, or a head repository that was deleted. |
| A run of this project recorded exactly this pull request | Same repository, number, url and head branch in the checkpoint, and the run is waiting at `pullRequest`. | A pull request no run published, a run that is done or active elsewhere, or a run at another step. |
| The live head is the head that run wrote | The live head equals the recorded head, kept current by every development turn. | A third-party push or a force-push: a head dev-rover did not write is never developed. |

Choosing **Address** or **Redo the address** from an action turn re-reads the conversation and
re-renders the same split proposal with no development turn charged and no write; a rendered proposal
or a finished turn ends the address step with its action turn, while a refused or blocked stop starts
none.

With no answer the command proposes the split and writes nothing: each new comment is numbered with
its author, location and words, and proposed as **address in code**. A comment is new when another
human wrote it, its thread is not resolved, and no earlier development turn consumed it; dev-rover's
own comments (by its login or its markers), bots', resolved threads and consumed ids are not listed.

Correct the list with `answer only <numbers>` (or `answer <numbers>`, or `<n>: answer only` per line),
and put one back in code with `address <numbers>`. Everything the correction does not name keeps the
proposal's value. The confirmation is the `dev-rover.run` permission: it lists every comment with its
final split and what the one yes covers — the development turn, the declared checks and the branch
push. Nothing is written on the pull request.

One yes charges one development turn, exactly as a review-driven rework does (`devTurn` and `turnNo`
advance, `run.max_dev_turns` bounds it). A budget already spent is refused with the turns used, the
maximum and the `--max-dev-turns` flag that raises it. The turn receives one MUST-FIX finding per
comment marked address in code, with the stable source `comment:<id>`, and works only in the pull
request's repository even when its leg holds several. The declared checks run according to
`run.local_checks` (`off` leaves the branch CI as the only verification), a red check goes through the
check-fixer up to `run.max_check_fixes`, and a still-red check stops the run. The branch is then
published as for a pull request, the branch CI is awaited when it is configured, and the new head is
adopted in the checkpoint and in the per-pull-request record; the pull request is never re-opened.

The chat gains one line per comment addressed or deliberately not addressed (`comment 11: addressed —
added the header row`), and the same answers are kept in the record for the reply draft. The reviewers
then read the new head only: a head that did not move starts no reviewer turn. A blocking finding under
`run.review_gate` charges another turn in the same invocation, until a GO or the budget ends. On GO the
run is stopped at `pullRequest` again, waiting for the manual merge. The record keeps the owning work
item, the comments each turn consumed and the head it pushed, so a second invocation does not consume a
comment twice and ownership is recomputed from the checkpoint when the record disagrees or is lost.

#### Verdicts

A review that runs stops at its findings: they are read and agreed before a decision, so the
verdict is offered on a later invocation, when no reviewer runs.

Use `/dev-rover pr <number|url> decide` to ask for a verdict instead of the explanation. The offered
**Decide** and **Redo the decision** actions open the same native verdict questions in the same turn,
on the live head and even when a verdict is already recorded. An open pull
request also offers the decisions its forge declares, in the adapter's presentation order. The GitHub
preset declares `approve`, `request-changes`, `comment`, `merge` and `close`; an adapter without merge
never shows it. A merged or a closed pull request is reported with no actions. After a verdict is sent
the completed decide step ends with its restricted action turn offering **Redo the decision** on an
open pull request; a closed or merged pull request offers no action.

Choosing an action asks for its text only where the action takes one: required for comment and
request changes, optional for approve, and never asked for merge and close. Before anything is sent,
a native question offers `verbatim` (first and the default) or `refine with AI`. Refining is one pass
of the session's own model in the language of the original text, instructed to keep every fact and
add none; the rewritten text is shown next and published only after its own confirmation —
`publish refined`, `keep my text`, or cancel, which sends nothing. If the model call fails, the
failure is reported and the original text is offered again verbatim: there is no silent substitution.

The confirmation names the pull request, the confirmed head, the action, the merge method when
merging, the exact text that will be sent, and the warning `no review on this head` when the record
holds no review of the confirmed head. A verdict is allowed without a review: the warning says what
dev-rover knows, and a warning is not a permission. Merging asks `dev-rover.merge`; every other
verdict asks `dev-rover.pr`, so a team that forbids merging can still comment or approve. Nothing is
sent without a confirmation in the same invocation: a refused confirmation sends nothing, and a
failed forge call reports the forge's own message, leaves the record unchanged and is not retried —
a second attempt needs a new confirmation.

A confirmed verdict makes exactly one forge call and is written to the record only after the call
succeeds, as `verdict: { action, headSha, at, url? }` keyed to the confirmed head. A later invocation
on the same head reports the verdict and does not ask again. On a changed head it reports the verdict
as expired, naming both heads, and offers the actions again only when you explicitly ask to decide,
with `/dev-rover pr <number|url> decide`: a verdict on one content is not a verdict on another.

| Action | GitHub request |
|---|---|
| approve | `POST .../pulls/<n>/reviews` with `event: APPROVE` |
| request-changes | the same review endpoint with `event: REQUEST_CHANGES` and the text |
| comment | `POST .../issues/<n>/comments` with the text: a conversation comment, so it never creates or changes a review state |
| merge | `PUT .../pulls/<n>/merge` with the project's `merge_method` and the confirmed head as `sha` |
| close | `PATCH .../pulls/<n>` with `state: closed` |

The merge method is the project setting `forge.options.merge_method`: `merge` (a merge commit) by
default, or `squash` or `rebase`. The GitHub preset rejects any other value when the adapter is
created. dev-rover does not pre-check mergeability: GitHub answers 405 when the pull request is not
mergeable and 409 when its head moved, and both are reported.

The verdict path of `dev_rover_pr` takes `{ number, action, text?, delivery }`: `action` is one of the
declared verdicts, `text` the human's own words for comment and request changes (optional for
approve), and `delivery` is `verbatim` to confirm and send once or `refine` to only rewrite the text.

The repository identity comes from the url, resolved as described above: the project's own origin or a
discovered checkout's origin, and nothing else. The command needs a forge in that repository's
effective configuration — `"forge": { "adapter": "github" }` in `.dev-rover/config.jsonc`, or in the
checkout's own `.dev-rover/repo.jsonc` — and an authenticated `gh`. Every failure — no checkout owning
the url, two of them (or two catalog names alike), no forge, no `gh`, an unauthenticated or
unreachable forge, a missing pull request, a bare number in a project with no origin — stops with one
actionable line, writes no record and starts no explanation turn; a record already stored stays
exactly as it was. `pr` takes no flags.

#### Bitbucket Cloud

Two presets read, explain, review, comment on and decide a Bitbucket Cloud pull request from
`/dev-rover pr`, and open and track one from a run in pull-request mode. There is no new command and
no flag, and no CLI to install. Both take the workspace and the slug from `origin`, which must be a
Bitbucket Cloud origin — `bitbucket.org` as HTTPS or SSH, or `ssh.bitbucket.org` as SSH: a Bitbucket
Server or Data Center origin is refused when the forge is created, with one line saying only
Bitbucket Cloud is supported. Credentials belong to the MCP server; `server` names it as OpenCode
connects it.

##### `atlassian-bitbucket`: Atlassian's official server

Atlassian's own MCP server (the Atlassian Rovo server) exposes Bitbucket Cloud through three
meta-tools — `executeRead`, `executeWrite` and `executeDestructive`, called with a tool `name`, the
site `cloudId` and its `inputs` — and answers `{ data: … }`. Select it with
`"forge": { "adapter": "atlassian-bitbucket", "options": { "cloudId": "your-site" } }`: `cloudId` is
required, and `server` defaults to `atlassian-jira`, the server many OpenCode setups already have.

The payload is trimmed: no diffstat, no head commit and no merge commit. The preset composes what
the forge needs from the answers it gets. A pull request is read as the Cloud API object: the
description comes from `summary.raw`, and the head SHA from the commit list between the head and base
branches. The changed files — path, status, added and removed lines and the patch — are derived from
the diff, because the server exposes no diffstat. A state-only `read` reports a merge that deleted
its source branch, and the run then lands the commit it recorded before the merge (see
[the landing commit](#the-landing-commit)).

| Action | Official-server request |
|---|---|
| approve | `addBitbucketRepoPullRequestComment` with your text when you wrote one, then `approveBitbucketRepoPullRequest` |
| request-changes | `addBitbucketRepoPullRequestComment` with your text, then `requestChangesOnBitbucketRepoPullRequest` |
| comment | `addBitbucketRepoPullRequestComment` with your text |
| merge | `approveBitbucketRepoPullRequest`, then `mergeBitbucketRepoPullRequest` with `merge_strategy` and `closeSourceBranch: false` |
| close | `declineBitbucketRepoPullRequest` |

The server offers no diffstat, no revoke of an approval or a request for changes, and no way to
remove a request-changes state: `unapprove` and `remove-request-changes` are not offered, and doctor
names them as not offered by the server. Request changes posts your text as a comment first and then
sets the state, so a refused state call leaves the comment and says so. An inline comment carries
the path and the new-side line. Known limits: `/dev-rover pr` on a merged pull request whose source
branch was deleted is refused, because no operation exposes its head commit; an existing inline
comment is read back with its id and path but without its line, so it shows as unanchored; a fork
pull request reads as non-fork because the head repository is not reported; and the diff is one
answer with no truncation signal.

##### `bitbucket-community`: a third-party server

A third-party MCP server that mirrors the Cloud API — one tool per operation, returning the API
objects untrimmed — is used with `"forge": { "adapter": "bitbucket-community", "options": { "server":
"bitbucket" } }`. This is the preset an earlier version shipped as `bitbucket`; `bitbucket` no
longer resolves. Its default map expects the documented Bitbucket Cloud API shapes; `server` is the
only key a project normally sets, and `options.operations` overrides any tool name — and, with
`select`/`map`, reshapes any answer — for a server that names or returns them differently. An
operation left out is an action that does not exist, never a runtime failure.

| Action | Cloud API request |
|---|---|
| approve | `approve_pull_request`, preceded by `add_pull_request_comment` when you wrote a text |
| request-changes | `request_changes_pull_request` with your text |
| comment | `add_pull_request_comment` with your text |
| merge | `approve_pull_request`, then `merge_pull_request` |
| close | `decline_pull_request` |

##### Both

The menu is exactly the actions the preset's `options.operations` map declares: an operation left
out is an action that does not exist. Approve and merge stay two primitives because Bitbucket treats
them separately: choosing merge approves, then merges. When the merge fails, the single line says
the approval stands, the per-pull-request record keeps it, and nothing is retried — a later attempt
needs `/dev-rover pr <number> decide`. A merge follows `vcs.merge.strategy`: `ff-or-merge` is a
merge commit, `squash` a squash, and `rebase` is refused before anything is sent because Bitbucket
Cloud has no rebase merge. Publishing is a general comment for the summary and one inline comment per
anchored finding; dev-rover posts the inline comments first and the summary last, so a refused anchor
never leaves a summary claiming findings that are not there.

A failed MCP call names the adapter, the MCP server, the site (`cloudId`, when the preset has one)
and the operation. Doctor reports the server, the site, the origin, the declared actions and the
meta-operations the preset resolves, and names a capability that is unmapped, that the server does
not offer, or whose tool the server does not provide.

##### The landing commit

In pull-request mode a run records the target tip it opened the pull request on. When the forge
later reports the merge without a merge commit — as the official server does — the run does not
guess it: it fetches the target branch, walks its first-parent chain from the recorded tip, and
proves the reviewed head's landing commit. It is the reviewed head itself for a fast-forward, or a
merge commit whose second parent is exactly the reviewed head. When the head is not on the target
branch at all, a squash lands only if exactly one commit after the recorded tip carries the same
patch as the reviewed range. Zero, several, a rebase or a head that moved stop the run with one
actionable line, and nothing is landed. The fallback runs only when the forge omits the merge SHA:
GitHub, GitLab and `bitbucket-community` are unchanged.

#### GitLab.com

With `"forge": { "adapter": "gitlab" }` the same `/dev-rover pr` command reads, explains, reviews,
comments on and decides a GitLab.com merge request. There is no new command and no flag. The project
comes from `origin`, HTTPS (`https://gitlab.com/<path>`) or SSH (`git@gitlab.com:<path>`), nested
groups included; only gitlab.com is accepted, and a self-managed or Dedicated origin is refused when
the forge is created with one line naming the limit. Reads, notes and decisions go through the MCP
server named by `forge.options.server` (`gitlab` by default): credentials belong to that server and
never reach dev-rover's configuration, its record or its output. Enable the server's
`merge_requests` and `core` toolsets; doctor names the toolset and the tools a missing one leaves
out.

The menu is exactly the actions the preset's `options.operations` map declares. An operation left
out is an action that does not exist, never a runtime failure, and doctor names the capability the
map leaves out or the server does not provide.

| Action | GitLab request |
|---|---|
| approve | `save_merge_request_review` with `method: approve` and the confirmed `sha` |
| request-changes | `save_note` opening with `Changes requested by dev-rover.`, then `save_merge_request_review` with `method: unapprove` |
| comment | `save_note` with your text |
| merge | `accept_merge_request` with the confirmed `sha`, and `squash` when configured |
| close | `save_merge_request` with `state_event: close` |

GitLab has no request-changes state. The action posts the note and revokes a standing approval of
the caller; when the caller had none, the note-only case is reported as done. When the note succeeds
and the revocation fails, the line says the comment stands and the approval remains, the record
keeps only the note, and nothing is retried. An approval from the merge request's own author is
refused by GitLab by default and reported, not worked around.

Approve and merge carry the confirmed head as `sha`: GitLab refuses a moved head with its own
message. A merge follows `forge.options.merge_method`: `merge` (a merge commit, the default) sends no
squash, `squash` sets the flag, and `rebase` is refused when the adapter is created with one line
naming the key and the two accepted values, because GitLab decides rebase at project level. A merge
request GitLab reports as merged without a merge commit is refused with one line rather than
guessed.

Publishing is one `submit_review` call with the anchored findings as inline comments (`file` and
`new_line`) and the summary in the same call; no review state is moved and no draft is left behind.
The server takes at most twenty inline comments per call and cannot address a renamed file through
`submit_review`, so findings past the twentieth and findings on a renamed file are published in the
summary and named there. A refused call publishes nothing, names the refused anchors and writes no
record, and nothing is retried. When the tool does not report the summary note's id, the adapter
reads the merge request's notes once and takes the note carrying dev-rover's marker and the summary
text, so the record still names the review.

The conversation reads the merge request's notes and discussions: each entry carries its author,
its `path:line` when it is a diff note, the discussion it belongs to and whether that discussion is
resolved. A general comment arrives the same way without a position. A reply is one `save_note` on
the discussion (`reply_discussion` with its `discussion_id` and `note_id`), or a note without a
discussion for a general reply. The login the on-behalf header names is read once per invocation
with `get_user me: true`; an unreadable login stops before any write.

The default tools are those of the GitLab MCP server's `merge_requests` and `core` toolsets:
`get_merge_request`, `full_patch` paged with `diffs_after`, `save_merge_request_review`,
`save_note`, `accept_merge_request`, `save_merge_request` and `get_user`. Response shapes are those
of the server the operator connects: a live check on a project of your own is what confirms them.

### `bot`

Use `/dev-rover bot` to ask how dev-rover works or what changed after an update. It starts one agent
turn in a session of its own and writes nothing: it starts no work item, plan, exploration or run.
`bot` takes no arguments and no flags. In a session that already hosts a phase, `bot` is refused with
the session to use instead; in a bot session, `explore`, `plan`, `run` and `resume` are refused
before any approval is asked.

The first reply greets you with the installed version and the changelog entries this installation
has not seen. The plugin computes that delta from `CHANGELOG.md`, which ships with the package:

| Last seen | Greeting |
|---|---|
| No value, first bot | The installed version's section only. |
| Older than the installed version | Every section in between, newest first; then it records the installed version. |
| Equal to the installed version | One line saying nothing changed since that version. |
| Newer than the installed version (a downgrade) | Nothing is announced; the last-seen value resets to the installed version. |
| No section for the installed version (a `-dev` build), or no changelog | It still greets and says what is new is unavailable for that version. |

The last-seen version is global to the installation, not per project: the news is about the product.
After the greeting you can keep asking in the same session. Answers come from the documents shipped
with the package through the `dev_rover_docs` tool, one document at a time: `README.md`,
`CHANGELOG.md`, `docs/reference.md`, `docs/getting-started.md` and
`docs/integration-presets.md`. A release the changelog does not contain is reported as unavailable,
never invented; a question the documents do not cover is answered by naming the closest real command
or setting and saying that the documents do not cover it.

`bot` reads only the installed package: it needs no network and no project configuration, so it also
works in a directory where dev-rover is not set up yet. It does not check npm or GitHub for a newer
version and does not read runs, configuration, tracker items or checks; `status`, `config` and
`doctor` remain the commands for the project.

## Permissions

Every confirmation dev-rover asks for is an OpenCode permission, so the rules go in the
`opencode.json(c)` you already use. The gates are ordinary permissions: **with no rule, or with an
`allow` rule, a gate proceeds and nothing is asked**; `ask` shows the prompt; `deny` refuses without a
prompt. A `deny` wins over an `allow` or an `ask`.

| Action | Resource | What it stops |
|---|---|---|
| `dev-rover.capture` | the new work item (`new`) | writing the captured work item |
| `dev-rover.explore` | the work item or container id, or `new` | writing what the exploration shaped |
| `dev-rover.plan` | the work item id | writing the refined work item |
| `dev-rover.directions` | `new` | writing or deleting one directions file |
| `dev-rover.run` | the work item or container id | launching the run |
| `dev-rover.pr` | `#<number>` of the pull request | recording the explanation, and sending a verdict other than a merge |
| `dev-rover.publish` | `#<number>` | publishing the review findings on the pull request |
| `dev-rover.reply` | `#<number>` | posting the replies of `/dev-rover pr <n> reply` |
| `dev-rover.merge` | the work item id | merging the pull request or the branch |
| `dev-rover.push` | the work item id | pushing to the target branch |

The rules live in the project's `opencode.json(c)` — the project root or its `.opencode/` directory —
or in the global one, `~/.config/opencode/opencode.json(c)` (`%USERPROFILE%\.config\opencode\` on
Windows). The last matching rule wins, so a specific exception follows a broad rule:

```jsonc
{
  "permissions": [
    { "action": "dev-rover.capture", "resource": "*", "effect": "ask" },
    { "action": "dev-rover.explore", "resource": "*", "effect": "ask" },
    { "action": "dev-rover.plan",    "resource": "*", "effect": "ask" },
    { "action": "dev-rover.directions", "resource": "*", "effect": "ask" },
    { "action": "dev-rover.run",     "resource": "*", "effect": "ask" },
    { "action": "dev-rover.pr",      "resource": "*", "effect": "ask" },
    { "action": "dev-rover.publish", "resource": "*", "effect": "ask" },
    { "action": "dev-rover.reply",   "resource": "*", "effect": "ask" },
    { "action": "dev-rover.merge",   "resource": "*", "effect": "ask" },
    { "action": "dev-rover.push",    "resource": "*", "effect": "ask" }
  ]
}
```

`getting-started.md` shows the same block as the recommended starting point. To forbid an action
instead of confirming it:

```jsonc
{
  "permissions": [
    { "action": "dev-rover.merge", "resource": "*", "effect": "deny" }
  ]
}
```

**No rule means no prompt.** An installation that declares nothing runs, merges and pushes without
asking: the gates are then only a way to add a rule. `/dev-rover doctor` warns when neither the
project's nor the global `opencode.json(c)` declares a `dev-rover.*` permission; it scans those files
only, because OpenCode exposes no merged ruleset to a plugin, and a rule supplied by another layer is
outside the scan.

**"Always" is per action, not per resource.** Answering *always* at a gate saves the rule for every
resource of that action, for the project: an `always` given on work item 73 also covers 74 and the
next pull request. *Once* answers that prompt only. The approval line (`🟥 dev-rover▸ approval -
<action>[ <ID>]`) and the `waiting` beacon of `/dev-rover status` appear only while a prompt is open,
so a project that allows a gate sees neither.

A worker session runs unattended: a request that would ask is denied at once with the reason the
model reads, and a review session's shell accepts only read-only git. Those two are policy for
sessions nobody watches, not gates, and no permission rule changes them.

## Workflow configuration

Configure shared project settings in `.dev-rover/config.jsonc`. A project groups one or more
repositories. Repository settings (checks, main branch, worktree hook, directions group) are derived from each repository; only the
exceptions go in `<repo>/.dev-rover/repo.jsonc` or, for a repository the team doesn't own, in
`.dev-rover/repos/<repo>.jsonc` of the project. The project, user and local files refuse `checks`,
`vcs.main_branch` and `worktree` (`/dev-rover setup` migrates them) and `directions_group`. User and
personal local configuration can also supply settings. See
[configuration layers](../README.md#how-do-team-settings-and-personal-settings-interact) and the
[configuration schema](../schema/config.schema.json) for constraints. The `$schema` URL for
project configuration is `https://raw.githubusercontent.com/fabioformosa/dev-rover/main/schema/config.schema.json`. Use
`/dev-rover config [<key>]` to inspect effective values and their origins.

Keys below use dotted paths for nested JSON properties; `[]` denotes an array entry. Adapter
`options` and release parameters depend on the selected integration.

| Configuration | Purpose and supported values |
|---|---|
| `$schema` | JSON schema URL for editor validation and completion. |
| `tracker.adapter`, `tracker.options` | Select and configure the issue tracker; see [integration presets](#integration-presets). |
| `tracker.states` | Map logical states `draft`, `ready`, `in_progress`, `in_review`, `done`, and `blocked` to tracker states; `null` means comment only. `done` is the state a run writes at the end. |
| `tracker.finished_states` | Tracker state names that count as finished when dev-rover checks what depends on a work item, such as a human acceptance stage: a blocker or a container child in one of them stops blocking the work that waits on it. This is a classification, not a transition, so it is distinct from `tracker.states.done`, which is always included. Matching ignores letter case and surrounding whitespace. |
| `tracker.entry_states`, `tracker.require_acceptance_criteria` | Set the logical states from which a run can start and whether acceptance criteria are required. |
| `tracker.comments` | Set the comment policy (`full`, `summary`, `none`). |
| `tracker.language` | Content language for all newly created issue titles and descriptions, including explore containers. Defaults to `en`; it does not set the chat language. |
| `tracker.dev-rover-signature` | Name that signs every tracker marker comment, shown as `**[<signature>] <Marker>**` (default `dev-rover`). Independent of `pr.dev-rover-signature`; settable in user, project and local layers, not repository files. Plain single-line text: outer whitespace is trimmed, Unicode and emoji are allowed, blank/whitespace-only values and line breaks are rejected, and Markdown/HTML characters display literally. Recognition uses a stable machine marker in the comment data, so comments written under another signature remain readable. |
| `tracker.hierarchy.container_types` | Work item types that hold other items. A work item of one of these types with at least one child — open or closed — is a container: `/dev-rover run` starts its eligible children instead of developing it, `/dev-rover plan` refuses it, and a container run skips a child that is itself a container. The same type with no children is an ordinary work item, planned and developed like any other. `explore` uses the first type for the containers it creates, and refuses a container type as a child. |
| `chat.language` | Language of dev-rover's conversational replies in chat — plan and explore conversations, bot, `/dev-rover pr` explanation and decision turns, bare capture questions and the init summary. Defaults to `auto`, which keeps the inferred language (the init summary uses the user's language if known, otherwise the system locale); any other value of at least two characters (such as `it` or `en`) is passed verbatim to the model as a binding directive to write its conversational prose in that language from the first message, even when you write in another language. It never changes work-item content (`tracker.language`), prose published on pull requests or PR conversation replies (`pr.language`), fixed engine reports, errors or the `/dev-rover setup` chat wizard. |
| `pr.language` | Language of the sentences dev-rover writes on a pull request - the review summary's opening line, the unanchored sentence, the numbered offer, the publish confirmation and its result lines. `en` by default, `it` supported, an unknown value falls back to English. It is not `tracker.language`: a review on someone's pull request is not tracker content, and the findings keep their own words. |
| `pr.dev-rover-signature` | Name that signs pull-request review, inline finding and reply headers, shown as `**<signature>** · automated review` and `**<signature>** · on behalf of @<login>` (default `dev-rover`). Independent of `tracker.dev-rover-signature`; settable in user, project and local layers, not repository files. Same single-line, trimming, Unicode/emoji, blank/line-break and literal-display rules as the tracker signature; hidden markers `<!-- dev-rover:review -->` and `<!-- dev-rover:reply -->` do not change. |
| `forge.adapter`, `forge.options` | Select the forge adapter. Use `github` to open and track manually merged PRs on GitHub.com, to read and explain a pull request with `pr`, and to give a verdict with `pr ... decide`; its `forge.options.merge_method` is `merge` (a merge commit, the default), `squash` or `rebase`, and the preset refuses any other value when the adapter is created. `forge.options.explain_max_patch_lines` (default 4 000) caps the patch lines an explanation reads. Use `atlassian-bitbucket` to read, review, comment on and decide Bitbucket Cloud pull requests through Atlassian's official MCP server named by `forge.options.server` (default `atlassian-jira`), with `forge.options.cloudId` required; its merge method follows `vcs.merge.strategy` (`merge_commit` or `squash`), and `rebase` is refused because Bitbucket Cloud has none. Use `bitbucket-community` to do the same through a third-party MCP server that mirrors the Bitbucket Cloud API, named by `forge.options.server` (default `bitbucket`). Use `gitlab` to read, review, comment on and decide GitLab.com merge requests through the MCP server named by `forge.options.server` (default `gitlab`) with its `merge_requests` and `core` toolsets; only gitlab.com origins are accepted, its `forge.options.merge_method` is `merge` (no squash, the default) or `squash`, and `rebase` is refused when the adapter is created. |
| `ci.adapter`, `ci.options` | Select and configure CI monitoring; `none` disables it. See [integration presets](#integration-presets). |
| `release.adapter`, `release.options`, `release.params` | Select release logic and pass adapter-specific options and parameters for stages marked `[release]`. |
| `repos.discovery.roots`, `repos.discovery.depth` | Directories searched for repositories, relative to the project (default `["."]`), and how deep below them (default 8). Repositories are named by their `origin` slug; no path is committed. |
| `repos.discovery.skip`, `exclude`, `descend_into_repos` | Directory names never searched; globs of repository paths that are not part of the project; whether to look inside repositories for nested clones (default false). |
| `repos.discovery.aliases` | Mention → repository name, for prose that cannot match a name: `{"the portal": "web-portal-ui"}`. |
| `repos.catalog`, `repos.resolve` | Deprecated: ignored. `doctor` reports them; remove them. |
| `vcs.branch`, `vcs.commit_message` | Set the task branch and commit message configuration. |
| `vcs.main_branch` | Repository files only. The target branch; without it, the one `origin`'s HEAD names, so both the historical `master` and today's `main` work. |
| `vcs.push_branch` | `true` (default) publishes the task branch to `origin`. `false` keeps it local and disallows PRs and task-branch CI. Resume a local-only run on the original machine. |
| `vcs.merge.mode`, `vcs.merge.strategy` | `local-merge` (default) merges locally and pushes the target branch directly. `pull-request` opens or reuses a PR and waits for a manual merge. The forge's merge rules apply in PR mode. The former `local-push` value remains supported but deprecated; replace it with `local-merge`. |
| `vcs.cleanup`, `vcs.worktrees` | Choose cleanup targets (`worktree`, `local-branch`, `remote-branch`) and the worktree directory relative to the project. |
| `checks[]` | Repository files only; derived from the build files when absent. Define checks with required `id` and `run`, optional `targeted`, `when` (`always` or `before-merge`), `blocking`, and `timeout` (a positive duration that overrides `run.check_timeout` for that check; `--check-timeout` overrides both). When repository `checks` is present, by default it replaces derived and hub checks; `checks_mode: "merge"` opts into per-id merging with them. `[]` means none. |
| `checks_mode` | Repository files only (`.dev-rover/repo.jsonc`): `replace` (default) or `merge`. Applies only when the repository declares `checks`; an absent `checks` key inherits lower layers either way. Rejected in user, project, local and hub override files; hub checks always merge by id over derived checks. |
| `worktree` | Repository files only. Optional hook that prepares and cleans up the repository's task worktrees. `run` is a required non-empty shell command; `watch` is an optional list of repository-relative globs (`*` within a segment, `**` across segments, `?` one character); `timeout` is an optional positive duration, default `30m`. Omitting it preserves the behavior without a hook. See [Worktree hook](#worktree-hook). |
| `directions_group` | Repository files only. Optional directions group name: a safe lowercase identifier matching `^[a-z0-9][a-z0-9_-]*$` (letters, digits, dashes and underscores, no dots or path separators) mapping to `.dev-rover/directions/groups/<group>.md`. Absent means no group level; membership is never inferred. |
| `explore.templates.container`, `explore.templates.item` | Choose [work item templates](#work-item-templates) for containers and individual items created by `explore`. |
| `explore.target_state` | Logical draft target for `capture` and `explore`; must be accepted by `plan.entry_states`. Capture always uses it; explore keeps other plan-accepted states. |
| `plan.templates` | Choose a [work item template](#work-item-templates) by type, with a fallback for any other type. |
| `plan.entry_states`, `plan.target_state` | Set accepted planning states and the state after planning; the target must be accepted by `tracker.entry_states`. |
| `run.human_review_point`, `run.legs` | Control human approval and whether multi-stage routes halt at each stage; see [`run` flags](#run). |
| `run.review_gate`, `run.reviewers`, `run.max_dev_turns` | Control review findings that trigger rework, reviewer roles, and the charged development turn limit (an alignment with main does not charge it). When the budget is spent the run stops; a resume continues only with `/dev-rover resume <id> --max-dev-turns=<spent + 1>`, or after the project raises `limits["run.max_dev_turns"]`. |
| `run.max_check_fixes`, `run.local_checks` | Limit check-fixer attempts on failing local checks (default `3`), or turn the local checks off (`off`). |
| `run.check_timeout` | The ceiling of every local check that declares none, as a positive duration (default `30m`). A check's own `timeout` overrides it; `--check-timeout` overrides both. |
| `run.parallel.work_items`, `run.parallel.legs`, `run.parallel.repos` | Limit concurrent work items, independent stages, and repository development sessions (each `1`–`10`). |
| `run.ci.run_on` | With CI enabled, defaults to `["branch", "main"]`: verify the pushed task branch before merge, and the target branch after merge. Set `["main"]` to monitor only after integration. `main` refers to `vcs.main_branch`. |
| `run.ci.on_red_main`, `run.ci.max_fix_turns` | Choose what happens on failed target-branch CI and limit fix-forward attempts; see [`run` flags](#run). |
| `run.ci.queue_timeout`, `run.ci.run_timeout` | Set CI wait limits as durations such as `60s`, `10m`, or `1h`. |
| `limits` | Project-only allowed values, or numeric or duration minimum and maximum for settings addressed by dotted path. A duration cap such as `{"run.check_timeout": {"max": "2h"}}` applies to `--check-timeout`, `checks[].timeout` and `run.check_timeout`; a value above it is refused, naming the limit and the value. |
| `drive_mode.default`, `drive_mode.eco`, `drive_mode.cruise`, `drive_mode.expedition` | Choose the default drive mode and model for each routed layer; model references use `provider/model` with optional `#variant`. |
| `escalation.enabled`, `escalation.after_failed_turns` | Enable model escalation after a number of failed turns, up to the run's drive mode. |
| `router.model` | Choose the classifier model, or `inherit` for the session model. |
| `adapters` | Additional directories or npm packages containing adapters or presets. |

### Worktree hook

A repository can declare a `worktree` hook in its `.dev-rover/repo.jsonc` (or in the project's
`.dev-rover/repos/<repo>.jsonc` for that repository). Only repository configuration accepts the key;
project, user and local configuration reject it. The hook is generic: dev-rover never inspects
manifests, invokes a package manager or creates or removes links. The repository's own script decides
what preparation means.

```jsonc
"worktree": {
  "run": "node .dev-rover/worktree-setup.mjs",
  "watch": ["package.json", "package-lock.json"],
  "timeout": "30m"
}
```

`run` runs as written with the task worktree as working directory. JSON arrives on stdin:

```json
{
  "event": "prepare",
  "worktree": "<absolute path>",
  "mainWorktree": "<absolute path of the repository's main checkout>",
  "repo": "<repository name or .>",
  "baseSha": "<commit the task started from>",
  "branch": "<task branch>",
  "mainBranch": "<target branch>"
}
```

`event` is `"prepare"` or `"cleanup"`. The hook must be idempotent. Its full output is written to the
same temporary check-log directory as local checks, under a folder per branch; a failure reports the
last lines, the exit code or timeout, and the full log path. `timeout` defaults to `30m`; on expiry
the hook process tree is killed and the run of the hook counts as failed.

The hook covers only task worktrees (dev, check-fixer and ci-fixer sessions, fresh or restored). It
never runs for pull-request review, pull-request development, release checkouts or reconnaissance.

- After worktree creation and after every restoration, `prepare` runs once.
- Before a shell call whose working directory is inside a task worktree, `prepare` reruns when the
  watched files changed since the last successful run (content, addition or deletion) or when no run
  has succeeded yet. Unchanged files do not trigger it. On failure the shell call does not execute:
  the agent receives the failure, output tail and log path, may fix the hook or watched files, and
  retry.
- Before local checks, a stale or never-run `prepare` runs automatically. A failure becomes the
  blocking failing check `worktree-hook` and enters the check-fixer loop, bounded by
  `run.max_check_fixes`; no local check runs until preparation succeeds. Exhaustion, or a
  check-fixer BLOCKED report, stops the run with the hook failure and its log path.
- Before removing a worktree, `cleanup` runs. On failure that workspace's cleanup is skipped, the
  worktree is left in place, and the warning reports the reason and log path; dev-rover never forces
  its removal afterwards.

An absent or empty `watch` list means file changes never re-trigger `prepare`; creation and
restoration still run it once.

### Review, proofs and the development budget

A development turn proves every acceptance criterion before it reports. The report carries `proofs`,
one entry per criterion by its 1-based index: `{ "criterion": n, "test": "path:line", "mutation":
"what makes that test fail" }`, or `{ "criterion": n, "none": "why no test can prove it" }`. The
engine keeps the newest entry per criterion in the run state, so a criterion proven at turn 1 stays
proven when a later turn fixes another, and every reviewer's brief lists one entry per criterion —
the declared proof, or `{ "criterion": n, "missing": true }`, which reads "no proof declared". A
report without `proofs` is accepted and changes nothing. A reviewer opens each declared test and
checks by reading that its mutation would make it fail; a missing or false proof is a MUST-FIX. A
proof MUST-FIX names its mutation and requires the real mechanism, and for text dev-rover sends to
a model it requires a positive and a negative assertion.

A declared proof is part of what a review round is keyed on. Beside the content fingerprint the round
keeps a stable serialization of the ledger, ordered by criterion: a development turn that adds or
replaces a proof reopens the round even when no commit moved the fingerprint, so every reviewer is
asked again with the new ledger. A turn that reports no proofs, or the same proofs again, leaves the
round as it was, and a new commit still opens a new round on its own. The coordinator's brief carries
the same `proofs` list as the reviewers': a MUST-FIX on a missing proof is judged on the ledger, not
on a diff that a declaration could not change. A checkpoint written before the ledger was carried is
rebuilt once on its first round, with no state migration.

A development turn may also report one-off `evidence` for change-request findings, typically from a
command not declared in `.dev-rover/repo.jsonc`: `[{ "finding": "<finding title>", "command": "<command
run>", "result": "<what it showed, with the output lines that answer the finding>" }]`. For a finding
asking for evidence from an undeclared command, the developer runs the command once in the worktree,
does not add it to the repository configuration, fixes code if it shows a defect, and reports it in
`evidence`. The engine parses `evidence` leniently, like `answers`: unusable entries or a non-array
are dropped or ignored with a warning without failing the report, and an absent field changes
nothing. The latest development turn's evidence is stored in the run state (parallel repository
turns combine their entries), overwritten by each later development turn's report — an absent or
empty one clears it — and exposed to every `reviewer.*` and coordinator brief as `evidence`, always a
list. It survives a stop and resume of the review round. Reviewers and the coordinator read it; the
coordinator can drop a reviewer MUST-FIX the evidence clears, with a reason in `dropped`.

A finding may name the check it needs in `needsCheck`, as `.dev-rover/repo.jsonc` writes its id or
command line, or a command the repository does not declare. The reviewer may name any check it
needs, declared or not, and never runs it itself. A `needsCheck` matching a declared check's id or
command line (whitespace-normalized) behaves as before: it is an ordinary MUST-FIX, the check runs
with the next development turn, and a missing green stays a MUST-FIX. An unmatched `needsCheck` does
not stop the run: the reviewer finding reaches the coordinator intact with its `needsCheck`
unchanged, and no development turn is charged before the coordinator. The coordinator decides
whether to keep the finding as a MUST-FIX asking the development (`dev`) agent to collect that
evidence, or to drop a reviewer MUST-FIX through its `dropped` ledger with a reason; it does not
run the command and does not ask anyone to add it to `.dev-rover/repo.jsonc`. In a run of several
repositories a finding that names none is ambiguous, and stays an ordinary MUST-FIX.

After a merge conflict with main, the run records the main commit the failed merge was prepared on
and, while that alignment is open, the reviewer and coordinator briefs carry
`repos[].alignment = { main, files }`. That review reads `git diff <alignment.main>`: its surface is
the conflict files' resolutions and the files the developer changed beyond the automatic merge;
content identical to main is context, and automated checks still run on the realigned content. A
MUST-FIX from a reviewer, the coordinator or the integrity guard whose file does not appear in that
diff is kept as a `NOTE-LARGE` follow-up with a `fromMain` marker: never actionable, whatever
`run.review_gate` says, listed under a section of the Review report that says it comes from main,
even when it carries a `needsCheck`. A MUST-FIX in a file that differs from main keeps blocking, a
resolution included. When `alignment.main` is unknown or the diff cannot be read,
nothing is demoted and the run warns, naming the repository. The alignment, and so the narrowed
review, lasts until a merge or push succeeds; a checkpoint taken mid-alignment restores it.

The coordinator may drop a reviewer's MUST-FIX only through its `dropped` ledger:
`[{ "role": "reviewer.test", "title": "…", "reason": "the code contradicts it: …" }]`. A reviewer
MUST-FIX is kept when the coordinator's findings hold a MUST-FIX at the same file and line, or when
`dropped` lists it; otherwise the engine restores it with its reviewer as `source`. An entry without
role, title or reason is not a listed drop, so its finding is restored. The listed drops and their
reasons appear in the Review report comment.

A note re-raised as a MUST-FIX is demoted back to its note's severity when no changed line range of
the delta since the previous review, on the previous head's side, covers the note's line. It stays a
MUST-FIX when a range covers that line, when its location names no line, when the previous head is
unknown, or when the diff cannot be read: the reviewer's word stands rather than a guess.

When `run.max_dev_turns` is spent the run stops, naming the spent budget and the command
`/dev-rover resume <id> --max-dev-turns=<spent + 1>` — or, when the project's
`limits["run.max_dev_turns"]` forbids that value, naming the limit instead. Resuming such a run
without a higher `run.max_dev_turns` refuses before any worker turn and prints the same command; a
higher value clears the marker and continues.

### Branch CI and pull requests

If `branch` monitoring is enabled, the CI pipeline must run **on pushes** to remote branches matching
`vcs.branch`. For example, for `vcs.branch: "dev-rover/{id}-{slug}"`, configure GitHub Actions with:

```yaml
on:
  push:
    branches: [main, 'dev-rover/**']
```

Replace the target and task-branch pattern to match your configuration. A workflow triggered only by
`pull_request` cannot satisfy the pre-merge branch gate. dev-rover checks the exact SHA and attempts
fixes on the same task branch within `run.max_dev_turns`; it does not merge past a missing build.
If the repository runs CI only on the target branch, set `run.ci.run_on` to `["main"]`.

For a protected GitHub.com repository, install and authenticate GitHub CLI (`gh auth login`), then set:

```jsonc
{
  "forge": { "adapter": "github" },
  "vcs": { "merge": { "mode": "pull-request" } }
}
```

The preset uses the same repository as the Git `origin`. dev-rover publishes the task branch,
opens or reuses a PR, and shows the link in the run status. Merge the PR manually, then run
`/dev-rover resume <ID>`. dev-rover verifies the reviewed PR head and the commit that actually
landed, then runs any configured target-branch CI. In PR mode it never pushes directly to the
target branch, even if that CI fails. It leaves remote task-branch deletion to the forge.

For a local-only task branch, use `vcs.push_branch: false` with `local-merge` and either
`run.ci.run_on: ["main"]` or `ci.adapter: "none"`. This still pushes finished work to the
target branch. In a multi-repository project, `repo.jsonc` can select its own forge, require PR
mode, or override `vcs.push_branch`.

### Work item templates

A work item template is a Markdown file that defines the sections of a work item’s description.
`explore` uses work item templates for drafts and containers; `plan` uses them for the approved
spec. The defaults are:

| Phase | Applies to | Work item template |
|---|---|---|
| `plan` | Bug | [`builtin:bug`](../templates/bug.md) |
| `plan` | Any other work item type, including items with no type | [`builtin:work-item`](../templates/work-item.md) |
| `explore` | Container | [`builtin:initiative`](../templates/initiative.md) |
| `explore` | Individual draft | [`builtin:draft`](../templates/draft.md) |

A Jira project that sets `tracker.options.description_format` to `"html"` can use the HTML
counterparts, which keep the same section titles, order and directives but show the content as the
Atlassian HTML the Jira editor renders: [`builtin:work-item-html`](../templates/work-item-html.md),
[`builtin:bug-html`](../templates/bug-html.md), [`builtin:draft-html`](../templates/draft-html.md)
and [`builtin:initiative-html`](../templates/initiative-html.md). The work-item one shows its
Summary as an info panel and links Atlassian's panel reference for the other shapes. Select one by
name in `plan.templates` or `explore.templates`, exactly like a Markdown template.

In `plan.templates`, the required `"*"` key is the fallback for any type without its own entry.
`/dev-rover doctor` displays that fallback as `any`. Type names are matched case-insensitively.
Set a type-specific entry to `null` to remove it and use the fallback. To use a custom work item
template, put a Markdown file such as
`.dev-rover/templates/work-item-template.md` in the project and refer to it by its path
relative to `.dev-rover/`:

```jsonc
{
  "plan": {
    "templates": {
      "*": "templates/work-item-template.md",
      "bug": "builtin:bug"
    }
  }
}
```

## Integration presets

Integrations let the same workflow use your team’s issue tracker and monitor its CI runs. A preset
is a ready-made integration: you select it by name and supply details such as your Jira project
or Jenkins job. See the [integration preset catalog](integration-presets.md) for what each
integration supports.

Set `tracker.adapter` or `ci.adapter` in `.dev-rover/config.jsonc` and supply its `options`. Your
options override the preset defaults. For MCP-backed presets, set up the server and authentication
in OpenCode; `options.server` is the name you gave it there. Keep credentials out of shared
dev-rover config files and run `/dev-rover doctor` after making changes.

Set `ci.adapter` to `"none"` to skip CI monitoring. The default `release.adapter` is `"none"`;
use `command` or `skill` to connect an existing release process. Only a stage the plan marks
`[release]` is published: one where a later stage of the same work item builds against the version
just released.

### Local Markdown (`local-md`)

Use `local-md` when you don’t have an external issue tracker. It stores each work item as a
Markdown file with YAML front matter for fields such as `id` and `status`. `/dev-rover init`
sets it up for you. To set or change its options, use the project’s `.dev-rover/config.jsonc`:

```jsonc
{
  "tracker": {
    "adapter": "local-md",
    "options": { "dir": "tasks", "prefix": "DR", "initial_status": "new" }
  }
}
```

All three options are optional; the example shows their defaults. `dir` is relative to the project
unless you give an absolute path.

`local-md` declares no `capture.fields`: Markdown work items have no sprint or assignee to place
them. A non-empty list is a configuration error at load; leave the key out to use `capture`.

### Jira Cloud (`jira`)

To use Jira Cloud for work items, add this to your project’s `.dev-rover/config.jsonc`:

```jsonc
{
  "tracker": {
    "adapter": "jira",
    "options": { "cloudId": "acme.atlassian.net", "project": "APP", "site": "acme.atlassian.net" },
    "states": { "ready": "Ready for Development", "in_progress": "In Progress", "done": "Done" },
    "hierarchy": { "container_types": ["Epic"] }
  }
}
```

- Required: `cloudId` (site UUID, hostname, or URL) and `project` (the key for issues created by `explore`).
- Optional: `server` defaults to `atlassian-jira`; `issue_type` defaults to `Story` for new issues
  with no explicit type; `site` is the hostname used to build issue links.
- `description_format` chooses how work item descriptions travel: `"markdown"` (the default) or
  `"html"`, the Atlassian HTML the Jira editor renders best (panels, task lists). With `"html"`,
  `plan` and `explore` write each section's content as HTML and the calls ask Jira for HTML;
  select an HTML [work item template](#work-item-templates). Reading accepts both forms whatever
  the option says, so switching it on does not lose an existing description. Comments stay
  Markdown, so the dev-rover markers are untouched.
- Map the rover's states to your Jira status names with `tracker.states`. Use the name Jira stores
  (the untranslated one, the same for every account): dev-rover resolves it to the status id, so
  the configuration keeps working when an account displays the status in another language, and
  transitions are selected by destination id rather than by their translated label. A localized
  name works too, for that account only. Set `tracker.hierarchy.container_types` for the issue
  types that hold child work items.
- `capture.fields` declares `parent` (an issue key such as `APP-42`), `assignee` (account ID, email,
  or display name), `sprint` (a sprint name, a numeric sprint ID, or `active`), and the optional
  free-text `board` (a board name or numeric board ID), asked in that order. The answers are sent
  to `createJiraIssue` as `parent`, `assignee`, and `assignToSprint`; `board` is used only to
  resolve the sprint and is never sent. Override the list in the project configuration to ask fewer
  fields or to use per-project sprint names; arrays replace, they do not merge.
- `tracker.options.board` sets a project-level default board (a Scrum board name or numeric ID): it
  applies whenever a capture answer or creation input names no board, and an explicit value wins.
  The same resolution runs for every Jira creation, including `explore` and its containers. Board
  lookup considers the Scrum boards matching `project`; a numeric ID selects that board directly
  and a name must identify one matching board.
- Sprint resolution before `createJiraIssue`: `sprint: "active"` with a board uses that board’s
  single active sprint and sends its numeric sprint ID; without a board it uses the only matching
  Scrum board that has an active sprint, so single-board projects need no extra answer. Without a
  board, an exact sprint name or numeric ID is passed unchanged with no lookup. With a board, the
  name or ID is looked up only on that board and its numeric ID is sent, so a name that exists on
  another board is not accepted and a name that collides across boards resolves on the chosen one.
  A board without a sprint causes no lookup and adds no `assignToSprint`.
- Ambiguous or unmatched resolution stops before `createJiraIssue` is called, so no unassigned issue
  is created: two or more Scrum boards with active sprints name every candidate board (name and ID)
  and require a board; an unknown or duplicate board names the value or candidates; a board with no
  active sprint, multiple active sprints (parallel sprints), or a sprint absent from the chosen
  board names the board and, when relevant, the candidate sprints. When Jira instead creates the
  issue but reports `sprintAssignment.assigned = false`, `capture` reports “sprint not assigned”
  and does not retry.

### GitHub Issues (`github-issues`)

To use GitHub Issues and map the rover’s `ready` state to your own label, add this to your project’s
`.dev-rover/config.jsonc`:

```jsonc
{
  "tracker": {
    "adapter": "github-issues",
    "options": { "owner": "acme", "repo": "app", "state_labels": { "ready": "team:ready" } }
  }
}
```

- Required: `owner` and `repo`. `server` defaults to `github`. Enable the `issues` toolset and the
  `issue_dependencies` feature on the GitHub MCP server. For a remote server, add
  `"X-MCP-Features": "issue_dependencies"` to that server's `headers` in `opencode.json(c)`.
  If the header already exists, append `issue_dependencies` to its comma-separated list. For a
  local server, add `issue_dependencies` to `GITHUB_FEATURES`.
  Run `/reload` and `/dev-rover doctor` to check that OpenCode exposes the required issue,
  comment, and dependency tools. The preset needs write access, not a read-only server.
- `state_labels` overrides individual label names. Defaults are `status:draft`, `status:ready`,
  `status:in-progress`, `status:in-review`, and `status:blocked`; create the labels in the
  repository. An open issue without a state label is treated as `draft`; a closed issue is `done`.
  Transitions to `done` close the issue.
- Use `tracker.states` with matching `state_labels` keys for custom state names; `done` must
  remain `done`.
- `capture.fields` declares `assignee` (a GitHub login, sent as `assignees` when the issue is
  created) and `milestone` (a milestone title, sent as `milestone`). Any other declared key is a
  configuration error at load, because the GitHub Issues adapter consumes only those two.
- `milestones` maps the milestone titles a capture may name to the numbers `issue_write` wants,
  such as `{ "Release 1.0.0": 2 }`; the number is the one in the milestone’s URL. A title missing
  from the map fails at creation, naming the ones declared. Pair a title with a
  `capture.fields` entry for `milestone`, typically with a `default`, to place every issue there.
- The issue type is read from `issue_type`, the field the GitHub server sends, falling back to an
  older `type` as a string or `{ "name": … }`. List the types that hold child work items in
  `tracker.hierarchy.container_types`; the type also selects the `plan.templates` template, so a
  `Bug`-typed issue is planned with the bug template.

### Jenkins (`jenkins`)

To monitor Jenkins multibranch jobs, add this to your project’s `.dev-rover/config.jsonc`:

```jsonc
{
  "ci": {
    "adapter": "jenkins",
    "options": { "pipelines": ["Platform/{repo}", "Sonar/{repo}"], "search_if_no_match": true, "poll": 60 }
  }
}
```

- Required: `pipelines`, the multibranch job paths without the branch. `{repo}` and `{owner}` stand
  for each repository’s `origin`, so one rule serves every repository. CI is green only when every
  job is green on the pushed commit; the log of a red one is named after it.
- `search_if_no_match`: when a job of the rule doesn’t exist, dev-rover looks for the multibranch
  job whose configuration builds the repository’s `origin`. Whatever it finds, or the job you type
  when it finds nothing, is offered for saving when the run starts, like the checks.
- A repository whose jobs don’t follow the rule lists them under `ci.options.pipelines` in its
  `.dev-rover/repo.jsonc` (or in `.dev-rover/repos/<repo>.jsonc` of the project).
- Optional: `server` defaults to `jenkins`; `poll` defaults to 60 seconds. Set
  `run.ci.queue_timeout` and `run.ci.run_timeout` to control how long to wait.

### GitHub Actions (`github-actions`)

To monitor GitHub Actions, add this to your project’s `.dev-rover/config.jsonc`:

```jsonc
{
  "ci": { "adapter": "github-actions" }
}
```

- `owner` and `repo` come from each repository’s `origin`; set them only to override it. `server`
  defaults to `github`; `poll` defaults to 30 seconds. Enable the `actions` toolset on the GitHub MCP
  server and use `run.ci.queue_timeout` and `run.ci.run_timeout` to adjust the wait.
- `pipelines` defaults to `"triggered"`: every workflow run the push started for the commit must be
  green. dev-rover takes the set as complete once all its runs have finished and one more look
  finds no new run. To wait for some workflows only, list their files: `["ci.yml", "codeql.yml"]`.
  They must run on pushes to the monitored branches.

The remote GitHub MCP does not expose the `actions` toolset by default. If `doctor` reports missing
tools for this preset, add the following entry under `mcp.servers.github.headers` (replace `github`
if you configured a different server name):

```json
"X-MCP-Toolsets": "context,issues,pull_requests,repos,users,actions"
```

Edit the `opencode.json` or `opencode.jsonc` that defines the server: check the project root, its
`.opencode/` directory, or `~/.config/opencode/` for the global configuration. If you already set
this header, append `actions` to its list instead of replacing it. For a local GitHub MCP server,
add `actions` to `GITHUB_TOOLSETS` or `--toolsets` instead. Then run `/dev-rover doctor` again.

## Writing an extension

An extension connects a tool or release process that the bundled presets don’t cover. As described
in [Adapt it to your needs](../README.md#adapt-it-to-your-needs), you can do this without changing
dev-rover’s source or adding workflow phases. The supported adapter contracts are **issue tracker**,
**CI**, and **release**.

### Map an existing MCP tool or CLI

Suppose your company runs builds on an internal CI service. After pushing a commit, you want the
rover to wait for **that commit’s build** before closing the issue, rather than assume the latest
green build is yours. Your team already has an `internal-ci` CLI that can look up a build by
commit, so you only need a mapping.

Save this preset in the project at `.dev-rover/adapters/internal-ci/preset.jsonc`. It tells the
rover which command to call and how to translate the CLI’s JSON fields into the fields it expects.
In this example, the CLI returns an array (empty if the build hasn’t appeared yet) with `state`
values `queued`, `running`, or `completed`, and an `outcome` such as `success` or `failure`.

```jsonc
{
  "port": "ci",
  "extends": "command",
  "options": {
    "poll": 15,
    "operations": {
      "find": {
        "run": "internal-ci runs --commit {sha} --json",
        "map": { "id": "buildId", "sha": "commit", "status": "state", "result": "outcome" }
      }
    }
  }
}
```

Select it in the project’s `.dev-rover/config.jsonc`:

```jsonc
{
  "ci": { "adapter": "internal-ci" }
}
```

If the service has an MCP server instead of a CLI, use `"extends": "mcp"`, set `options.server`,
and replace `run` with a `tool` and its `args`. Use `select` and `map` (JSONata expressions) to
reshape responses, or `steps` when an operation requires more than one call. CLI operations receive
their input as JSON on stdin by default and can return JSON on stdout.

### What each operation answers

A preset must answer the shapes below, under the names each port reads. A key you omit is left out
of the answer; a key with the wrong type stops the operation, which names it. `select` and `map`
reshape whatever the tool or command returned into these shapes.

**Tracker** ([contract](../src/adapters/tracker-ops.ts))

| Operation | Receives | Answers |
|---|---|---|
| `fetch` | `id` | `{ id?, title, type?, status, url?, description, acceptance_criteria?, parent?, blocked_by? }` |
| `children` | `id` | the same shape, as a list |
| `create` | `type`, `title`, `description`, `parent`, and every capture answer | `{ id, status?, url? }`; `id` is required |
| `update` | `id`, `title`, `description`, `parent` | nothing |
| `link` | `from`, `to`, `kind` | nothing |
| `transition` | `id`, `state`, and `state_id` when resolved | nothing |
| `comment` | `id`, `marker`, `body` | `{ url? }` |
| `comments` | `id` | a list of `{ body }` or of strings, oldest first |
| `status_id` (optional) | `id` | `{ id }` |
| `state` (optional) | `state` | `{ id }` |
| `boards` (optional) | — | a list of `{ id, name, type }`: the Scrum boards matching `options.project` |
| `sprints` (optional) | `boardId` | a list of `{ id, name, state }`: the sprints of one board |

When a tracker preset declares both `boards` and `sprints`, `create` resolves the Jira sprint
placement before running the `create` operation, as described in
[Jira Cloud](#jira-cloud-jira): `sprint` and `board` are consumed by that resolution and a failed
lookup stops before the write.

### Paginate a collection

A step can declare an optional `pagination` object, for a tool or command whose collection answer
is split across pages. The declaration names dot paths: `items` is the page's item array in the
answer, `offset` its current start offset, `total` the total item count, `last` the last-page flag,
and `arg` the request argument where the next page's start offset is written. For example, the
Atlassian MCP `executeRead` tools return `{ data: { values, startAt, total, isLast } }` and take the
next offset in `inputs.startAt`:

```jsonc
{
  "pagination": {
    "items": "data.values",
    "offset": "data.startAt",
    "total": "data.total",
    "last": "data.isLast",
    "arg": "inputs.startAt"
  }
}
```

When the first answer carries the `items` path, the runner requests successive pages with an
advancing offset, stops on `last: true`, on `startAt + values.length >= total`, or on an empty page,
and flattens every page's items before the step's `select` and `map` run. A non-array `items` value,
a missing or non-numeric offset, or a repeated or non-advancing `startAt` is a hard operation
error, never an empty or partial list. An answer that does not carry the `items` path passes
through unchanged to `select` and `map`, so legacy single-page shapes keep working. A step without
`pagination` still makes exactly one call.

**CI** ([contract](../src/adapters/ci-ops.ts))

| Operation | Receives | Answers |
|---|---|---|
| `find` | `repo`, `sha`, `branch`, `pipeline` | the runs of that branch: `[{ id, sha?, status, result?, url?, name? }]` |
| `find_all` (optional) | the same | every run of the branch, whatever the pipeline |
| `status` (optional) | `run` | one run, the same shape |
| `logs` (optional) | `run` | the log text |

`status` is `queued`, `running` or `completed`; any other value is read as running.

**Release** ([contract](../src/adapters/release.ts)), for an `mcp` mapping

| Operation | Receives | Answers |
|---|---|---|
| `publish` | `taskId`, `repo`, `leg`, `mainBranch`, `params`, `worktree`, `sha`, `options` | `{ status: "published" \| "failed", summary, artifacts, url?, notes? }` |
| `check` (optional) | the same without `sha` and `worktree` | `{ ok, reason? }` |
| `preview` (optional) | the same as `check`, plus `worktree` | text, or `{ preview }` |

A release `command` takes `options.publish` and optional `options.check` and `options.preview` as
shell commands; a release `skill` takes `options.skill`, the name of an installed skill. Both read
their input as JSON on stdin and answer on stdout, as their code documents.

### Example: an operation with more than one call

The bundled Jira preset creates an issue with one call. Say a team wants every new issue assigned
to whoever runs the rover, not only when the capture form was filled: the operation needs the
`accountId` of that account first, because Jira does not accept an email or a display name.

Only `create` changes. Everything else the preset maps is kept, because objects merge by key and
only the `steps` array replaces — including the preset's `select` and `map`, which still shape the
last step's answer into the `{ id, status }` the tracker contract asks.

```jsonc
{
  "tracker": {
    "adapter": "jira",
    "options": {
      "operations": {
        "create": {
          "steps": [
            {
              "tool": "executeRead",
              "args": { "name": "atlassianUserInfo", "cloudId": "{options.cloudId}" },
              "as": "me"
            },
            {
              "tool": "createJiraIssue",
              "args": {
                "cloudId": "{options.cloudId}", "projectKey": "{options.project}",
                "summary": "{title}", "description": "{description}", "parent": "{parent}",
                "assignee": "{= assignee ? assignee : me.data.accountId }",
                "assignToSprint": "{= sprint ? sprint : 'active' }"
              }
            }
          ]
        }
      }
    }
  }
}
```

| Piece | What it does |
|---|---|
| `as: "me"` | saves the first call's raw answer for the next step; the MCP server wraps it in `data` |
| `{parent}` | a plain template: an absent value drops the argument instead of sending an empty string |
| `{= … }` | JSONata, used where the fallback is conditional: an explicit answer wins, otherwise the account or the active sprint |
| `{options.cloudId}` | an option of the preset, read from the project’s configuration |

A step’s `tool` is a tool of the server the preset names in `options.server` — here the
`atlassian-jira` MCP server. Two things to keep in mind. The read runs on every creation, even when `assignee` is already filled,
because an operation has no conditional step. And the account it resolves is the one behind the MCP
connection, which may be a service account rather than the person at the keyboard.

### Write a script adapter

Say that same project needs both a build and a test pipeline to pass, but the CI service reports
them separately. Use a TypeScript or JavaScript adapter to wait for both results for the same
commit and report one outcome to the rover. To use this approach instead of the CLI mapping
above, put the following in `.dev-rover/adapters/internal-ci/preset.jsonc`:

```jsonc
{
  "port": "ci",
  "extends": "script",
  "options": { "module": "./ci.ts" }
}
```

Put `ci.ts` next to `preset.jsonc`. Export a default factory function,
`(options, context) => ({ ... })`, that returns the methods of the corresponding
[adapter contract](../src/engine/types.ts): `TrackerPort`, `CiPort` (`waitFor`), or `ReleasePort`
(`publish` plus optional `check` and `preview`). In the CI example, `waitFor` receives the
repository, branch, and commit SHA. Return success only once both pipelines pass for that SHA.
Call its optional `onRun({ name, url })` as soon as a pipeline run of that SHA is found, so the run's
card links it while it runs.
The factory can use `context.shell` or `context.callTool(server, tool, args)` in the plugin.
Release implementations should be idempotent for the same repository and commit.

Keep a preset under `.dev-rover/adapters/<name>/preset.jsonc`, or share it via `adapters` in the
project configuration. dev-rover searches the project’s adapters first, then the configured
`adapters` directories or installed npm packages with a `presets/` directory, then its bundled
presets. See the [preset schema](../schema/preset.schema.json).
