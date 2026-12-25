import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { RehearsalDraftRequest } from "../../../../../src/ui/contracts/index.ts"
import { makeRehearsalTestServer, type RehearsalTestServer } from "../../../../test/rehearsal-test-server.ts"
import { RehearsalDrawer } from "./RehearsalDrawer.tsx"
import type { RehearsalHighlight } from "./useRehearsal.ts"

interface DrawerHarness {
  readonly server: RehearsalTestServer
  readonly draft?: RehearsalDraftRequest
  readonly draftRevision?: string
  readonly onClose?: () => void
  readonly onOpenSetting?: (path: string) => void
  readonly onHighlightChange?: (highlight: RehearsalHighlight | null) => void
}

function renderDrawer(input: DrawerHarness) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const onClose = input.onClose ?? vi.fn()
  const onOpenSetting = input.onOpenSetting ?? vi.fn()
  const onHighlightChange = input.onHighlightChange ?? vi.fn()
  const element = (props: DrawerHarness) => (
    <QueryClientProvider client={queryClient}>
      <RehearsalDrawer
        activeProjectId="p_single"
        repo={undefined}
        draft={props.draft ?? { edits: [] }}
        draftRevision={props.draftRevision ?? "r0"}
        fetchImpl={input.server.fetchImpl}
        onClose={onClose}
        onOpenSetting={onOpenSetting}
        onHighlightChange={onHighlightChange}
      />
    </QueryClientProvider>
  )
  const view = render(element(input))
  return {
    ...view,
    onClose,
    onOpenSetting,
    onHighlightChange,
    rerenderDrawer(next: DrawerHarness) {
      view.rerender(element(next))
    },
  }
}

const fixtureGroup = () => screen.getByRole("group", { name: "Route fixture" })
const scenarioGroup = () => screen.getByRole("group", { name: "Scenario" })

function requestBodies(server: RehearsalTestServer, kind: "catalog" | "simulate"): Array<Record<string, unknown>> {
  return server.rehearsalRequests.filter((request) => request.kind === kind).map((request) => request.body as Record<string, unknown>)
}

