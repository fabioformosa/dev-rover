/** "90s", "10m", "1h" in milliseconds. */
export function duration(text: string): number {
  const match = /^(\d+)(s|m|h)$/.exec(text)
  if (!match) throw new Error(`invalid duration "${text}"`)
  return Number(match[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[match[2] as "s" | "m" | "h"]
}
