import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { AttachmentClient, type UploadedAttachmentInfo } from "../client/attachment.js";
import { InfoPlusClient } from "../client/infoplus.js";
import { mergeHistory } from "../core/history-merger.js";
import { RenderSession } from "../core/render-session.js";
import { PermissionDeniedError, ValidationError } from "../domain/errors.js";
import { parseStepId, type EntryId, type InstanceId, type StepId } from "../domain/ids.js";
import type { CompiledAction, FieldDiff } from "../domain/types.js";
import { prepareFormPatch, type FillPatchItem } from "./plan.js";

export interface AuditLogEntry {
  readonly timestamp: string;
  readonly operation: "save" | "doAction" | "upload";
  readonly stepId: StepId;
  readonly entryId: EntryId | null;
  readonly instanceId: InstanceId | null;
  readonly actionId?: number;
  readonly actionCode?: string;
  readonly actionName?: string;
  readonly diffsCount: number;
  readonly diffs: readonly FieldDiff[];
  readonly remark?: string;
  readonly outcome: "success" | "blocked";
}

export function getDefaultAuditLogPath(): string {
  const home = homedir() || process.cwd();
  return resolve(home, ".config", "sjtu-form", "audit.jsonl");
}

/**
 * Appends a desensitized audit entry (never writes cookies, csrfTokens, or full raw formData).
 */