beforeEach(() => {
  configure({ asyncUtilTimeout: 30_000 })
  vi.useRealTimers()
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

describe("RehearsalDrawer", () => {
  it("loads server catalogs, defaults to single-repo and happy-path, starts paused at tick 0 and exposes all controls", async () => {
    const server = makeRehearsalTestServer()
    renderDrawer({ server })

    const happy = await screen.findByRole("button", { name: "Happy path" })
    expect(happy).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByRole("button", { name: "Single repository" })).toHaveAttribute("aria-pressed", "true")
    expect(within(fixtureGroup()).getAllByRole("button")).toHaveLength(4)
    expect(within(scenarioGroup()).getAllByRole("button")).toHaveLength(10)
    expect(await screen.findByTestId("rehearsal-outcome-status")).toHaveTextContent("Done")
    expect(screen.getByText(/Tick 0 of \d+ - Paused at tick 0/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Play" })).toBeEnabled()
    expect(screen.getByRole("button", { name: "Pause" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Resume" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Replay" })).toBeEnabled()
    expect(screen.getByRole("button", { name: "Close" })).toBeEnabled()

    expect(requestBodies(server, "catalog")[0]).toMatchObject({ fixtureId: "single-repo", edits: [] })
    expect(requestBodies(server, "simulate")[0]).toMatchObject({ fixtureId: "single-repo", scenarioId: "happy-path", edits: [] })

    const log = screen.getByLabelText("Rehearsal timeline log")
    expect(within(log).getByText(/Development turn 1 of 3/)).toBeInTheDocument()
    expect(within(log).getAllByText(/Leg 1/).length).toBeGreaterThan(0)
    const outcome = screen.getByRole("region", { name: "Final outcome" })
    expect(outcome.querySelector('[data-budget-key="run.max_dev_turns"] dd')).toHaveTextContent("1 / 3")
    expect(outcome.querySelector('[data-budget-key="run.max_check_fixes"] dd')).toHaveTextContent("0 / 3")
    expect(outcome.querySelector('[data-budget-key="run.ci.max_fix_turns"] dd')).toHaveTextContent("0 / 3")
    expect(server.unexpected).toHaveLength(0)
    expect(server.saveRequests).toHaveLength(0)
  }, 60_000)

  it("keeps inapplicable fixtures and scenarios visible and disabled with structured reasons and setting links", async () => {
    const server = makeRehearsalTestServer()
    const onOpenSetting = vi.fn()
    const user = userEvent.setup()
    renderDrawer({ server, onOpenSetting })
    await screen.findByRole("button", { name: "Release leg" })

    const releaseButton = within(fixtureGroup()).getByRole("button", { name: "Release leg" })
    expect(releaseButton).toBeDisabled()
    const releaseItem = releaseButton.closest("li")!
    expect(within(releaseItem).getByText(/release adapter other than none/i)).toBeInTheDocument()
    await user.click(within(releaseItem).getByRole("link", { name: /Release adapter \(release\.adapter\)/ }))
    expect(onOpenSetting).toHaveBeenCalledWith("release.adapter")

    const branchCi = within(scenarioGroup()).getByRole("button", { name: "Branch CI fails once" })
    expect(branchCi).toBeDisabled()
    const branchItem = branchCi.closest("li")!
    expect(branchItem).toHaveAttribute("data-applicable", "false")
    expect(branchItem.querySelector('[data-reason-code="ci-adapter-missing"]')).not.toBeNull()
    expect(within(branchItem).getByRole("link", { name: /CI adapter \(ci\.adapter\)/ })).toBeInTheDocument()

    const waiting = within(scenarioGroup()).getByRole("button", { name: "Waiting for manual PR merge" })
    expect(waiting).toBeDisabled()
    const waitingItem = waiting.closest("li")!
    expect(waitingItem.querySelector('[data-reason-code="merge-mode-not-pr"]')).not.toBeNull()
    expect(waitingItem.querySelector('[data-reason-code="forge-adapter-missing"]')).not.toBeNull()

    expect(within(scenarioGroup()).getByRole("button", { name: "Target CI fails once" })).toBeDisabled()
    expect(within(scenarioGroup()).getByRole("button", { name: "Exhaust development budget" })).toBeEnabled()
    expect(within(scenarioGroup()).getByRole("button", { name: "Approval stop" })).toBeEnabled()
    expect(within(scenarioGroup()).getAllByRole("button")).toHaveLength(10)
    expect(within(fixtureGroup()).getAllByRole("button")).toHaveLength(4)
  }, 60_000)

  it("blocks an invalid draft with property issues, keeps catalogs visible and disabled, and preserves and re-enables selection when fixed", async () => {
    const server = makeRehearsalTestServer()
    const invalidDraft: RehearsalDraftRequest = {
      edits: [
        { kind: "set", layer: "project", path: "vcs.merge.mode", value: "pull-request" },
        { kind: "set", layer: "project", path: "vcs.push_branch", value: false },
      ],
    }
    const { rerenderDrawer } = renderDrawer({ server, draft: invalidDraft, draftRevision: "r1" })

    const alert = await screen.findByRole("alert", { name: "Rehearsal blocked: invalid draft" })
    expect(within(alert).getByText("vcs.push_branch")).toBeInTheDocument()
    expect(within(alert).getByText(/pull requests require vcs\.push_branch: true/)).toBeInTheDocument()
    expect(within(alert).getAllByText(/\.dev-rover\/config\.jsonc/)).toHaveLength(2)
    expect(within(alert).getByText("forge.adapter")).toBeInTheDocument()

    expect(within(fixtureGroup()).getAllByRole("button")).toHaveLength(4)
    expect(within(scenarioGroup()).getAllByRole("button")).toHaveLength(10)
    const single = screen.getByRole("button", { name: "Single repository" })
    const happy = screen.getByRole("button", { name: "Happy path" })
    expect(single).toBeDisabled()
    expect(single).toHaveAttribute("aria-pressed", "true")
    expect(happy).toBeDisabled()
    expect(happy).toHaveAttribute("aria-pressed", "true")
    expect(screen.queryByTestId("rehearsal-outcome-status")).not.toBeInTheDocument()
    expect(screen.queryByLabelText("Rehearsal timeline log")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Play" })).toBeDisabled()
    expect(server.rehearsalRequests.some((request) => request.kind === "simulate")).toBe(true)
    expect(server.unexpected).toHaveLength(0)

    rerenderDrawer({ server, draft: { edits: [] }, draftRevision: "r2" })
    expect(await screen.findByTestId("rehearsal-outcome-status")).toHaveTextContent("Done")
    expect(screen.queryByRole("alert", { name: "Rehearsal blocked: invalid draft" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Single repository" })).toBeEnabled()
    expect(screen.getByRole("button", { name: "Happy path" })).toBeEnabled()
    expect(screen.getByRole("button", { name: "Happy path" })).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByRole("button", { name: "Play" })).toBeEnabled()
    expect(requestBodies(server, "simulate").at(-1)).toMatchObject({ fixtureId: "single-repo", scenarioId: "happy-path", edits: [] })
  }, 60_000)

  it("blocks a selection that becomes inapplicable after a draft edit with its reason until an applicable combination is chosen", async () => {
    const server = makeRehearsalTestServer()
    const user = userEvent.setup()
    const { rerenderDrawer } = renderDrawer({ server, draft: { edits: [] }, draftRevision: "r1" })
    await screen.findByTestId("rehearsal-outcome-status")
    await user.click(screen.getByRole("button", { name: "Local checks fail once" }))
    await waitFor(() => expect(screen.getByTestId("rehearsal-outcome-status")).toHaveTextContent("Done"))
    await waitFor(() => expect(requestBodies(server, "simulate").some((body) => body.scenarioId === "local-checks-fail")).toBe(true))
    await waitFor(() => expect(screen.getByText(/Tick 0 of \d+/)).toBeInTheDocument())

    const offDraft: RehearsalDraftRequest = {
      edits: [{ kind: "set", layer: "project", path: "run.local_checks", value: "off" }],
    }
    rerenderDrawer({ server, draft: offDraft, draftRevision: "r2" })
    const blocked = await screen.findByRole("alert", { name: "Selection cannot be rehearsed" })
    expect(within(blocked).getByText(/Local checks are off/)).toBeInTheDocument()
    expect(within(blocked).getByRole("link", { name: /Local checks \(run\.local_checks\)/ })).toBeInTheDocument()
    expect(screen.queryByTestId("rehearsal-outcome-status")).not.toBeInTheDocument()
    const selected = screen.getByRole("button", { name: "Local checks fail once" })
    expect(selected).toHaveAttribute("aria-pressed", "true")
    expect(selected).toBeDisabled()
    expect(screen.getByRole("button", { name: "Play" })).toBeDisabled()

    await user.click(screen.getByRole("button", { name: "Happy path" }))
    await waitFor(() => expect(screen.queryByRole("alert", { name: "Selection cannot be rehearsed" })).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByTestId("rehearsal-outcome-status")).toHaveTextContent("Done"))
    const lastSimulate = requestBodies(server, "simulate").at(-1)
    expect(lastSimulate).toMatchObject({ fixtureId: "single-repo", scenarioId: "happy-path" })
    expect(lastSimulate?.edits).toEqual([{ kind: "set", layer: "project", path: "run.local_checks", value: "off" }])
  }, 60_000)

  it("refetches catalog and timeline on selection, plays parallel ticks together, and supports Play, Pause, Resume and Replay", async () => {
    const server = makeRehearsalTestServer()
    const onHighlightChange = vi.fn()
    const draft: RehearsalDraftRequest = {
      edits: [{ kind: "set", layer: "project", path: "run.parallel.repos", value: 2 }],
    }
    renderDrawer({ server, draft, draftRevision: "r1", onHighlightChange })
    const user = userEvent.setup()
    await screen.findByRole("button", { name: "Multi-repository leg" })
    await user.click(screen.getByRole("button", { name: "Multi-repository leg" }))
    await waitFor(() => expect(screen.getByTestId("rehearsal-outcome-status")).toHaveTextContent("Done"))
    await waitFor(() => expect(screen.getByText(/Tick 0 of \d+ - Paused at tick 0/)).toBeInTheDocument())
    expect(requestBodies(server, "catalog").at(-1)).toMatchObject({ fixtureId: "multi-repo-leg" })
    expect(requestBodies(server, "simulate").at(-1)).toMatchObject({ fixtureId: "multi-repo-leg", scenarioId: "happy-path" })

    vi.useFakeTimers()
    try {
      fireEvent.click(screen.getByRole("button", { name: "Play" }))
      expect(screen.getByText(/Tick 0 of \d+ - Playing/)).toBeInTheDocument()
      expect(screen.getByRole("button", { name: "Pause" })).toBeEnabled()
      expect(screen.getByRole("button", { name: "Resume" })).toBeDisabled()

      act(() => { vi.advanceTimersByTime(300) })
      expect(screen.getByText(/Tick 1 of \d+ - Playing/)).toBeInTheDocument()
      const nodes = screen.getByLabelText("Workflow nodes")
      expect(nodes.querySelector('[data-rehearsal-node-id="leg1:fixture-core:develop"]')).toHaveAttribute("data-active", "true")
      expect(nodes.querySelector('[data-rehearsal-node-id="leg1:fixture-api:develop"]')).toHaveAttribute("data-active", "true")
      expect(nodes.querySelector('[data-rehearsal-node-id="leg1:fixture-web:develop"]')).toHaveAttribute("data-active", "false")
      expect(onHighlightChange).toHaveBeenLastCalledWith({
        nodeIds: expect.arrayContaining(["leg1:fixture-core:develop", "leg1:fixture-api:develop"]),
        loopIds: [],
      })

      fireEvent.click(screen.getByRole("button", { name: "Pause" }))
      expect(screen.getByText(/Tick 1 of \d+ - Paused/)).toBeInTheDocument()
      expect(screen.getByRole("button", { name: "Resume" })).toBeEnabled()
      act(() => { vi.advanceTimersByTime(1200) })
      expect(screen.getByText(/Tick 1 of \d+ - Paused/)).toBeInTheDocument()

      fireEvent.click(screen.getByRole("button", { name: "Resume" }))
      expect(screen.getByText(/Tick 1 of \d+ - Playing/)).toBeInTheDocument()
      const positionText = screen.getByText(/Tick 1 of \d+ - Playing/).textContent ?? ""
      const lastTick = Number(/of (\d+)/.exec(positionText)?.[1] ?? "0")
      for (let step = 0; step < lastTick + 2; step++) act(() => { vi.advanceTimersByTime(300) })
      expect(screen.getByText(/Tick \d+ of \d+ - Completed/)).toBeInTheDocument()
      expect(screen.getByRole("button", { name: "Play" })).toBeDisabled()
      expect(screen.getByRole("button", { name: "Replay" })).toBeEnabled()

      fireEvent.click(screen.getByRole("button", { name: "Replay" }))
      expect(screen.getByText(/Tick 0 of \d+ - Playing/)).toBeInTheDocument()
      act(() => { vi.advanceTimersByTime(300) })
      expect(screen.getByText(/Tick 1 of \d+ - Playing/)).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
    expect(server.unexpected).toHaveLength(0)
    expect(server.saveRequests).toHaveLength(0)
  }, 60_000)

  it("highlights feedback-loop edges, shows retry and budget accounting, and renders the timeline log with context", async () => {
    const server = makeRehearsalTestServer()
    const onHighlightChange = vi.fn()
    renderDrawer({ server, onHighlightChange })
    const user = userEvent.setup()
    await screen.findByTestId("rehearsal-outcome-status")
    await user.click(screen.getByRole("button", { name: "Local checks fail once" }))
    await waitFor(() => expect(screen.getByTestId("rehearsal-outcome-status")).toHaveTextContent("Done"))
    await waitFor(() => expect(screen.getByText(/Check-fixer attempt 1 of 3/)).toBeInTheDocument())

    const outcome = screen.getByRole("region", { name: "Final outcome" })
    expect(outcome.querySelector('[data-budget-key="run.max_check_fixes"] dd')).toHaveTextContent("1 / 3")
    expect(outcome.querySelector('[data-retries-total]')).toHaveAttribute("data-retries-total", "1")
    const log = screen.getByLabelText("Rehearsal timeline log")
    expect(log).toHaveTextContent(/loop checks/)
    expect(log).toHaveTextContent(/Blocking local check local-checks failed/)

    vi.useFakeTimers()
    try {
      fireEvent.click(screen.getByRole("button", { name: "Play" }))
      act(() => { vi.advanceTimersByTime(300) })
      act(() => { vi.advanceTimersByTime(300) })
      expect(screen.getByText(/Tick 2 of \d+ - Playing/)).toBeInTheDocument()
      const loops = screen.getByLabelText("Feedback loop edges")
      expect(loops.querySelector('[data-rehearsal-loop-id="checks"]')).toHaveAttribute("data-active", "true")
      const nodes = screen.getByLabelText("Workflow nodes")
      expect(nodes.querySelector('[data-rehearsal-node-id="checks"]')).toHaveAttribute("data-active", "true")
      expect(onHighlightChange).toHaveBeenLastCalledWith({ nodeIds: ["checks"], loopIds: ["checks"] })
    } finally {
      vi.useRealTimers()
    }
  }, 60_000)

  it("renders stopped with the engine reason and waiting for a manual pull-request merge outcomes", async () => {
    const server = makeRehearsalTestServer()
    const user = userEvent.setup()
    const first = renderDrawer({ server, draftRevision: "r1" })
    await screen.findByTestId("rehearsal-outcome-status")
    await user.click(screen.getByRole("button", { name: "Exhaust check-fixer budget" }))
    await waitFor(() => expect(screen.getByTestId("rehearsal-outcome-status")).toHaveTextContent("Stopped"))
    const stopped = screen.getByRole("region", { name: "Final outcome" })
    expect(stopped).toHaveTextContent(/checks still failing after 3 fix attempts: local-checks/)
    expect(stopped.querySelector('[data-budget-key="run.max_check_fixes"] dd')).toHaveTextContent("3 / 3")
    first.unmount()

    const prServer = makeRehearsalTestServer()
    const prDraft: RehearsalDraftRequest = {
      edits: [
        { kind: "set", layer: "project", path: "vcs.merge.mode", value: "pull-request" },
        { kind: "set", layer: "project", path: "forge.adapter", value: "github" },
      ],
    }
    renderDrawer({ server: prServer, draft: prDraft, draftRevision: "r2" })
    await screen.findByTestId("rehearsal-outcome-status")
    await user.click(screen.getByRole("button", { name: "Waiting for manual PR merge" }))
    await waitFor(() => expect(screen.getByTestId("rehearsal-outcome-status")).toHaveTextContent("Waiting for a manual pull-request merge"))
    expect(screen.getByRole("region", { name: "Final outcome" })).toHaveTextContent(/waiting for a manual pull request merge/)
  }, 60_000)

  it("stops playback and marks the timeline stale on a draft change, then Replay refreshes from the current draft without side effects", async () => {
    const server = makeRehearsalTestServer()
    const user = userEvent.setup()
    const { rerenderDrawer } = renderDrawer({ server, draft: { edits: [] }, draftRevision: "r1" })
    await screen.findByTestId("rehearsal-outcome-status")
    await user.click(screen.getByRole("button", { name: "Exhaust check-fixer budget" }))
    await waitFor(() => expect(screen.getByRole("region", { name: "Final outcome" })).toHaveTextContent(/after 3 fix attempts/))
    const simulateCount = server.rehearsalRequests.filter((request) => request.kind === "simulate").length
    await user.click(screen.getByRole("button", { name: "Play" }))
    expect(screen.getByText(/Playing/)).toBeInTheDocument()

    const editedDraft: RehearsalDraftRequest = {
      edits: [{ kind: "set", layer: "project", path: "run.max_check_fixes", value: 5 }],
    }
    rerenderDrawer({ server, draft: editedDraft, draftRevision: "r2" })
    await waitFor(() => expect(screen.getByText(/Timeline is stale because the draft changed/)).toBeInTheDocument())
    expect(screen.getByText(/Tick \d+ of \d+ - Timeline stale - Replay to refresh/)).toHaveAttribute("data-playing", "false")
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(server.rehearsalRequests.filter((request) => request.kind === "simulate")).toHaveLength(simulateCount)

    await user.click(screen.getByRole("button", { name: "Replay" }))
    await waitFor(() => expect(server.rehearsalRequests.filter((request) => request.kind === "simulate")).toHaveLength(simulateCount + 1))
    const refreshed = requestBodies(server, "simulate").at(-1)
    expect(refreshed).toMatchObject({ fixtureId: "single-repo", scenarioId: "budget-check-fixes" })
    expect(refreshed?.edits).toEqual(editedDraft.edits)
    await waitFor(() => expect(screen.getByRole("region", { name: "Final outcome" })).toHaveTextContent(/after 5 fix attempts/))
    await waitFor(() => expect(screen.getByText(/Playing/)).toBeInTheDocument())

    expect(server.unexpected).toHaveLength(0)
    expect(server.saveRequests).toHaveLength(0)
    expect(server.calls.every((url) => url.includes("/rehearsal/"))).toBe(true)
  }, 60_000)

  it("closes on Close and Escape, and cancels an in-flight request when unmounted", async () => {
    const server = makeRehearsalTestServer()
    const onClose = vi.fn()
    const first = renderDrawer({ server, onClose })
    await screen.findByTestId("rehearsal-outcome-status")
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: "Close" }))
    expect(onClose).toHaveBeenCalledTimes(1)
    first.unmount()

    const second = renderDrawer({ server, onClose })
    await screen.findByTestId("rehearsal-outcome-status")
    await user.keyboard("{Escape}")
    expect(onClose).toHaveBeenCalledTimes(2)
    second.unmount()

    const heldServer = makeRehearsalTestServer({ hold: "simulate" })
    const pending = renderDrawer({ server: heldServer })
    await waitFor(() => expect(heldServer.held.some((request) => request.kind === "simulate")).toBe(true))
    expect(screen.queryByTestId("rehearsal-outcome-status")).not.toBeInTheDocument()
    pending.unmount()
    await waitFor(() => expect(heldServer.held.find((request) => request.kind === "simulate")?.signal?.aborted).toBe(true))
  }, 60_000)
})
