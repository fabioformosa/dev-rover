# Changelog

All notable changes to dev-rover are documented here, for someone deciding whether to upgrade. The
format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/). Unreleased work sits under `NEXT-VERSION` until the
release replaces the marker with its version and date.

## [NEXT-VERSION]

### Added

- **Commands, checks and test runs no longer leave leftover processes behind.** Every configured
  command (checks, worktree hooks, command-invoker steps, release operations and connection tests),
  check orchestration and the repository test entry points (`scripts/test-suite.ts`,
  `scripts/test-shard.ts`, `scripts/test-changed.ts`, `scripts/test-budget.ts`,
  `scripts/e2e-build.ts`, `npm run test:web` and `npm run test:e2e:web`) runs as one owned process
  unit: timeout, stop, normal exit or the hard death of dev-rover ends the command together with all
  its descendants before the call resolves. Output, logs, exit codes and timeout/abort reporting are
  unchanged. When cleanup cannot be confirmed the caller reports a failure whose diagnostic names the
  main command's original exit code, so a green result is never shown. Packaged builds include the
  containment helper and need no extra runtime or native dependency.
- **Repos opens the Repositories screen with discovery, checks, hook and per-repository overrides.** The local UI's Repositories section lists the root project repository and every discovered child checkout for single-repository and hub projects with origin, project-relative path, root/child kind, effective and locally detected target branch (read from `origin/HEAD`, current branch or `main`, never a network git call), detected and configured checks with per-check source and override flags, worktree hook values and sources, repository/hub overrides and exact owning-file badges. `GET /api/projects/<projectId>/repositories` and `POST /api/projects/<projectId>/repositories/preview` return the read model and an in-memory candidate built from draft property edits (including discovery rescans) without writing or executing hooks, checks, adapters or commands; malformed child/hub files stay scoped to that repository while others remain inspectable, problems link to editable settings or name read-only layers, and unsafe selectors, escaping/absolute/symlinked discovery roots and traversal write targets return structured 4xx errors without touching files. Discovery roots/depth/skip/exclude/descend/aliases, target branch, merge-mode override with tightening validation, checks, worktree hook and other repository-schema overrides edit the shared draft with undo/redo/discard and immediate effective provenance: default repository-scoped edits write `.dev-rover/repo.jsonc`, explicit Edit hub override mode edits `.dev-rover/repos/<repo>.jsonc` for children, reset removes the edited layer's value/check entry (showing any remaining lower-layer source) without materializing inherited values, checks merge by id over detected/hub/repo layers with explicit overrides only and `checks: []` disabling all while removing the key restores detected checks, and multi-file review/save shows every affected file with exact JSONC-preserving diffs, revision checks, 409 draft preservation and post-save reload.
- **Doctor view with actionable findings and a header health badge.** The doctor rules now live in the shared application service (`src/application/doctor.ts`) used by `/dev-rover doctor`, setup diagnostics and the local UI, keeping CLI lines and the numbered **What do I do now?** rows unchanged while adding a structured `message` and an optional validated navigation `target` to each finding. `GET /api/projects/<projectId>/diagnostics` runs the shared rules over a fresh discovery snapshot (models, skills, MCP tools and capability probe statuses) and returns `{ generatedAt, findings, counts, discovery }`; findings carry severity, area, message, suggested action and an optional logical target (screen, section, configuration property, repository - never filesystem paths), counts come from doctor findings only, and all free text is redacted with resolved substitutions and credential-like values. `POST /api/projects/<projectId>/diagnostics/refresh` re-queries discovery before doctor. Unconfigured projects and configurations that fail to load return `200` with an actionable report from the existing project-failure rules instead of `5xx`; unknown or unavailable projects return `404`, malformed requests `400`, non-matching methods `405`, and the endpoints require the session cookie and Host/Origin checks. The Doctor screen matches the mockup with blocking errors separated from warnings, area labels, messages, suggested actions, a clean no-problems state, loading and error-with-retry states, a Re-run control, and two separate informational discovery panels for integration availability and missing prerequisites that never alter doctor findings or badge counts. Findings with a target navigate through the shared shell route and focus parameter: All settings focuses and expands the matching property (selecting the repository and Repo tab when applicable), while targets on the not-yet-built Connect, Repos, Workflow and Work items screens fall back to All settings focused on the same property; findings without a target show only their action text. The header health badge is visible across screens, shows a neutral/loading state until the shared revision-keyed TanStack Query diagnostics cache answers, then reflects the current error and warning counts, updates after Re-run, and refreshes after a configuration save through the post-save invalidation hook (`invalidateDiagnosticsAfterConfigSave`) without a page reload or background polling.
- **Connect opens the Discovered in OpenCode panel with environment discovery.** `GET /api/projects/<projectId>/discovery` returns a fresh typed snapshot of MCP servers (neutral connection status, sign-in state only where the host reports it, tool names, required-by context and redacted errors), installed agent skills with required/missing flags, model providers/models with configured default drive-mode and router references marked offered or not, and structured prerequisite items with actionable guidance for adapter resolution, tracker/CI/forge/release MCP tools, required and release skills, drive-mode/router models and failed env/file substitutions. `POST /api/projects/<projectId>/discovery/refresh` re-queries the host and returns a new snapshot with an updated `generatedAt` without restarting the plugin; concurrent in-flight GET/refresh calls for one project coalesce into one host query run and the next call starts a new run. Missing or throwing host capabilities isolate per-section `unavailable`/`failed` states while other sections stay `ok`; a configuration load failure still returns the environment sections and reports `prerequisites` failed with redacted guidance; unknown projects return `404` and malformed requests `400`. Snapshot schemas are strict and minimal, never exposing MCP configuration, tokens, skill content/paths or provider settings, and all free text is redacted. The shared prerequisite evaluator now backs both discovery and `/dev-rover doctor` without changing doctor's existing report text, findings or tests, and discovery performs no subprocess or network probe (`gh auth status` stays in doctor). The panel shows MCP servers/status/tools/guidance, skills with install guidance, models with unavailable-model guidance, the missing-prerequisite list with actions, last-refreshed time and a Refresh button disabled while in flight; sign-in and credential controls stay in OpenCode `/mcps`, while Connect adds integration editing, badges and safe connection tests on top of this snapshot.
- **Connect configures integrations from the shared catalog with safe connection tests.** The local UI's Connect screen shows Tracker, Forge / git hosting, CI and Release cards from `GET /api/projects/<projectId>/integrations/catalog`, which lists every built-in adapter and every preset discovered from `.dev-rover/adapters/`, configured `adapters` locations and the bundled presets; configured preset locations that are missing or unusable appear as read-only problems linking to All settings. Built-in and bundled option keys carry server-owned metadata (label, help, control, type, constraints, requiredness, preset default, credential/sensitive flags, conditionals, MCP server/tools and safe-test capability), while custom preset fields are inferred from its `preset.jsonc` options and description. Fields and conditionals render only from that catalog; switching adapter replaces fields immediately and resets that port's `options` in the shared draft as one undoable action when the project layer owns them (another layer's options block the switch with an inline link to All settings instead of carrying stale options over), reset-to-inherited removes the explicit project-layer option, nested redacted credential leaves stay untouched when their siblings are edited, and the always-available raw JSON editor edits only `tracker`, `forge`, `ci` and `release` `.adapter`/`.options` keys in project `.dev-rover/config.jsonc`. Validation and save preview use the existing config-edit candidate checks plus adapter resolution and option validators, reporting missing required options, invalid JSON, unknown keys and adapter failures inline without executing commands, scripts, modules or hooks; saves still go through review-and-save with atomic writes and `409` conflict handling. Credential-like values, references and resolved substitutions (including preset `{env:...}`/`{file:...}` values) are masked everywhere, validation issues and connection-test results included, and untouched values/substitutions are preserved across edits and raw JSON changes. `POST /api/projects/<projectId>/integrations/test` tests the unsaved draft in memory and runs only safe read-only checks: one work-item read for bundled `local-md`, `jira` or `github-issues` trackers without module/operations overrides (through the host's MCP tool caller wired from the OpenCode tool context, so bundled Jira and GitHub Issues reads reach only read tools), discovery MCP server/tool checks, GitHub origin plus fixed `gh auth status --hostname github.com` with `GH_PROMPT_DISABLED=1` and a 15 s timeout, and release-skill presence, otherwise validation-only guidance; results are redacted and never mutate external systems. Each card badge is derived from the shared discovery snapshot plus the draft-resolved adapter/server with the states Ready, Needs setup, MCP unavailable, Missing tools, Auth needed, Not configured and Unknown/unsupported, recomputed locally on draft changes; Refresh updates badges, the OpenCode discovery pane and last-refreshed time. The setup wizard and doctor share the same safe tracker-test guard and required-tool checks and keep their existing output and tests.
- **All settings shows effective configuration, defaults and provenance read-only.** The local UI's All settings screen reads `GET /api/projects/<projectId>/config` (optional `?repo=<name>`, resolved server-side by repository name, never a path) and renders the four layer tabs Global, Project, Local and Repo as provenance lenses over the full grouped inventory. Every supported config and repository setting shows its effective value, default baseline, exact source, type, allowed values, constraints, consequences, deprecation note and conditional visibility evaluated by the server, plus whether it is explicitly configured, explicitly set to its default, inherited, removed by an explicit null or overridden by a higher-priority layer. Expanding a row shows the ordered provenance chain, examples and workflow relationships; search filters the active tab inventory. Projects without `.dev-rover/config.jsonc` still show the defaults inventory with setup guidance, hubs list their repositories and prompt for an explicit selection on the Repo tab (showing detected checks < hub override < repository file once chosen), secrets resolved from credentials or substitutions stay `[redacted]` in values, provenance and errors, and invalid files return `422` with redacted property-level issues while unknown projects/repositories return `404` and unsafe selectors `400`.
- **All settings now edits configuration in a safe draft with live preview and confirmed save.** On the Project and Repo tabs, metadata-driven controls edit project, selected repository and hub override properties in a local draft with undo, redo, discard and reset-to-inherited; Global and Local layers stay read-only provenance sources. Each change previews the effective-from-draft configuration, provenance, validation through the real configuration loader and command-influencing warnings without writing or running anything, ignoring out-of-order preview responses as you type. Review and save lists every affected file with base/new SHA-256 revisions and exact diffs, blocks invalid or unchanged drafts and requires explicit confirmation. Saving preserves comments, indentation, line endings, unrelated properties, environment/file references and explicit default values, writes atomically through a serialized queue, detects external edits with HTTP `409` and offers reload plus fresh preview and re-confirmation, and reports partial multi-file failures per file without rolling back or silently retrying. Unconfigured projects offer an explicit Create initial configuration flow that writes the existing scaffold and adds `.dev-rover/config.local.jsonc` to `.gitignore` only when absent; after a successful save the configuration reloads, the draft clears and doctor findings appear.
- **`/dev-rover-ui` opens an embedded local UI on a loopback-only server.** Run it in any session
  with no arguments or flags: the first call lazily starts one HTTP server bound to `127.0.0.1` on
  an OS-assigned port, prints a complete one-time sign-in URL with a short-lived fragment token and
  opens your default browser best-effort, without starting a model turn. The authenticated browser
  shell ships inside the package, removes the fragment before exchanging it for an `HttpOnly`,
  `SameSite=Strict` session cookie, and shows the active project and server version alongside the
  navigation rail: Projects, Workflow, Work items, Connect, Repos, All settings and Doctor open
  placeholders that arrive in later slices, Sessions and Inbox are disabled future entries, and
  Docs/GitHub open externally. Light and dark themes follow the system preference and persist a
  local toggle; the shell includes a skip link, landmarks, visible focus, `aria-current` and
  keyboard navigation. Requests are protected by exact Host/Origin checks, a self-only CSP, frame
  denial and safe static serving from the packaged `dist/ui`; plugin disposal closes the server and
  invalidates tokens and sessions. No configuration is needed to open the shell.
