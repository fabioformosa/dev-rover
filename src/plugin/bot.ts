import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

/**
 * The bot conversation: what the installed package says about itself. It reads the package it runs
 * from and nothing else, so it works offline, before a project is configured, and for any released
 * version the shipped changelog records. The plugin computes the "what's new" delta; the model only
 * renders it and answers questions from the documents.
 */

/** The documents the bot may read: shipped with the package, never from the project. */
export const DOCUMENTS = [
  "README.md",
  "CHANGELOG.md",
  "docs/reference.md",
  "docs/getting-started.md",
  "docs/integration-presets.md",
] as const

export type DocumentName = (typeof DOCUMENTS)[number]

/** The storage key of the last installed version the bot announced. Global: the news is about the product. */
export const LAST_SEEN_KEY = "bot/last-seen"

/** One released version of `CHANGELOG.md`, in Keep a Changelog style. */
export interface ChangelogSection {
  version: string
  date?: string
  body: string
}

export type WhatsNew =
  | { kind: "first"; version: string; sections: ChangelogSection[] }
  | { kind: "updates"; version: string; lastSeen: string; sections: ChangelogSection[] }
  | { kind: "unchanged"; version: string }
  | { kind: "downgrade"; version: string; lastSeen: string }
  | { kind: "unavailable"; version: string; reason: "missing-changelog" | "no-section" }

/** A `## [<version>] - <date>` heading, or undefined for any other line. */
function sectionHeading(line: string): { version: string; date?: string } | undefined {
  const text = line.trimEnd()
  if (!text.startsWith("## [")) return undefined
  const close = text.indexOf("]")
  if (close === -1) return undefined
  const version = text.slice("## [".length, close).trim()
  if (!version) return undefined
  const rest = text.slice(close + 1).trim()
  if (rest && !rest.startsWith("-")) return undefined
  const date = rest.startsWith("-") ? rest.slice(1).trim() : ""
  return { version, ...(date ? { date } : {}) }
}

/** The released sections of the changelog, in the order the file writes them. */
export function parseChangelog(text: string): ChangelogSection[] {
  const sections: ChangelogSection[] = []
  let current: { version: string; date?: string; lines: string[] } | undefined
  const flush = () => {
    if (!current) return
    sections.push({
      version: current.version,
      ...(current.date ? { date: current.date } : {}),
      body: current.lines.join("\n").trim(),
    })
    current = undefined
  }

  for (const line of text.split(/\r?\n/)) {
    const heading = sectionHeading(line)
    if (heading) {
      flush()
      // An Unreleased section, or dev-rover's NEXT-VERSION marker, is not a shipped version: it
      // announces nothing and is not read back.
      const unreleased = heading.version.toLowerCase()
      if (unreleased === "unreleased" || unreleased === "next-version") continue
      current = { ...heading, lines: [] }
      continue
    }
    if (/^##\s/.test(line)) {
      flush()
      continue
    }
    current?.lines.push(line)
  }
  flush()
  return sections
}

/** The version delta the greeting announces, computed from the shipped changelog. */
export function whatsNew(sections: ChangelogSection[] | undefined, installed: string, lastSeen: string | undefined): WhatsNew {
  if (!sections) return { kind: "unavailable", version: installed, reason: "missing-changelog" }
  const installedSection = sections.find((section) => section.version === installed)
  if (!installedSection) return { kind: "unavailable", version: installed, reason: "no-section" }
  if (!lastSeen) return { kind: "first", version: installed, sections: [installedSection] }

  const order = compareVersions(lastSeen, installed)
  if (order === 0) return { kind: "unchanged", version: installed }
  if (order > 0) return { kind: "downgrade", version: installed, lastSeen }
  const between = sections
    .filter((section) => compareVersions(section.version, lastSeen) > 0 && compareVersions(section.version, installed) <= 0)
    .sort((left, right) => compareVersions(right.version, left.version))
  return { kind: "updates", version: installed, lastSeen, sections: between }
}

/** The greeting data block the plugin puts in the bot's context. */
export function renderGreeting(news: WhatsNew): string {
  switch (news.kind) {
    case "first":
      return [
        "## What's new",
        "",
        `Installed version: **${news.version}**. This is the first bot in this installation, so these are the changelog entries it has not seen:`,
        "",
        ...news.sections.map(sectionText),
      ].join("\n")
    case "updates":
      return [
        "## What's new",
        "",
        `Installed version: **${news.version}**; last seen **${news.lastSeen}**. These releases are new since the last bot, newest first:`,
        "",
        ...news.sections.map(sectionText),
      ].join("\n")
    case "unchanged":
      return ["## What's new", "", `Nothing changed since **${news.version}**: this is the installed version.`].join("\n")
    case "downgrade":
      return [
        "## What's new",
        "",
        `Last seen **${news.lastSeen}** is newer than the installed version **${news.version}** (a downgrade). Nothing is announced; last-seen resets to **${news.version}**.`,
      ].join("\n")
    case "unavailable":
      return [
        "## What's new",
        "",
        news.reason === "missing-changelog"
          ? `What is new is unavailable for **${news.version}**: the installed package has no changelog.`
          : `What is new is unavailable for **${news.version}**: the shipped changelog has no section for this version.`,
      ].join("\n")
  }
}

