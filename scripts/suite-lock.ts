/** Stable lock name for a checkout path, including complete Unicode code points. */
export function hash(text: string): string {
  let value = 0
  for (const char of text) value = (value * 31 + char.codePointAt(0)!) >>> 0
  return value.toString(16)
}
