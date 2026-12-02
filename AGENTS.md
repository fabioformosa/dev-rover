# AGENTS.md

dev-rover is an OpenCode plugin written in erasable TypeScript. `CONTRIBUTING.md` covers build, test
and release commands; `docs/release.md` covers publishing.

- Load the `changelog` skill (`.opencode/skills/changelog/SKILL.md`) whenever a change is observable
  by a dev-rover user (a feature, behavior, configuration, command or fix), and add its entry to
  `## [NEXT-VERSION]` in `CHANGELOG.md` in the same change. Internal refactors, tests, CI and
  tooling get no entry.
- Never edit released changelog sections, never guess a version, never rename the `NEXT-VERSION`
  marker: `npm run release:version <x.y.z>` replaces it at release time.
- `skills/dev-rover/` is plugin runtime content for dev-rover's own agents, not an OpenCode skill
  directory. Project skills for coding sessions live in `.opencode/skills/`.