/** The last-seen value from storage, when it is a version string. */
export function lastSeenOf(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined
}

/** The package root of the installed copy: the nearest package.json above this module. */
export function packageRoot(from = path.dirname(fileURLToPath(import.meta.url))): string {
  let directory = from
  for (;;) {
    const file = path.join(directory, "package.json")
    if (existsSync(file)) {
      try {
        const pkg = JSON.parse(readFileSync(file, "utf8")) as { name?: unknown }
        if (pkg.name === "dev-rover") return directory
      } catch {
        // A package.json that cannot be read is not the root we ship from: keep walking up.
      }
    }
    const parent = path.dirname(directory)
    if (parent === directory) throw new Error("cannot find the dev-rover package root above " + from)
    directory = parent
  }
}

/** The installed version, read from the package the plugin runs from. */
export function readPackageVersion(root = packageRoot()): string {
  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { version?: unknown }
  if (typeof pkg.version !== "string" || !pkg.version) throw new Error(`the dev-rover package at ${root} has no version`)
  return pkg.version
}

/** The shipped changelog sections, or undefined when the package has no changelog. */
export function readChangelog(root = packageRoot()): ChangelogSection[] | undefined {
  try {
    return parseChangelog(readFileSync(path.join(root, "CHANGELOG.md"), "utf8"))
  } catch {
    return undefined
  }
}

export type DocumentResult = { ok: true; text: string } | { ok: false; message: string }

/** One shipped document, read from the package root; an unknown name or a missing file is reported, never guessed. */
export function readDocument(name: string, root = packageRoot()): DocumentResult {
  if (!(DOCUMENTS as readonly string[]).includes(name)) {
    return { ok: false, message: `dev_rover_docs reads one of: ${DOCUMENTS.join(", ")}. It does not read "${name}".` }
  }
  try {
    return { ok: true, text: readFileSync(path.join(root, name), "utf8") }
  } catch {
    return { ok: false, message: `The document ${name} is not available in the installed dev-rover package.` }
  }
}

function sectionText(section: ChangelogSection): string {
  const date = section.date ? ` - ${section.date}` : ""
  return `## [${section.version}]${date}\n\n${section.body}`
}

/** Semver comparison: a release sorts after its prereleases, and build metadata is ignored. */
export function compareVersions(left: string, right: string): number {
  const a = splitVersion(left)
  const b = splitVersion(right)
  const core = compareCore(a.core, b.core)
  return core === 0 ? comparePrerelease(a.pre, b.pre) : core
}

function compareCore(a: number[], b: number[]): number {
  for (let index = 0; index < 3; index++) {
    const compared = sign((a[index] ?? 0) - (b[index] ?? 0))
    if (compared !== 0) return compared
  }
  return 0
}

function comparePrerelease(a: string[] | undefined, b: string[] | undefined): number {
  if (a === undefined || b === undefined) {
    if (a === b) return 0
    return a === undefined ? 1 : -1
  }
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const compared = comparePrereleasePart(a[index], b[index])
    if (compared !== 0) return compared
  }
  return 0
}

function comparePrereleasePart(one: string | undefined, other: string | undefined): number {
  if (one === undefined || other === undefined) {
    if (one === other) return 0
    return one === undefined ? -1 : 1
  }
  const oneNumber = /^\d+$/.test(one)
  const otherNumber = /^\d+$/.test(other)
  if (oneNumber && otherNumber) return sign(Number(one) - Number(other))
  if (oneNumber !== otherNumber) return oneNumber ? -1 : 1
  return sign(one.localeCompare(other))
}

function sign(value: number): number {
  if (value === 0) return 0
  return value < 0 ? -1 : 1
}

function splitVersion(version: string): { core: number[]; pre?: string[] } {
  const withoutBuild = version.replace(/^v/, "").split("+")[0]!
  const dash = withoutBuild.indexOf("-")
  const coreText = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash)
  return {
    core: coreText.split(".").map((part) => Number.parseInt(part, 10) || 0),
    ...(dash === -1 ? {} : { pre: withoutBuild.slice(dash + 1).split(".") }),
  }
}
