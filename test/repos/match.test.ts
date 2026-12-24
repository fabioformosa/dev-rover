import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { editDistance, matchRepo, normalize, type MatchTarget } from "../../src/repos/match.ts"

const repo = (name: string, ...names: string[]): MatchTarget => ({ name, names })

function matched(mention: string, targets: MatchTarget[], aliases?: Record<string, string>) {
  const result = matchRepo(mention, targets, aliases ? { aliases } : {})
  assert.equal(result.status, "matched", `${mention}: ${JSON.stringify(result)}`)
  return result.status === "matched" ? result.hit : assert.fail("unreachable")
}

describe("repos/match: the names", () => {
  it("normalizes separators, case and a .git suffix", () => {
    assert.equal(normalize(" S_Onboarding.Service.git "), "s-onboarding-service")
    assert.equal(normalize("a//b__c"), "a-b-c")
  })

  it("takes an exact name as it is", () => {
    const hit = matched("billing-service", [repo("billing-service"), repo("billing-ui")])
    assert.equal(hit.target.name, "billing-service")
    assert.equal(hit.rule, "exact")
    assert.equal(hit.score, 1)
  })

  it("accepts an organizational prefix without being told which one", () => {
    const hit = matched("onboarding-service", [repo("s-onboarding-service"), repo("onboarding-ui")])
    assert.equal(hit.target.name, "s-onboarding-service")
    assert.equal(hit.rule, "suffix")
  })

  it("accepts a long prefix and a different separator the same way", () => {
    assert.equal(matched("onboarding-service", [repo("cosmica-onboarding-service")]).target.name, "cosmica-onboarding-service")
    assert.equal(matched("S_Onboarding_Service", [repo("s-onboarding-service")]).rule, "exact")
  })
})

describe("repos/match: never the wrong repository", () => {
  it("does not resolve a mention to a repository with another tail", () => {
    const targets = [repo("onboarding-ui"), repo("onboarding-service-ui")]
    const result = matchRepo("onboarding-service", targets)

    assert.equal(result.status, "missing")
  })

  it("does not repair a plural into a different repository that exists", () => {
    const targets = [repo("billing-service"), repo("billing-services")]

    assert.equal(matched("billing-service", targets).target.name, "billing-service")
    assert.equal(matched("billing-services", targets).target.name, "billing-services")
    assert.equal(matched("billing-service", targets).rule, "exact")
  })

  it("does not guess between the repositories that share a stem", () => {
    const result = matchRepo("billing", [repo("billing-service"), repo("billing-ui")])

    assert.equal(result.status, "missing")
    assert.deepEqual(result.status === "missing" ? result.nearest.map(({ target }) => target.name).sort((a, b) => a.localeCompare(b)) : [], ["billing-service", "billing-ui"])
  })

  it("reports an ambiguity when two repositories answer to the same name", () => {
    const result = matchRepo("onboarding-service", [repo("onboarding-service"), repo("onboarding-service")])

    assert.equal(result.status, "ambiguous")
    assert.equal(result.status === "ambiguous" ? result.candidates.length : 0, 2)
  })

  it("does not match a substring of a longer name", () => {
    assert.equal(matchRepo("onboarding", [repo("s-onboarding-service")]).status, "missing")
    assert.equal(matchRepo("service", [repo("s-onboarding-service")]).status, "missing")
  })
})

describe("repos/match: typos", () => {
  it("accepts one edit, and flags it as a typo", () => {
    const hit = matched("onbaording-service", [repo("s-onboarding-service")])

    assert.equal(hit.rule, "typo")
    assert.ok(hit.score < 1)
  })

  it("does not go beyond one edit", () => {
    assert.equal(matchRepo("onboardng-srvice", [repo("s-onboarding-service")]).status, "missing")
  })

  it("prefers the exact name over the correction", () => {
    const targets = [repo("onboarding-service"), repo("s-onboarding-service")]
    assert.equal(matched("onboarding-service", targets).rule, "exact")
    assert.equal(matched("onboarding-service", targets).target.name, "onboarding-service")
  })
})

describe("repos/match: aliases", () => {
  it("uses the configured aliases before any rule", () => {
    const hit = matched("il portale", [repo("web-portal-ui"), repo("billing-service")], { "il portale": "web-portal-ui" })

    assert.equal(hit.target.name, "web-portal-ui")
    assert.equal(hit.rule, "alias")
  })

  it("ignores an alias that points nowhere and falls back to the names", () => {
    const hit = matched("web-portal-ui", [repo("web-portal-ui")], { "il portale": "gone" })
    assert.equal(hit.rule, "exact")
  })

  it("never reads Object.prototype keys as aliases", () => {
    for (const mention of ["constructor", "__proto__", "toString", "valueOf", "hasOwnProperty"]) {
      const result = matchRepo(mention, [repo("web-portal-ui")], { aliases: { "il portale": "web-portal-ui" } })
      assert.equal(result.status, "missing", mention)
    }
  })
})

describe("repos/match: the folder name as a second name", () => {
  it("accepts the folder when the slug differs", () => {
    const hit = matched("onboarding-service", [repo("s-onboarding-service", "onboarding-service")])
    assert.equal(hit.target.name, "s-onboarding-service")
  })
})

describe("repos/match: distance", () => {
  it("is the Damerau-Levenshtein distance", () => {
    assert.equal(editDistance("onboarding-service", "s-onboarding-service"), 2)
    assert.equal(editDistance("abc", "abc"), 0)
    assert.equal(editDistance("ab", "ba"), 1)
    assert.equal(editDistance("kitten", "sitting"), 3)
  })
})
