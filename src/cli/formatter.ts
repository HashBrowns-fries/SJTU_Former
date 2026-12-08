import type { CdpLoginResult } from "../auth/cdp-login.js";
import type { ErrorPayload } from "../domain/errors.js";
import type { NormalizedTask } from "../domain/types.js";
import type { FillPlanResult } from "../workflows/plan.js";
import type { ViewWorkflowResult } from "../workflows/view.js";
import type { SaveWorkflowResult, SubmitWorkflowResult, UploadWorkflowResult } from "../workflows/write.js";
import type {
  AuthCheckResult,
  InspectFormResult,
  QueryFieldsResult,
  SuggestWorkflowResult,
} from "../workflows/read.js";

export interface JsonEnvelope<T> {
  readonly ok: true;
  readonly command: string;
  readonly data: T;
  readonly warnings: readonly string[];
}

export interface JsonErrorEnvelope {
  readonly ok: false;
  readonly command: string;
  readonly error: ErrorPayload;
}

export function formatJsonSuccess<T>(command: string, data: T, warnings: readonly string[] = []): string {
  const envelope: JsonEnvelope<T> = {
    ok: true,
    command,
    data,
    warnings,
  };
  return JSON.stringify(envelope, null, 2);
}

export function formatJsonError(command: string, error: ErrorPayload): string {
  const envelope: JsonErrorEnvelope = {
    ok: false,
    command,
    error,
  };
  return JSON.stringify(envelope, null, 2);
}

export function formatAuthLoginText(data: CdpLoginResult): string {
  const lines: string[] = [
    "CDP Login Succeeded:",
    `  - savedTo         : ${data.outFile}`,
    `  - capturedOrigins : ${data.capturedOrigins.join(", ")}`,
    `  - browser         : ${data.browserUsed}`,
  ];
  if (data.profileDir) {
    lines.push(`  - profileDir      : ${data.profileDir}`);
  }
  if (data.discoveredStepId) {
    lines.push(`  - stepIdUsed      : ${data.discoveredStepId}`);
  }
  if (data.warnings.length > 0) {
    lines.push("Warnings:");
    for (const w of data.warnings) lines.push(`  ! ${w}`);
  }
  return lines.join("\n");
}

export function formatAuthCheckText(data: AuthCheckResult, warnings: readonly string[]): string {
  const lines: string[] = ["SJTUFormer Session Status:"];
  for (const s of data.sessions) {
    const status = s.configured ? "configured" : "missing";
    lines.push(
      `  - ${s.origin}: ${status}${s.source ? ` (${s.source})` : ""}` +
        (s.cookieNames.length > 0 ? ` | cookies=[${s.cookieNames.join(", ")}]` : ""),
    );
  }
  if (data.onlineVerification) {
    const v = data.onlineVerification;
    lines.push("Online Verification:");
    lines.push(
      `  - portal (my.sjtu.edu.cn): ${v.portalOk ? `OK (todo=${v.todoCount ?? 0})` : `FAIL (${v.portalError ?? "unknown"})`}`,
    );
    lines.push(
      `  - form (form.sjtu.edu.cn): ${v.formOk === true ? "OK" : v.formOk === false ? `FAIL (${v.formError ?? "unknown"})` : `SKIP (${v.formError ?? "not checked"})`}`,
    );
  }
  if (warnings.length > 0) {
    lines.push("Warnings:");
    for (const w of warnings) lines.push(`  ! ${w}`);
  }
  return lines.join("\n");
}

export function formatTasksText(
  bucket: string,
  total: number,
  tasks: readonly NormalizedTask[],
  warnings: readonly string[],
): string {
  const lines: string[] = [`[${bucket}] total=${total}, returned=${tasks.length}`];
  for (const t of tasks) {
    lines.push(
      `  - stepId=${t.stepId ?? "?"} | entryId=${t.entryId ?? "?"} | ${t.appName ?? t.appCode ?? "Unknown App"} :: ${t.taskName ?? t.taskCode ?? ""}`,
    );
    if (t.processName || t.department) {
      lines.push(`    process=${t.processName ?? "-"} | dept=${t.department ?? "-"} | assigned=${t.assignTimeIso ?? "-"}`);
    }
    if (t.tags.length > 0) {
      lines.push(`    tags=${t.tags.join(" | ")}`);
    }
  }
  if (warnings.length > 0) {
    lines.push("Warnings:");
    for (const w of warnings) lines.push(`  ! ${w}`);
  }
  return lines.join("\n");
}

