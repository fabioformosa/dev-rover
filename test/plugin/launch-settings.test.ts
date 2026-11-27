import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import { parse } from "jsonc-parser"
import { DEFAULT_REPO } from "../../src/engine/types.ts"
import { askChecks, askPipelines, missingChecks, NO_CHECKS, pipelineGaps, USE_FOUND } from "../../src/plugin/launch-settings.ts"
import type { Project } from "../../src/plugin/project.ts"
import type { SetupQuestion } from "../../src/plugin/setup.ts"

function project(settings: Record<string, { checks: unknown[]; source?: string }>, localChecks = "on"): Project {
  const dir = (repo: string) => (repo === DEFAULT_REPO ? "/hub" : `/hub/repos/${repo}`)
  return {
    config: { run: { local_checks: localChecks } },
    repoDir: (repo: string) => {
      if (!settings[repo]) throw new Error(`repository "${repo}" was not found`)
      return dir(repo)
    },
    repoConfig: (repo: string) => ({ checks: settings[repo]!.checks }),
    repoSources: (repo: string) => (settings[repo]!.source ? { checks: settings[repo]!.source! } : {}),
    discovered: Object.keys(settings).filter((repo) => repo !== DEFAULT_REPO).map((repo) => ({ name: repo, names: [repo], path: dir(repo) })),
  } as unknown as Project
}

function answering(...replies: Array<string[][] | undefined>) {
  const asked: SetupQuestion[][] = []
  return { asked, ask: async (questions: SetupQuestion[]) => (asked.push(questions), replies.shift()) }
}