- **Projects home, personal project registry and top-bar project switcher.** The Projects screen
  opens on an empty state with a typed-path form and a Choose a folder action backed by the host's
  native folder dialog, lists your local Git repositories and multi-repository hub folders with a
  filter by name or path, shows single-repository versus hub details (repository count, maximum
  discovery depth and whether `.dev-rover/config.jsonc` exists — presence only, never its contents),
  and removes entries after a confirmation without touching files on disk. The personal list lives
  in `$XDG_CONFIG_HOME/dev-rover/projects.json` (`~/.config/dev-rover/projects.json` when
  `XDG_CONFIG_HOME` is unset), is written atomically, survives server restarts and browser reloads,
  and avoids duplicates by canonical path; a malformed registry reports an explicit error instead
  of being overwritten. The active project is persisted in the registry, selected only by registry
  id, and re-validated server-side on every use: a stale or missing folder is reported explicitly
  without silently switching to another project, and removing it clears the selection. The top bar
  also renders an unsaved-changes indicator hook for upcoming configuration editing and a neutral
  health-badge placeholder.

- **Workflow designer driven by the real configuration.** The local UI's Workflow screen reads
  `GET /api/projects/<projectId>/workflow` and `POST /api/projects/<projectId>/workflow/preview`
  (optional `?repo=<name>`) and draws the current draft across five tabs - Run, PR review, Plan,
  Capture and Explore - with lanes, ordered and conditional/off steps, feedback loops, real
  retry/budget values and validation messages from the existing loader. Selecting a step opens
  metadata-driven controls for real configuration keys (`vcs.*`, `checks`, worktree hooks,
  `run.*`, `release.*`, `ci.*`, `forge.*`, `plan.*`, `explore.*`, `tracker.states`,
  `tracker.language`, `tracker.options.capture.fields`, `drive_mode.*`, `router.model`,
  `escalation.*`), writing into the shared draft so side-panel and All settings edits, undo and redo
  redraw immediately without saving; controls without a real key are read-only explained, and
  unsupported mockup controls are absent or disabled with an explanation. Run shows branch/worktree
  setup, development, local checks, independent reviewers, push, branch CI, the human checkpoint,
  merge or pull request, target push, target CI, release and cleanup, with loops for failed local
  checks, reviewer findings, branch CI failures and target CI recovery. The human checkpoint adds,
  removes and moves `run.human_review_point` (`never`, `before-push`, `before-merge`) only among
  valid positions - before-push requires local merge mode - highlights valid slots, rejects invalid
  drops with the real reason and shows the multi-leg `run.legs` rules (`halt` gates every leg at
  before-merge even when `never`; `nonstop` lets the first leg's answer cover the route). A
  provenance lens distinguishes explicit, inherited, detected and default values from server
  metadata and resetting removes the project override. Unconfigured projects start from local
  branch (`vcs.merge.mode: "local-merge"`, `vcs.push_branch: false`), pushed branch
  (`vcs.merge.mode: "local-merge"`, `vcs.push_branch: true`), pull request
  (`vcs.merge.mode: "pull-request"`, `vcs.push_branch: true`, `forge.adapter: "github"`), start from
  defaults (only `$schema`, no project overrides, blocked until `tracker.adapter` is set) or blank
  workflow (only `$schema`, blocked until `tracker.adapter` is set), all through draft preview and
  save, including when a creation draft started in Workflow is completed from All settings; invalid
  workflow combinations such as pull request without publishing or a PR-capable forge, or branch CI
  without publishing, are explained and cannot be saved. Workflow responses keep credentials and
  resolved substitutions `[redacted]` in capture fields, provenance and model summaries. Tabs,
  steps and checkpoint moves are keyboard accessible with live announcements and reduced-motion
  styling.
- **Rehearse a run from the Workflow screen without starting a run.** A Rehearse a run drawer
  simulates one work item from the current unsaved draft (`run.*`, `vcs.*`, `ci.*`, `forge.*`,
  `release.*` included) and plays the result locally; it starts no run, calls no model, Git, forge,
  tracker, CI or release service, writes or saves no file and persists no rehearsal result. The
  local server adds `GET|POST /api/projects/<projectId>/rehearsal/catalog` and
  `POST /api/projects/<projectId>/rehearsal/simulate` beside the workflow routes, reusing the
  candidate-draft loader and `workflowProblem` validation with no fallback to persisted
  configuration. Four in-memory route fixtures (`single-repo`, `multi-repo-leg`, `multi-leg-after`
  with `(after ...)` fork and join, `release-leg`) and ten scenarios (`happy-path`,
  `local-checks-fail`, `reviewer-findings`, `branch-ci-fail`, `target-ci-fail`, `approval-stop`,
  `waiting-manual-pr-merge`, `budget-check-fixes`, `budget-dev-turns`,
  `budget-target-ci-fixes`) are listed by the server. Each timeline uses discrete logical ticks
  with no timestamps or wall-clock durations; one engine step or retry attempt occupies one tick,
  parallel legs and repositories active together share a tick, active node and feedback-loop edge
  ids match the workflow designer's model, and identical inputs return deeply equal timelines. The
  simulation mirrors the engine: setup, development, local checks with their own
  `run.max_check_fixes` budget, review with `run.review_gate` selecting 0/1/2 actionable findings,
  branch CI sharing `run.max_dev_turns`, merge or pull request with manual agreement in ordinary
  scenarios, target CI recovering only in local-merge mode with `run.ci.on_red_main: fix-forward`
  and `run.ci.max_fix_turns`, `[release]` legs only with a configured `release.adapter`, gate
  placement for single-leg, multi-leg `run.legs: halt` and `nonstop`, and stop propagation where
  sibling legs finish the in-flight step. An invalid draft blocks rehearsal with property-level
  `source`/`path`/`message` issues while keeping the catalogs visible, disabled and selected; an
  inapplicable fixture, scenario or combination stays visible and disabled with a structured
  reason and a link to the setting to fix (`release.adapter`, `run.local_checks`, `run.reviewers`,
  `ci.adapter`, `run.ci.run_on`, `vcs.push_branch`, `forge.adapter`, `vcs.merge.mode`,
  `run.human_review_point`, `run.legs`). The drawer loads the catalogs from the server, defaults to
  `single-repo` and `happy-path` paused at tick 0, and offers keyboard-accessible Play, Pause,
  Resume, Replay and Close with reduced-motion-safe playback, active-step and feedback-loop
  highlighting on the diagram and in the timeline log (with leg and repository context), retry and
  budget counters, and the final outcome: done, stopped with the engine reason, or waiting for a
  manual pull-request merge. Editing the draft stops playback and marks the timeline stale; Replay
  refreshes it from the current draft, and closing cancels playback, in-flight requests and local
  state without touching the draft.
- **Work items configures lifecycle state mapping and work-item templates in the local UI.** The
  new Work items screen has Lifecycle and Templates tabs over the shared draft. Lifecycle maps the
  six real logical states (`draft`, `ready`, `in_progress`, `in_review`, `done`, `blocked`) to
  tracker state names, showing explicit `null` as comment-only and distinguishing inherited values,
  with separate controls for `tracker.entry_states`, `tracker.finished_states`,
  `explore.target_state`, `plan.entry_states` and `plan.target_state`, read-only `explored` and
  `planned` derived steps, free-text inputs that suggest the configured `tracker.states` values,
  an explicit note that the selected integration cannot enumerate statuses, the effective tracker
  adapter explained from the shared catalog, and disabled mockup-only modes with reasons. Loader
  errors (`plan.target_state` outside `tracker.entry_states`, `explore.target_state` outside
  `plan.entry_states`, blank `tracker.states.done` or no usable done/finished state) appear per
  property and block save until fixed. Templates lists the eight shipped built-ins read-only and
  every project Markdown file under `.dev-rover/` (including files outside `templates/`) with paths,
  usage and revisions, previews draft Markdown server-side with the real parser (preamble and
  section guidance, order, required/optional, acceptance-criteria and route markers, `TemplateError`
  and missing-acceptance-criteria errors for templates referenced by `plan.templates`), and creates new templates only at
  `.dev-rover/templates/<safe-name>.md`, rejecting traversal, symlink escapes and collisions.
  Override copies a built-in to the project and re-points every referencing `plan.templates` or
  `explore.templates` key in the same preview and diff; reset re-points keys back and deletes only
  unreferenced files, keeping still-referenced ones and listing their references; deleting a
  referenced custom template is refused. Assignment controls edit the real `plan.templates` keys
  (including the required `*` fallback, type-specific `null` removal and reset) and
  `explore.templates.container|item` without materialising defaults, preserving JSONC comments and
  unrelated keys. The config-edit preview and save APIs accept template file additions,
  modifications and deletions with per-file revisions: review shows every affected JSONC and
  Markdown file with exact diffs, requires explicit confirmation, validates the whole candidate
  through the loader and parser before writing, writes atomically and serially, returns HTTP 409
  naming a stale config or template file while preserving the draft for reload and reapply, and
  reloads effective configuration plus doctor after saving. It never changes shipped templates or
  mutates the tracker. New endpoints: `GET /api/projects/<projectId>/work-items/lifecycle`,
  `POST .../work-items/lifecycle/preview`, `GET|POST .../work-items/templates`, `POST
  .../work-items/templates/preview`, `.../override`, `.../reset` and `.../remove`.
- **`/dev-rover plan <container> --auto` now plans the container's eligible direct sub-issues one after another.** Instead of refusing a container, automatic planning runs each eligible direct child through the unchanged per-sub-issue automatic plan in the same session, with a fresh questioner/answerer pair per child and the container left untouched. Children already finished, themselves containers, already carrying a `[dev-rover] Planned` comment, with an active run, or outside `plan.entry_states` are skipped with a reason, and eligible children follow their `blocks` dependency order. A read-only opening notice lists the eligible order and skipped children before any dialogue; a declined approval gate, a stop at the exchange cap or an error stops the batch and lists the remaining children as `not started after a stop`, with a read-only final report grouping planned, stopped, not started and skipped children. Plain `/dev-rover plan <container>` is still refused, and a container-type item with no children keeps its ordinary single-item plan. Remaining sub-issues can still be planned individually later.

### Changed

- **Repository checks replace derived and hub checks by default, with per-id merging as an explicit opt-in.** Repository checks merge by id across detected, hub and repository layers only when the repository opts into merge mode. In `.dev-rover/repo.jsonc`, an explicit `checks` array is the repository's complete contract unless it sets `"checks_mode": "merge"`: the default `"replace"` drops derived and hub checks, `"merge"` keeps the existing per-id merge over them (a matching id replaces that entry in place and a new id appends), and `checks: []` disables all checks in either mode. An absent `checks` key inherits lower layers regardless of `checks_mode`. `checks_mode` is accepted only in `.dev-rover/repo.jsonc` and is rejected in user, project, local and hub override files; hub overrides always merge by id over derived checks. Repository read model, preview, configuration catalog and provenance report the effective mode, checks and per-check sources. The Repositories UI edits the complete effective check list in replace mode (writing `checks: []` when the last check is deleted), keeps explicit per-id overrides in merge mode and for hub overrides, and restores inherited checks when the `checks` key is removed.
- **`run.max_dev_turns` now accepts up to 20** instead of 10, so long review-driven rework cycles can
  be configured without a project limit.

### Fixed

- **Contained commands, worktree hooks and check runs now start inside OpenCode**, where dev-rover
  runs in the OpenCode host process rather than under Node. The containment launcher was started with
  the host executable, so it never ran and every contained command failed with a cleanup diagnostic.
  It now uses a Node.js executable: the current one when dev-rover runs under Node, otherwise the
  first `node` found on `PATH`.
- **The Add-project folder picker on Windows now opens the modern Explorer-style Common Item Dialog and explains when another dialog is still open.** `POST /api/folders/pick` invokes a fixed non-shell PowerShell helper for `IFileOpenDialog` with `FOS_PICKFOLDERS` and returns the selected absolute path or a cancelled result; cancelling never opens another dialog, while a modern helper that cannot start or fails before showing falls back once to the legacy Windows Forms `FolderBrowserDialog`, and when both fail the existing `503 PICKER_UNAVAILABLE` inline alert leaves the typed-path fallback usable. The one-dialog-at-a-time contract and disposal termination are unchanged; when the UI receives `409 PICKER_BUSY` it immediately shows an inline message explaining that a folder dialog is already open and to finish or close it and try again, never retries automatically, re-enables Choose folder after the failed request and lets the user retry manually, including after closing and reopening the modal while the first dialog process is still pending.
- **Local UI adding a project no longer crashes or reloads the plugin, and the native folder dialog replaces the in-browser picker.** Project inspection now runs in a bounded worker thread off the OpenCode plugin event loop with entry and time budgets plus cancellation on disposal, so adding a valid single repository or hub, a missing or non-directory path, an unreadable or non-repository folder, or a huge/deep tree returns either a normal add response or a structured `400 VALIDATION_ERROR` while the UI server stays reachable and `/dev-rover` remains registered and undisposed; the regression suite covers the blocking scan, bounded large/deep trees and plugin lifetime. The in-browser folder list, `GET /api/folders/browse`, `POST /api/folders/suggestions`, folder-id targeting and their schemas/tests were removed (both routes now answer the structured unknown-route `404`, and inspect/add accept `{ path }` only). The Add-project modal offers Choose folder through the new authenticated loopback `POST /api/folders/pick` endpoint, which requires the session cookie and exact Host/Origin, accepts no path or command input, allows one dialog at a time (`409 PICKER_BUSY`), opens fixed non-shell OS dialogs (Windows PowerShell Common Item Dialog `IFileOpenDialog` with `FOS_PICKFOLDERS` and the legacy Windows Forms `FolderBrowserDialog` only as a pre-display fallback, macOS `osascript` choose folder, Linux `zenity` or `kdialog`), returns a selected absolute path or a cancelled result, rejects unsupported/headless/missing-helper/failing environments with `503 PICKER_UNAVAILABLE`, and terminates an open child dialog on server disposal; after selection the modal shows the existing inspection details and waits for explicit Add project confirmation, while Cancel changes nothing and the typed-path fallback stays usable with inline alerts. On bootstrap failure or any later API query or mutation failing with `NETWORK_ERROR`, the React shell replaces the interactive shell with a full-screen `role="alert"` `Local server unavailable` state explaining that the server stopped or the OpenCode plugin reloaded, instructing the user to run `/dev-rover-ui` again and open the fresh sign-in link, with a Retry button that re-runs session bootstrap and never leaves stale data presented as live, while the `401` session-expired state stays unchanged.
- **Declared checks are read from the task branch under review** on every check and review round,
  instead of the main checkout's list read once at startup. A branch, or an alignment merge with
  main, that adds, changes or removes a check in `.dev-rover/repo.jsonc` now runs, records and
  verifies that branch's list: removed or replaced commands leave no green entry behind, an
  unreadable, malformed or invalid check file stops the run before any check or review names the
  file and its validation issues, and launch answers for checks are used only when the branch has
  no check file (otherwise the file wins and a warning says the answers were ignored). Runs whose
  branch declared a different check list from main were affected.

## [0.13.0] - 2026-12-22

### Added

- **Jira capture can disambiguate the active sprint with an optional board.** The Jira preset adds a
  free-text `board` capture field (a board name or numeric board ID) after `sprint`, and
  `tracker.options.board` sets a project-level default; an explicit capture answer or creation input
  wins, and capture, `explore`, and container creation resolve it through the same path. With a
  board, `sprint: "active"` sends that board’s single active sprint numeric ID; without a board it
  resolves automatically when only one matching Scrum board has an active sprint, so single-board
  projects need no extra answer. Two or more boards with active sprints name every candidate board
  (name and ID) and require a board, and an unknown or duplicate board, a board with zero or several
  active sprints, or a sprint missing from the chosen board now fail before `createJiraIssue` is
  called instead of creating an unassigned issue. Without a board, exact sprint names and numeric
  IDs keep their pass-through behavior with no lookup; with a board they resolve only on that board.
  A board without a sprint causes no lookup, and the existing `sprint not assigned` warning remains
  for a successful creation that Jira reports as unassigned, without retrying.

### Changed

- **The multi-leg route board stage notice is now a plain-text dependency diagram.** In the
  session transcript, each leg is one `[leg N] <repos>[ [release]] · <status>` line in route order
  without the delivery summary, and a leg that waits on earlier legs ends in
  ` · after [leg A], [leg B]`. Run cards, `/dev-rover status` and tracker comments keep the
  markdown route table with its Delivers column.

- **`/dev-rover plan <ID> --auto` shows its questioner and answerer as subagents while they work.**
  Each finished helper turn leaves one completed-subagent entry in the plan session with the
  readable question and category (or draft title), or the echoed question, answer and citations,
  followed by the unchanged protocol JSON in a fenced block; rejected retries and draft turns stay
  visible. The reports never enter the plan session's model requests or add model turns. The
  terminal transcript is replaced by one short line naming the work item and its accepted exchange
  count (answered questions plus human interventions); an unreadable log keeps the existing short
  failure line without changing the plan outcome or recording.

- **A reviewer finding with an undeclared `needsCheck` no longer stops a run at review.** The finding
  reaches the coordinator intact; a declared check still runs with the next development turn, while
  for an undeclared command the coordinator either keeps it as a MUST-FIX asking the development
  agent to collect the evidence or drops a reviewer MUST-FIX through `dropped` with a reason. A
  development DONE report may carry optional `evidence` entries (`{ finding, command, result }`) from
  one-off commands not declared in `.dev-rover/repo.jsonc`, exposed to the next round's reviewers and
  coordinator and cleared or replaced by the next development report; unusable entries are dropped
  with a warning.

### Fixed

- **Jenkins builds of subfolder Jenkinsfiles now match the pushed commit.** A multibranch job
  whose Jenkinsfile lives in a subfolder logs `Obtained <path>/Jenkinsfile from <sha>`; the Jenkins
  preset only recognized the root form, so branch CI waited until the queue timeout and failed even
  though the build was green. The preset now accepts both `Obtained Jenkinsfile from <sha>` and
  `Obtained <path>/Jenkinsfile from <sha>`; the exact pushed-commit match and timeout behavior are
  unchanged.

- **The GitHub Issues tracker no longer fails with "issue_read#get_comments did not return a list in
  \"comments\""** against the remote GitHub MCP server. The server sends bare payloads for
  `issue_read` `get`, `get_comments` and `get_sub_issues`; the adapter now accepts both the bare and
  the wrapped shapes while still reporting drift for any other payload. Projects using the
  `github-issues` tracker were affected on their first tracker call.

- **Jira board and sprint lookups now follow paginated `data.values` responses through every page.**
  The operation runner and preset schema accept an optional `pagination` step declaration, and the
  Jira preset opts its `boards` and `sprints` lookups into it, keeping `state: all` for sprints and
  deriving the active sprint from the complete list. Multi-page boards and boards with many sprints
  (for example 84 sprints at 50 per page) now resolve boards and sprints on later pages and detect
  duplicates across pages before creating an issue; a non-array `values` or a repeated or
  non-advancing `startAt` fails before `createJiraIssue` is called. All legacy response shapes
  remain accepted, and operations without pagination keep their single-call behavior.

- **Jira capture no longer stops with "Jira board lookup must answer a list"** when sprint
  resolution runs against a configured board. The Jira preset's `boards` lookup now extracts the
  board list whether the Atlassian tool answers with a bare array, `data.boards`,
  `data.boards.values`, or a top-level `values` array, so capture reaches issue creation instead of
  aborting before any issue is created. Unrecognized responses still fail with the same error.
  Projects using Jira boards with sprint resolution were affected.

## [0.12.1] - 2026-12-19

### Changed

- **0.12.1 replaces the unpublished 0.12.0 release.** Version 0.12.0 was tagged but never
  published to npm; 0.12.1 contains the same OpenCode 2.6.4 support and fixes described under
  0.12.0. Users upgrading from 0.11.0 or older install 0.12.1 directly; no other action is needed.

## [0.12.0] - 2026-12-19

### Breaking changes

- **OpenCode 2.6.4 is the minimum supported version.** dev-rover now uses plugin-created native
  session forms and OpenCode Desktop's Psychoscript plugin API, so older OpenCode releases are no
  longer supported, including the `placement` capture workaround. Upgrade OpenCode to 2.6.4 or newer
  before updating dev-rover.

### Added

- **`/dev-rover pr`: completed steps offer next actions and redo in a restricted turn.** Labels: explain Comment, Go on with the reviewers, Accept, Reject, Redo; review Publish, Decide, Reply, Address, Redo; publish/reply/address Decide, Reply, Address, Redo; decide Redo. `dev_rover_pr` takes key or trimmed, case-insensitive label, runs it same turn, renders offers/drafts/split without writes or charges, and redo re-explains, reruns reviewers, re-renders or reopens verdicts; only `dev_rover_pr` and read-only tools.
- **`/dev-rover plan <ID> --auto`: automatic planning in two stable read-only child sessions (`dev_rover_auto_plan`)**, plugin-store exchanges, read-only transcript after gate or stop.
- **`/dev-rover directions`: persistent project/group/repo guidance, one question at a time. Bullet files `.dev-rover/directions.md`, `.dev-rover/directions/groups/<group>.md` and `<repo>/.dev-rover/directions.md` change only via `dev_rover_directions` after the `dev-rover.directions` gate; declining changes nothing.
- **`directions_group` in repository config**: optional group name (`^[a-z0-9][a-z0-9_-]*$`) joining its directions; other levels reject it. Precedence project → group → repository, no weakening; contradictions stop the human.

### Changed

- **Capture fields open in one native OpenCode form.** When a tracker declares `capture.fields`,
  both bare `/dev-rover capture` (`dev_rover_capture`) and typed `/dev-rover capture <description>`
  ask one field per declaration in declaration order, with its prompt as title, required flag,
  default, values as options and pattern, rendered in TUI and Desktop. Answers reach the approval
  summary and tracker `create` under their keys and empty optional answers fall back to the default;
  an invalid answer is asked again in a new one-field form. Cancelling opens no approval gate and
  writes nothing; aborting the tool call cancels the form and writes nothing; a form failure writes
  nothing and reports the reason. The `placement` tool input and agent-driven question workaround are
  gone.
- **Unified live message grammar.** Live lines and card logs use `<glyph> dev-rover▸ <title> - <fact>`, closed glyphs (`⧗`, no `⏳`) and adapter titles; card blocks show `▶️ <what> · <elapsed>`; control characters become spaces.
- **Message grammar for cards, blocks, action icons.** Cards (`✅` DONE, `⏸️` PAUSED/NOT STARTED, `🟥` other uppercase kinds), capture failures, approvals, parameter notes, route blocks, auto-plan transcripts and setup questions use `<glyph> dev-rover▸ <title> - <fact>`, bodies unchanged below line one; action rows/setup options use monochrome glyphs/`⚠️`/`🟥`, `▸` fallback.

### Fixed

- **The OpenCode Desktop `/dev-rover` help pill works again on OpenCode Desktop 2.6.4.** The Desktop
  contribution is now a zero-build Psychoscript plugin loaded from `./gui-experimental`, with the
  same help content, effective configured values with source or unavailable reason, draft editing
  through the composer without sending, read-only unsafe drafts and `run`-only release parameters;
  it talks only to the local `dev-rover.help` server RPC (`view` and `edit`) and needs no GUI build
  step.
- **`/dev-rover plan <ID> --auto` now interviews before drafting.** The questioner gets plan-phase skills, must report integer `confidence` (0–100, 95+ accepted) with an exchange; refused drafts return the reason, two fail the plan, non-string sections report name and type.
- **Check replay rehashes racy files in one timestamp tick**, keeping the index timestamp so git trusts no stale stats.
- **`/dev-rover run <container-id>` no longer rejects a child whose Route names a repository under `repos.discovery.roots` with "repositories that were not found".** Container runs validated child Routes without the project's discovered repositories, so valid plans stopped for container users.

## [0.11.0] - 2026-12-16

### Added

- **Repository worktree hooks: `worktree` in `.dev-rover/repo.jsonc` or `.dev-rover/repos/<repo>.jsonc`.**
  A repository can prepare and clean up its task worktrees with its own command, keeping stack
  details out of dev-rover: `run` is required, `watch` lists optional repository-relative globs
  (`*` within a segment, `**` across segments, `?` one character), and `timeout` is an optional
  positive duration defaulting to `30m`. Project, user and local configuration reject the key;
  omitting it leaves behavior unchanged. The hook runs as written with the worktree as working
  directory and JSON on stdin containing `event` (`prepare` or `cleanup`), `worktree`,
  `mainWorktree`, `repo`, `baseSha`, `branch` and `mainBranch`. `prepare` runs after task worktree
  creation and restoration, before shell calls inside the worktree when watched files changed or no
  successful preparation exists, and before local checks; a shell-call failure blocks that call and
  returns exit code or timeout, output tail and log path to the agent, while a pre-check failure
  becomes blocking check `worktree-hook` in the check-fixer loop with no local check running until it
  succeeds. `cleanup` runs before removal and leaves the worktree in place, reporting the reason and
  log path, when it fails. Full output goes to the temporary check-log directory; timeout expiry
  kills the hook process tree. The hook never runs for pull-request review, pull-request development,
  release checkouts or reconnaissance.
- **`chat.language`: choose the language dev-rover's conversational replies are written in.** Set
  `"chat": { "language": "it" }` (or any value of at least two characters) in the project, user or
  local configuration and dev-rover writes its chat prose in that language from the first message
  in plan, explore, bot, `/dev-rover pr` explanation and decision turns, bare capture and init — even
  when you write in another language. The default `"auto"` keeps today's inferred behaviour and
  changes nothing. Work-item titles and descriptions still follow `tracker.language`, pull-request
  prose and PR conversation replies still follow `pr.language`, and fixed engine reports, errors
  and the setup wizard stay untranslated.
- **Configurable names on tracker and pull-request comments: `tracker.dev-rover-signature` and
  `pr.dev-rover-signature`.** Both default to `dev-rover`, so nothing changes until set, and each is
  independent of the other. `tracker.dev-rover-signature` changes every tracker marker header to
  `**[<signature>] <Marker>**`; `pr.dev-rover-signature` changes pull-request review and finding
  headers to `**<signature>** · automated review` and reply headers to `**<signature>** · on behalf
  of @<login>`. Set either in the user, project or local configuration layer (repository files refuse
  them); `/dev-rover config` shows the effective value and its source. A signature is plain
  single-line text: outer whitespace is trimmed, Unicode and emoji are allowed, blank or multiline
  values are refused naming the key, and Markdown/HTML characters display literally. Marker bodies,
  marker labels, hidden pull-request markers and `/dev-rover` commands are unchanged. Tracker comments
  carry a stable marker in their `dev-rover-data` block, so comments written under another or an
  older signature stay recognizable.

### Fixed

- **Choosing "Go on with the reviewers" after `/dev-rover pr` is recorded as `review`, not `accept`.**
  The explanation turn left the label-to-key mapping to the model, and `dev_rover_pr` accepted any of
  the four keys without knowing which label the human had picked, so the choice could point at the
  verdict flow and be lost. The four actions now have one table of fixed English labels (`Comment`,
  `Go on with the reviewers`, `Accept`, `Reject`) offered in the explanation brief, and the tool
  accepts either the fixed label or the key, with or without the head. Its reply names both the key
  and the label, and an unknown value is refused without writing a record. Affected projects that
  chose an action after `/dev-rover pr` explained a pull request.
- **A run waiting for CI no longer stops after a single transient CI query failure.** Polling a CI
  service that timed out, returned a network error or answered HTTP 5xx now retries the query up to
  three attempts, waiting one `poll` interval then twice `poll`, within the existing queue and run
  timeouts. Authentication, authorization, not-found, invalid-job, configuration and other
  permanent or unrecognized errors still fail on the first attempt. When the retries are exhausted
  or the target-branch check cannot be queried, the run stops with a message naming the CI
  connection and branch so it can be resumed without repeating development, review and merge.

### Changed

- **Choosing "Go on with the reviewers" records the choice and starts the review in the same turn.**
  When `dev_rover_pr` accepts `action: "review"` for an explained live head, it saves the choice as
  before and then runs the configured reviewers and coordinator synchronously in the same tool call,
  returning the fixed review report and the publish follow-up (the numbered publishable MUST-FIX
  texts, or the line saying the findings are already covered) for the model to show verbatim in chat.
  Nothing is written to the forge: posting findings remains a separate confirmed step. `comment`,
  `accept` and `reject` still only record the choice. A follow-up `/dev-rover pr` on a reviewed head
  skips the review and reports that the head was already reviewed without running reviewers or
  creating a worktree; repeating the `review` choice returns the same skipped line. If the review
  cannot start or is blocked - no reviewers configured, a closed or merged pull request, a blocked
  reviewer or coordinator, a fetch failure, a moved or non-live head or a malformed report -
  dev-rover states the reason, refuses invalid choices without touching the record, and keeps a valid
  recorded `review` choice without marking that head reviewed so a later `/dev-rover pr` can retry
  it. The explain playbook, `dev_rover_pr` reply, `docs/reference.md` and `README.md` describe the
  same-turn behaviour.

## [0.10.1] - 2026-12-14

### Added

- **Bitbucket Cloud through Atlassian's official MCP server: the `atlassian-bitbucket` forge preset.**
  Atlassian's Rovo server exposes pull requests through three meta-tools (`executeRead`,
  `executeWrite`, `executeDestructive`, called with a `name`, a site `cloudId` and `inputs`) and
  returns a trimmed payload: no diffstat, no head commit, no merge commit. Select it with
  `"forge": { "adapter": "atlassian-bitbucket", "options": { "cloudId": "your-site" } }` — `cloudId`
  is required and `server` defaults to `atlassian-jira`. The preset builds the pull request the
  engine uses from the pull request and the branch ref list (description from `summary.raw`, head SHA
  from the commits between the head and base branches), derives the changed files — path, status,
  added and removed lines, patch — from the diff, and reads a merged pull request whose source branch
  was deleted as a state without head or merge commit. The menu is approve, request changes, comment,
  merge and close; revoking an approval or a request-changes is left out because the server has no
  such operation, and doctor names both as not offered by the server. Request changes posts your text
  as a comment first, then sets the state, so a refused state call leaves the comment and says so.
  Known limits, documented: a merged pull request with a deleted source branch is refused by
  `/dev-rover pr`, an existing inline comment reads back without its line, a fork reads as non-fork,
  the diff arrives as one answer with no truncation signal, and the list calls read one page only —
  50 pull requests, 100 commits, 100 comments.