export function formatShowFormText(res: InspectFormResult): string {
  const { form, history, warnings } = res;
  const lines: string[] = [
    `Form Step ${form.stepId} (${form.app?.name ?? form.app?.code ?? "InfoPlus"})`,
    `  instanceName : ${form.instanceName ?? "-"}`,
    `  entryId      : ${form.entryId ?? "-"} | instanceId: ${form.instanceId ?? "-"}`,
    `  step         : ${form.stepName ?? "-"} (${form.stepCode ?? "-"})`,
    `  permission   : executable=${String(form.permission.executable ?? false)}, operatable=${String(form.permission.operatable ?? false)}, withdrawable=${String(form.permission.withdrawable ?? false)}`,
    `  actions      : ${form.actions.map((a) => `${a.id}:${a.name}(${a.code})`).join(", ") || "none"}`,
    `  fields stats : dict=${form.stats.totalDictionaryFields} (notNull=${form.stats.totalNotNullInDictionary}, ignoredUnrendered=${form.stats.unrenderedNotNullIgnored}) | rendered=${form.stats.renderedFields} | editable=${form.stats.editableFields} | missingRequired=${form.stats.missingRequiredCount}`,
  ];

  if (form.missingRequired.length > 0) {
    lines.push("  Missing Required (visible & editable):");
    for (const m of form.missingRequired) {
      lines.push(`    * ${m.label ?? m.fieldName} (${m.fieldName})`);
    }
  }

  if (history) {
    if (history.fieldRejections.length > 0) {
      lines.push("  In-Form Approval / Rejection Fields:");
      for (const r of history.fieldRejections) {
        lines.push(
          `    * ${r.label ?? r.fieldName}: result=${r.resultLabel ?? r.resultCode ?? "-"} | remark=${r.remark ?? "-"}`,
        );
      }
    }
    if (history.progressEntries.length > 0) {
      lines.push("  Progress Log:");
      for (const p of history.progressEntries) {
        lines.push(
          `    * [${p.actionTimeIso ?? p.assignTimeIso ?? "-"}] ${p.stepName ?? "-"} | ${p.trueName ?? "-"} (${p.actionName ?? "-"})${p.remark ? ` :: ${p.remark}` : ""}`,
        );
      }
    }
  }

  if (res.rawSavedTo) {
    lines.push(`  Saved raw render JSON to: ${res.rawSavedTo}`);
  }
  if (warnings.length > 0) {
    lines.push("Warnings:");
    for (const w of warnings) lines.push(`  ! ${w}`);
  }
  return lines.join("\n");
}

export function formatSuggestText(res: SuggestWorkflowResult): string {
  const lines: string[] = [
    `Suggest for stepId=${res.stepId} code=${res.code || "-"} prefix=${JSON.stringify(res.prefix)} (returned=${res.items.length}, total=${res.total})`,
  ];
  for (const item of res.items) {
    lines.push(
      `  - ${item.codeId} :: ${item.codeName}${item.description ? ` (${item.description})` : ""}${item.parentId ? ` [parent=${item.parentId}]` : ""}`,
    );
  }
  if (res.warnings.length > 0) {
    lines.push("Warnings:");
    for (const w of res.warnings) lines.push(`  ! ${w}`);
  }
  return lines.join("\n");
}

export function formatFillPlanText(res: FillPlanResult): string {
  const lines: string[] = [
    `Fill Dry-Run Plan for stepId=${res.stepId} (${res.instanceName ?? "-"})`,
    `  entryId       : ${res.entryId ?? "-"} | timestamp=${res.timestamp ?? "-"}`,
    `  diffs         : ${res.diffs.length} field(s) changed`,
    `  missingBefore : ${res.beforeStats.missingRequiredCount} -> missingAfter: ${res.afterStats.missingRequiredCount}`,
    `  preflight     : readyToSave=${res.preflight.readyToSave}, readyToSubmit=${res.preflight.readyToSubmit}`,
  ];

  if (res.diffs.length > 0) {
    lines.push("  Changes:");
    for (const d of res.diffs) {
      lines.push(
        `    * ${d.fieldName} (${d.label ?? "-"}): ${JSON.stringify(d.before)} -> ${JSON.stringify(d.after)}`,
      );
    }
  }

  if (res.remainingIssues.length > 0) {
    lines.push("  Remaining Validation Issues:");
    for (const issue of res.remainingIssues) {
      lines.push(`    ! [${issue.reason}] ${issue.message}`);
    }
  }

  if (res.warnings.length > 0) {
    lines.push("Warnings:");
    for (const w of res.warnings) lines.push(`  ! ${w}`);
  }
  return lines.join("\n");
}

