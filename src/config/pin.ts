import { applyEdits, modify } from "jsonc-parser"

export const REPO_SCHEMA = "https://dev-rover.ai/repo.schema.json"

/**
 * Sets repository settings in the text of a repo.jsonc (or of the project's repos/<name>.jsonc),
 * creating the file when there is none. Keys are dotted paths; comments and layout stay.
 */
export function pinRepoSettings(text: string | undefined, values: Record<string, unknown>): string {
  let result = text ?? `// dev-rover settings of this repository that cannot be derived from it.\n{\n  "$schema": "${REPO_SCHEMA}"\n}\n`
  const eol = result.includes("\r\n") ? "\r\n" : "\n"
  for (const [key, value] of Object.entries(values)) {
    result = applyEdits(result, modify(result, key.split("."), value, { formattingOptions: { insertSpaces: true, tabSize: 2, eol } }))
  }
  return result
}
