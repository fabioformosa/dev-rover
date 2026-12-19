/**
 * Prompt-mode `/dev-rover` detection for the Desktop composer pill. This mirrors
 * `findDevRoverCommand` and `helpPillView` of the server editor; the window must stay synchronous
 * and cannot call the server just to know whether the pill shows.
 */

const COMMAND = /(^|\s)\/dev-rover(?=\s|$)/g

function tokenizeSpans(text) {
  const tokens = []
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g
  for (const match of text.matchAll(pattern)) {
    tokens.push({ value: match[1] ?? match[2] ?? match[3], start: match.index, end: match.index + match[0].length })
  }
  return tokens
}

function findDevRoverCommand(text) {
  COMMAND.lastIndex = 0
  const match = COMMAND.exec(text)
  if (!match) return undefined
  const start = match.index + match[1].length
  const lineEnd = text.indexOf("\n", start)
  const end = lineEnd === -1 ? text.length : lineEnd
  const tokens = tokenizeSpans(text.slice(start, end))
  return {
    start,
    end,
    text: text.slice(start, end).trimEnd(),
    subcommand: tokens[1] ? tokens[1].value : undefined,
    tokens,
  }
}

function helpPillVisible(text, quotable) {
  return quotable && findDevRoverCommand(text) !== undefined
}

/** The pill content for the active composer, or undefined when help does not apply. */
function helpPillView(composer) {
  if (!composer.Active() || !composer.Quotable()) return undefined
  const text = composer.Text()
  if (!helpPillVisible(text, composer.Quotable())) return undefined
  const command = findDevRoverCommand(text)?.subcommand
  return {
    label: "dev-rover help",
    icon: "help",
    title: command ? `Help for /dev-rover ${command}` : "Help for /dev-rover",
  }
}

module.exports = { findDevRoverCommand, helpPillVisible, helpPillView }
