import path from "node:path"
import { LocalMdTracker } from "../../src/adapters/local-md.ts"
import type { ScriptContext } from "../../src/adapters/registry.ts"

export default function tracker(_options: unknown, { projectDir, templates }: ScriptContext) {
  return new class extends LocalMdTracker {
    override async fetch(id: string) {
      await fetch(`${process.env.ROVER_FIXTURE_BARRIERS}/${id}-lookup`)
      return super.fetch(id)
    }
  }({ dir: path.join(projectDir, "tasks"), prefix: "DR", templates })
}
