import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { InfoPlusClient } from "../client/infoplus.js";
import { resolveCodeValue } from "../core/code-resolver.js";
import { buildOutboundFormPayload, RenderSession, synthesizeFormText } from "../core/render-session.js";
import { compileRenderEntity } from "../core/schema-compiler.js";
import {
  applyEncodedPatchValue,
  diffFormData,
  parsePatchTarget,
} from "../core/value-codec.js";
import { ValidationError } from "../domain/errors.js";
import { parseStepId, type EntryId, type InstanceId, type StepId } from "../domain/ids.js";
import type {
  CompiledAction,
  CompiledForm,
  FieldDiff,
  FormQueryContext,
  RenderEntity,
  RenderPermission,
  ValidationIssue,
} from "../domain/types.js";

export interface FillPatchItem {
  readonly target: string;
  readonly value: unknown;
}

export interface FillDryRunOptions {
  readonly patches: readonly FillPatchItem[];
  readonly linkage?: boolean;
  readonly forceLinkage?: boolean;
  readonly allowReadonly?: boolean;
}

export interface ResolvedPatchSummary {
  readonly target: string;
  readonly fieldName: string;
  readonly label: string | null;
  readonly rawType: string;
  readonly encodedValue: unknown;
  readonly resolvedDisplayName?: string;
  readonly codeResolutionSource?: string;
  readonly linkageTriggered: boolean;
}

export interface FillPlanResult {
  readonly dryRun: true;
  readonly stepId: StepId;
  readonly entryId: EntryId | null;
  readonly instanceId: InstanceId | null;
  readonly instanceName: string | null;
  readonly timestamp: number | null;
  readonly permission: RenderPermission;
  readonly actions: readonly CompiledAction[];
  readonly appliedPatches: readonly ResolvedPatchSummary[];
  readonly diffs: readonly FieldDiff[];
  readonly beforeStats: CompiledForm["stats"];
  readonly afterStats: CompiledForm["stats"];
  readonly remainingIssues: readonly ValidationIssue[];
  readonly preflight: {
    readonly readyToSave: boolean;
    readonly readyToSubmit: boolean;
    readonly blockedReasons: readonly string[];
  };
  readonly savePreview: {
    readonly queryContext: FormQueryContext;
    readonly boundFieldsCount: number;
  };
  readonly warnings: readonly string[];
}

export function parseSetArguments(setArgs: readonly string[]): FillPatchItem[] {
  const items: FillPatchItem[] = [];
  for (const raw of setArgs) {
    const eqIdx = raw.indexOf("=");
    if (eqIdx <= 0) {
      throw new ValidationError(
        `Invalid --set "${raw}": expected format "fieldName=value" or "fieldName[0]=value".`,
      );
    }
    const target = raw.slice(0, eqIdx).trim();
    const rawVal = raw.slice(eqIdx + 1);
    let parsedVal: unknown = rawVal;
    const trimmed = rawVal.trim();
    if (
      (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      trimmed === "true" ||
      trimmed === "false" ||
      trimmed === "null"
    ) {
      try {
        parsedVal = JSON.parse(trimmed);
      } catch {
        parsedVal = rawVal;
      }
    }
    items.push({ target, value: parsedVal });
  }
  return items;
}

export function loadPatchFile(filePath: string, cwd = process.cwd()): FillPatchItem[] {
  const resolved = resolve(cwd, filePath);
  const rawText = readFileSync(resolved, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new ValidationError(
      `Invalid patch JSON file (${resolved}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (Array.isArray(parsed)) {
    return parsed.map((entry, idx) => {
      if (!entry || typeof entry !== "object" || !("target" in entry) || !("value" in entry)) {
        throw new ValidationError(`Patch array item #${idx} must be { "target": "...", "value": ... }.`);
      }
      const obj = entry as { target: unknown; value: unknown };
      if (typeof obj.target !== "string" || !obj.target.trim()) {
        throw new ValidationError(`Patch array item #${idx} has invalid "target".`);
      }
      return { target: obj.target, value: obj.value };
    });
  }

  if (parsed && typeof parsed === "object") {
    return Object.entries(parsed as Record<string, unknown>).map(([target, value]) => ({
      target,
      value,
    }));
  }

  throw new ValidationError(`Patch JSON file (${resolved}) must be an object map or array of {target, value}.`);
}

