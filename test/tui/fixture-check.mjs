import { appendFileSync } from "node:fs"

const response = await fetch(`${process.env.ROVER_FIXTURE_BARRIERS}/checks`)
// Only the test of the checks-to-review handoff needs a diff for the integrity scan.
if (response.status === 201) appendFileSync("integrity.txt", "changed by the fixture check\n")
process.exitCode = response.ok ? 0 : 1