- **A run in pull-request mode lands the manual merge even when the forge does not name the merge
  commit.** The run records the target tip it opened the pull request on, and when a merge comes
  back without a merge SHA it fetches the target branch and proves the landing commit from git: the
  reviewed head itself for a fast-forward, the merge commit whose second parent is exactly that
  head, or — for a squash — the single commit after the recorded tip whose patch equals the reviewed
  range. Zero, several, a rebase or a branch that moved after the review stop the run with one
  actionable line and land nothing. The fallback runs only when the forge omits the merge SHA, so
  GitHub, GitLab and `bitbucket-community` keep their behaviour.
- **MCP forge presets can read and derive more from fewer operations.** `diffstat` is now optional:
  when it is unmapped the changed files come from the diff's per-file headers. A new optional `read`
  operation reports a pull request's state without its head commit, and only a preset that maps it
  may answer a merge without a merge commit. A light `find` answer that names only number, state and
  branches is matched and resolved with one `pull`.

### Changed

- **The human gates are ordinary OpenCode permissions: they no longer ask by default.** A plugin hook
  used to rewrite every `allow` into `ask` for `dev-rover.*`, so a project that explicitly allowed a
  gate still got the prompt, and "Allow always" never stuck because the rewrite could not tell a
  configured `allow` from OpenCode's baseline. The rewrite is gone: with no rule, or an `allow` rule,
  a gate proceeds and no prompt is raised; `ask` prompts; `deny` refuses without a prompt, and a
  `deny` wins. **An installation that declares no `dev-rover.*` rule loses every gate on upgrade** —
  runs, merges and pushes proceed unannounced. Add the nine `ask` rules shown in
  `docs/getting-started.md` (and listed, action by action with its resource, in `docs/reference.md`)
  to keep the previous behaviour. "Always" now saves the action for every resource, so one answer
  covers the next work item; the `approval needed` line and the waiting beacon appear only when a
  prompt really appears; `/dev-rover doctor` warns when neither the project's nor the global
  `opencode.json(c)` declares a gate. The worker-session deny and the read-only review shell are
  unchanged.
