import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { WorkflowView } from "../../../components/WorkflowView.tsx"
import { useConfigDraftStore } from "../../../draftStore.ts"
import { makeRehearsalTestServer, type RehearsalTestServer } from "../../../../test/rehearsal-test-server.ts"

function renderWorkflowScreen(server: RehearsalTestServer, onOpenSetting = vi.fn()) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={queryClient}>
      <WorkflowView fetchImpl={server.fetchImpl} activeProjectId="p_single" onOpenSetting={onOpenSetting} />
    </QueryClientProvider>,
  )
  return { queryClient, onOpenSetting }
}

async function openRehearsal(user: ReturnType<typeof userEvent.setup>) {
  const open = await screen.findByRole("button", { name: "Rehearse a run" })
  await user.click(open)
  const dialog = await screen.findByRole("dialog", { name: "Rehearse a run" })
  return dialog
}

const replayRequests = (server: RehearsalTestServer) =>
  server.rehearsalRequests.filter((request) => request.kind === "simulate").map((request) => request.body as Record<string, unknown>)

beforeEach(() => {
  configure({ asyncUtilTimeout: 30_000 })
  vi.useRealTimers()
  useConfigDraftStore.getState().reset()
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
  useConfigDraftStore.getState().reset()
})

describe("Workflow screen rehearsal integration", () => {
  it("opens Rehearse a run from the Workflow screen, defaults to single-repo and happy-path, highlights the diagram and closes cleanly", async () => {
    const server = makeRehearsalTestServer()
    const { onOpenSetting } = renderWorkflowScreen(server)
    const user = userEvent.setup()
    const dialog = await openRehearsal(user)
    const inDialog = within(dialog)

    expect(await inDialog.findByTestId("rehearsal-outcome-status")).toHaveTextContent("Done")
    expect(inDialog.getByRole("button", { name: "Single repository" })).toHaveAttribute("aria-pressed", "true")
    expect(inDialog.getByRole("button", { name: "Happy path" })).toHaveAttribute("aria-pressed", "true")
    expect(inDialog.getByText(/Tick 0 of \d+ - Paused at tick 0/)).toBeInTheDocument()
    expect(replayRequests(server)[0]).toMatchObject({ fixtureId: "single-repo", scenarioId: "happy-path", edits: [] })

    // Setting links on disabled reasons are wired to the shell navigation callback.
    const releaseItem = inDialog.getByRole("button", { name: "Release leg" }).closest("li")!
    await user.click(within(releaseItem).getByRole("link", { name: /Release adapter \(release\.adapter\)/ }))
    expect(onOpenSetting).toHaveBeenCalledWith("release.adapter")

    await user.click(inDialog.getByRole("button", { name: "Local checks fail once" }))
    await waitFor(() => expect(inDialog.getByTestId("rehearsal-outcome-status")).toHaveTextContent("Done"))
    await waitFor(() => expect(replayRequests(server).at(-1)).toMatchObject({ scenarioId: "local-checks-fail" }))
    await waitFor(() => expect(inDialog.getByText(/Tick 0 of \d+ - Paused at tick 0/)).toBeInTheDocument())

    vi.useFakeTimers()
    try {
      fireEvent.click(inDialog.getByRole("button", { name: "Play" }))
      act(() => { vi.advanceTimersByTime(300) })
      act(() => { vi.advanceTimersByTime(300) })
      expect(inDialog.getByText(/Tick 2 of \d+ - Playing/)).toBeInTheDocument()
      expect(document.querySelector('[data-step-id="checks"]')).toHaveAttribute("data-rehearsal-active", "true")
      expect(document.querySelector('[data-loop-id="checks"]')).toHaveAttribute("data-rehearsal-active", "true")
      expect(document.querySelector('[data-step-id="develop"]')).toHaveAttribute("data-rehearsal-active", "false")
      fireEvent.click(inDialog.getByRole("button", { name: "Pause" }))
      fireEvent.click(inDialog.getByRole("button", { name: "Close" }))
      expect(screen.queryByRole("dialog", { name: "Rehearse a run" })).not.toBeInTheDocument()
      expect(document.querySelector('[data-step-id="checks"]')).toHaveAttribute("data-rehearsal-active", "false")
      expect(document.querySelector('[data-loop-id="checks"]')).toHaveAttribute("data-rehearsal-active", "false")
    } finally {
      vi.useRealTimers()
    }

    expect(server.saveRequests).toHaveLength(0)
    expect(server.unexpected).toHaveLength(0)
    expect(server.calls.every((url) => url.includes("/workflow") || url.includes("/rehearsal/"))).toBe(true)
  })

  it("stops playback and marks the timeline stale on a draft edit, refreshes on Replay, and blocks an invalid draft while preserving selection", async () => {
    const server = makeRehearsalTestServer()
    renderWorkflowScreen(server)
    const user = userEvent.setup()
    const dialog = await openRehearsal(user)
    const inDialog = within(dialog)
    await inDialog.findByTestId("rehearsal-outcome-status")

    await user.click(inDialog.getByRole("button", { name: "Exhaust check-fixer budget" }))
    await waitFor(() => expect(inDialog.getByTestId("rehearsal-outcome-status")).toHaveTextContent("Stopped"))
    expect(inDialog.getByRole("region", { name: "Final outcome" })).toHaveTextContent(/after 3 fix attempts/)
    const simulateCount = replayRequests(server).length

    await user.click(inDialog.getByRole("button", { name: "Play" }))
    expect(inDialog.getByText(/Playing/)).toBeInTheDocument()
    act(() => {
      useConfigDraftStore.getState().appendEdit({ kind: "set", layer: "project", path: "run.max_check_fixes", value: 5 })
    })
    await waitFor(() => expect(inDialog.getByText(/Timeline is stale because the draft changed/)).toBeInTheDocument())
    expect(inDialog.getByText(/Tick \d+ of \d+ - Timeline stale - Replay to refresh/)).toHaveAttribute("data-playing", "false")
    expect(replayRequests(server)).toHaveLength(simulateCount)

    await user.click(inDialog.getByRole("button", { name: "Replay" }))
    await waitFor(() => expect(replayRequests(server).length).toBeGreaterThan(simulateCount))
    const refreshed = replayRequests(server).at(-1)
    expect(refreshed).toMatchObject({ fixtureId: "single-repo", scenarioId: "budget-check-fixes" })
    expect(refreshed?.edits).toEqual([{ kind: "set", layer: "project", path: "run.max_check_fixes", value: 5 }])
    await waitFor(() => expect(inDialog.getByRole("region", { name: "Final outcome" })).toHaveTextContent(/after 5 fix attempts/))
    await waitFor(() => expect(inDialog.getByText(/Playing/)).toBeInTheDocument())

    act(() => {
      const store = useConfigDraftStore.getState()
      store.appendEdit({ kind: "set", layer: "project", path: "vcs.merge.mode", value: "pull-request" })
      store.appendEdit({ kind: "set", layer: "project", path: "vcs.push_branch", value: false })
    })
    const alert = await inDialog.findByRole("alert", { name: "Rehearsal blocked: invalid draft" })
    expect(within(alert).getByText("vcs.push_branch")).toBeInTheDocument()
    expect(within(alert).getByText(/pull requests require vcs\.push_branch: true/)).toBeInTheDocument()
    expect(within(alert).getAllByText(/\.dev-rover\/config\.jsonc/).length).toBeGreaterThan(0)

    const selected = inDialog.getByRole("button", { name: "Exhaust check-fixer budget" })
    expect(selected).toHaveAttribute("aria-pressed", "true")
    expect(selected).toBeDisabled()
    expect(inDialog.getByRole("button", { name: "Single repository" })).toBeDisabled()
    expect(inDialog.getByRole("button", { name: "Happy path" })).toBeDisabled()
    expect(inDialog.queryByTestId("rehearsal-outcome-status")).not.toBeInTheDocument()
    expect(inDialog.queryByLabelText("Rehearsal timeline log")).not.toBeInTheDocument()

    expect(server.saveRequests).toHaveLength(0)
    expect(server.unexpected).toHaveLength(0)
    expect(server.calls.some((url) => url.includes("/config/save"))).toBe(false)
    expect(server.calls.some((url) => url.toLowerCase().includes("tracker"))).toBe(false)
  })

  it("reopens the drawer with fresh catalog and timeline requests for the edited draft", async () => {
    const server = makeRehearsalTestServer()
    renderWorkflowScreen(server)
    const user = userEvent.setup()
    const dialog = await openRehearsal(user)
    const inDialog = within(dialog)

    expect(await inDialog.findByTestId("rehearsal-outcome-status")).toHaveTextContent("Done")
    expect(replayRequests(server)[0]).toMatchObject({ fixtureId: "single-repo", scenarioId: "happy-path", edits: [] })
    expect(
      inDialog.getByRole("region", { name: "Final outcome" }).querySelector('[data-budget-key="run.max_check_fixes"] dd'),
    ).toHaveTextContent("0 / 3")

    await user.click(inDialog.getByRole("button", { name: "Close" }))
    expect(screen.queryByRole("dialog", { name: "Rehearse a run" })).not.toBeInTheDocument()

    const edit = { kind: "set", layer: "project", path: "run.max_check_fixes", value: 5 } as const
    act(() => {
      useConfigDraftStore.getState().appendEdit(edit)
    })
    const catalogCount = server.rehearsalRequests.filter((request) => request.kind === "catalog").length
    const simulateCount = replayRequests(server).length

    const reopened = await openRehearsal(user)
    const inReopened = within(reopened)
    expect(await inReopened.findByTestId("rehearsal-outcome-status")).toHaveTextContent("Done")
    await waitFor(() => expect(replayRequests(server).length).toBeGreaterThan(simulateCount))
    expect(replayRequests(server).at(-1)).toMatchObject({ fixtureId: "single-repo", scenarioId: "happy-path", edits: [edit] })
    await waitFor(() =>
      expect(server.rehearsalRequests.filter((request) => request.kind === "catalog").length).toBeGreaterThan(catalogCount),
    )
    expect(server.rehearsalRequests.filter((request) => request.kind === "catalog").at(-1)?.body).toMatchObject({
      fixtureId: "single-repo",
      edits: [edit],
    })
    expect(
      inReopened.getByRole("region", { name: "Final outcome" }).querySelector('[data-budget-key="run.max_check_fixes"] dd'),
    ).toHaveTextContent("0 / 5")
    expect(inReopened.getByText(/Tick 0 of \d+ - Paused at tick 0/)).toBeInTheDocument()
    expect(inReopened.queryByText(/Timeline is stale because the draft changed/)).not.toBeInTheDocument()

    expect(server.saveRequests).toHaveLength(0)
    expect(server.unexpected).toHaveLength(0)
  })

  it("plays, replays and closes mid-playback without touching the unsaved draft and reopens paused at tick 0", async () => {
    const server = makeRehearsalTestServer()
    renderWorkflowScreen(server)
    const user = userEvent.setup()
    await screen.findByRole("button", { name: "Rehearse a run" })

    const edit = { kind: "set", layer: "project", path: "run.max_check_fixes", value: 2 } as const
    act(() => {
      useConfigDraftStore.getState().appendEdit(edit)
    })
    const editsBefore = useConfigDraftStore.getState().edits.map((entry) => ({ ...entry }))

    const dialog = await openRehearsal(user)
    const inDialog = within(dialog)
    expect(await inDialog.findByTestId("rehearsal-outcome-status")).toHaveTextContent("Done")
    expect(inDialog.getByText(/Tick 0 of \d+ - Paused at tick 0/)).toBeInTheDocument()
    expect(
      inDialog.getByRole("region", { name: "Final outcome" }).querySelector('[data-budget-key="run.max_check_fixes"] dd'),
    ).toHaveTextContent("0 / 2")

    vi.useFakeTimers()
    try {
      fireEvent.click(inDialog.getByRole("button", { name: "Play" }))
      act(() => { vi.advanceTimersByTime(300) })
      expect(inDialog.getByText(/Tick 1 of \d+ - Playing/)).toBeInTheDocument()

      fireEvent.click(inDialog.getByRole("button", { name: "Replay" }))
      expect(inDialog.getByText(/Tick 0 of \d+ - Playing/)).toBeInTheDocument()
      expect(useConfigDraftStore.getState().edits).toEqual(editsBefore)

      act(() => { vi.advanceTimersByTime(300) })
      expect(inDialog.getByText(/Tick 1 of \d+ - Playing/)).toBeInTheDocument()

      fireEvent.click(inDialog.getByRole("button", { name: "Close" }))
      expect(screen.queryByRole("dialog", { name: "Rehearse a run" })).not.toBeInTheDocument()
      expect(document.querySelectorAll('[data-rehearsal-active="true"]')).toHaveLength(0)
      act(() => { vi.advanceTimersByTime(1500) })
      expect(useConfigDraftStore.getState().edits).toEqual(editsBefore)
    } finally {
      vi.useRealTimers()
    }

    expect(useConfigDraftStore.getState().edits).toEqual(editsBefore)
    expect(useConfigDraftStore.getState().edits).toHaveLength(1)

    const simulateBeforeReopen = replayRequests(server).length
    const reopened = await openRehearsal(user)
    const inReopened = within(reopened)
    expect(await inReopened.findByTestId("rehearsal-outcome-status")).toHaveTextContent("Done")
    expect(inReopened.getByText(/Tick 0 of \d+ - Paused at tick 0/)).toBeInTheDocument()
    expect(inReopened.getByRole("button", { name: "Play" })).toBeEnabled()
    expect(inReopened.getByRole("button", { name: "Pause" })).toBeDisabled()
    expect(inReopened.getByRole("button", { name: "Resume" })).toBeDisabled()
    await waitFor(() => expect(replayRequests(server).length).toBeGreaterThan(simulateBeforeReopen))
    expect(replayRequests(server).at(-1)).toMatchObject({ fixtureId: "single-repo", scenarioId: "happy-path", edits: [edit] })
    expect(
      inReopened.getByRole("region", { name: "Final outcome" }).querySelector('[data-budget-key="run.max_check_fixes"] dd'),
    ).toHaveTextContent("0 / 2")
    expect(useConfigDraftStore.getState().edits).toEqual(editsBefore)

    expect(server.saveRequests).toHaveLength(0)
    expect(server.unexpected).toHaveLength(0)
    expect(server.calls.some((url) => url.includes("/config/save"))).toBe(false)
    expect(server.calls.some((url) => url.toLowerCase().includes("tracker"))).toBe(false)
  })
})