function buildFieldPath(fieldName: string, indices: readonly number[]): string {
  if (indices.length === 0) return fieldName;
  return `${fieldName}${indices.map((i) => `[${i}]`).join("")}`;
}

export interface PreparedWriteContext {
  readonly session: RenderSession;
  readonly entity: RenderEntity;
  readonly beforeCompiled: CompiledForm;
  readonly afterCompiled: CompiledForm;
  readonly workingData: Record<string, unknown>;
  readonly outboundFormData: Record<string, unknown>;
  readonly outboundBoundFields: readonly string[];
  readonly formText: string;
  readonly appliedPatches: readonly ResolvedPatchSummary[];
  readonly diffs: readonly FieldDiff[];
  readonly warnings: string[];
}

export async function applyPatchesToEntity(opts: {
  readonly infoplus?: InfoPlusClient;
  readonly stepId: StepId;
  readonly entity: RenderEntity;
  readonly csrfToken: string | null;
  readonly patches: readonly FillPatchItem[];
  readonly linkage?: boolean;
  readonly forceLinkage?: boolean;
  readonly allowReadonly?: boolean;
  readonly initialWarnings?: readonly string[];
}): Promise<PreparedWriteContext> {
  const { stepId, entity, csrfToken } = opts;
  const session = new RenderSession({ stepId, entity, csrfToken });
  const warnings = [...(opts.initialWarnings ?? [])];
  const beforeCompiled = session.compiled;
  const fieldByName = new Map(beforeCompiled.fields.map((f) => [f.name, f]));

  let workingData = structuredClone(entity.data ?? {}) as Record<string, unknown>;
  const appliedPatches: ResolvedPatchSummary[] = [];

  for (const patch of opts.patches) {
    const parsedTarget = parsePatchTarget(patch.target);
    const field = fieldByName.get(parsedTarget.fieldName);
    if (!field) {
      throw new ValidationError(`Unknown field "${parsedTarget.fieldName}" in stepId ${stepId}.`);
    }
    if (!field.editable && !opts.allowReadonly) {
      throw new ValidationError(
        `Field "${field.name}" (${field.label ?? "no label"}) is not editable in this step (role=${field.controlRole}, visible=${field.visible}).`,
        "Pass --allow-readonly only if you intentionally want to override schema protection.",
      );
    }

    let valueToApply = patch.value;
    let resolvedDisplayName: string | undefined;
    let codeResolutionSource: string | undefined;

    const isCodeLike =
      field.rawType.toLowerCase() === "code" ||
      field.renderTypes.some((rt) => /suggester|select|radio/i.test(rt));

    if (isCodeLike && typeof patch.value === "string" && opts.infoplus) {
      const resolved = await resolveCodeValue({
        infoplus: opts.infoplus,
        stepId,
        queryContext: beforeCompiled.queryContext,
        entity,
        field,
        input: patch.value,
      });
      valueToApply = resolved.codeId;
      resolvedDisplayName = resolved.codeName;
      codeResolutionSource = resolved.source;
    }

    applyEncodedPatchValue(
      workingData,
      field,
      parsedTarget.indices,
      valueToApply,
      resolvedDisplayName,
    );

    let linkageTriggered = false;
    if (opts.linkage && opts.infoplus && (field.fieldChanging || opts.forceLinkage)) {
      const path = buildFieldPath(field.name, parsedTarget.indices);
      const { outboundFormData: fcData, outboundBoundFields: fcBound } = buildOutboundFormPayload(
        entity,
        beforeCompiled,
        workingData,
      );
      const fc = await opts.infoplus.fieldChanging({
        stepId,
        queryContext: beforeCompiled.queryContext,
        formData: fcData,
        fieldName: field.name,
        fieldValue: valueToApply,
        path,
        boundFields: fcBound,
      });
      warnings.push(...fc.warnings);
      linkageTriggered = true;

      if (fc.mode === "snapshot" && fc.updatedFormData) {
        for (const [k, v] of Object.entries(fc.updatedFormData)) {
          if (k in workingData) {
            workingData[k] = v;
            continue;
          }
          const fieldCandidate = `field${k.charAt(0).toUpperCase()}${k.slice(1)}`;
          if (fieldCandidate in entity.fields) {
            if (v && typeof v === "object" && !Array.isArray(v) && "codeId" in v) {
              const codeObj = v as { codeId?: unknown; codeName?: unknown };
              workingData[fieldCandidate] = codeObj.codeId ?? "";
              if (codeObj.codeName !== undefined && codeObj.codeName !== null) {
                workingData[`${fieldCandidate}_Name`] = codeObj.codeName;
              }
            } else {
              workingData[fieldCandidate] = v;
            }
          }
        }
      } else if (fc.deltas.length > 0) {
        for (const delta of fc.deltas) {
          workingData[delta.fieldName] = delta.fieldValue;
          if (delta.fieldDisplayValue !== undefined) {
            workingData[`${delta.fieldName}_Name`] = delta.fieldDisplayValue;
          }
        }
      }
    }

    appliedPatches.push({
      target: patch.target,
      fieldName: field.name,
      label: field.label,
      rawType: field.rawType,
      encodedValue: workingData[field.name],
      ...(resolvedDisplayName !== undefined ? { resolvedDisplayName } : {}),
      ...(codeResolutionSource !== undefined ? { codeResolutionSource } : {}),
      linkageTriggered,
    });
  }

  const afterCompiled = compileRenderEntity(stepId, entity, workingData);
  const { outboundFormData, outboundBoundFields } = buildOutboundFormPayload(
    entity,
    afterCompiled,
    workingData,
  );
  const diffs = diffFormData(entity.data ?? {}, workingData, entity.fields);
  const formText = synthesizeFormText(afterCompiled, workingData);

  return {
    session,
    entity,
    beforeCompiled,
    afterCompiled,
    workingData,
    outboundFormData,
    outboundBoundFields,
    formText,
    appliedPatches,
    diffs,
    warnings,
  };
}

