export interface RehearsalControlsProps {
  readonly tickIndex: number
  readonly lastTickIndex: number
  readonly statusText: string
  readonly playing: boolean
  readonly started: boolean
  readonly completed: boolean
  readonly canPlay: boolean
  readonly canPause: boolean
  readonly canResume: boolean
  readonly canReplay: boolean
  readonly onPlay: () => void
  readonly onPause: () => void
  readonly onResume: () => void
  readonly onReplay: () => void
  readonly onClose: () => void
}

/** Keyboard-accessible playback controls: native buttons, visible state and a live position text. */
export function RehearsalControls(props: RehearsalControlsProps) {
  const { tickIndex, lastTickIndex, statusText } = props
  return (
    <div className="rehearsal-controls" role="toolbar" aria-label="Rehearsal playback">
      <div className="rehearsal-buttons">
        <button type="button" className="btn pri" disabled={!props.canPlay} onClick={props.onPlay}>Play</button>
        <button type="button" className="btn" disabled={!props.canPause} onClick={props.onPause}>Pause</button>
        <button type="button" className="btn" disabled={!props.canResume} onClick={props.onResume}>Resume</button>
        <button type="button" className="btn" disabled={!props.canReplay} onClick={props.onReplay}>Replay</button>
        <span className="spacer" />
        <button type="button" className="btn" onClick={props.onClose}>Close</button>
      </div>
      <p className="rehearsal-position" role="status" aria-live="polite" data-playing={props.playing ? "true" : "false"}>
        Tick {tickIndex} of {lastTickIndex} - {statusText}
      </p>
    </div>
  )
}
