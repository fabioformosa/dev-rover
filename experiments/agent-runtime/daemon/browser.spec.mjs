import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { release } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { expect, test } from "@playwright/test"
import { tempDir } from "../../../test/support/temp.ts"
import { discover, request } from "./client.mjs"

const exec = promisify(execFile)
const cliPath = path.join(import.meta.dirname, "client.mjs")

test("two terminals and browser share events; browser replays its saved cursor and approves", async ({ page, browser }, testInfo) => {
  const root = tempDir("daemon-browser-")
  const children = []
  let endpoint
  const errors = []
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()) })
  const cli = async (action, body = {}) => {
    const { stdout } = await exec(process.execPath, [cliPath, root, action, JSON.stringify(body)], { timeout: 12000 })
    return JSON.parse(stdout)
  }
  try {
    const start = performance.now()
    const input = { project: "alpha", task: "task", request: "request", head: "h1" }
    const [left, right] = await Promise.all([cli("submit", input), cli("submit", input)])
    expect(left.id).toBe(right.id)
    endpoint = await discover(root)
    const startupMs = Math.round(performance.now() - start)
    for (let i = 0; i < 2; i++) {
      const child = spawn(process.execPath, [cliPath, root, "watch", JSON.stringify({ project: "alpha", cursor: 0 })],
        { stdio: ["ignore", "pipe", "pipe"] })
      children.push(child)
      await once(child.stdout, "data")
    }
    const { url } = await cli("ui", { project: "alpha" })
    await page.goto(url)
    await expect(page.getByRole("heading", { name: "Daemon lifecycle probe" })).toBeVisible()
    await expect(page.getByRole("status")).toContainText("Connected")
    expect(new URL(page.url()).hash).toBe("")
    await expect(page.locator("#runs")).toContainText("running")
    await page.getByRole("button", { name: "Detach" }).click()
    await expect(page.getByRole("status")).toContainText("Detached")
    await Promise.all(children.map(async (child) => {
      const exit = once(child, "exit")
      child.kill()
      await exit
    }))
    expect((await cli("snapshot", { project: "alpha" })).runs[0].state).toBe("running")
    const approval = await cli("finish", { project: "alpha", id: left.id })
    // Reload destroys JS memory; replay must use the persisted cursor.
    await page.reload()
    await expect(page.locator("#events")).toContainText("approval")
    await expect(page.locator("#events li")).toHaveCount(1)
    await page.getByRole("button", { name: "Approve task" }).click()
    await expect(page.locator("#runs")).toContainText("done")
    const done = (await cli("snapshot", { project: "alpha" })).runs[0]
    expect(done.state).toBe("done")
    expect(done.receipt).toBe(done.operation)
    expect(approval.approval).toBeTruthy()
    await page.getByRole("button", { name: "Detach" }).click()
    await page.getByRole("button", { name: "Reconnect" }).click()
    await expect(page.locator("#events li")).toHaveCount(3)
    await expect(page.getByRole("status")).toContainText("Connected")
    // A stream that drops before replay must resume from the saved cursor, not
    // jump to the latest snapshot and lose the facts in between.
    await page.getByRole("button", { name: "Detach" }).click()
    for (let i = 0; i < 20; i++) {
      const other = await (await request(endpoint, "/submit", { project: "alpha", task: `t${i}`, request: `r${i}`, head: "h1" })).json()
      await request(endpoint, "/stop", { project: "alpha", id: other.id })
    }
    await page.route("**/events?*", (route) => route.fulfill({ contentType: "text/event-stream", body: "" }), { times: 1 })
    await page.getByRole("button", { name: "Reconnect" }).click()
    await expect(page.locator("#events li")).toHaveCount(63)
    expect(errors).toEqual([])
    await page.screenshot({ path: testInfo.outputPath("daemon-probe.png"), fullPage: true })
    console.log(JSON.stringify({
      platform: process.platform, os: release(), node: process.version,
      sqlite: process.versions.sqlite, chromium: browser.version(),
      coldStartAndDuplicateSubmitMs: startupMs, terminalClients: 2,
      replayedApprovalEvents: 1, totalBrowserEvents: 63, browserConsoleErrors: errors.length,
    }))
    await page.getByRole("button", { name: "Detach" }).click()
    await cli("shutdown")
    endpoint = null
  } finally {
    for (const child of children) child.kill()
    await page.goto("about:blank")
    if (endpoint) {
      try { process.kill(endpoint.pid, "SIGKILL") } catch { /* already stopped */ }
    }
  }
})
