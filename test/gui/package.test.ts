import assert from "node:assert/strict"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { Ajv } from "ajv"

const root = path.resolve(import.meta.dirname, "../..")

function parseManifest(text: string) {
  const values: Record<string, unknown> = {}
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith("#")) continue
    const at = line.indexOf("=")
    assert.ok(at > 0, `unparsed plugin.toml line: ${raw}`)
    const key = line.slice(0, at).trim()
    const rawValue = line.slice(at + 1).trim()
    assert.match(key, /^\w+$/, `unparsed plugin.toml key: ${key}`)
    if (rawValue.startsWith('"') || rawValue.startsWith("[")) values[key] = JSON.parse(rawValue)
    else values[key] = rawValue
  }
  return values
}

describe("Psychoscript Desktop plugin package", () => {
  it("maps the gui-experimental entry Desktop resolves to the plugin folder manifest", () => {
    const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
      exports: Record<string, string>
      files: string[]
      scripts: Record<string, string>
    }
    assert.equal(manifest.exports["./gui-experimental"], "./gui/plugin.toml")
    assert.ok(manifest.files.includes("gui"))
    assert.equal(manifest.scripts.prepack, "npm run build")
    assert.equal("build:gui" in manifest.scripts, false)
    assert.equal("build:release" in manifest.scripts, false)

    // OpenCode Desktop resolves the package subpath from the checkout, as a self-reference.
    const resolved = import.meta.resolve("dev-rover/gui-experimental")
    assert.ok(resolved.endsWith("/gui/plugin.toml"), resolved)
  })

  it("declares a schema-valid Psychoscript manifest with the package version and server-rpc capability", () => {
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { version: string }
    const text = readFileSync(path.join(root, "gui", "plugin.toml"), "utf8")
    assert.match(text, /^#:schema\s+\S*@opencode\/plugin\/gui-experimental\/plugin\.schema\.json\s*$/m)
    const values = parseManifest(text)
    assert.deepEqual(values, {
      id: "dev-rover",
      name: "dev-rover",
      version: pkg.version,
      contract: "1.22",
      description: "Shows contextual help for /dev-rover commands beside the OpenCode Desktop composer.",
      entry: "init.js",
      capabilities: ["server-rpc"],
    })

    const schema = JSON.parse(readFileSync(path.join(root, "node_modules", "@opencode", "plugin", "gui-experimental", "plugin.schema.json"), "utf8"))
    const ajv = new Ajv({ allErrors: true, strict: false })
    const validate = ajv.compile(schema)
    assert.equal(validate(values), true, JSON.stringify(validate.errors))
  })

  it("ships a zero-build CommonJS window entry with no committed bundle or Vite configuration", () => {
    assert.equal(existsSync(path.join(root, "gui", "gui-experimental.cjs")), false)
    assert.equal(existsSync(path.join(root, "vite.config.ts")), false)
    assert.equal(existsSync(path.join(root, "src", "gui.tsx")), false)
    assert.equal(existsSync(path.join(root, "src", "gui", "help.css")), false)
    assert.equal(existsSync(path.join(root, "gui", "init.js")), true)
    assert.equal(existsSync(path.join(root, "gui", "plugin.toml")), true)
    const nested = JSON.parse(readFileSync(path.join(root, "gui", "package.json"), "utf8")) as { type?: string }
    assert.equal(nested.type, "commonjs")

    const init = readFileSync(path.join(root, "gui", "init.js"), "utf8")
    assert.match(init, /module\.exports\s*=\s*plugin\.defineWindow\(/)
    assert.match(init, /ctx\.AddComposerPill\(/)
    assert.match(init, /Server\.RpcAsync|createHelpWindow/)
  })

  it("keeps the window modules free of external network, send actions and direct file or environment reads", () => {
    const gui = path.join(root, "gui")
    for (const file of readdirSync(gui).filter((name) => name.endsWith(".js"))) {
      const source = readFileSync(path.join(gui, file), "utf8")
      assert.doesNotMatch(source, /\bfetch\s*\(/)
      assert.doesNotMatch(source, /\bXMLHttpRequest\b/)
      assert.doesNotMatch(source, /\bWebSocket\b/)
      assert.doesNotMatch(source, /\bRequestAsync\b/)
      assert.doesNotMatch(source, /["']node:/)
      assert.doesNotMatch(source, /require\(\s*["'](?:fs|path|node:fs|node:path)["']\s*\)/)
      assert.doesNotMatch(source, /\bprocess\./)
      assert.doesNotMatch(source, /GetService\(\s*["']Http["']\s*\)|services\.Http\b/)
    }
    const windowModule = readFileSync(path.join(gui, "help-window.js"), "utf8")
    assert.match(windowModule, /Help never sends the command\. You stay in control\./)
    assert.match(windowModule, /dev-rover\.help/)
  })
})
