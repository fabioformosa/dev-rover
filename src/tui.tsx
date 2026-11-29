/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui"
import { createEffect, createSignal, onCleanup, Show } from "solid-js"
import { watchRunStatus } from "./plugin/watch-run-status.ts"
import { runStatusLabel, RunStatusRpc, runStatusSnapshot } from "./run-status-rpc.ts"

// https://opencode.ai/docs/build/plugins/cli#slots
export default Plugin.define({
  id: "dev-rover.tui",
  setup(context) {
    return context.ui.slot({
      append: "session.composer.top",
      render(props) {
        const [label, setLabel] = createSignal<string>()
        createEffect(() => {
          const sessionID = props.sessionID
          const location = context.data.session.get(sessionID)?.location ?? context.location ?? context.data.location.default()
          const controller = new AbortController()
          setLabel(undefined)
          const stop = watchRunStatus(sessionID, {
            // Use the host's stream so a reconnect also refreshes the live-only RPC events.
            listen: (receive, reconnect) => context.data.listen(({ details }) => {
              if (details.type === "server.connected") reconnect()
              if (details.type !== `rpc.${RunStatusRpc.id}.changed`) return
              const snapshot = runStatusSnapshot.safeParse(details.data)
              if (snapshot.success) receive(snapshot.data)
            }),
            snapshot: () => context.client.rpc(RunStatusRpc).snapshot({ sessionID }, { location, signal: controller.signal }),
          }, (status) => setLabel(runStatusLabel(status)))
          onCleanup(() => { stop(); controller.abort() })
        })
        return <Show when={label()}><text fg={context.theme.text.base}>{label()}</text></Show>
      },
    })
  },
})