- **The Bitbucket Cloud preset is renamed `bitbucket-community`, and `bitbucket` no longer resolves.**
  It describes a third-party MCP server that mirrors the Bitbucket Cloud API — one tool per API
  operation, returning the API objects untrimmed — and behaves exactly as before. Setup offers both
  this preset and `atlassian-bitbucket`, and the docs describe each and its limits. A failed MCP
  forge call now names the adapter, the MCP server, the site (`cloudId`, when the preset has one) and
  the operation, and doctor's forge line names the site and the meta-operations the preset resolves.

### Fixed

- **A malformed worker report is retried with its exact rejection and field rules instead of ending
  the run after one bad field.** A turn whose last message was a JSON report that failed strict
  field validation (for example a file path in `answers[0].source` instead of `comment:<id>`) was
  charged, discarded with all its proofs and stopped the run. Every role that uses the report nudge
  (`dev`, `check-fixer`, `ci-fixer`, `reviewer.*`, `coordinator`, `recon`) now validates its report
  strictly inside the same-session retry loop, up to two retries; the nudge echoes the parser's exact
  rejection and the complete field rules for that report kind, and a report corrected within the
  retries is accepted with no warning. After the retries, `answers` is parsed leniently: unusable
  entries (non-object, `source` not `comment:<id>`, non-boolean `addressed`, missing or empty `what`)
  are dropped and a non-array `answers` is ignored, each with a warning naming the dropped entry and
  reason, while `summary`, `proofs` and the remaining valid answers are kept and the run continues.
  Warnings appear as `warning` run events and as `**Warning** — …` lines in the `/dev-rover pr
  address` reply; other malformed fields (`status`, `summary`, `proofs`, `findings`, `dropped`) still
  stop or block as before. The dev brief and playbook now state that `answers` applies only when the
  change request names a pull-request comment (`comment:<id>`) and must be omitted otherwise.
