import { runContainedCommand } from "../src/adapters/containment.ts"

/**
 * Runs one repository command as a contained unit, for package scripts that invoke a tool directly
 * (`test:web`, `test:e2e:web`) instead of a TypeScript entry point that contains itself.
 */
const args = process.argv.slice(2)
const env = { ...process.env, DEV_ROVER_CONTAINED_ENTRY: "1" }
let result
if (args[0] === "--shell") {
  const command = args.slice(1).join(" ")
  if (!command) {
    console.error("usage: run-contained.ts --shell <command> | <file> [args...]")
    process.exit(2)
  }
  result = await runContainedCommand({ shell: true, command, cwd: process.cwd(), env, stdio: "inherit" })
} else {
  const [file, ...rest] = args
  if (!file) {
    console.error("usage: run-contained.ts --shell <command> | <file> [args...]")
    process.exit(2)
  }
  result = await runContainedCommand({ shell: false, file, args: rest, cwd: process.cwd(), env, stdio: "inherit" })
}
if (result.cleanupFailed && result.cleanupDiagnostic) process.stderr.write(`${result.cleanupDiagnostic}\n`)
process.exit(result.code)
