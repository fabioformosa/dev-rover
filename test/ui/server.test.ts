import assert from "node:assert/strict"
import net from "node:net"
import { describe, it } from "node:test"
import { inspect } from "node:util"
import { CONTENT_SECURITY_POLICY, UiRuntime } from "../../src/ui/server/index.ts"
import { createUiFixture, exchangeToken, fakeHost, portOf, request, tokenOf } from "./helpers.ts"

function rawHttp(port: number, raw: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write(raw))
    let data = ""
    socket.on("data", (chunk) => { data += chunk.toString("utf8") })
    socket.on("end", () => resolve(data))
    socket.on("error", reject)
    socket.setTimeout(2_000, () => { socket.destroy(); reject(new Error("raw request timed out")) })
  })
}

describe("UI runtime lifecycle", () => {
  it("lazily starts one loopback server on an OS-assigned port and shares it across repeated and concurrent calls", async () => {
    const fixture = createUiFixture()
    const host = fakeHost({ assetRoot: fixture.assetRoot })
    const runtime = new UiRuntime(host)
    try {
      assert.equal(runtime.address, undefined, "nothing listens before the first call")

      const [first, second] = await Promise.all([runtime.open(), runtime.open()])
      const third = await runtime.open()
      const firstPort = portOf(first.url)
      const secondPort = portOf(second.url)

      assert.ok(firstPort > 0 && firstPort < 65536)
      assert.equal(secondPort, firstPort, "concurrent calls share one server")
      assert.equal(portOf(third.url), firstPort, "later calls reuse the same server")
      assert.equal(runtime.address, `http://127.0.0.1:${firstPort}`)
      assert.equal(runtime.boundAddress, "127.0.0.1", "the socket is bound only to the IPv4 loopback address")
      assert.match(first.url, /^http:\/\/127\.0\.0\.1:\d+\/#token=[A-Za-z0-9_-]+$/)
      assert.notEqual(tokenOf(first.url), tokenOf(second.url), "every call mints its own token")
      assert.notEqual(tokenOf(first.url), tokenOf(third.url))
      assert.deepEqual(host.browserUrls, [first.url, second.url, third.url], "the browser is opened for every URL")
      assert.equal(host.disposalRegistrations(), 1, "one disposal cleanup for the one server")

      const page = await request({ port: firstPort, path: "/" })
      assert.equal(page.status, 200)
    } finally {
      await runtime.dispose()
    }
  })

  it("keeps separate instances on independent servers, ports and credentials", async () => {
    const firstHost = fakeHost()
    const secondHost = fakeHost({ project: { name: "other", directory: "C:\\work\\other" }, version: "2.0.0" })
    const first = new UiRuntime(firstHost)
    const second = new UiRuntime(secondHost)
    try {
      const firstUrl = (await first.open()).url
      const secondUrl = (await second.open()).url
      const firstPort = portOf(firstUrl)
      const secondPort = portOf(secondUrl)
      assert.notEqual(firstPort, secondPort)

      const firstExchange = await exchangeToken(firstUrl)
      assert.equal(firstExchange.status, 200)

      const crossToken = await request({ port: secondPort, method: "POST", path: "/api/session", body: { token: tokenOf(firstUrl) } })
      assert.equal(crossToken.status, 401, "a token belongs to its own instance")

      const crossSession = await request({ port: secondPort, path: "/api/status", headers: { Cookie: firstExchange.cookie } })
      assert.equal(crossSession.status, 401, "a cookie belongs to its own instance")

      const ownStatus = await request({ port: firstPort, path: "/api/status", headers: { Cookie: firstExchange.cookie } })
      assert.equal(ownStatus.status, 200)
      assert.deepEqual(ownStatus.json(), { project: { name: "demo-project", directory: firstHost.project.directory }, server: { version: "9.9.9-test" } })

      await first.dispose()
      const stillRunning = await request({ port: secondPort, path: "/api/status", headers: { Cookie: (await exchangeToken(secondUrl)).cookie } })
      assert.equal(stillRunning.status, 200)
    } finally {
      await first.dispose()
      await second.dispose()
    }
  })

  it("swallows browser launch failures and still returns the complete URL", async () => {
    const throwing = new UiRuntime(fakeHost({ openBrowser: () => { throw new Error("no browser") } }))
    const rejecting = new UiRuntime(fakeHost({ openBrowser: async () => { throw new Error("no browser") } }))
    try {
      const first = await throwing.open()
      const second = await rejecting.open()
      assert.match(first.url, /^http:\/\/127\.0\.0\.1:\d+\/#token=[A-Za-z0-9_-]+$/)
      assert.match(second.url, /^http:\/\/127\.0\.0\.1:\d+\/#token=[A-Za-z0-9_-]+$/)
      const page = await request({ port: portOf(second.url), path: "/" })
      assert.equal(page.status, 200)
    } finally {
      await throwing.dispose()
      await rejecting.dispose()
    }
  })

  it("disposes idempotently, closes the server and invalidates tokens and sessions", async () => {
    const runtime = new UiRuntime(fakeHost())
    const first = await runtime.open()
    const second = await runtime.open()
    const exchanged = await exchangeToken(second.url)
    assert.equal(exchanged.status, 200)
    const port = portOf(first.url)
    assert.equal((await request({ port, path: "/api/status", headers: { Cookie: exchanged.cookie } })).status, 200)

    await Promise.all([runtime.dispose(), runtime.dispose()])
    assert.equal(runtime.address, undefined)
    await runtime.dispose()

    await assert.rejects(request({ port, path: "/" }), (error: NodeJS.ErrnoException) => error.code === "ECONNREFUSED")
    await assert.rejects(request({ port, method: "POST", path: "/api/session", body: { token: tokenOf(first.url) } }))
  })

  it("disposes cleanly while the first start is still in flight", async () => {
    const runtime = new UiRuntime(fakeHost())
    const opening = runtime.open()
    const disposing = runtime.dispose()
    await disposing
    await assert.rejects(opening, /not running/)
    assert.equal(runtime.address, undefined)
    await runtime.dispose()
  })

  it("stops the server when the host disposes its registered cleanup", async () => {
    const host = fakeHost()
    const runtime = new UiRuntime(host)
    const opened = await runtime.open()
    const port = portOf(opened.url)
    await host.hostDispose()
    await runtime.dispose()
    await assert.rejects(request({ port, path: "/" }), (error: NodeJS.ErrnoException) => error.code === "ECONNREFUSED")
  })

  it("disposes cleanly before starting", async () => {
    const host = fakeHost()
    const runtime = new UiRuntime(host)
    await runtime.dispose()
    await runtime.dispose()
    await assert.rejects(runtime.open(), /not running/)
  })
})

describe("UI authentication and sessions", () => {
  it("exchanges a fragment token for an HttpOnly SameSite=Strict session cookie and supports independent sessions", async () => {
    const runtime = new UiRuntime(fakeHost())
    try {
      const firstUrl = (await runtime.open()).url
      const secondUrl = (await runtime.open()).url
      assert.equal(new URL(firstUrl).search, "", "the token is only in the fragment, never the query")
      assert.equal(new URL(firstUrl).pathname, "/")

      const first = await exchangeToken(firstUrl)
      assert.equal(first.status, 200)
      assert.deepEqual(first.headers["cache-control"], "no-store")
      assert.match(first.setCookie, /HttpOnly/)
      assert.match(first.setCookie, /SameSite=Strict/)
      assert.match(first.setCookie, /Path=\//)
      assert.match(first.setCookie, /Max-Age=28800/)
      assert.ok(!first.setCookie.includes(tokenOf(firstUrl)), "the cookie does not carry the bootstrap token")
      const firstJson = await request({ port: portOf(firstUrl), method: "POST", path: "/api/session", body: { token: tokenOf(firstUrl) } })
      assert.equal(firstJson.status, 401, "reused bootstrap token is rejected")
      const firstResponse = first.status

      const reused = await request({ port: portOf(firstUrl), method: "POST", path: "/api/session", body: { token: tokenOf(firstUrl) } })
      assert.equal(reused.status, 401)
      assert.equal(firstResponse, 200)

      const second = await exchangeToken(secondUrl)
      assert.equal(second.status, 200)
      assert.notEqual(first.cookie, second.cookie)

      const statusHeaders = { Cookie: first.cookie }
      const firstStatus = await request({ port: portOf(firstUrl), path: "/api/status", headers: statusHeaders })
      const secondStatus = await request({ port: portOf(firstUrl), path: "/api/status", headers: { Cookie: second.cookie } })
      assert.equal(firstStatus.status, 200, "the first session survives a later invocation")
      assert.equal(secondStatus.status, 200, "later invitations leave earlier sessions valid")
    } finally {
      await runtime.dispose()
    }
  })

  it("rejects expired tokens, expired sessions, missing sessions and forged cookies with 401", async () => {
    let now = 1_000_000
    const runtime = new UiRuntime(fakeHost(), { tokenTtlMs: 1_000, sessionTtlMs: 5_000, now: () => now })
    try {
      const expiredUrl = (await runtime.open()).url
      now += 1_001
      const expiredExchange = await request({ port: portOf(expiredUrl), method: "POST", path: "/api/session", body: { token: tokenOf(expiredUrl) } })
      assert.equal(expiredExchange.status, 401)

      const liveUrl = (await runtime.open()).url
      const live = await exchangeToken(liveUrl)
      assert.equal(live.status, 200)
      const port = portOf(liveUrl)
      const ok = await request({ port, path: "/api/status", headers: { Cookie: live.cookie } })
      assert.equal(ok.status, 200)

      now += 5_001
      const expired = await request({ port, path: "/api/status", headers: { Cookie: live.cookie } })
      assert.equal(expired.status, 401)
      assert.equal(expired.json<{ error: { code: string } }>().error.code, "UNAUTHENTICATED")

      const missing = await request({ port, path: "/api/status" })
      assert.equal(missing.status, 401)
      const forged = await request({ port, path: "/api/status", headers: { Cookie: "dev_rover_ui_session=forged" } })
      assert.equal(forged.status, 401)
      const unknownToken = await request({ port, method: "POST", path: "/api/session", body: { token: "unknown-token" } })
      assert.equal(unknownToken.status, 401)
    } finally {
      await runtime.dispose()
    }
  })

  it("never writes bootstrap tokens, bootstrap URLs or session cookies to logs", async () => {
    const logged: string[] = []
    const methods = ["log", "info", "warn", "error"] as const
    const originals = methods.map((method) => console[method])
    for (const method of methods) {
      console[method] = (...args: unknown[]) => {
        logged.push(args.map((arg) => inspect(arg, { depth: 4 })).join(" "))
      }
    }
    try {
      const runtime = new UiRuntime(fakeHost())
      try {
        const opened = await runtime.open()
        const token = tokenOf(opened.url)
        const exchanged = await exchangeToken(opened.url)
        assert.equal(exchanged.status, 200)
        const cookieValue = exchanged.cookie.slice(exchanged.cookie.indexOf("=") + 1)
        assert.ok(cookieValue.length > 0)
        const port = portOf(opened.url)
        assert.equal((await request({ port, method: "POST", path: "/api/session", body: { token } })).status, 401)
        await runtime.dispose()
        const output = logged.join("\n")
        for (const secret of [token, opened.url, cookieValue, exchanged.cookie]) {
          assert.ok(!output.includes(secret), "credentials leaked to logs")
        }
      } finally {
        await runtime.dispose()
      }
    } finally {
      methods.forEach((method, index) => {
        console[method] = originals[index]!
      })
    }
  })

  it("requires a valid session on every API route except the token exchange", async () => {
    const runtime = new UiRuntime(fakeHost())
    try {
      const url = (await runtime.open()).url
      const port = portOf(url)
      assert.equal((await request({ port, path: "/api/status" })).status, 401)
      assert.equal((await request({ port, path: "/api/unknown" })).status, 401)
      const cookie = (await exchangeToken(url)).cookie
      assert.equal((await request({ port, path: "/api/unknown", headers: { Cookie: cookie } })).status, 404)
      assert.equal((await request({ port, path: "/api/", headers: { Cookie: cookie } })).status, 404)
    } finally {
      await runtime.dispose()
    }
  })
})

describe("UI HTTP protections and static assets", () => {
  it("requires the exact loopback Host on every request", async () => {
    const runtime = new UiRuntime(fakeHost())
    try {
      const url = (await runtime.open()).url
      const port = portOf(url)
      for (const host of [`localhost:${port}`, `127.0.0.1`, `127.0.0.1:${port + 1}`, `evil.test:${port}`, `127.0.0.1:${port}\/evil`]) {
        const response = await request({ port, path: "/", host })
        assert.equal(response.status, 403, `host ${JSON.stringify(host)}`)
        assert.equal(response.json<{ error: { code: string } }>().error.code, "FORBIDDEN")
      }
      const missingHost = await rawHttp(port, "GET / HTTP/1.0\r\n\r\n")
      assert.match(missingHost, /^HTTP\/1\.1 403 /)
      assert.equal((await request({ port, path: "/", host: `127.0.0.1:${port}` })).status, 200)
      assert.equal((await request({ port, path: "/api/status", host: "localhost" })).status, 403, "Host is checked before auth")
    } finally {
      await runtime.dispose()
    }
  })

  it("requires the exact same-origin Origin on state-changing requests", async () => {
    const runtime = new UiRuntime(fakeHost())
    try {
      const url = (await runtime.open()).url
      const port = portOf(url)
      const token = tokenOf(url)
      for (const origin of [null, "http://evil.test", `https://127.0.0.1:${port}`, `http://localhost:${port}`, `http://127.0.0.1:${port + 1}`, "null"]) {
        const response = await request({ port, method: "POST", path: "/api/session", body: { token }, origin })
        assert.equal(response.status, 403, `origin ${JSON.stringify(origin)}`)
        assert.equal(response.json<{ error: { code: string } }>().error.code, "FORBIDDEN")
      }
      const cookie = (await exchangeToken(url)).cookie
      const noOrigin = await request({ port, method: "POST", path: "/api/status", headers: { Cookie: cookie }, origin: null })
      assert.equal(noOrigin.status, 403)
      const withOrigin = await request({ port, method: "POST", path: "/api/status", headers: { Cookie: cookie }, origin: `http://127.0.0.1:${port}` })
      assert.equal(withOrigin.status, 405)
      const getNoOrigin = await request({ port, path: "/api/status", headers: { Cookie: cookie }, origin: null })
      assert.equal(getNoOrigin.status, 200)
    } finally {
      await runtime.dispose()
    }
  })

  it("sends no CORS headers and rejects preflight without permissive headers", async () => {
    const runtime = new UiRuntime(fakeHost())
    try {
      const url = (await runtime.open()).url
      const port = portOf(url)
      const cookie = (await exchangeToken(url)).cookie
      const responses = await Promise.all([
        request({ port, path: "/" }),
        request({ port, path: "/api/status", headers: { Cookie: cookie } }),
        request({ port, path: "/api/status" }),
        request({ port, path: "/", host: "evil.test" }),
        request({ port, path: "/api/missing", headers: { Cookie: cookie } }),
        request({ port, method: "OPTIONS", path: "/api/status", headers: { Origin: "http://evil.test", "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "content-type" } }),
        request({ port, method: "OPTIONS", path: "/api/session", headers: { Origin: `http://127.0.0.1:${port}`, "Access-Control-Request-Method": "POST" } }),
      ])
      for (const response of responses) {
        const cors = Object.keys(response.headers).filter((name) => name.startsWith("access-control-"))
        assert.deepEqual(cors, [], `CORS headers leaked: ${cors.join(", ")}`)
      }
      const preflight = responses[5]!
      assert.equal(preflight.status, 405)
      assert.equal(preflight.headers["access-control-allow-origin"], undefined)
      assert.equal(preflight.headers["access-control-allow-methods"], undefined)
      assert.equal(preflight.headers["access-control-allow-headers"], undefined)
    } finally {
      await runtime.dispose()
    }
  })

  it("sends the self-only CSP and frame denial on every response", async () => {
    const runtime = new UiRuntime(fakeHost())
    try {
      const url = (await runtime.open()).url
      const port = portOf(url)
      const cookie = (await exchangeToken(url)).cookie
      const responses = [
        await request({ port, path: "/" }),
        await request({ port, path: "/api/status", headers: { Cookie: cookie } }),
        await request({ port, path: "/api/status" }),
        await request({ port, path: "/", host: "evil.test" }),
        await request({ port, path: "/api/missing", headers: { Cookie: cookie } }),
        await request({ port, method: "POST", path: "/api/session", body: "{" }),
      ]
      for (const response of responses) {
        const policy = String(response.headers["content-security-policy"])
        assert.equal(policy, CONTENT_SECURITY_POLICY)
        for (const directive of [
          "default-src 'self'",
          "script-src 'self'",
          "style-src 'self'",
          "font-src 'self'",
          "img-src 'self'",
          "connect-src 'self'",
          "object-src 'none'",
          "base-uri 'none'",
          "form-action 'self'",
          "frame-ancestors 'none'",
        ]) {
          assert.ok(policy.includes(directive), `missing CSP directive: ${directive}`)
        }
        assert.ok(!policy.includes("unsafe-inline"), "no inline script/style exception")
        assert.equal(response.headers["x-frame-options"], "DENY")
        assert.equal(response.headers["x-content-type-options"], "nosniff")
      }
    } finally {
      await runtime.dispose()
    }
  })

  it("serves static assets from the host asset root with correct MIME types and SPA fallback", async () => {
    const fixture = createUiFixture()
    const runtime = new UiRuntime(fakeHost({ assetRoot: fixture.assetRoot }))
    try {
      const url = (await runtime.open()).url
      const port = portOf(url)
      const index = await request({ port, path: "/" })
      assert.equal(index.status, 200)
      assert.match(String(index.headers["content-type"]), /^text\/html/)
      assert.match(index.body, /src="\/assets\/app\.js"/)

      const script = await request({ port, path: "/assets/app.js" })
      assert.equal(script.status, 200)
      assert.match(String(script.headers["content-type"]), /^text\/javascript/)
      assert.match(script.body, /dev-rover ui fixture/)

      const style = await request({ port, path: "/assets/app.css" })
      assert.match(String(style.headers["content-type"]), /^text\/css/)

      const svg = await request({ port, path: "/assets/logo.svg" })
      assert.equal(svg.headers["content-type"], "image/svg+xml")

      const head = await request({ port, method: "HEAD", path: "/assets/app.js" })
      assert.equal(head.status, 200)
      assert.equal(head.body, "")

      const spa = await request({ port, path: "/projects" })
      assert.equal(spa.status, 200)
      assert.match(String(spa.headers["content-type"]), /^text\/html/)
      assert.match(spa.body, /dev-rover UI/)

      const repoFile = await request({ port, path: "/package.json" })
      assert.equal(repoFile.status, 200, "missing paths fall back to the SPA")
      assert.match(String(repoFile.headers["content-type"]), /^text\/html/)
      assert.ok(!repoFile.body.includes("\"name\": \"dev-rover\""), "never serves from the current working directory")

      const directory = await request({ port, path: "/subdir/" })
      assert.equal(directory.status, 404)
      assert.ok(!directory.body.includes("LISTED-FILE-MUST-NOT-APPEAR"), "never lists directories")
      assert.equal(directory.json<{ error: { code: string } }>().error.code, "NOT_FOUND")
    } finally {
      await runtime.dispose()
    }
  })

  it("rejects path traversal, encoded traversal and backslashes", async () => {
    const fixture = createUiFixture()
    const runtime = new UiRuntime(fakeHost({ assetRoot: fixture.assetRoot }))
    try {
      const url = (await runtime.open()).url
      const port = portOf(url)
      for (const pathname of [
        "/%2e%2e/secret.txt",
        "/..%2fsecret.txt",
        "/%2e%2e%5csecret.txt",
        "/assets/%2e%2e/%2e%2e/secret.txt",
        "/subdir/%2e%2e/%2e%2e/secret.txt",
        "/%E0%A4%A",
      ]) {
        const response = await request({ port, path: pathname })
        assert.equal(response.status, 403, pathname)
        assert.ok(!response.body.includes("TOP-SECRET-OUTSIDE-ROOT"), `traversal leaked content for ${pathname}`)
      }
    } finally {
      await runtime.dispose()
    }
  })

  it("returns structured 404 for unknown API routes and 405 for unsupported methods", async () => {
    const runtime = new UiRuntime(fakeHost())
    try {
      const url = (await runtime.open()).url
      const port = portOf(url)
      const cookie = (await exchangeToken(url)).cookie
      const unknown = await request({ port, path: "/api/unknown", headers: { Cookie: cookie } })
      assert.equal(unknown.status, 404)
      assert.deepEqual(unknown.json(), { error: { code: "NOT_FOUND", message: "Not found." } })
      assert.notEqual((await request({ port, path: "/api/unknown", headers: { Cookie: cookie } })).headers["content-type"], "text/html")

      const getSession = await request({ port, path: "/api/session" })
      assert.equal(getSession.status, 405)
      assert.equal(getSession.headers.allow, "POST")
      assert.equal(getSession.json<{ error: { code: string } }>().error.code, "METHOD_NOT_ALLOWED")

      const postStatus = await request({ port, method: "POST", path: "/api/status", headers: { Cookie: cookie } })
      assert.equal(postStatus.status, 405)
      assert.equal(postStatus.headers.allow, "GET")

      const deleteUnknown = await request({ port, method: "DELETE", path: "/api/unknown", headers: { Cookie: cookie } })
      assert.equal(deleteUnknown.status, 404, "unknown API path stays 404 after auth")

      const postStatic = await request({ port, method: "POST", path: "/assets/app.js" })
      assert.equal(postStatic.status, 405)
      assert.equal(postStatic.json<{ error: { code: string } }>().error.code, "METHOD_NOT_ALLOWED")

      const patchSession = await request({ port, method: "PATCH", path: "/api/session", body: {} })
      assert.equal(patchSession.status, 405)
    } finally {
      await runtime.dispose()
    }
  })

  it("validates token exchange payloads with property-level details and leaks no internals", async () => {
    const runtime = new UiRuntime(fakeHost())
    try {
      const url = (await runtime.open()).url
      const port = portOf(url)
      const missing = await request({ port, method: "POST", path: "/api/session", body: {} })
      assert.equal(missing.status, 400)
      const envelope = missing.json<{ error: { code: string; message: string; details: Array<{ path: string; message: string }> } }>()
      assert.equal(envelope.error.code, "VALIDATION_ERROR")
      assert.equal(envelope.error.details[0]?.path, "token")
      assert.equal(typeof envelope.error.details[0]?.message, "string")

      const extra = await request({ port, method: "POST", path: "/api/session", body: { token: "abc", project: "/etc" } })
      assert.equal(extra.status, 400)
      assert.ok(extra.json<{ error: { details: Array<{ path: string }> } }>().error.details.some((detail) => detail.path.length > 0))

      const malformed = await request({ port, method: "POST", path: "/api/session", body: "{" })
      assert.equal(malformed.status, 400)
      const malformedJson = malformed.json<{ error: { code: string; message: string; details?: Array<{ path: string }> } }>()
      assert.equal(malformedJson.error.code, "VALIDATION_ERROR")
      assert.ok(!malformed.body.includes("SyntaxError"))
      assert.ok(!malformed.body.includes("at JSON.parse"))
      assert.equal(malformedJson.error.details?.[0]?.path, "body")

      const tooLarge = await request({ port, method: "POST", path: "/api/session", body: JSON.stringify({ token: "x".repeat(70 * 1024) }) })
      assert.equal(tooLarge.status, 400)

      const wrongMethod = await request({ port, path: "/api/session" })
      assert.equal(wrongMethod.status, 405)
    } finally {
      await runtime.dispose()
    }
  })

  it("serves the host-resolved project and version from GET /api/status, ignoring client project input", async () => {
    const fixture = createUiFixture()
    const project = { name: "acme-app", directory: fixture.root }
    const runtime = new UiRuntime(fakeHost({ assetRoot: fixture.assetRoot, project, version: "1.2.3" }))
    try {
      const url = (await runtime.open()).url
      const port = portOf(url)
      const cookie = (await exchangeToken(url)).cookie
      const status = await request({
        port,
        path: "/api/status?project=/srv/evil&directory=/etc&name=other",
        headers: { Cookie: cookie },
      })
      assert.equal(status.status, 200)
      assert.deepEqual(status.json(), { project: { name: "acme-app", directory: fixture.root }, server: { version: "1.2.3" } })
      assert.deepEqual(Object.keys(status.json<Record<string, unknown>>()).toSorted((a, b) => a.localeCompare(b)), ["project", "server"])
    } finally {
      await runtime.dispose()
    }
  })

  it("returns a generic 500 envelope without stacks, paths or exception details", async () => {
    const fixture = createUiFixture()
    const host = fakeHost({ assetRoot: fixture.assetRoot })
    Object.defineProperty(host, "project", {
      configurable: true,
      get() {
        throw new Error("SECRET_INTERNAL boom at C:\\Users\\secret\\config.ts class InternalFailure")
      },
    })
    const runtime = new UiRuntime(host)
    try {
      const url = (await runtime.open()).url
      const port = portOf(url)
      const cookie = (await exchangeToken(url)).cookie
      const response = await request({ port, path: "/api/status", headers: { Cookie: cookie } })
      assert.equal(response.status, 500)
      assert.deepEqual(response.json(), { error: { code: "INTERNAL_ERROR", message: "Internal server error." } })
      for (const leak of ["SECRET_INTERNAL", "boom", "Users", "config.ts", "InternalFailure", "Error:", "at "]) {
        assert.ok(!response.body.includes(leak), `response leaked ${leak}`)
      }
      assert.equal(response.headers["x-frame-options"], "DENY")
      assert.equal(response.headers["content-security-policy"], CONTENT_SECURITY_POLICY)
    } finally {
      await runtime.dispose()
    }
  })
})