- **`/dev-rover pr` starts the review when the forge exposes no `pull/<n>/head` ref, accepts the short
  head its report prints, and says what each closing choice defers.** Bitbucket Cloud serves the head
  only as a source branch, so the fetch failed and no reviewer ran although the preset advertised
  review. The head is now materialised from the first candidate that serves exactly the forge's
  `headSha`: the pull ref, the source branch (never for a fork, whose same-named base branch is another
  commit), then the commit itself. A candidate that serves another commit is reported as a moved head
  naming the ref, the commit it served and the forge's head; a head nothing serves prints one line
  naming the refs and commit tried, with no raw git stderr and no review record. `dev_rover_pr` accepts
  any case-insensitive hexadecimal prefix of the live head of at least seven characters — the
  seven-character form the reports print — and stores the full sha; a shorter value or one that is not
  a prefix is refused in one line naming the live head and leaves the record byte-identical. The four
  closing actions now state what the choice records and what it defers: `review` makes the reviewers
  read that head the next time the pull request is read, while `comment`, `accept` and `reject` are
  recorded only and say that nothing was sent to the forge.
- **`/dev-rover pr <url>` reads the pull request of any clone in a multi-repository project**: the
  command resolved the repository from the project folder's own `origin` alone, so a project that is
  a folder of clones — and therefore is not itself a clone — refused every pull request of every
  checkout with "This project has no origin naming a repository", making the whole pull-request flow
  (explanation, review, publication, conversation) unusable there. The url now selects the checkout
  whose origin names its `owner/repo`, and the read, the explanation, the fetched head and the review
  all run in it with its own forge and configuration, storing the record under the url's repository.
  A url no checkout owns, two checkouts with the same repository, or two checkouts answering to the
  same catalog name is refused with one line naming them or their paths, writing nothing. The url's
  `owner/repo` is compared with a checkout's origin on owner and slug only, case-insensitively: a
  mixed-case url resolves, and a url that differs from an origin by `.`, `_` or `-` never selects it.
  `dev_rover_pr` finds the record of a number across the project's own repository and every checkout,
  and refuses a number stored in two instead of guessing. A bare `/dev-rover pr <number>` still means
  the project's own repository, and in a project with no origin it is now refused with a line naming
  the url.
