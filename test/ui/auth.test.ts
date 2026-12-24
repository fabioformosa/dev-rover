import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { AuthStore, DEFAULT_SESSION_TTL_MS, DEFAULT_TOKEN_TTL_MS } from "../../src/ui/server/index.ts"

describe("UI auth store", () => {
  it("mints random single-use bootstrap tokens", () => {
    const auth = new AuthStore()
    try {
      const first = auth.mintToken()
      const second = auth.mintToken()
      assert.ok(first.length >= 32)
      assert.notEqual(first, second)
      assert.equal(auth.consumeToken(first), true)
      assert.equal(auth.consumeToken(first), false)
      assert.equal(auth.consumeToken(second), true)
      assert.equal(auth.consumeToken("not-a-token"), false)
    } finally {
      auth.dispose()
    }
  })

  it("rejects expired tokens and expired sessions without extending sessions", () => {
    let now = 1_000_000
    const auth = new AuthStore({ tokenTtlMs: 1_000, sessionTtlMs: 10_000, now: () => now })
    try {
      const token = auth.mintToken()
      now += 1_001
      assert.equal(auth.consumeToken(token), false)

      const live = auth.mintToken()
      assert.equal(auth.consumeToken(live), true)
      const session = auth.createSession()
      assert.equal(session.maxAgeSeconds, 10)
      assert.equal(auth.hasSession(session.value), true)
      now += 9_000
      assert.equal(auth.hasSession(session.value), true, "still valid before the absolute expiry")
      now += 1_001
      assert.equal(auth.hasSession(session.value), false, "absolute expiry is not extended")
    } finally {
      auth.dispose()
    }
  })

  it("keeps multiple sessions independent and clears everything on disposal", () => {
    const auth = new AuthStore({ tokenTtlMs: DEFAULT_TOKEN_TTL_MS, sessionTtlMs: DEFAULT_SESSION_TTL_MS })
    const first = auth.createSession()
    const second = auth.createSession()
    assert.notEqual(first.value, second.value)
    assert.equal(auth.hasSession(first.value), true)
    assert.equal(auth.hasSession(second.value), true)
    assert.equal(auth.hasSession("forged"), false)

    const token = auth.mintToken()
    auth.dispose()
    auth.dispose()
    assert.equal(auth.hasSession(first.value), false)
    assert.equal(auth.hasSession(second.value), false)
    assert.equal(auth.consumeToken(token), false)
    assert.throws(() => auth.mintToken(), /disposed/)
  })

  it("uses a fresh secret per instance so a value from one store never opens another", () => {
    const one = new AuthStore()
    const two = new AuthStore()
    try {
      const session = one.createSession()
      assert.equal(two.hasSession(session.value), false)
    } finally {
      one.dispose()
      two.dispose()
    }
  })
})
