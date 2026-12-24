/**
 * Generates the review copies of the setup screens under docs/setup.
 *
 * The wizard text lives in src/plugin/setup.ts and is assembled at runtime from the current
 * configuration, the chosen adapters and the offered models. These files are a snapshot for
 * reading and correcting that text, not a source of truth: edit the code, then run
 * `npm run docs:setup`. test/plugin/setup-screens.test.ts fails when the copies drift.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { FULL_SETUP_OPTION, setup, type SetupQuestion } from "../src/plugin/setup.ts"
import { setupActions, setupOptionRows } from "../src/plugin/setup-chat.ts"
import { actionsBlock } from "../src/plugin/presentation.ts"
import type { DoctorRenderableReport } from "../src/plugin/doctor.ts"

const OUT = path.join("docs", "setup")
const SAVE = "✓ Save and run doctor"
const DISCARD = "✕ Discard draft"

interface Run {
  label: string
  note: string
  config?: Record<string, unknown>
  /** Sections rendered from this run; every other section is asked but dropped. */
  sections: string[]
  save?: boolean
}

interface Captured {
  section: string
  question: SetupQuestion
}

const RUNS: Run[] = [
  {
    label: "Progetto nuovo, valori suggeriti",
    note: "Nessun file .dev-rover: dev-rover propone tracker Markdown, CI spenta, release spenta e drive mode eco con i modelli proposti dall'ambiente (`fake/fast`).",
    sections: ["Menu", "Tracker", "Repository", "CI", "Release", "Run", "Models", "Templates", "Revisione"],
    save: true,
  },
  {
    label: "Progetto esistente: Jira, CI GitHub Actions, release da comando",
    note: "Il progetto dichiara già tracker Jira, CI GitHub Actions e una release pubblicata da un comando; le domande mostrano i valori correnti di quei file.",
    config: {
      tracker: {
        adapter: "jira",
        options: { cloudId: "acme.atlassian.net", project: "APP", server: "atlassian-jira" },
        states: { ready: "Selected for development" },
      },
      ci: { adapter: "github-actions", options: { pipelines: ["ci.yml"], server: "github" } },
      release: { adapter: "command", options: { publish: "npm run release:publish" } },
    },
    sections: ["Tracker", "CI", "Release"],
  },
  {
    label: "Progetto esistente: GitHub Issues, CI Jenkins, release da skill",
    note: "Il progetto dichiara già tracker GitHub Issues, CI Jenkins e una release affidata a una skill OpenCode installata.",
    config: {
      tracker: { adapter: "github-issues", options: { owner: "acme", repo: "web-app", server: "github" } },
      ci: { adapter: "jenkins", options: { pipelines: ["Platform/{repo}"], server: "jenkins" } },
      release: { adapter: "skill", options: { skill: "publish-library" } },
    },
    sections: ["Tracker", "CI", "Release"],
  },
]

/** The first question of each section, in the order the full setup asks them. */
const STARTS: Array<[header: string, section: string]> = [
  ["tracker adapter", "Tracker"],
  ["Task branch name", "Repository"],
  ["ci adapter", "CI"],
  ["release adapter", "Release"],
  ["Human approval", "Run"],
  ["Default drive mode", "Models"],
  ["Explore container template", "Templates"],
  ["Unsaved changes", "Revisione"],
]

const FILES: Record<string, string> = {
  Menu: "0 Menu.md",
  Tracker: "1 Tracker.md",
  Repository: "2 Repository.md",
  CI: "3 CI.md",
  Release: "4 Release.md",
  Run: "5 Run.md",
  Models: "6 Models.md",
  Templates: "7 Templates.md",
  Revisione: "8 Revisione.md",
}

const HEADINGS: Record<string, string> = {
  Menu: "0 · Menu e avvio",
  Tracker: "1 · Task Tracker",
  Repository: "2 · Repository",
  CI: "3 · CI",
  Release: "4 · Release",
  Run: "5 · Run",
  Models: "6 · AI Models",
  Templates: "7 · Task Templates",
  Revisione: "8 · Revisione e salvataggio",
}