export function formatSaveText(res: SaveWorkflowResult): string {
  const lines: string[] = [
    `Save Draft Succeeded for stepId=${res.stepId}`,
    `  entryId   : ${res.entryId ?? "-"} | timestamp=${res.timestamp}`,
    `  diffs     : ${res.diffs.length} field(s) saved`,
    `  auditLog  : ${res.auditLogPath ?? "-"}`,
  ];
  for (const d of res.diffs) {
    lines.push(`    * ${d.fieldName}: ${JSON.stringify(d.before)} -> ${JSON.stringify(d.after)}`);
  }
  return lines.join("\n");
}

export function formatSubmitText(res: SubmitWorkflowResult): string {
  const lines: string[] = [
    `Submit Succeeded for stepId=${res.stepId}`,
    `  action    : ${res.action.id}:${res.action.name} (${res.action.code})`,
    `  entryId   : ${res.entryId ?? "-"} | timestamp=${res.timestamp}`,
    `  diffs     : ${res.diffs.length} field(s) changed`,
    `  auditLog  : ${res.auditLogPath}`,
  ];
  return lines.join("\n");
}

export function formatUploadText(res: UploadWorkflowResult): string {
  return [
    `Attachment Upload Succeeded for stepId=${res.stepId} field=${res.fieldName}`,
    `  fileName : ${res.file.name} (${res.file.size} bytes, ${res.file.mime})`,
    `  uri      : ${res.file.uri}`,
    `  auditLog : ${res.auditLogPath}`,
  ].join("\n");
}

export function formatViewText(res: ViewWorkflowResult): string {
  const lines: string[] = [
    `Form Viewer Generated for stepId=${res.stepId} (${res.instanceName ?? "-"})`,
    `  sourceMode   : ${res.sourceMode}`,
    `  htmlPath     : ${res.htmlPath}`,
    `  snapshotJson : ${res.snapshotJsonPath}`,
    `  diffs        : ${res.diffsCount} field(s) changed`,
    `  preflight    : readyToSave=${res.preflight.readyToSave}, readyToSubmit=${res.preflight.readyToSubmit}`,
  ];
  if (res.archivedHtmlPath && res.archivedHtmlPath !== res.htmlPath) {
    lines.push(`  archivedHtml : ${res.archivedHtmlPath}`);
  }
  if (res.warnings.length > 0) {
    lines.push("Warnings:");
    for (const w of res.warnings) lines.push(`  ! ${w}`);
  }
  return lines.join("\n");
}

export function formatFieldsText(res: QueryFieldsResult): string {
  const lines: string[] = [
    `Fields for stepId=${res.stepId} (shown=${res.shownCount}/${res.totalMatched}, rendered=${res.stats.renderedFields}, dict=${res.stats.totalDictionaryFields})`,
  ];
  for (const f of res.fields) {
    const flags = [
      f.editable ? "EDIT" : "READ",
      f.effectiveRequired ? "REQ" : null,
      f.isEmpty ? "EMPTY" : null,
      f.suggestRequired ? "SUGGEST_EMPTY" : null,
    ]
      .filter(Boolean)
      .join(",");
    lines.push(
      `  - ${f.name} [${flags}] (${f.valueKind}/${f.renderTypes.join("|") || f.rawType}) :: ${f.label ?? "-"} = ${f.formattedValue ?? "<empty>"}`,
    );
  }
  if (res.warnings.length > 0) {
    lines.push("Warnings:");
    for (const w of res.warnings) lines.push(`  ! ${w}`);
  }
  return lines.join("\n");
}