- **A repository migrated to `ssh.bitbucket.org` works again with `/dev-rover pr` and the
  pull-request mode of `/dev-rover run`**: Bitbucket Cloud moved its SSH endpoint, but the forge
  recognised only `bitbucket.org` and refused the new origin as if it were a self-hosted Bitbucket
  Server. Both Cloud hosts are now accepted wherever the origin is read — `bitbucket.org` as HTTPS
  or SSH and `ssh.bitbucket.org` as SSH — with no configuration change; `https://ssh.bitbucket.org`
  stays refused, because that host serves Git over SSH only. A Server or Data Center origin is still
  refused with one line naming the offending host.

## [0.10.0] - 2026-12-12

### Added

- **`/dev-rover pr <number|url>` explains the pull request it read**: after the report, the same
  session explains it in the chat's language in seven parts — context, problem, solution, approach,
  mechanics, strengths and limits — each under its own heading, so two pull requests can be compared
  part by part. The explanation reads at most 4 000 lines of patch, file by file in GitHub's order
  (`forge.options.explain_max_patch_lines` changes the ceiling), and says which files it read from
  their diff, which it knows only from their counts, and which patch GitHub omitted. An open or draft
  pull request ends with four actions — comment, go on with the reviewers, accept, reject — recorded
  as an intent through the new `dev_rover_pr` tool without writing anything to the forge; a closed or
  merged one offers no action. A head already explained and unchanged is not repeated: the turn only
  offers the actions, while a moved head is explained in full, opened by one line naming the new
  commits and the files the pull request changes now. `dev_rover_pr` refuses an unknown pull request, a
  head that is no longer live and an action outside the four with one actionable line and no write.
- **A run's stage lines reach the chat when the run call closes, with the time of every turn and
  check**: `/dev-rover run` and `resume` already write each step to the tool card and the run log;
  now they also post the same one-line notices to the session, delivered when the `dev_rover_run`
  call closes, before the closing card. A client that cannot render the custom tool card — Desktop
  shows only the call's status — still shows the development turn, checks, review, merge, push, CI,
  release, tracker transitions, gates, stops and done. Every worker line names the turn's duration
  (`dev #1 → DONE (model) · 12m 40s`), and every checks line names each check's duration plus the
  pass's total. Resolved substitutions are redacted from the session lines only; the card and the
  run log keep the raw text. The ten-minute silence beat stays card-only.
- **Bitbucket Cloud is a forge for `/dev-rover pr`, with no new command or flag**: select it with
  `"forge": { "adapter": "bitbucket", "options": { "server": "bitbucket" } }` and the same command
  reads, explains, reviews, comments on and decides a pull request of the configured origin. The
  workspace and slug come from `origin`, which must be on `bitbucket.org`: a Bitbucket Server or Data
  Center origin is refused when the forge is created, saying only Bitbucket Cloud is supported.
  Reads, comments and verdicts go through the Bitbucket MCP server named by `forge.options.server`
  (default `bitbucket`); credentials stay in that server. A pasted
  `https://bitbucket.org/<workspace>/<repo>/pull-requests/<n>` is accepted like a GitHub pull request
  url. The menu is exactly the operations the preset maps: with the default map, approve, request
  changes, comment, merge and close, with the unapprove, remove-request-changes and inline-comment
  primitives declared beside them; leave an action's operation out and it does not exist, and doctor
  names the capability the map leaves out or the server does not provide. Approve and merge stay
  separate actions, each confirmed on its own; choosing merge approves and then merges, and when the
  merge fails the line says the approval stands and the record keeps it, retrying nothing. Merging
  follows `vcs.merge.strategy` (`ff-or-merge` is a merge commit, `squash` a squash) and refuses
  `rebase`, which Bitbucket Cloud does not have. A publication is a general comment plus one inline
  comment per anchored finding, and a finding outside the diff is named in the summary. The default
  map expects the documented Bitbucket Cloud API shapes; `forge.options.operations` overrides any
  tool name, and `select`/`map` reshape an answer a server returns differently.
- **GitLab.com is a forge for `/dev-rover pr`, with no new command or flag**: select it with
  `"forge": { "adapter": "gitlab", "options": { "server": "gitlab" } }` and the same command reads,
  explains, reviews, comments on and decides a GitLab.com merge request. The project comes from
  `origin`, HTTPS or SSH with nested groups; only gitlab.com is accepted, and a self-managed or
  Dedicated origin is refused when the forge is created with one line naming the limit. Reads, notes
  and decisions go through the GitLab MCP server named by `forge.options.server` (default `gitlab`),
  with its `merge_requests` and `core` toolsets; credentials stay in that server. A missing, unreachable
  or unauthorised server, or one whose toolsets are switched off, stops before any write with one line
  naming the step that fixes it. The menu is exactly
  the actions the preset maps — approve, request changes, comment, merge and close — with revoke
  approval declared beside them for the request-changes compound, each behind one confirmation.
  Approve and merge carry the confirmed head as `sha`, so a
  moved head is refused by GitLab with its own message; close is a state update and comment a note.
  Request changes has no GitLab state: it posts a note opening with a fixed English line and revokes
  a standing approval, and when the note succeeds and the revocation fails the line says the comment
  stands and the approval remains, the record keeping only what completed. A merge follows
  `forge.options.merge_method` — `merge` (no squash, the default) or `squash` — and refuses `rebase`
  when the adapter is created because GitLab decides it at project level. Publishing is one
  `submit_review` call with the anchored findings inline and the rest in the summary; findings past
  the twentieth inline comment and findings on a renamed file go to the summary and are named there;
  a refused call publishes nothing, names the refused anchors and writes no record. The conversation
  reads notes and discussions with their author, `path:line` and resolved state, and the on-behalf
  login comes from `get_user me: true`. Doctor reports the GitLab.com project, the server, the
  declared actions and the toolset a missing capability needs. A GitHub repository behaves exactly
  as before.
- **`/dev-rover pr <number|url>` reads a pull request someone else opened**: it prints the number and
  url, the title, the author, `base ← head` (naming the head repository of a fork, and saying when
  that repository was deleted), the commits, the files changed with their additions and deletions,
  and the state — open, draft, closed or merged. A file whose patch GitHub omits is marked as such
  instead of looking like an empty diff, and a list past GitHub's 3 000-file cap says it is
  truncated. Each invocation names the pull request; a url must belong to the configured `origin`.
  Every read is remembered in the plugin storage, keyed by repository and number, so the next one
  tells you whether the head moved (how many commits are new), whether comments arrived (how many),
  or that nothing changed. The report also names the stage of the work — `identified`, `explained`,
  `reviewed`, `findings agreed`, `published`, `decided` — with the next step; until the later slices
  write their evidence every pull request is `identified`, which is the truth, not a placeholder.
  Set `"forge": { "adapter": "github" }` in `.dev-rover/config.jsonc` and authenticate `gh`: the
  command needs both, reads nothing from Git, and writes neither the pull request nor the tracker. A
  failure — no forge, missing or unauthenticated `gh`, a missing pull request, another repository's
  url — stops with one actionable line and leaves a stored record untouched. `pr` takes no flags.
- **`/dev-rover pr <number|url>` reviews the head once you chose the reviewers**: after the report,
  dev-rover fetches `pull/<number>/head` and the base branch into a throw-away worktree, runs the
  roles of `run.reviewers` in parallel and the coordinator on their reports, and shows the verdicts
  with their counts, the MUST-FIX list and the notes — each with severity, location, detail and,
  when it needs one, the check it names — the
  coordinator's summary, a line saying no local check ran on this content, and the finding to agree
  next. The worktree is removed on every path, the record keeps the head, the verdicts, the findings
  and the time, and nothing is written to the pull request or the tracker. Asking again on a head
  already reviewed starts no reviewer turn and says the review was skipped, naming the head and when
  it was reviewed; a closed or merged pull request gets one line. The review starts only after the
  explanation of the live head records your choice of the reviewers. The reviewer sessions run in the
  project directory — the head's own OpenCode configuration and instructions are read as content, never
  loaded — and each one points the shell's `workdir` at the head's worktree, so the diff it reads is
  the pull request's; a review opens no directory outside the trusted project except the worktrees it
  was handed. The commit the fetch checks out must be the sha the forge named, or the
  invocation says so and writes nothing.