const DOCTOR: DoctorRenderableReport = {
  lines: ["✓ config        configuration valid", "⚠ skills        test-driven-development not installed"],
  findings: [{ severity: "warning", area: "skills", action: "Install the recommended skills." }],
}

function answer(question: SetupQuestion, run: Run): string {
  if (question.header === "dev-rover setup") return FULL_SETUP_OPTION
  if (question.header === "Test tracker (optional)") return "Skip test"
  if (question.header === "Unsaved changes") return run.save ? SAVE : DISCARD
  return (question.options.find(({ label }) => label.startsWith("Keep current:")) ?? question.options[0])!.label
}

async function capture(run: Run): Promise<{ questions: Captured[]; report: string; root: string; dir: string }> {
  const root = mkdtempSync(path.join(tmpdir(), "dev-rover-screens-"))
  const dir = path.join(root, "project")
  mkdirSync(dir)
  if (run.config) {
    mkdirSync(path.join(dir, ".dev-rover"))
    writeFileSync(path.join(dir, ".dev-rover", "config.jsonc"), `${JSON.stringify(run.config, null, 2)}\n`)
  }
  const questions: Captured[] = []
  let section = "Menu"
  try {
    const report = await setup({
      dir,
      userFile: path.join(root, "user", "config.jsonc"),
      models: [{ providerID: "fake", id: "fast", variants: [] }],
      proposal: { eco: "fake/fast", cruise: "fake/fast", expedition: "fake/fast" },
      onSubstitution: () => {},
      render: (_, value) => JSON.stringify(value),
      redact: (text) => text,
      validate: () => {},
      testTracker: async () => "",
      diagnose: async () => DOCTOR,
      ask: async (asked) => {
        for (const question of asked) {
          const start = STARTS.find(([header]) => header === question.header)
          if (start) section = start[1]
          questions.push({ section, question })
        }
        return asked.map((question) => [answer(question, run)])
      },
    })
    return { questions, report, root, dir }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function normalize(text: string, root: string, dir: string): string {
  return text
    .split(dir).join("<project>")
    .split(root).join("<tmp>")
    .replaceAll("\\", "/")
    .replaceAll("<tmp>/user/config.jsonc", "<user-config>")
}

/** A fence longer than any run of backticks inside the text, so a doctor report keeps its own fences. */
function fence(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length))
  const ticks = "`".repeat(Math.max(3, longest + 1))
  return `${ticks}text\n${text}\n${ticks}`
}

function renderQuestion(captured: Captured, clean: (text: string) => string): string {
  const { header, question, options } = captured.question
  const choices = options.length ? clean(setupOptionRows(options)) : ""
  const block = clean(actionsBlock(setupActions(captured.question)))
  return `### ${header}\n\n${fence(clean(question))}\n\n${[choices, block].filter(Boolean).join("\n\n")}`
}

async function renderRun(run: Run): Promise<Map<string, string[]>> {
  const { questions, report, root, dir } = await capture(run)
  for (const section of run.sections) {
    if (!questions.some((captured) => captured.section === section)) {
      throw new Error(`section ${section} of "${run.label}" asked no question: update STARTS in scripts/setup-screens.ts`)
    }
  }
  const rendered = new Map<string, string[]>()
  const clean = (text: string) => normalize(text, root, dir)
  for (const captured of questions) {
    if (!run.sections.includes(captured.section)) continue
    const blocks = rendered.get(captured.section) ?? []
    blocks.push(renderQuestion(captured, clean))
    rendered.set(captured.section, blocks)
  }
  if (run.save && report) {
    const blocks = rendered.get("Revisione") ?? []
    blocks.push("## Report finale", "Il messaggio mostrato dopo il salvataggio e le verifiche di doctor.", fence(clean(report)))
    rendered.set("Revisione", blocks)
  }
  return rendered
}