export function writeAuditEntry(entry: AuditLogEntry, explicitPath?: string): string {
  const target = resolve(process.cwd(), explicitPath?.trim() || getDefaultAuditLogPath());
  mkdirSync(dirname(target), { recursive: true });
  appendFileSync(target, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
  return target;
}

function selectAction(actions: readonly CompiledAction[], selector?: string): CompiledAction {
  const visible = actions.filter((a) => a.visible);
  if (visible.length === 0) {
    throw new PermissionDeniedError("No visible workflow actions available for this step.");
  }

  if (!selector?.trim()) {
    if (visible.length === 1) return visible[0]!;
    const list = visible.map((a) => `${a.id}:${a.code}(${a.name})`).join(", ");
    throw new ValidationError(
      `Multiple actions available (${list}); specify --action <id|code>.`,
    );
  }

  const sel = selector.trim();
  const byId = visible.find((a) => String(a.id) === sel);
  if (byId) return byId;
  const byCode = visible.find((a) => a.code.toLowerCase() === sel.toLowerCase());
  if (byCode) return byCode;
  const byName = visible.find((a) => a.name === sel);
  if (byName) return byName;

  const available = visible.map((a) => `${a.id}:${a.code}(${a.name})`).join(", ");
  throw new ValidationError(`Action "${sel}" not found among visible actions: ${available}`);
}

async function verifyProgressAlignment(
  infoplus: InfoPlusClient,
  stepId: StepId,
  entryId: EntryId | null,
): Promise<string[]> {
  if (!entryId) return [];
  const prog = await infoplus.progress(entryId, stepId);
  const merged = mergeHistory(entryId, prog.entries);
  const active = merged.progressEntries.filter((p) => p.status === 1);
  if (active.length > 0) {
    const matchesStep = active.some((p) => String(p.formStepId ?? "") === stepId);
    if (!matchesStep) {
      const activeSteps = active.map((p) => `${p.formStepId}:${p.stepName}`).join(", ");
      throw new PermissionDeniedError(
        `StepId ${stepId} is no longer the active pending step in InfoPlus progress (active: ${activeSteps}).`,
        "Re-run 'sjtu-form todo' to get the current stepId.",
      );
    }
  }
  return [...prog.warnings];
}

export interface SaveWorkflowOptions {
  readonly patches: readonly FillPatchItem[];
  readonly linkage?: boolean;
  readonly forceLinkage?: boolean;
  readonly allowReadonly?: boolean;
  readonly allowEmptyDiff?: boolean;
  readonly remark?: string;
  readonly skipProgressCheck?: boolean;
  readonly yes?: boolean;
  readonly auditLogPath?: string;
}

export interface SaveWorkflowResult {
  readonly executed: boolean;
  readonly stepId: StepId;
  readonly entryId: EntryId | null;
  readonly instanceId: InstanceId | null;
  readonly timestamp: number;
  readonly diffs: readonly FieldDiff[];
  readonly auditLogPath: string | null;
  readonly warnings: readonly string[];
}

export async function runSaveWorkflow(
  infoplus: InfoPlusClient,
  rawStepInput: string,
  opts: SaveWorkflowOptions,
): Promise<SaveWorkflowResult> {
  const ctx = await prepareFormPatch(infoplus, rawStepInput, {
    patches: opts.patches,
    ...(opts.linkage !== undefined ? { linkage: opts.linkage } : {}),
    ...(opts.forceLinkage !== undefined ? { forceLinkage: opts.forceLinkage } : {}),
    ...(opts.allowReadonly !== undefined ? { allowReadonly: opts.allowReadonly } : {}),
  });

  ctx.session.assertFresh();
  const timestamp = ctx.session.timestamp;
  const { afterCompiled, outboundFormData, outboundBoundFields, formText, diffs, warnings } = ctx;

  if (diffs.length === 0 && !opts.allowEmptyDiff) {
    throw new ValidationError(
      "No field values changed after applying patches; aborting save.",
      "Pass --allow-empty-diff if you intentionally want to trigger a save without field changes.",
    );
  }

  if (afterCompiled.permission.executable === false && afterCompiled.permission.operatable === false) {
    throw new PermissionDeniedError(
      `Step ${afterCompiled.stepId} is neither executable nor operatable; save blocked by PreflightGate.`,
    );
  }

  if (!opts.skipProgressCheck) {
    warnings.push(...(await verifyProgressAlignment(infoplus, afterCompiled.stepId, afterCompiled.entryId)));
  }

  if (!opts.yes) {
    throw new PermissionDeniedError(
      `Refusing to execute InfoPlus save without explicit confirmation (--yes). ${diffs.length} field(s) would be saved.`,
      "Re-run with --yes after reviewing diffs via 'sjtu-form fill --dry-run'.",
    );
  }

  const saveRes = await infoplus.save({
    stepId: afterCompiled.stepId,
    queryContext: afterCompiled.queryContext,
    formData: outboundFormData,
    formText,
    boundFields: outboundBoundFields,
    timestamp,
    ...(opts.remark !== undefined ? { remark: opts.remark } : {}),
  });
  warnings.push(...saveRes.warnings);

  const auditLogPath = writeAuditEntry(
    {
      timestamp: new Date().toISOString(),
      operation: "save",
      stepId: afterCompiled.stepId,
      entryId: afterCompiled.entryId,
      instanceId: afterCompiled.instanceId,
      diffsCount: diffs.length,
      diffs,
      ...(opts.remark !== undefined ? { remark: opts.remark } : {}),
      outcome: "success",
    },
    opts.auditLogPath,
  );

  return {
    executed: true,
    stepId: afterCompiled.stepId,
    entryId: afterCompiled.entryId,
    instanceId: afterCompiled.instanceId,
    timestamp,
    diffs,
    auditLogPath,
    warnings,
  };
}

export interface SubmitWorkflowOptions {
  readonly patches?: readonly FillPatchItem[];
  readonly actionSelector?: string;
  readonly nextUsers?: Readonly<Record<string, readonly string[]>>;
  readonly remark?: string;
  readonly linkage?: boolean;
  readonly forceLinkage?: boolean;
  readonly allowReadonly?: boolean;
  readonly skipProgressCheck?: boolean;
  readonly yes?: boolean;
  readonly auditLogPath?: string;
}

export interface SubmitWorkflowResult {
  readonly executed: boolean;
  readonly stepId: StepId;
  readonly entryId: EntryId | null;
  readonly instanceId: InstanceId | null;
  readonly action: CompiledAction;
  readonly timestamp: number;
  readonly diffs: readonly FieldDiff[];
  readonly entities: readonly unknown[];
  readonly auditLogPath: string;
  readonly warnings: readonly string[];
}

export async function runSubmitWorkflow(
  infoplus: InfoPlusClient,
  rawStepInput: string,
  opts: SubmitWorkflowOptions,
): Promise<SubmitWorkflowResult> {
  const ctx = await prepareFormPatch(infoplus, rawStepInput, {
    patches: opts.patches ?? [],
    ...(opts.linkage !== undefined ? { linkage: opts.linkage } : {}),
    ...(opts.forceLinkage !== undefined ? { forceLinkage: opts.forceLinkage } : {}),
    ...(opts.allowReadonly !== undefined ? { allowReadonly: opts.allowReadonly } : {}),
  });

  ctx.session.assertFresh();
  const timestamp = ctx.session.timestamp;
  const { afterCompiled, outboundFormData, outboundBoundFields, formText, diffs, warnings } = ctx;

  if (afterCompiled.permission.executable !== true) {
    throw new PermissionDeniedError(
      `PreflightGate blocked submit: permission.executable=${String(afterCompiled.permission.executable ?? false)} for stepId ${afterCompiled.stepId}.`,
    );
  }

  const action = selectAction(afterCompiled.actions, opts.actionSelector);

  if (action.remarkRequired && !opts.remark?.trim()) {
    throw new ValidationError(`Action "${action.name}" (${action.code}) requires --remark.`);
  }

  if (!action.skipValidation && afterCompiled.missingRequired.length > 0) {
    const names = afterCompiled.missingRequired.map((m) => m.fieldName).join(", ");
    throw new ValidationError(
      `PreflightGate blocked submit: ${afterCompiled.missingRequired.length} required field(s) missing or invalid (${names}).`,
      "Run 'sjtu-form fill --dry-run' or 'sjtu-form fields --missing' to inspect issues.",
    );
  }

  if (!opts.skipProgressCheck) {
    warnings.push(...(await verifyProgressAlignment(infoplus, afterCompiled.stepId, afterCompiled.entryId)));
  }

  if (!opts.yes) {
    const withdrawNote =
      afterCompiled.permission.withdrawable === false
        ? "withdrawable=false (irreversible once submitted)"
        : `withdrawable=${String(afterCompiled.permission.withdrawable)}`;
    throw new PermissionDeniedError(
      `Refusing to execute doAction "${action.name}" (${action.id}:${action.code}) without explicit --yes confirmation [${withdrawNote}; diffs=${diffs.length}].`,
      "Inspect diffs with 'fill --dry-run' first, then re-run submit with --yes.",
    );
  }

  const actionRes = await infoplus.doAction({
    stepId: afterCompiled.stepId,
    flowStepId: String(afterCompiled.flowStepId ?? afterCompiled.stepId),
    queryContext: afterCompiled.queryContext,
    actionId: action.id,
    formData: outboundFormData,
    formText,
    boundFields: outboundBoundFields,
    timestamp,
    ...(opts.nextUsers !== undefined ? { nextUsers: opts.nextUsers } : {}),
    ...(opts.remark !== undefined ? { remark: opts.remark } : {}),
  });
  warnings.push(...actionRes.warnings);

  const auditLogPath = writeAuditEntry(
    {
      timestamp: new Date().toISOString(),
      operation: "doAction",
      stepId: afterCompiled.stepId,
      entryId: afterCompiled.entryId,
      instanceId: afterCompiled.instanceId,
      actionId: action.id,
      actionCode: action.code,
      actionName: action.name,
      diffsCount: diffs.length,
      diffs,
      ...(opts.remark !== undefined ? { remark: opts.remark } : {}),
      outcome: "success",
    },
    opts.auditLogPath,
  );

  return {
    executed: true,
    stepId: afterCompiled.stepId,
    entryId: afterCompiled.entryId,
    instanceId: afterCompiled.instanceId,
    action,
    timestamp,
    diffs,
    entities: actionRes.entities,
    auditLogPath,
    warnings,
  };
}

export interface UploadWorkflowResult {
  readonly executed: true;
  readonly stepId: StepId;
  readonly fieldName: string;
  readonly file: UploadedAttachmentInfo;
  readonly serializedValue: string;
  readonly auditLogPath: string;
  readonly warnings: readonly string[];
}

export async function runUploadWorkflow(
  infoplus: InfoPlusClient,
  attachmentClient: AttachmentClient,
  rawStepInput: string,
  opts: {
    readonly fieldName: string;
    readonly filePath: string;
    readonly mimeType?: string;
    readonly yes?: boolean;
    readonly auditLogPath?: string;
  },
): Promise<UploadWorkflowResult> {
  const stepId = parseStepId(rawStepInput);
  const resolvedFile = resolve(process.cwd(), opts.filePath);
  if (!existsSync(resolvedFile)) {
    throw new ValidationError(`Attachment file not found: ${resolvedFile}`);
  }

  const rendered = await infoplus.render(stepId);
  const session = new RenderSession({
    stepId,
    entity: rendered.entity,
    csrfToken: rendered.csrfToken,
  });
  session.assertFresh();

  const field = session.compiled.fields.find((f) => f.name === opts.fieldName);
  if (!field) {
    throw new ValidationError(`Field "${opts.fieldName}" not found in stepId ${stepId}.`);
  }
  if (!field.editable) {
    throw new PermissionDeniedError(`Field "${opts.fieldName}" is not editable in this step.`);
  }
  if (field.rawType.toLowerCase() !== "file" && field.valueKind !== "attachment") {
    throw new ValidationError(
      `Field "${opts.fieldName}" has type "${field.rawType}", expected an attachment/File field.`,
    );
  }

  if (!opts.yes) {
    throw new PermissionDeniedError(
      `Refusing to upload attachment "${resolvedFile}" to field "${opts.fieldName}" without --yes confirmation.`,
    );
  }

  const uploaded = await attachmentClient.uploadAttachment({
    queryContext: session.compiled.queryContext,
    fieldName: opts.fieldName,
    filePath: resolvedFile,
    ...(opts.mimeType !== undefined ? { mimeType: opts.mimeType } : {}),
    csrfToken: session.csrfToken,
  });

  const serializedValue = JSON.stringify(uploaded);
  const auditLogPath = writeAuditEntry(
    {
      timestamp: new Date().toISOString(),
      operation: "upload",
      stepId,
      entryId: session.compiled.entryId,
      instanceId: session.compiled.instanceId,
      diffsCount: 1,
      diffs: [{ fieldName: opts.fieldName, label: field.label, before: null, after: uploaded.uri }],
      outcome: "success",
    },
    opts.auditLogPath,
  );

  return {
    executed: true,
    stepId,
    fieldName: opts.fieldName,
    file: uploaded,
    serializedValue,
    auditLogPath,
    warnings: [...rendered.warnings],
  };
}