- **`/dev-rover pr <number|url> publish <selection>` publishes the approved must-fix findings as one
  review on the reviewed head**: a reviewed pull request now also offers every MUST-FIX finding,
  numbered with the exact text that would be published and where it would go. Answer with the
  numbers to publish (`1,3`), add `<n>: <text>` to replace one with your own words verbatim, or
  `summary only` to put all of them in the review body. A finding whose `path:line` falls inside a
  right-side hunk of the change becomes an inline comment; every other one — outside the hunk, on a
  deleted line, in a file the change does not contain, or a location that does not parse — is named
  in the review body under a sentence saying it could not be anchored. The confirmation shows the
  final texts and asks the new `dev-rover.publish` permission; only then dev-rover makes one
  `COMMENT` review call on the confirmed head, and records the published findings with their texts
  and anchors, the review id, the inline comment ids and the head. Publishing the same head again
  names the review and posts nothing; a head that moved requires a new review first. The sentences
  dev-rover writes itself follow the new `pr.language` key (`"en"` by default, `"it"` supported;
  `tracker.language` is not reused), while the marker `<!-- dev-rover:review -->` and the header stay
  fixed English. Set nothing to publish in English on your pull requests.
- **`/dev-rover pr <number|url> reply <selection>` answers the new comments on your behalf**: an
  invocation reads the conversation — the review threads with their resolution, the general comments,
  and the login the forge call authenticated as — and reports every comment another author wrote that
  is neither answered nor dismissed, oldest first: its author, `path:line` or `general`, its words
  verbatim, what it asks, what it answers (naming the finding of your published review when it replies
  to one), and the reply the session's model drafts with the form it would take. dev-rover recognises
  its own comments by the markers it writes and by the posting login, so the loop never feeds on
  itself; a resolved thread is left out and counted, and an entry dismissed with `skip <numbers>`
  comes back only when a new comment arrives in its thread. Answer with `1,3`, rewrite one with
  `<n>: <text>`, move a thread entry to a general comment with `<n> general: <text>`, or dismiss with
  `skip <numbers>`. The confirmation shows the final texts and asks the new `dev-rover.reply`
  permission; only then dev-rover posts, one call per entry, each text starting with
  `<!-- dev-rover:reply -->` and `**dev-rover** · on behalf of @<login>` — the account the call
  authenticated as, never a configured value — and the record keeps `conversed.answered` and
  `conversed.dismissed` after the posts. A failed post is left unrecorded and named with the comment
  id to retry while the successful replies stay; a second invocation over an unchanged conversation
  posts nothing. No thread is resolved, no comment edited, no verdict, tracker or code touched, and no
  development turn is charged.
- **`/dev-rover pr <number|url> address [<selection>]` turns human review comments into a development
  turn**: on a pull request dev-rover itself opened and is waiting to merge, the command proposes each
  new human comment as **address in code** or **answer only**; a corrected list (for example
  `answer only 2`) is confirmed once, and one yes charges the run's ordinary development turn — dev,
  the declared checks according to `run.local_checks` with the check-fixer, the branch push, the branch
  CI when configured — then reviews the new head and opens another charged turn on a blocking finding
  until a GO or `run.max_dev_turns`. A re-review that could not run at all (a blocked reviewer, an
  unreadable head, a malformed report) stops the run instead of reporting the merge wait on a head no
  reviewer read; a configuration that selects no reviewer is not such a failure, since nothing can
  block, so the run goes back to the merge wait. The chat prints one line per comment addressed or
  deliberately not addressed, the branch head is adopted in the checkpoint and in the pull request's
  record, and the comments a turn consumed are not proposed again. Ownership is proven, never guessed:
  a fork, a pull request no run published, a merged or closed one, a done run and a head moved by a
  third party or a force-push are refused with the reason and start nothing — including a push that
  lands on the branch after the confirmation, checked again when the branch is restored. The command
  writes no comment, review or verdict on the pull request, and a budget already spent is refused with
  the turns used, the maximum and the `--max-dev-turns` flag that raises it. Watch it with `dev-rover.run`.
- **Accepted work items stop blocking the ones that depend on them**: `tracker.finished_states` lists
  tracker state names that count as finished beside `tracker.states.done`, the state a run writes and
  which is always included. With `"finished_states": ["Accepted"]`, a blocker or a container child a
  person moved to Accepted no longer stops a run or jams a container, and names match regardless of
  letter case and surrounding whitespace. `/dev-rover setup` asks for the list on the Jira and
  Markdown paths (GitHub Issues needs nothing: a closed issue is already done), a configuration whose
  done state is `null` with no finished state is refused at load, and switching tracker adapter drops
  inherited names. The setup and reference docs say both the effect and the difference from
  `tracker.states.done`.
- **Check timeouts are configurable per check, per run and with a launch flag**: a check may declare
  `timeout` in `.dev-rover/repo.jsonc` (or `.dev-rover/repos/<repo>.jsonc`), `run.check_timeout`
  sets the ceiling for checks that declare none (default `30m`), and `--check-timeout=2h` overrides
  both for one run and survives `resume`. A check killed at its ceiling is still a blocking red that
  consumes check-fixer attempts, but the live line, stop reason, closing card and tracker comment say
  `id timed out after 45m` instead of reporting an ordinary failure. Checks now show how long they
  took, and a reused green carries the duration stored with it. `doctor` prints each check as
  `id (45m, repo.jsonc)` and `/dev-rover config checks` adds a `checks.<id>.timeout` row with value
  and source. Team `limits` accept duration bounds such as `{"run.check_timeout": {"max": "2h"}}`
  and refuse — never clamp — a flag, check or run value above them; `0s`, `none` and `unlimited` are
  refused in favor of a positive duration. See `docs/reference.md` for precedence.
- **Jira work item descriptions can be Atlassian HTML**: set
  `tracker.options.description_format` to `"html"` on the Jira preset and plan and explore write
  each section as the HTML the Jira editor renders best — info, note, warning, success and error
  panels, task lists and the other documented shapes — instead of Markdown. `"markdown"`, the
  default, and the behavior of every other tracker, keeps today's descriptions unchanged. The
  reader accepts both forms, so a Markdown project no longer breaks when Jira hands a description
  back as HTML. Four new templates — `builtin:work-item-html`, `builtin:bug-html`,
  `builtin:draft-html` and `builtin:initiative-html` — show the shapes, with the work item's
  Summary in an info panel. Comments stay Markdown, so the `[dev-rover]` markers are untouched.
- **Every `/dev-rover` command answers at once**: the first line, `▸ /dev-rover <command> ·
  <activity>`, repeats the command that disappeared and names what dev-rover is doing, and the
  session title carries the same activity so it reads immediately in every client. `bot`, `plan`,
  `explore`, `capture`, `init` and `doctor` add a line before each background step; after ten silent
  minutes one line says the activity is still going, and it is not repeated until a new line and ten
  more silent minutes. During `run` and `resume` dev-rover posts no chat line of its own: the card
  keeps the stage lines — development turn, checks, review, merge, push, CI wait and result, release,
  tracker transition, a gate, a stop and done — and the session title names the stage while it works,
  including after the review coordinator. The live elapsed block, worker notices and approvals stay
  on the card. No line carries a credential or a resolved substitution, and nothing is posted after
  the reply. No new command, flag or setting.

- **`/dev-rover pr <number|url> decide` ends the review with a verdict on the pull request**: an open
  pull request offers exactly the decisions its forge declares — on GitHub `approve`, `request-changes`,
  `comment`, `merge` and `close` — asks for the text only where the action takes one (required for
  comment and request changes, optional for approve), and, before sending, offers `verbatim` (the
  default) or `refine with AI`. Refining is one pass of the session's own model in the text's
  language, keeping every fact; the rewritten text is shown and published only after its own
  confirmation (`publish refined`, `keep my text`, or cancel, which sends nothing), and a failed
  refinement is reported and the original offered again verbatim. The confirmation names the pull
  request, the short head, the action, the merge method when merging and the exact text, with a
  `no review on this head` warning; merging asks `dev-rover.merge`, every other verdict asks
  `dev-rover.pr`. A confirmed verdict makes exactly one forge call; a refused confirmation or a
  failed call sends nothing and leaves the record unchanged. The verdict is remembered on the head
  it answered: a later `/dev-rover pr` on an unchanged head reports it without asking, and on a
  changed head reports it as expired and offers the actions again only with
  `/dev-rover pr <number|url> decide`. A merged or closed pull request is reported with no actions.
  `forge.options.merge_method` chooses `merge` (a merge commit, the default), `squash` or `rebase`;
  the GitHub preset refuses any other value when the adapter is created.
- **The release question in `/dev-rover setup` says when a release happens**: it names the case — a
  task that changes several repositories, where a later stage builds against the version just
  published — instead of only saying that stages must be marked `[release]`. A task confined to one
  repository still just merges its code, and how releases run is unchanged.

### Changed

- **A review after a merge conflict judges only the realignment**: when main moves and integrating
  it conflicts, the run records the main commit the failed merge was prepared on, and the reviewer
  and coordinator briefs carry `repos[].alignment = { main, files }` while the alignment is open.
  That review reads `git diff <alignment.main>` — the conflict resolutions and the files changed
  beyond the automatic merge — and content identical to main is context. A MUST-FIX from a reviewer,
  the coordinator or the integrity guard on a file identical to main becomes a `NOTE-LARGE`
  follow-up marked `fromMain`: it never starts a development turn, even with
  `run.review_gate: all`, it is listed under a "From main" section of the Review report, and a
  `needsCheck` on it no longer stops the run. A MUST-FIX in a file that differs from main keeps
  blocking, conflict resolutions included, and automated checks still run on the realigned content.
  Without a known main commit or a readable diff the review behaves as before and warns, naming the
  repository.

