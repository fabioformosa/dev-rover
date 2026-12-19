import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { WorkerRole, Workspace } from "../../src/engine/types.ts"
import { isReviewRole, permissionsFor, readOnlyGit, REVIEW_SHELL_DENIAL } from "../../src/plugin/worker.ts"

describe("review shell policy", () => {
  it("allows the read-only git subcommands", () => {
    const allowed = [
      "git diff",
      "git diff --stat HEAD~1",
      "git log --oneline -5",
      "git show HEAD:src/export.ts",
      "git status --short",
      "git rev-parse HEAD",
      "git merge-base main HEAD",
      "git blame src/export.ts",
      "git ls-files",
      "git log --format='%h|%s'",
      "git log --format=\"%h %s\"",
      "git show 'HEAD:$(not a substitution)'",
    ]
    for (const command of allowed) assert.equal(readOnlyGit(command), true, command)
  })

  it("denies builds, tests, git writes and chained commands", () => {
    const denied = [
      "gradlew test --tests X",
      "./gradlew test --tests X",
      "npm test",
      "npm run build",
      "git commit -m change",
      "git push origin main",
      "git reset --hard HEAD",
      "git diff && npm test",
      "git diff; npm test",
      "git diff | npm test",
      "git show --output=/tmp/x HEAD",
      "git diff -o out.patch",
      "git log --ext-diff",
      "git diff > out.patch",
      "git show HEAD:src/export.ts | head -20",
      "git log ${IFS}--output=/tmp/x",
      "git log --out\\put=/tmp/x",
      "git diff --ext\\-diff",
      "git log --out\"put=/tmp/x\"",
      'git show "HEAD:$(npm test)"',
      'git show "HEAD:`npm test`"',
      "git show HEAD:$(npm test)",
      // An apostrophe inside double quotes is literal: it must not pair with a later one and hide
      // the substitution from the check.
      'git show "x\'$(npm test)\'"',
      'git show "x\'`npm test`\'"',
      'git log "it\'s" ${IFS}--output=/tmp/x \'x\'',
      "",
    ]
    for (const command of denied) assert.equal(readOnlyGit(command), false, command)
  })

  it("names the verified evidence, its log path and the finding path in the denial", () => {
    assert.match(REVIEW_SHELL_DENIAL, /read-only/)
    assert.match(REVIEW_SHELL_DENIAL, /does not run builds or tests/)
    assert.match(REVIEW_SHELL_DENIAL, /`verified`/)
    assert.match(REVIEW_SHELL_DENIAL, /logPath/)
    assert.match(REVIEW_SHELL_DENIAL, /MUST-FIX/)
  })

  it("tells a review that an undeclared needsCheck reaches the coordinator instead of stopping the run", () => {
    assert.match(REVIEW_SHELL_DENIAL, /declared or not/)
    assert.match(REVIEW_SHELL_DENIAL, /coordinator decides/)
    assert.match(REVIEW_SHELL_DENIAL, /does not stop for an undeclared check/)
    assert.match(REVIEW_SHELL_DENIAL, /`evidence`/)
    assert.doesNotMatch(REVIEW_SHELL_DENIAL, /run stops at this review/)
  })

  it("treats every reviewer and the coordinator as a review, nobody else", () => {
    const reviews: WorkerRole[] = ["reviewer.code", "reviewer.security", "reviewer.test", "coordinator"]
    const others: WorkerRole[] = ["recon", "dev", "check-fixer", "ci-fixer"]
    for (const role of reviews) assert.equal(isReviewRole(role), true, role)
    for (const role of others) assert.equal(isReviewRole(role), false, role)
  })

  it("opens exactly the checkout a review was handed, with a slash-normalised rule, and nothing for other roles", () => {
    const workspace = (dir: string): Workspace => ({ repo: ".", path: dir, branch: "pull/7/head", baseSha: "a".repeat(40) })
    const reviews: WorkerRole[] = ["reviewer.code", "reviewer.security", "reviewer.test", "coordinator"]
    for (const role of reviews) {
      const rules = permissionsFor(role, [workspace("C:\\repos\\app\\worktrees\\pr-7\\app")])
      const scope = rules.filter((rule) => rule.action === "external_directory")
      assert.deepEqual(scope, [
        { action: "external_directory", resource: "*", effect: "deny" },
        { action: "external_directory", resource: "C:/repos/app/worktrees/pr-7/app/*", effect: "allow" },
      ], role)
    }
    const unix = permissionsFor("reviewer.code", [workspace("/repos/app/worktrees/pr-7/app")])
    assert.deepEqual(unix.filter((rule) => rule.action === "external_directory"), [
      { action: "external_directory", resource: "*", effect: "deny" },
      { action: "external_directory", resource: "/repos/app/worktrees/pr-7/app/*", effect: "allow" },
    ])
    const others: WorkerRole[] = ["recon", "dev", "check-fixer", "ci-fixer"]
    for (const role of others) {
      assert.deepEqual(permissionsFor(role, [workspace("/repos/app/worktrees/pr-7/app")]).filter((rule) => rule.action === "external_directory"), [], role)
    }
  })
})
