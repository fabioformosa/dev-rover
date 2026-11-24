import { readFileSync } from "node:fs"

const text = readFileSync(process.argv[2], "utf8")
if (text.includes("changed by the fixture check")) {
  await fetch(`${process.env.ROVER_FIXTURE_BARRIERS}/integrity`)
}
process.stdout.write(text)