- **A review turn asks for proofs and drops fewer findings no development turn can fix**: the
  developer now declares one proof per acceptance criterion in its report (`proofs`, with the test
  and the mutation that makes it fail, or `none` with a reason). The engine keeps the newest entry
  per criterion across turns and shows one entry per criterion to every reviewer, marking a
  criterion no turn declared as `missing`; a reviewer opens each declared test and treats a missing
  or false proof as a MUST-FIX under its criterion. A finding that names a check no
  `.dev-rover/repo.jsonc` of its repository declares (`needsCheck`) stops the run at that review,
  before the coordinator and without charging a development turn, and its action names the check and
  the repository. The coordinator can drop a reviewer's MUST-FIX only through a `dropped` ledger
  with a role, a title and a reason; the engine restores anything not listed, and the listed drops
  and reasons appear in the Review report comment. An accepted note re-raised as a MUST-FIX is now
  demoted unless the delta changed a line covering the note's line. A run stopped with its
  `run.max_dev_turns` budget spent names the resume command with the next value (or the limit that
  forbids it), and a resume that does not raise the budget is refused before any worker turn.

### Fixed

- **A declared proof reopens the review it answers**: a review round was keyed only on the content
  fingerprint, so a development turn that declared a proof without committing anything — the only
  fix some criteria allow — kept the saved reviewer reports: the reviewers were never asked again,
  the coordinator never received the `proofs` list, and it repeated the same "no declared proof"
  MUST-FIX until the development budget ran out. The round is now keyed on the content **and** on a
  stable ledger of the declared proofs: adding or replacing a proof reopens it even when the
  fingerprint did not move, the coordinator's brief carries the same `proofs` as the reviewers', and
  a turn that reports no proofs or the same proofs again leaves the round untouched. A checkpoint
  written before the change is rebuilt once on its first round, with no state migration.

- **Resuming a container forwards its flags to the work items it continues**: a work item that had
  stopped because its `run.max_dev_turns` budget was spent read the value frozen at its own launch,
  so `/dev-rover resume <container> --max-dev-turns=<higher>` raised the budget of the container only
  and the child stopped again with "the development budget is spent". The resume now passes every
  override to each work item it resumes, exactly as `/dev-rover resume <child> <same flags>` would,
  so one container resume continues the children that stopped; a child the same launch starts keeps
  taking the flags from `project.config`, and an override still insufficient for a child leaves that
  child stopped with the existing message and halts the container.

- **GitHub Issues containers are recognised, and a container means a type with children**: the
  GitHub adapter read the issue type from a field the server does not send, so every GitHub issue
  looked untyped — `/dev-rover run` on a Feature full of planned work items started a normal run and
  stopped on "has not been planned", `plan` accepted containers, a container inside a container run
  was not skipped and a `Bug`-typed issue fell back to the default template. The type is now read
  from `issue_type`, falling back to the older `type`, and on every tracker a work item counts as a
  container only when its type is in `tracker.hierarchy.container_types` **and** it holds at least
  one child, open or closed. A container-typed work item with no children is an ordinary work item:
  it is planned and developed like any other, including as a child inside a container run.

- **A test file split into several files no longer stops the run**: deleting a test file and moving
  its tests into new files was reported as "test file deleted", a MUST-FIX, so an agent doing a
  legitimate one-to-many split could not reach a clean run. Git diffs with `--no-renames`, which
  reports the split as a deletion plus additions. The guard now accepts the deletion when every
  `it(...)`/`test(...)` title of the deleted file reappears verbatim in an added line of another test
  file and the diff adds at least as many assertions as the file removed. A backtick title with
  `${...}` counts by its raw text, so it moves only when that text is identical. A title that
  vanishes or is computed through a variable still blocks, and so does a move that re-adds fewer
  assertions. No configuration change.

## [0.9.1] - 2026-12-02

### Changed

- **Every message dev-rover writes now ends with the same action block**: setup questions, init and
  capture reports, doctor findings, run cards and container/launch endings share one "What do I do
  now?" layout, with numbered actions, an icon for the action family and the exact command. Before,
  each surface printed its own call to action, so the same next step looked different depending on
  where the run stopped.

### Fixed

- **A bare `/dev-rover capture` asks the declared placement fields instead of hanging**: projects
  that declare `capture.fields` get one native question listing those fields before anything is
  created, with defaults applied and required values, allowed values and patterns checked before the
  approval gate. A required answer left out stops the capture and names the field to ask again;
  typed captures and projects without declared fields are unchanged.
- **Runs keep their approved review when `main` moves**: a GO is no longer forgotten when a conflict
  or a red target CI reopens work, so the next review verifies the old findings and reads only the
  delta from the approved head instead of the whole branch; notes already accepted stay accepted
  when the delta does not touch their files. An alignment with `main` also stops charging
  `run.max_dev_turns` — only development, rework and red branch CI do — so an approved run no longer
  stops with its budget exhausted. Repeated conflicts that make no progress stop the run, naming the
  repository and the files.

## [0.9.0] - 2026-12-02

Covers everything since 0.1.2; versions 0.2.0 through 0.8.0 were never released.

### Added

- **`/dev-rover bot`**: chat about dev-rover in a session of its own, without starting any work item,
  plan, exploration or run. Its first reply names the installed version and every changelog section
  this installation has not seen; later answers come from the documents shipped with the package
  through the `dev_rover_docs` tool. It needs no network and no project configuration.
- **Capture field defaults**: a `capture.fields` entry can declare a `default`, applied when no form
  is shown or the answer is left empty, and to every creation that names no value for that key,
  including `explore` and the containers it writes. An explicit value always wins.
- **GitHub Issues milestone placement**: the adapter accepts a `milestone` capture key and resolves
  its title to the number the issue needs through `options.milestones` (for example
  `{ "Release 1.0": 4 }`); `assignee` is accepted too. Declare both under `capture.fields` to place
  new issues without typing them every time.
- **Setup in chat**: setup asks its questions one at a time in chat; `/dev-rover setup chat` repeats
  the current question and `/dev-rover setup answer <value>` answers it, while `#1`, `#2`, … select
  a listed option. Setup also prepares the starter configuration when `.dev-rover/config.jsonc` is
  missing, so `init` is no longer a prerequisite.

### Changed

- **`/dev-rover doctor` explains what it finds**: it names the origin and preset of each adapter,
  reports an MCP tool the server does not offer together with the configuration that provides it,
  and closes with a "What to fix" list.
- **Reviews now see the verified checks**: reviewers and the coordinator receive every declared check
  already green on the content they review — its command, fingerprint, head, timestamp, tail and log
  path — so they verify the change instead of running builds and tests themselves.

### Fixed

- **A typed `/dev-rover capture <description>` no longer waits for a placement form no client can
  draw**: it creates the item with the declared defaults applied and reports `placement not asked
  (…)` for optional fields, refusing before writing when a required field has no default. Projects
  that declare `capture.fields` were the ones affected.
- **Editor schema links work again**: configuration schemas now point at their raw GitHub URLs
  instead of the dead `dev-rover.ai` addresses, so `$schema` resolves and autocompletion works. The
  bundled presets use them too.
- **A malformed operation result is rejected**: a tracker, CI or release operation that answers with
  something other than the declared shape is no longer read as valid data. Before, a broken custom
  adapter could look like success.
- **A localized Jira status no longer makes `plan` refuse the item**: the adapter resolves each
  configured state name to its id and selects transitions by id, so an account that displays
  statuses in another language keeps working; a localized name still works on that account.

### Security

- **The review shell cannot run anything but read-only git**: it accepts only `diff`, `log`, `show`,
  `status`, `rev-parse`, `merge-base`, `blame` and `ls-files`; builds, tests, chained commands and
  writing arguments are denied. The policy is quote-aware: it decodes the command before matching
  and rejects variable expansions, command substitutions, backslashes outside single quotes, quote
  splicing and shell escapes, so a declared check cannot smuggle a write past the read-only rule.

## [0.1.2] - 2026-11-29

First release: one path from an idea to a green `main`.

### Added

- **Capture, explore, plan, run**: `/dev-rover capture [<description>]` records one unplanned work
  item, prepared in the tracker language and approved before it is created; `/dev-rover explore`
  shapes an idea, or an oversized work item, into draft work items; `/dev-rover plan <ID>` refines
  one work item until a run can develop it and saves the specification and acceptance criteria in
  it; `/dev-rover run <ID>` and `/dev-rover resume <ID>` develop it through setup, local checks,
  independent review, merge and CI, in an isolated Git worktree on a task branch.
- **Checks and reviews before anything lands**: local checks derived from the repository, run once
  per content and answered from the green result when the files do not change; independent reviewers
  for code, security and tests; a configurable review gate; and human approval before merging into
  `main`, before pushing, or none, as the project allows.
- **Model control**: drive modes and a model router that picks a model per assignment within the
  configured ceiling.
- **Parallel work**: work items in a container, legs of a multi-repository route, and repositories
  within a leg run together, bounded by the configured parallelism.
- **Integrations**: Jira Cloud, GitHub Issues, Jenkins and GitHub Actions, plus the built-in
  `local-md` tracker and projects without CI.
- **Configuration and operations**: `/dev-rover setup`, `init`, `doctor`, `config`, `status`, `stop`
  and `help`; work item templates, repository checks, and the project, user and local configuration
  layers.
- **OpenCode Desktop help**: a help pill for `/dev-rover` commands and their parameters.
