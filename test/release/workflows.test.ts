import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { SHARDS } from "../../scripts/test-shards.ts"

const workflow = (name: string) => readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), "utf8")

test("CI isolates every push and cancels only superseded pull requests", () => {
  const ci = workflow("ci")
  assert.match(ci, /push:\n {2}pull_request:/)
  assert.match(ci, /pull_request:\s+branches: \[main\]/)
  assert.match(ci, /contents: read/)
  assert.match(ci, /group: ci-\$\{\{ github\.event_name \}\}-\$\{\{ github\.event\.pull_request\.number \|\| github\.run_id \}\}/)
  assert.match(ci, /cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/)
  assert.match(ci, /node-version: 24/)
})

test("CI runs typecheck, lint, the declared test shards, web tests and Playwright E2E in parallel, then one aggregating check", () => {
  const ci = workflow("ci")
  const shards = Object.keys(SHARDS).join(", ")
  assert.match(ci, /typecheck:\s+runs-on: ubuntu-latest[\s\S]*?- run: npm run typecheck/)
  assert.match(ci, /lint:\s+runs-on: ubuntu-latest[\s\S]*?- run: npm run lint/)
  assert.match(ci, new RegExp(`test:\\s+runs-on: ubuntu-latest[\\s\\S]*?matrix:\\s+shard: \\[${shards}\\]`))
  assert.match(ci, /node scripts\/test-shard\.ts \$\{\{ matrix\.shard \}\}/)
  const shardRun = ci.split("\n").find((line) => line.includes("node scripts/test-shard.ts ${{ matrix.shard }}"))
  assert.ok(shardRun, "CI runs the shard script")
  assert.doesNotMatch(shardRun, /--test-concurrency/, "CI derives shard concurrency instead of fixing a worker count")
  assert.match(ci, /name: coverage-\$\{\{ matrix\.shard \}\}/)
  assert.match(ci, /path: coverage\/lcov-\$\{\{ matrix\.shard \}\}\.info/)
  assert.match(ci, /web:\s+runs-on: ubuntu-latest[\s\S]*?- run: npm run test:web[\s\S]*?name: coverage-web\s+path: coverage\/web\/lcov\.info\s+if-no-files-found: error/)
  const webJob = ci.split("\n  web:\n")[1]!.split("\n  e2e:\n")[0]!
  assert.doesNotMatch(webJob, /^ {4}needs:/m, "the web job runs parallel and off the critical path")
  const e2eJob = ci.split("\n  e2e:\n")[1]!.split("\n  check:\n")[0]!
  assert.match(e2eJob, /- run: \.\/node_modules\/\.bin\/playwright install --with-deps chromium/, "the E2E job installs the Chromium browser and system deps through the locked package")
  assert.match(e2eJob, /- run: npm run test:e2e:web/)
  assert.doesNotMatch(e2eJob, /^ {4}needs:/m, "the E2E job runs parallel and off the critical path")
  assert.match(ci, /check:\s+needs: \[typecheck, lint, test, web, e2e\]/)
  assert.match(ci, /actions\/download-artifact@v4[\s\S]*?pattern: coverage-\*/)
  assert.match(ci, /run: node scripts\/merge-lcov\.ts coverage\/lcov\.info coverage-shards\/\*\/lcov-\*\.info coverage-shards\/coverage-web\/lcov\.info/)
  assert.match(ci, /name: coverage\s+path: coverage\/lcov\.info\s+if-no-files-found: error/)
  assert.doesNotMatch(ci, /npm run check/, "the checks are separate jobs now")
  // Every npm install job uses the npm cache consistently.
  const setupBlocks = ci.split("actions/setup-node@v6").slice(1).map((block) => block.split("\n      - ")[0]!)
  assert.ok(setupBlocks.length >= 6)
  for (const block of setupBlocks) assert.match(block, /cache: npm/)
  const check = ci.split("\n  check:\n")[1]!.split("\n  sonarqube:\n")[0]!
  assert.doesNotMatch(check, /npm ci/, "the aggregating check only verifies evidence and merges coverage, and needs no npm install")
})

