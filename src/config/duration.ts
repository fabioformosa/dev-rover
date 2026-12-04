/** "90s", "10m", "1h" in milliseconds. */
export function duration(text: string): number {
  const match = /^(\d+)([smh])$/.exec(text)
  if (!match) throw new Error(`invalid duration "${text}"`)
  return Number(match[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[match[2] as "s" | "m" | "h"]
}

/**
 * A duration that must be positive, as the check ceilings are: there is no "no ceiling". Zero and
 * words such as "none" or "unlimited" are refused with the same message, so the next edit is obvious.
 */
export function positiveDuration(text: string): number {
  const match = /^([1-9]\d*)([smh])$/.exec(text)
  if (!match) throw new Error(`invalid positive duration "${text}": expected a positive duration such as "30m" or "2h"`)
  return Number(match[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[match[2] as "s" | "m" | "h"]
}

/** Milliseconds as the shortest duration a human reads: "2h", "12m 40s", "2s". */
export function formatDuration(ms: number): string {
  if (ms > 0 && ms < 1000) return "<1s"
  const total = Math.max(0, Math.round(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const parts: string[] = []
  if (hours > 0) parts.push(`${hours}h`)
  if (minutes > 0) parts.push(`${minutes}m`)
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`)
  return parts.join(" ")
}
