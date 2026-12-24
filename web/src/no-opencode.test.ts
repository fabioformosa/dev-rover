import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const WEB = path.join(ROOT, "web")

function filesUnder(directory: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(directory)) {
    if (entry === "node_modules" || entry === "dist") continue
    const full = path.join(directory, entry)
    if (statSync(full).isDirectory()) files.push(...filesUnder(full))
    else files.push(full)
  }
  return files
}

describe("frontend independence from the editor host", () => {
  it("has no editor SDK dependency or direct editor API calls in web sources or configs", () => {
    const forbiddenNamespace = new RegExp("@" + "open" + "code")
    const forbiddenCall = new RegExp("\\b" + "open" + "code" + "\\s*(?:\\?\\.|\\.)\\s*(?:session|tool|mcp|provider|model|skill|command|location|event|permission|storage)\\b", "i")
    const forbiddenContext = /\bctx\s*\.\s*(?:session|tool|mcp|provider|model|skill|command|location|event|permission|storage)\b/i
    const files = [
      ...filesUnder(WEB),
      path.join(ROOT, "vite.web.config.ts"),
      path.join(ROOT, "vitest.web.config.ts"),
    ]

    for (const file of files) {
      const text = readFileSync(file, "utf8")
      const relative = path.relative(ROOT, file)
      expect(text, `${relative} must not import the editor SDK namespace`).not.toMatch(forbiddenNamespace)
      expect(text, `${relative} must not call or depend on editor APIs`).not.toMatch(forbiddenCall)
      expect(text, `${relative} must not use the editor plugin context`).not.toMatch(forbiddenContext)
    }

    const imports = filesUnder(WEB)
      .filter((file) => /\.(?:ts|tsx)$/.test(file))
      .flatMap((file) => [...readFileSync(file, "utf8").matchAll(/from\s+["']([^"']+)["']/g)].map((match) => ({ file, specifier: match[1]! })))
    for (const { file, specifier } of imports) {
      expect(specifier, `${path.relative(ROOT, file)} imports ${specifier}`).not.toMatch(forbiddenNamespace)
      expect(specifier.toLowerCase(), `${path.relative(ROOT, file)} imports ${specifier}`).not.toContain("open" + "code")
    }
  })
})
