---
name: Changelog
description: Write or update dev-rover's CHANGELOG.md while a change is developed, under the NEXT-VERSION marker, for a human deciding whether to upgrade. Use when a change adds a feature, alters behavior, configuration or commands, or fixes a bug.
---

# dev-rover — Changelog

`CHANGELOG.md` is read by someone deciding whether to upgrade, not by the people who wrote the code.
Every entry answers three questions in this order: **does it affect me**, **what changed**, **what
do I do about it**. Assume the reader has no context beyond an installed dev-rover.

## Who the entry is for

Only what someone running the installed dev-rover can observe. If a change is invisible to them, it
gets no entry, however large it is for the team:

- internal refactors, renames and file moves;
- tests, fixtures and build changes;
- CI, release scripts, changelog tooling and contributor instructions (this skill, `AGENTS.md`);
- dependency bumps with no observable effect.

Litmus: after upgrading, could a user notice this without reading the repository? If not, leave it
out. A dependency bump that changes behavior is described by the behavior it changes, not by the
bump.

## Where the entry goes

Unreleased work accumulates in one section at the top of the file:

```markdown
## [NEXT-VERSION]

### Added
```

- `NEXT-VERSION` is a fixed marker. Never replace it with a guessed version, never add a date: the
  release command `npm run release:version <x.y.z>` replaces the whole heading with
  `## [<x.y.z>] - <date>`. Do not create a second unreleased section, do not rename the marker, and
  never edit a released section.
- Add the entry in the same change that alters behavior, while the work is fresh. The release only
  replaces the marker; it does not write the notes.
- If the section is missing, add `## [NEXT-VERSION]` above the newest released section.
- Write in English, like the rest of the file. One idea per bullet, plain past or present tense.
- Keep existing entries: append to their lists, improve their wording only to make them clearer.

## What deserves an entry

| Change | Entry |
| --- | --- |
| New command, option, config key, adapter capability | Yes — `Added` |
| Existing behavior, output, default or error message changes | Yes — `Changed` |
| A bug fix | Yes — `Fixed`: symptom, cause, who was hit |
| Config migration, removed or renamed command or key, incompatible output | Yes — `Breaking changes` |
| Internal refactor, tests, CI, release tooling, contributor docs, silent dependency bump | No |

One entry per change the reader would notice. Do not merge unrelated changes and do not repeat the
same change under two headings.

## Sections, in this order

1. `### Breaking changes` — only when present, and first, because it decides whether the reader can
   upgrade at all. Name what stops working and give the exact migration.
2. `### Added` — new features. What it does and how to use it: command, config snippet, default. A
   feature the reader cannot invoke is not explained.
3. `### Changed` — behavior of something that already existed. Before → after.
4. `### Fixed` — the bug and who it affected.
5. `### Security` — only when the change closes a vulnerability or a policy hole.
6. `### Deprecated` — only when something still works but will be removed.

Omit empty sections. The file keeps Keep a Changelog's names: `Added` is where new features go,
`Fixed` is where fixes go, and `Breaking changes` is dev-rover's own first section.

## How to write each entry

Lead with the observable thing in bold, then the context, then the action the reader takes.

**Added** — what it is, then how to use it:

```markdown
- **`/dev-rover bot`**: chat about dev-rover in its own session, without starting any work item.
  Its first reply names the installed version and any changelog sections this installation has not
  seen; `dev_rover_docs` answers from the shipped documents. No project configuration is needed.
```

**Changed** — the old behavior, the new one, the reason if it is not obvious:

```markdown
- **Jira statuses are matched by id**, not by the displayed name: a project whose account shows
  statuses in another language keeps working without configuration changes. A localized name still
  works for that account.
```

**Fixed** — the symptom first, then the cause, then who was affected:

```markdown
- **A typed `/dev-rover capture` no longer waits forever** for a placement form no client can draw.
  It created nothing while the form stayed open. Projects that declare `capture.fields` were
  affected; the capture now applies the declared defaults and reports the fields it did not ask.
```

A fix entry never says only "fixed a bug" or "various fixes": name the failure the reader saw.

**Breaking changes** — the change, what stops working, the migration:

```markdown
### Breaking changes

- **The `tracker.milestone` key was replaced by `tracker.options.milestones`**, a map from
  milestone title to number: the single key silently ignored titles that differed in case. Before
  upgrading, move your value:
  `"milestone": "Release 1.0"` becomes `"options": { "milestones": { "Release 1.0": 4 } }`.
```

Breaking also covers: a removed or renamed `/dev-rover` command, a config key or default that
changes behavior without migration, output that scripts parse differently, and a raised Node.js
requirement. A deprecation that still works goes under `Deprecated`, not here.

## Before you finish

- The reader can tell from the entry whether the change affects them without opening the code.
- Nothing internal: a user could not observe it, so it is not in the file.
- Commands, keys and defaults are written exactly, in backticks.
- No vague entries (`improvements`, `misc`, `various fixes`), no commit messages, no internal names
  the reader never sees.
- The `NEXT-VERSION` marker is intact and there is exactly one.
- The release itself is documented in `docs/release.md`; do not perform or describe a release here.
