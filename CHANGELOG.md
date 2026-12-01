# Changelog

All notable changes to dev-rover are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/). Each released version has one section, written when the
release is made and shipped with the package.

## [0.1.2] - 2026-11-29

First release.

### Added

- `/dev-rover capture [<description>]`: record one unplanned work item, prepared in the tracker
  language and approved before it is created.
- `/dev-rover explore`: shape an idea, or an oversized work item, into draft work items.
- `/dev-rover plan <ID>`: refine one work item until a run can develop it, and save the approved
  specification and acceptance criteria in the work item.
- `/dev-rover run <ID>` and `/dev-rover resume <ID>`: develop a planned work item through setup,
  local checks, independent review, merge and CI, in an isolated Git worktree on a task branch.
- Local checks derived from the repository, run once per content and answered from the green result
  when the files did not change.
- Independent reviewers for code, security and tests, with a configurable review gate.
- Human approval gates before merging into `main`, before pushing, or none, as the project allows.
- Drive modes and a model router that picks a model per assignment within the configured ceiling.
- Parallel work items in a container, parallel legs of a multi-repository route, and parallel
  repositories within a leg.
- Integrations for Jira Cloud, GitHub Issues, Jenkins and GitHub Actions, plus the built-in
  `local-md` tracker and projects without CI.
- `/dev-rover setup`, `/dev-rover init`, `/dev-rover doctor`, `/dev-rover config`,
  `/dev-rover status`, `/dev-rover stop` and `/dev-rover help`.
- Work item templates, repository checks and the project, user and local configuration layers.
- The OpenCode Desktop help pill for `/dev-rover` commands and their parameters.