describe("launch: repository settings nothing states", () => {
  it("finds the repositories of the run with no checks from any source, but not the ones that say none", () => {
    const p = project({
      web: { checks: [{ id: "test", run: "npm test" }], source: "detected: package.json" },
      legacy: { checks: [] },
      tool: { checks: [], source: ".dev-rover/repos/tool.jsonc" },
    })

    assert.deepEqual(missingChecks(p, ["web", "legacy", "tool", "unknown"]), [{ repo: "legacy", label: "legacy", hubName: "legacy" }])
    assert.deepEqual(missingChecks(project({ [DEFAULT_REPO]: { checks: [] } }), [DEFAULT_REPO]), [{ repo: DEFAULT_REPO, label: "the project" }])
  })

  it("asks nothing when the run runs no local check", () => {
    assert.deepEqual(missingChecks(project({ legacy: { checks: [] } }, "off"), ["legacy"]), [])
  })

  it("uses the typed command, and pins it in the repository when asked to", async () => {
    const { asked, ask } = answering([["make verify"], ["In the repository"]])

    const result = await askChecks([{ repo: "legacy", label: "legacy", hubName: "legacy" }], "/hub", ask)

    assert.deepEqual(result?.answers, { legacy: { checks: [{ id: "check", run: "make verify" }] } })
    assert.deepEqual(result?.pin, { legacy: { checks: [{ id: "check", run: "make verify" }] } })
    assert.deepEqual(result?.hubWrites, [])
    assert.match(result!.lines[0]!, /Checks of legacy: make verify \(answered now, committed in its \.dev-rover\/repo\.jsonc/)
    assert.deepEqual(asked[0]!.map((q) => q.header), ["Local checks", "Keep the answer"])
    assert.deepEqual(asked[0]![1]!.options.map((o) => o.label), ["In the repository", "In the project", "This run only"])
  })

  it("accepts no checks, and keeps the answer in the project for a repository the team does not own", async () => {
    const hub = mkdtempSync(path.join(tmpdir(), "dev-rover-launch-"))
    const { ask } = answering([[NO_CHECKS], ["In the project"]])

    const result = await askChecks([{ repo: "legacy", label: "legacy", hubName: "legacy" }], hub, ask)

    assert.deepEqual(result?.answers, { legacy: { checks: [] } })
    assert.deepEqual(result?.pin, {})
    assert.equal(result?.hubWrites[0]?.file, path.join(hub, ".dev-rover", "repos", "legacy.jsonc"))
    assert.deepEqual(parse(result!.hubWrites[0]!.text), { $schema: "https://dev-rover.ai/repo.schema.json", checks: [] })
  })

  it("offers only the repository for the project itself, and keeps nothing for this run only", async () => {
    const { asked, ask } = answering([["npm test"], ["This run only"]])

    const result = await askChecks([{ repo: DEFAULT_REPO, label: "the project" }], "/hub", ask)

    assert.deepEqual(asked[0]![1]!.options.map((o) => o.label), ["In the repository", "This run only"])
    assert.deepEqual(result?.pin, {})
    assert.match(result!.lines[0]!, /this run only/)
  })

  it("gives up when the question is dismissed", async () => {
    assert.equal(await askChecks([{ repo: "legacy", label: "legacy" }], "/hub", answering(undefined).ask), undefined)
  })

  it("finds the repositories whose CI pipelines the rule did not find as they are", async () => {
    const p = {
      ...project({ web: { checks: [] }, billing: { checks: [] }, tool: { checks: [] } }),
      repoConfig: (repo: string) => ({ checks: [], ci: { adapter: repo === "tool" ? "none" : "jenkins" }, run: { ci: { run_on: ["branch", "main"] } } }),
      resolvePipelines: async (repo: string) => (repo === "web"
        ? { pipelines: ["Platform/web"], searched: [], missing: [] }
        : { pipelines: ["Billing Team/billing"], searched: ["Billing Team/billing"], missing: [] }),
    } as unknown as Project

    const gaps = await pipelineGaps(p, ["web", "billing", "tool"])

    assert.deepEqual(gaps.map((gap) => gap.repo), ["billing"])
  })

  it("does not wait for a CI lookup that never answers: the launch confirmation still comes", async () => {
    const p = {
      ...project({ slow: { checks: [] }, web: { checks: [] } }),
      repoConfig: () => ({ checks: [], ci: { adapter: "jenkins" }, run: { ci: { run_on: ["branch"] } } }),
      resolvePipelines: (repo: string) => repo === "slow"
        ? new Promise<never>(() => {})
        : Promise.resolve({ pipelines: ["Platform/web"], searched: [], missing: [] }),
    } as unknown as Project

    const started = Date.now()
    const gaps = await pipelineGaps(p, ["slow", "web"], { budgetMs: 20 })

    assert.deepEqual(gaps, [])
    assert.ok(Date.now() - started < 2_000, "the lookup was left out instead of holding the launch")
  })

  it("stops asking the CI when the launch is stopped", async () => {
    const controller = new AbortController()
    controller.abort()
    const asked: string[] = []
    const p = {
      ...project({ web: { checks: [] } }),
      repoConfig: () => ({ checks: [], ci: { adapter: "jenkins" }, run: { ci: { run_on: ["branch"] } } }),
      resolvePipelines: async (repo: string) => (asked.push(repo), { pipelines: [], searched: ["Platform/web"], missing: [] }),
    } as unknown as Project

    assert.deepEqual(await pipelineGaps(p, ["web"], { signal: controller.signal }), [])
    assert.deepEqual(asked, [])
  })

  it("uses the pipelines a search found, and keeps them with the checks of the same repository", async () => {
    const hub = mkdtempSync(path.join(tmpdir(), "dev-rover-launch-"))
    const { asked, ask } = answering([[NO_CHECKS], ["In the project"]], [[USE_FOUND], ["In the project"]])
    const settings = { repo: "billing", label: "billing", hubName: "billing" }

    const checks = await askChecks([settings], hub, ask)
    const result = await askPipelines([{ ...settings, resolution: { pipelines: ["Billing Team/billing", "Sonar/billing"], searched: ["Billing Team/billing"], missing: [] } }], hub, ask, checks)

    assert.deepEqual(result?.answers, { billing: { checks: [], pipelines: ["Billing Team/billing", "Sonar/billing"] } })
    assert.equal(result?.hubWrites.length, 1)
    assert.deepEqual(parse(result!.hubWrites[0]!.text), { $schema: "https://dev-rover.ai/repo.schema.json", checks: [], ci: { options: { pipelines: ["Billing Team/billing", "Sonar/billing"] } } })
    assert.match(asked[1]![0]!.question, /dev-rover found Billing Team\/billing by billing's origin/)
    assert.match(result!.lines[1]!, /CI pipelines of billing: Billing Team\/billing, Sonar\/billing \(found by origin, kept in/)
  })

  it("asks for the pipelines nothing found, by their names", async () => {
    const { asked, ask } = answering([["Billing/legacy-gateway, Sonar/legacy"], ["In the repository"]])

    const result = await askPipelines([{ repo: "legacy", label: "legacy", resolution: { pipelines: [], searched: [], missing: ["Platform/legacy"] } }], "/hub", ask)

    assert.deepEqual(asked[0]![0]!.options, [])
    assert.match(asked[0]![0]!.question, /No CI job matches Platform\/legacy/)
    assert.deepEqual(result?.pin, { legacy: { pipelines: ["Billing/legacy-gateway", "Sonar/legacy"] } })
  })
})