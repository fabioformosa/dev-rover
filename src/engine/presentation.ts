/** The default name that signs dev-rover's tracker and pull-request comments. */
export const DEFAULT_SIGNATURE = "dev-rover"

/**
 * The configured signature as literal text: trimmed, and neutralized for both Markdown and HTML so
 * it cannot break the surrounding header or inject markup. Outer whitespace is already trimmed when
 * configuration loads; trimming here keeps direct callers and defaults identical.
 */
export function renderSignature(configured: string | undefined): string {
  const trimmed = configured?.trim() ?? ""
  const source = trimmed.length > 0 ? trimmed : DEFAULT_SIGNATURE
  return source
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
    .replace(/([\\`*_[\]|~])/g, "\\$1")
}

/** A tracker marker header: `**[<signature>] <Marker>**`. */
export function trackerMarkerHeader(signature: string | undefined, marker: string): string {
  return `**[${renderSignature(signature)}] ${marker}**`
}

/** The pull-request review and finding header: `**<signature>** · automated review`. */
export function reviewHeader(signature?: string): string {
  return `**${renderSignature(signature)}** · automated review`
}

/** The pull-request reply header: `**<signature>** · on behalf of @<login>`. */
export function replyHeader(login: string, signature?: string): string {
  return `**${renderSignature(signature)}** · on behalf of @${login}`
}
