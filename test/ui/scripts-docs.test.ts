import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, it } from "node:test"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")

function read(relative: string): string {
  return readFileSync(path.join(ROOT, relative), "utf8")
}

describe("UI scripts and documentation", () => {
  it("defines the web scripts and includes frontend checks in typecheck and check", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts?: Record<string, string> }
    const scripts = pkg.scripts ?? {}
    assert.equal(scripts["build:web"], "vite build --config vite.web.config.ts")
    assert.equal(scripts["dev:web"], "vite --config vite.web.config.ts")
    assert.equal(scripts["test:web"], "vitest run --config vitest.web.config.ts")
    assert.equal(scripts["test:e2e:web"], "npm run build && playwright test --config playwright.config.ts")
    assert.match(scripts.typecheck ?? "", /web\/tsconfig\.json/)
    assert.match(scripts.check ?? "", /npm run test:web/)
    assert.match(scripts.build ?? "", /scripts\/build\.ts/)
  })

  it("reports frontend unit coverage as lcov for the Sonar scan", () => {
    const config = read("vitest.web.config.ts")
    assert.match(config, /enabled: true/)
    assert.match(config, /provider: "v8"/)
    assert.match(config, /reporter: \["lcovonly"\]/)
    assert.match(config, /reportsDirectory: "coverage\/web"/)
  })

  it("documents /dev-rover-ui and the UI in README, reference and the NEXT-VERSION changelog", () => {
    const readme = read("README.md")
    const reference = read("docs/reference.md")
    const changelog = read("CHANGELOG.md")

    assert.match(readme, /\/dev-rover-ui/)
    assert.match(readme, /docs\/reference\.md#local-ui/)
    assert.match(reference, /## Local UI/)
    assert.match(reference, /\/dev-rover-ui/)
    assert.match(reference, /loopback-only/)
    assert.match(reference, /HttpOnly/)
    assert.match(reference, /Content-Security-Policy/)
    assert.match(reference, /Projects home and top-bar switcher/)
    assert.match(reference, /Personal project registry/)
    assert.match(reference, /XDG_CONFIG_HOME\/dev-rover\/projects\.json/)
    assert.match(reference, /Folder picker and nearby suggestions/)
    assert.match(reference, /\/config\/preview/)
    assert.match(reference, /\/config\/save/)
    assert.match(reference, /CONFIG_CONFLICT/)
    assert.match(reference, /status: "partial"/)
    assert.match(reference, /Create initial configuration/)
    assert.match(reference, /Environment discovery \(Connect\)/)
    assert.match(reference, /GET \/api\/projects\/<projectId>\/discovery/)
    assert.match(reference, /POST \/api\/projects\/<projectId>\/discovery\/refresh/)
    assert.match(reference, /shared prerequisite evaluator/i)
    assert.match(reference, /GET \/api\/projects\/<projectId>\/diagnostics/)
    assert.match(reference, /POST\s+\/api\/projects\/<projectId>\/diagnostics\/refresh/)
    assert.match(reference, /Doctor view and actionable findings/)
    assert.match(reference, /header health badge/i)
    assert.match(readme, /Discovered in OpenCode/)
    assert.match(readme, /Repos lists every discovered repository/)
    assert.match(reference, /\/repositories\/preview/)
    assert.match(reference, /Repositories: discovery, checks, hook and overrides/)
    assert.match(reference, /explicit `\[\]` disables all lower and detected checks/)
    assert.match(changelog, /Repository checks merge by id across detected, hub and repository layers/)
    assert.match(readme, /Doctor opens the graphical doctor view/)

    const nextStart = changelog.indexOf("## [NEXT-VERSION]")
    assert.notEqual(nextStart, -1)
    const nextEnd = changelog.indexOf("\n## [", nextStart + 1)
    const nextSection = nextEnd === -1 ? changelog.slice(nextStart) : changelog.slice(nextStart, nextEnd)
    assert.match(nextSection, /### Added/)
    assert.match(nextSection, /\/dev-rover-ui/)
    assert.match(nextSection, /embedded local UI/i)
    assert.match(nextSection, /loopback-only/)
    assert.match(nextSection, /Projects home, personal project registry and top-bar project switcher/i)
    assert.match(nextSection, /XDG_CONFIG_HOME\/dev-rover\/projects\.json/)
    assert.match(nextSection, /safe draft with live preview and confirmed save/i)
    assert.match(nextSection, /Create initial configuration/)
    assert.match(nextSection, /Discovered in OpenCode/)
    assert.match(nextSection, /discovery\/refresh/)
    assert.match(nextSection, /Doctor view with actionable findings/)
    assert.match(nextSection, /\/diagnostics\/refresh/)
    assert.match(nextSection, /header health badge/i)
  })
})
