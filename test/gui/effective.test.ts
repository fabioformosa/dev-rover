import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import { ConfigError } from "../../src/config/errors.ts"
import { loadConfig, type ResolvedConfig } from "../../src/config/load.ts"
import { effectiveFor, resolveEffectiveConfig } from "../../src/gui/effective.ts"

function resolved(config: Record<string, unknown>, sources: Record<string, string> = {}): ResolvedConfig {
  return { config: config as unknown as ResolvedConfig["config"], sources, warnings: [] }
}

describe("resolveEffectiveConfig", () => {
  it("reads the effective values and their source from the configuration", () => {
    const effective = resolveEffectiveConfig({
      projectDir: "C:/repo",
      repoDir: "C:/repo",
      load: () => resolved(
        { drive_mode: { default: "cruise" }, policy: { reviewers: ["code", "test"], max_dev_turns: 4 } },
        { "drive_mode.default": ".dev-rover/config.jsonc", "policy.max_dev_turns": "~/.config/dev-rover/config.jsonc" },
      ),
    })

    assert.deepEqual(effectiveFor(effective, "drive_mode.default"), {
      available: true,
      value: "cruise",
      source: ".dev-rover/config.jsonc",
    })
    assert.deepEqual(effectiveFor(effective, "policy.max_dev_turns"), {
      available: true,
      value: "4",
      source: "~/.config/dev-rover/config.jsonc",
    })
    assert.deepEqual(effectiveFor(effective, "policy.reviewers"), {
      available: true,
      value: "code,test",
      source: "default",
    })
  })

  it("reports an invalid configuration instead of inventing a default", () => {
    const effective = resolveEffectiveConfig({
      projectDir: "C:/repo",
      repoDir: "C:/repo",
      load: () => {
        throw new ConfigError([{ source: ".dev-rover/config.jsonc", path: "policy.review_gate", message: "must be one of: must-fix, all, none" }])
      },
    })

    const value = effectiveFor(effective, "policy.review_gate")
    assert.equal(value.available, false)
    assert.match(value.available ? "" : value.reason, /\.dev-rover\/config\.jsonc/)
    assert.match(value.available ? "" : value.reason, /must be one of/)
  })

  it("explains that a repository-dependent value cannot be determined yet", () => {
    const effective = resolveEffectiveConfig({ projectDir: "C:/repo", load: () => resolved({}) })
    const value = effectiveFor(effective, "policy.max_dev_turns")
    assert.equal(value.available, false)
    assert.match(value.available ? "" : value.reason, /repository/i)
  })

  it("explains when the session has no workspace yet", () => {
    const effective = resolveEffectiveConfig({})
    const value = effectiveFor(effective, "drive_mode.default")
    assert.equal(value.available, false)
    assert.match(value.available ? "" : value.reason, /workspace/i)
  })

  it("exposes release parameters from configuration without inventing names", () => {
    const effective = resolveEffectiveConfig({
      projectDir: "C:/repo",
      repoDir: "C:/repo",
      load: () => resolved({ release: { params: { kind: "snapshot" } } }),
    })
    assert.deepEqual(effective.releaseParams, { kind: "snapshot" })
  })

  it("redacts substituted secrets from effective values and release parameters", () => {
    const effective = resolveEffectiveConfig({
      projectDir: "C:/repo",
      repoDir: "C:/repo",
      load: (options) => {
        options.onSubstitution?.("super-secret-token-value")
        return resolved({
          drive_mode: { default: "super-secret-token-value" },
          release: { params: { token: "super-secret-token-value", api_key: "plain-credential", kind: "snapshot" } },
        })
      },
    })

    assert.doesNotMatch(JSON.stringify([...effective.values]), /super-secret-token-value/)
    assert.doesNotMatch(JSON.stringify(effective.releaseParams), /super-secret-token-value|plain-credential/)
    assert.equal(effective.releaseParams.kind, "snapshot")
  })

  it("redacts a secret echoed in the reason an invalid configuration is unavailable", () => {
    const effective = resolveEffectiveConfig({
      projectDir: "C:/repo",
      repoDir: "C:/repo",
      load: (options) => {
        options.onSubstitution?.("super-secret-token-value")
        throw new ConfigError([
          { source: ".dev-rover/config.jsonc", path: "release.params.token", message: `"super-secret-token-value" is not allowed` },
        ])
      },
    })

    const value = effectiveFor(effective, "drive_mode.default")
    assert.equal(value.available, false)
    assert.doesNotMatch(value.available ? "" : value.reason, /super-secret-token-value/)
  })

  it("redacts an environment substitution read from a real configuration file", () => {
    const root = mkdtempSync(path.join(tmpdir(), "dev-rover-effective-"))
    const projectDir = path.join(root, "project")
    const userConfigPath = path.join(root, "home", ".config", "dev-rover", "config.jsonc")
    mkdirSync(path.join(projectDir, ".dev-rover"), { recursive: true })
    writeFileSync(
      path.join(projectDir, ".dev-rover", "config.jsonc"),
      JSON.stringify({
        tracker: { adapter: "local-md" },
        release: { params: { token: "{env:MY_FAKE_SECRET}" } },
      }),
    )

    const effective = resolveEffectiveConfig({
      projectDir,
      repoDir: projectDir,
      load: (options) => loadConfig({ ...options, userConfigPath, env: { MY_FAKE_SECRET: "super-secret-token-value" } }),
    })

    assert.doesNotMatch(JSON.stringify(effective), /super-secret-token-value/)
    assert.equal(effective.releaseParams.token, "[redacted]")
  })
})
