import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import type { CheckConfig } from "./types.ts"

/**
 * The checks a repository states through its own build files, without running anything: its
 * entry point already holds its specific tasks and flags. `from` names the files they come from.
 */
export function deriveChecks(dir: string): { checks: CheckConfig[]; from: string[] } {
  const checks: CheckConfig[] = []
  const from: string[] = []
  const packageFile = path.join(dir, "package.json")
  if (existsSync(packageFile)) {
    let scripts: Record<string, string> = {}
    try {
      scripts = (JSON.parse(readFileSync(packageFile, "utf8")) as { scripts?: Record<string, string> }).scripts ?? {}
    } catch {
      // A package.json that does not parse states no check.
    }
    const found = ["build", "typecheck", "lint", "test"].filter((name) => scripts[name])
    checks.push(...found.map((name) => ({ id: name, run: name === "test" ? "npm test" : `npm run ${name}` })))
    if (found.length > 0) from.push("package.json")
  }
  const wrapper = process.platform === "win32" ? "gradlew.bat" : "gradlew"
  const gradlew = process.platform === "win32" ? wrapper : `./${wrapper}`
  const gradleFile = ["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"].find((file) => existsSync(path.join(dir, file)))
  if (existsSync(path.join(dir, wrapper))) {
    checks.push({ id: "gradle-check", run: `${gradlew} check` })
    from.push(wrapper)
  } else if (gradleFile) {
    checks.push({ id: "gradle-check", run: "gradle check" })
    from.push(gradleFile)
  }
  if (existsSync(path.join(dir, "pom.xml"))) {
    checks.push({ id: "verify", run: "mvn -q verify" })
    from.push("pom.xml")
  }
  const makefile = path.join(dir, "Makefile")
  if (existsSync(makefile) && /^test[ \t]*:(?!=)/m.test(readFileSync(makefile, "utf8"))) {
    checks.push({ id: checks.some(({ id }) => id === "test") ? "make-test" : "test", run: "make test" })
    from.push("Makefile")
  }
  return { checks, from }
}

/** The source label of derived checks, as /dev-rover config shows it. */
export function derivedSource(from: string[]): string {
  return `detected: ${from.join(", ")}`
}