test("CI's required check job fails when a needed job is missing, skipped, cancelled or failed", () => {
  const ci = workflow("ci")
  const check = ci.split("\n  check:\n")[1]!.split("\n  sonarqube:\n")[0]!
  assert.ok(check)
  assert.match(check, /^ {4}needs: \[typecheck, lint, test, web, e2e\]$/m)
  // GitHub skips a job whose needs failed, and a skipped required status reports success.
  assert.match(check, /^ {4}if: always\(\)$/m, "the check job must run even when a needed job failed")
  assert.match(check, /NEEDS: \$\{\{ toJSON\(needs\) \}\}/)
  const guard = check.indexOf("node scripts/check-ci-evidence.ts aggregate")
  assert.ok(guard !== -1, "the check job evaluates every required job result")
  assert.ok(guard < check.indexOf("node scripts/check-ci-map.ts"), "the aggregate guard runs before the workflow coverage check")
  assert.ok(guard < check.indexOf("node scripts/merge-lcov.ts"), "the guard runs before the merge reads shard artifacts that may not exist")
  assert.match(check, /node scripts\/check-ci-map\.ts/, "the aggregate also fails when a required facet has no integration gate")
  assert.match(check, /CANDIDATE_HEAD: \$\{\{ github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}/)
  assert.match(check, /CANDIDATE_BASE: \$\{\{ github\.event\.pull_request\.base\.sha \|\| github\.event\.before \}\}/)
  assert.match(check, /run: node scripts\/check-ci-evidence\.ts write --out ci-evidence\.json/)
  assert.match(check, /name: ci-evidence[\s\S]*?path: ci-evidence\.json[\s\S]*?if-no-files-found: error/)
})

test("SonarQube analyzes pushes and trusted pull requests with full history", () => {
  const ci = workflow("ci")
  const sonar = ci.split("\n  sonarqube:\n")[1]
  assert.ok(sonar)
  assert.match(sonar, /github\.event_name != 'pull_request' \|\| github\.event\.pull_request\.head\.repo\.full_name == github\.repository/)
  assert.match(sonar, /actions\/checkout@d23441a48e516b6c34aea4fa41551a30e30af803[\s\S]*fetch-depth: 0/)
  assert.match(sonar, /actions\/cache@caa296126883cff596d87d8935842f9db880ef25[\s\S]*~\/\.sonar\/cache/)
  assert.match(sonar, /SonarSource\/sonarqube-scan-action@70bad232163b09d998ea0707ee80c0ec80798c16[\s\S]*SONAR_TOKEN: \$\{\{ secrets\.SONAR_TOKEN \}\}/)
  assert.match(ci, /DEV_ROVER_COVERAGE: "1"/)
  assert.match(ci, /actions\/upload-artifact@v4[\s\S]*name: coverage[\s\S]*coverage\/lcov\.info[\s\S]*if-no-files-found: error/)
  assert.match(sonar, /needs: check/)
  assert.match(sonar, /actions\/download-artifact@37930b1c2abaa49bbe596cd826c3c89aef350131[\s\S]*name: coverage[\s\S]*path: coverage/)
  const properties = readFileSync(new URL("../../sonar-project.properties", import.meta.url), "utf8")
  assert.match(properties, /^sonar\.projectKey=fabioformosa_dev-rover$/m)
  assert.match(properties, /^sonar\.organization=fabioformosa$/m)
  assert.match(properties, /^sonar\.qualitygate\.wait=true$/m)
  assert.match(properties, /^sonar\.javascript\.lcov\.reportPaths=coverage\/lcov\.info$/m)
  assert.match(properties, /^sonar\.sources=\.$/m)
  assert.match(properties, /^sonar\.tests=test,web\/src$/m)
  assert.match(properties, /^sonar\.test\.inclusions=test\/\*\*,\*\*\/\*\.test\.ts,\*\*\/\*\.test\.tsx$/m)
  assert.match(properties, /^sonar\.exclusions=test\/\*\*,gui\/\*\*,experiments\/\*\*,\*\*\/\*\.test\.ts,\*\*\/\*\.test\.tsx,web\/src\/test-setup\.ts$/m)
})

test("release checks the tagged commit before tokenless trusted publishing", () => {
  const release = workflow("release")
  assert.match(release, /release:\s+types: \[published\]/)
  assert.match(release, /permissions:\s+contents: read\s+concurrency:/)
  assert.match(release, /ref: refs\/tags\/\$\{\{ github\.event\.release\.tag_name \}\}\s+fetch-depth: 0/)
  assert.match(release, /node-version: 24/)
  const [checks, publish] = release.split("\n  publish:\n")
  assert.ok(checks, "separate check job is required")
  assert.ok(publish, "separate publish job is required")
  assert.doesNotMatch(checks, /id-token: write/)
  assert.match(checks, /run: node scripts\/release-guards\.ts[\s\S]*TAG: \$\{\{ github\.event\.release\.tag_name \}\}[\s\S]*- run: npm ci --ignore-scripts\s+- run: npm run check\s+- run: npm pack --pack-destination "\$RUNNER_TEMP"/)
  assert.match(checks, /uses: actions\/upload-artifact@v4[\s\S]*name: npm-package[\s\S]*if-no-files-found: error/)
  assert.match(publish, /needs: check/)
  assert.match(publish, /permissions:\s+contents: read\s+id-token: write/)
  assert.match(publish, /runs-on: ubuntu-latest\s+environment: npm-release/)
  assert.match(publish, /uses: actions\/download-artifact@v5[\s\S]*name: npm-package/)
  assert.match(publish, /npm publish "\$RUNNER_TEMP\/package\/"\*\.tgz --ignore-scripts --provenance/)
  assert.doesNotMatch(publish, /npm (?:ci|install|run|pack)\b|actions\/checkout/)
  assert.match(publish, /npm 11\.5\.1 or later required/)
  assert.doesNotMatch(release, /NPM_TOKEN|NODE_AUTH_TOKEN/)
  assert.doesNotMatch(release, /cache: npm/)
})

test("release tests run in the unit, fast and budgeted tiers", () => {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
  assert.match(pkg.scripts["test:unit"], /test\/release\/\*\.test\.ts/)
  assert.match(pkg.scripts["test:fast"], /test\/release\/\*\.test\.ts/)
  const budget = readFileSync(new URL("../../scripts/test-budget.ts", import.meta.url), "utf8")
  assert.match(budget, /name: "unit",[\s\S]*?globs: \[[^\]]*"test\/release\/\*\.test\.ts"/)
})
