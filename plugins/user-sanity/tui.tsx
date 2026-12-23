import { createEffect, createSignal, Show } from "solid-js"
import { Plugin } from "@opencode/plugin/tui"
import { isValidSnapshot, UserSanityRpc, type UserSanitySnapshot, type UserSanityStatus } from "./rpc"

const UPDATED_EVENT_TYPE = `rpc.${UserSanityRpc.id}.updated` as const
const BAR_WIDTH = 10

export type SidebarDisplay = {
  header: string
  meterLine: string
  signalsLine: string
  trajectoryLine: string | null
}

function formatTrend(trajectory: readonly number[]): string {
  if (trajectory.length < 2) return "·"
  const prev = trajectory[trajectory.length - 2]
  const curr = trajectory[trajectory.length - 1]
  const delta = curr - prev
  if (delta >= 0.15) return "↑"
  if (delta <= -0.15) return "↓"
  return "→"
}

function formatBar(sanity: number): string {
  const ratio = Math.max(0, Math.min(1, sanity / 4))
  const filled = Math.round(ratio * BAR_WIDTH)
  return `${"█".repeat(filled)}${"░".repeat(BAR_WIDTH - filled)}`
}

function pct(value: number): string {
  return `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`
}

export function formatSidebarDisplay(snapshot: UserSanitySnapshot): SidebarDisplay {
  const trend = formatTrend(snapshot.trajectory)
  const header = snapshot.profileLoaded ? "User Sanity (profile)" : "User Sanity"
  const meterLine = `${formatBar(snapshot.sanity)} ${snapshot.sanity.toFixed(2)}/4.00 ${trend} (${pct(snapshot.confidence)})`
  const signalsLine = `${snapshot.emotion} ${pct(snapshot.emotionConfidence)} · corr ${pct(snapshot.signals.correcting)} · doubt ${pct(snapshot.signals.doubtful)} · sarc ${pct(snapshot.signals.sarcastic)}`
  const trajectoryLine =
    snapshot.trajectory.length > 1
      ? snapshot.trajectory.map((score) => score.toFixed(1)).join(" → ")
      : null

  return { header, meterLine, signalsLine, trajectoryLine }
}

export function readMetadataSnapshot(session: unknown): UserSanitySnapshot | null {
  if (!session || typeof session !== "object") return null
  const meta = (session as { metadata?: Record<string, unknown> }).metadata
  const raw = meta?.userSanity
  return isValidSnapshot(raw) ? raw : null
}

export default Plugin.define({
  id: "user-sanity",
  setup(context) {
    const [snapshots, setSnapshots] = createSignal<Record<string, UserSanitySnapshot | null>>({})

    const updateSnapshot = (sessionID: string, snapshot: UserSanitySnapshot | null) => {
      setSnapshots((prev) => {
        const existing = prev[sessionID]
        if (existing && snapshot && snapshot.updatedAt < existing.updatedAt) {
          return prev
        }
        if (existing && snapshot === null) {
          return prev
        }
        return { ...prev, [sessionID]: snapshot }
      })
    }

    const stopListen = context.data.listen(({ details }) => {
      if (details.type !== UPDATED_EVENT_TYPE) return

      const data = details.data as UserSanityStatus
      if (!data || typeof data.sessionID !== "string") return
      if (data.snapshot !== null && !isValidSnapshot(data.snapshot)) return
      updateSnapshot(data.sessionID, data.snapshot)
      context.data.session.invalidate(data.sessionID)
    })

    const unregisterSlot = context.ui.slot({
      append: "sidebar.content",
      render: ({ sessionID }) => {
        const rootID = () => context.data.session.root(sessionID)

        createEffect(() => {
          const targetID = rootID()
          const session = context.data.session.get(targetID) ?? context.data.session.get(sessionID)
          const cached = readMetadataSnapshot(session)
          if (cached) updateSnapshot(targetID, cached)

          const location = session?.location ?? context.location ?? context.data.location.default()
          const rpc = context.client.rpc(UserSanityRpc)
          void rpc
            .status({ sessionID: targetID }, { location: { directory: location.directory } })
            .then((res) => {
              const status = res as UserSanityStatus
              if (!status || typeof status.sessionID !== "string") return
              if (status.snapshot !== null && !isValidSnapshot(status.snapshot)) return
              updateSnapshot(status.sessionID, status.snapshot)
            })
            .catch(() => {
              // Ignore transient RPC lookup errors in sidebar hydration.
            })
        })

        const current = () => {
          const targetID = rootID()
          const fromSignal = snapshots()[targetID]
          if (fromSignal !== undefined) return fromSignal
          return readMetadataSnapshot(context.data.session.get(targetID))
        }

        return (
          <Show when={current()}>
            {(snap) => {
              const display = () => formatSidebarDisplay(snap())
              return (
                <box flexDirection="column" paddingTop={1}>
                  <text fg={context.theme.text.strong}>{display().header}</text>
                  <text fg={context.theme.text.base}>{display().meterLine}</text>
                  <text fg={context.theme.text.muted}>{display().signalsLine}</text>
                  <Show when={display().trajectoryLine}>
                    {(line) => <text fg={context.theme.text.muted}>{line()}</text>}
                  </Show>
                </box>
              )
            }}
          </Show>
        )
      },
    })

    return () => {
      stopListen()
      if (typeof unregisterSlot === "function") unregisterSlot()
    }
  },
})