export async function renderSetupScreens(): Promise<Record<string, string>> {
  const sections = new Map<string, string[]>()
  const renderings = await Promise.all(RUNS.map((run) => renderRun(run)))
  for (const [index, run] of RUNS.entries()) {
    const rendered = renderings[index]!
    for (const [section, blocks] of rendered) {
      const all = sections.get(section) ?? []
      all.push(`## ${run.label}`, `_${run.note}_`, ...blocks)
      sections.set(section, all)
    }
  }
  const out: Record<string, string> = {}
  for (const [section, blocks] of sections) {
    const file = FILES[section]
    if (!file) throw new Error(`no file name for section ${section}`)
    const intro = [
      `# ${HEADINGS[section]}`,
      "> Copia generata dalle schermate di `/dev-rover setup` (`src/plugin/setup.ts`). Non è la fonte di verità: le correzioni si fanno nel codice, poi si rigenera con `npm run docs:setup`. Il test `test/plugin/setup-screens.test.ts` fallisce quando queste copie divergono.",
      "> Ogni domanda accetta anche una risposta scritta a mano; le voci elencate sono le opzioni proposte dal modulo.",
    ].join("\n\n")
    out[file] = `${intro}\n\n${blocks.join("\n\n")}\n`
  }
  return out
}

export const SETUP_SCREENS_README = `# Schermate del setup

Copie leggibili delle schermate di \`/dev-rover setup\`, una per sezione: dallo \`0 Menu\` al
\`8 Revisione e salvataggio\`. Servono a rileggere i testi e a proporre correzioni senza aprire il
codice; i file sono in italiano solo per il titolo e le note, il testo delle schermate è quello
mostrato all'utente, in inglese.

## Fonte di verità: il codice, non questi file

Il testo del wizard è composto a runtime da \`src/plugin/setup.ts\` insieme ai valori correnti della
configurazione, all'adapter scelto e ai modelli offerti. Rendere questi Markdown la fonte di verità
significherebbe estrarre di nuovo prosa, esempi e rami condizionali dal codice: le copie restano
quindi **copie**, e le correzioni vanno applicate in \`src/plugin/setup.ts\`.

## Rigenerare

\`\`\`powershell
npm run docs:setup
\`\`\`

Il test \`test/plugin/setup-screens.test.ts\` rigenera le schermate e fallisce se un file di
\`docs/setup\` non corrisponde più al codice.

## Varianti

| File | Contenuto |
| --- | --- |
| \`0 Menu.md\` | La prima schermata: modalità di setup, sezioni, anteprima, annullamento. |
| \`1 Tracker.md\` | Scelta del tracker; campi di Markdown, Jira e GitHub Issues; prova di lettura. |
| \`2 Repository.md\` | Nome del branch, worktree, strategia e modalità di merge, forge. |
| \`3 CI.md\` | Scelta della CI; campi di GitHub Actions e Jenkins; attese e comportamento su main rossa. |
| \`4 Release.md\` | Scelta della release; comando, controllo, anteprima o skill. |
| \`5 Run.md\` | Approvazione umana, gate di review, reviewer, leg multipli, turni massimi. |
| \`6 Models.md\` | Drive mode predefinita e modelli dei tre livelli più il router. |
| \`7 Templates.md\` | Template di explore e plan. |
| \`8 Revisione.md\` | Riepilogo delle modifiche, salvataggio e report finale con doctor. |

Molte domande sono fuori da queste copie: il banner “dev-rover setup started” vive in
\`src/plugin/runtime.ts\`, e i messaggi di migrazione, “Cannot save” e “not applied” sono rami
condizionali che non compaiono nella configurazione di esempio. Chiedi di aggiungerli se servono
alla revisione.

Le varianti riproducono tre configurazioni di esempio: progetto nuovo con i valori suggeriti,
progetto con Jira e GitHub Actions, progetto con GitHub Issues e Jenkins. I valori \`Current:\`
dipendono da quella configurazione. Nei testi, \`<project>\` sostituisce la cartella temporanea del
progetto e \`<user-config>\` il file di configurazione utente dell'esempio.
`

export async function writeSetupScreens(): Promise<string[]> {
  const screens = await renderSetupScreens()
  mkdirSync(OUT, { recursive: true })
  writeFileSync(path.join(OUT, "README.md"), SETUP_SCREENS_README)
  for (const [file, text] of Object.entries(screens)) writeFileSync(path.join(OUT, file), text)
  return ["README.md", ...Object.keys(screens)]
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const files = await writeSetupScreens()
  console.log(`Wrote ${files.length} files in ${OUT}`)
}