export async function prepareFormPatch(
  infoplus: InfoPlusClient,
  rawStepInput: string,
  opts: FillDryRunOptions,
): Promise<PreparedWriteContext> {
  const stepId = parseStepId(rawStepInput);
  const rendered = await infoplus.render(stepId);
  return applyPatchesToEntity({
    infoplus,
    stepId,
    entity: rendered.entity,
    csrfToken: rendered.csrfToken,
    patches: opts.patches,
    ...(opts.linkage !== undefined ? { linkage: opts.linkage } : {}),
    ...(opts.forceLinkage !== undefined ? { forceLinkage: opts.forceLinkage } : {}),
    ...(opts.allowReadonly !== undefined ? { allowReadonly: opts.allowReadonly } : {}),
    initialWarnings: rendered.warnings,
  });
}

/**
 * Pure + read-only dry-run planner for InfoPlus forms:
 * renders fresh schema, resolves Code labels via embedded codes / `suggest`,
 * encodes values into InfoPlus wire format, optionally executes `fieldChanging`
 * linkage, re-evaluates dynamic view rules, and returns deterministic diffs & preflight checks.
 */
export async function runFillDryRun(
  infoplus: InfoPlusClient,
  rawStepInput: string,
  opts: FillDryRunOptions,
): Promise<FillPlanResult> {
  if (opts.patches.length === 0) {
    throw new ValidationError("No patches provided. Pass --patch <file.json> and/or --set field=value.");
  }

  const ctx = await prepareFormPatch(infoplus, rawStepInput, opts);
  const { beforeCompiled, afterCompiled, appliedPatches, diffs, warnings } = ctx;

  const blockedReasons: string[] = [];
  if (afterCompiled.permission.executable === false) {
    blockedReasons.push("permission.executable is false");
  }
  if (!afterCompiled.actions.some((a) => a.visible)) {
    blockedReasons.push("no visible workflow action available");
  }
  for (const issue of afterCompiled.missingRequired) {
    blockedReasons.push(issue.message);
  }

  return {
    dryRun: true,
    stepId: afterCompiled.stepId,
    entryId: afterCompiled.entryId,
    instanceId: afterCompiled.instanceId,
    instanceName: afterCompiled.instanceName,
    timestamp: afterCompiled.timestamp,
    permission: afterCompiled.permission,
    actions: afterCompiled.actions,
    appliedPatches,
    diffs,
    beforeStats: beforeCompiled.stats,
    afterStats: afterCompiled.stats,
    remainingIssues: afterCompiled.missingRequired,
    preflight: {
      readyToSave: diffs.length > 0,
      readyToSubmit: blockedReasons.length === 0,
      blockedReasons,
    },
    savePreview: {
      queryContext: afterCompiled.queryContext,
      boundFieldsCount: afterCompiled.boundFields.length,
    },
    warnings,
  };
}
