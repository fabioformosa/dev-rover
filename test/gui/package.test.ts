import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"

const root = path.resolve(import.meta.dirname, "../..")

describe("Desktop GUI package", () => {
  it("maps the gui-experimental entry Desktop resolves", () => {
    const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
      exports: Record<string, string>
      files: string[]
    }
    assert.equal(manifest.exports["./gui-experimental"], "./dist/gui-experimental.cjs")
    assert.ok(manifest.files.includes("dist"))

    // OpenCode Desktop resolves the package subpath from the checkout, as a self-reference.
    const resolved = import.meta.resolve("dev-rover/gui-experimental")
    assert.ok(resolved.endsWith("/dist/gui-experimental.cjs"), resolved)
  })

  it("ships a CommonJS bundle with the composer contribution", () => {
    const bundle = path.join(root, "dist", "gui-experimental.cjs")
    assert.equal(existsSync(bundle), true, "run npm run build:gui")
    const source = readFileSync(bundle, "utf8")
    assert.match(source, /dev-rover-help/)
    assert.match(source, /dev-rover\.help|Help never sends the command/)
    assert.match(source, /module\.exports|exports\./)
  })

  it("loads without dialing an external service", () => {
    const source = readFileSync(path.join(root, "dist", "gui-experimental.cjs"), "utf8")
    assert.doesNotMatch(source, /\bfetch\s*\(/)
    assert.doesNotMatch(source, /\bXMLHttpRequest\b/)
    assert.doesNotMatch(source, /\bWebSocket\b/)
  })
})
