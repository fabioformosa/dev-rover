import { actionsBlock, type Action } from "./presentation.ts"
import { areaLabel, type DoctorRenderableReport } from "../application/doctor.ts"

export {
  areaLabel,
  doctor,
  doctorFailure,
  projectFailure,
  type DoctorFailureOptions,
  type DoctorFinding,
  type DoctorInput,
  type DoctorProject,
  type DoctorRenderableReport,
  type DoctorRenderedFinding,
  type DoctorReport,
} from "../application/doctor.ts"

/** Renders the shared report as the Markdown CLI output: fenced lines and the numbered "What do I do now?" rows. */
export function renderDoctorReport(report: DoctorRenderableReport): string {
  const actions: Action[] = (["error", "warning"] as const).flatMap((severity) =>
    report.findings.filter((finding) => finding.severity === severity).map((finding) => ({
      kind: severity === "error" ? "error" as const : "warning" as const,
      label: areaLabel(finding.area),
      detail: finding.action,
    })))
  const verdict = actions.length
    ? actionsBlock(actions)
    : "**No problems found by doctor.** Start with `/dev-rover explore new <idea>`, or use `/dev-rover plan <ID>` for an existing task."
  return [`\`\`\`text\n${report.lines.join("\n")}\n\`\`\``, verdict].join("\n\n")
}
