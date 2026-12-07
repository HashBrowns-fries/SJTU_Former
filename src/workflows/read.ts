import { writeFileSync } from "node:fs";
import type { OriginHealthReport, RawCookieJar } from "../auth/cookie-jar.js";
import { InfoPlusClient } from "../client/infoplus.js";
import { PortalClient } from "../client/portal.js";
import { mergeHistory } from "../core/history-merger.js";
import { compileRenderEntity } from "../core/schema-compiler.js";
import { ValidationError } from "../domain/errors.js";
import { asEntryId, asInstanceId, parseStepId, type EntryId, type StepId } from "../domain/ids.js";
import {
  ORIGINS,
  type CompiledField,
  type CompiledForm,
  type MergedHistory,
  type NormalizedTask,
  type RenderEntity,
  type TaskBucket,
} from "../domain/types.js";

export interface AuthCheckResult {
  readonly sessions: readonly OriginHealthReport[];
  readonly onlineVerification?: {
    readonly portalOk: boolean;
    readonly portalError?: string;
    readonly formOk?: boolean;
    readonly formError?: string;
    readonly todoCount?: number;
  };
}

export async function runAuthCheck(
  jar: RawCookieJar,
  opts: {
    readonly verify?: boolean;
    readonly stepId?: StepId;
    readonly portal?: PortalClient;
    readonly infoplus?: InfoPlusClient;
  },
): Promise<{ readonly result: AuthCheckResult; readonly warnings: readonly string[] }> {
  const sessions = jar.inspect();
  const warnings: string[] = [];
  for (const s of sessions) {
    for (const w of s.warnings) {
      warnings.push(`[${s.origin}] ${w}`);
    }
  }

  if (!opts.verify) {
    return { result: { sessions }, warnings };
  }

  let portalOk = false;
  let portalError: string | undefined;
  let todoCount: number | undefined;
  let discoveredStepId: StepId | undefined = opts.stepId;

  if (opts.portal && jar.hasCookie(ORIGINS.portal)) {
    try {
      const list = await opts.portal.listProcesses("todo");
      portalOk = true;
      todoCount = list.total;
      warnings.push(...list.warnings);
      if (!discoveredStepId) {
        const firstWithStep = list.tasks.find((t) => t.stepId !== null);
        if (firstWithStep?.stepId) {
          discoveredStepId = firstWithStep.stepId;
        }
      }
    } catch (err) {
      portalError = jar.redactSecrets(err instanceof Error ? err.message : String(err));
    }
  } else {
    portalError = "Portal cookie not configured.";
  }

  let formOk: boolean | undefined;
  let formError: string | undefined;
  if (opts.infoplus && jar.hasCookie(ORIGINS.form)) {
    if (discoveredStepId) {
      try {
        await opts.infoplus.fetchCsrfToken(discoveredStepId);
        formOk = true;
      } catch (err) {
        formOk = false;
        formError = jar.redactSecrets(err instanceof Error ? err.message : String(err));
      }
    } else {
      formError = "No stepId available to probe form.sjtu.edu.cn (pass --step <stepId>).";
    }
  } else {
    formError = "Form cookie not configured.";
  }

  return {
    result: {
      sessions,
      onlineVerification: {
        portalOk,
        ...(portalError !== undefined ? { portalError } : {}),
        ...(todoCount !== undefined ? { todoCount } : {}),
        ...(formOk !== undefined ? { formOk } : {}),
        ...(formError !== undefined ? { formError } : {}),
      },
    },
    warnings,
  };
}

export async function runListTasks(
  portal: PortalClient,
  bucket: TaskBucket,
): Promise<{
  readonly bucket: TaskBucket;
  readonly total: number;
  readonly tasks: readonly NormalizedTask[];
  readonly warnings: readonly string[];
}> {
  return portal.listProcesses(bucket);
}

export async function runProcessDetail(portal: PortalClient, rawId: string) {
  let id: EntryId | ReturnType<typeof asInstanceId>;
  if (/^\d+$/.test(rawId.trim())) {
    id = asEntryId(rawId);
  } else {
    id = asInstanceId(rawId);
  }
  return portal.getProcessDetail(id);
}

export interface InspectFormResult {
  readonly form: CompiledForm;
  readonly history: MergedHistory | null;
  readonly warnings: readonly string[];
  readonly rawSavedTo?: string;
}

export async function runShowForm(
  infoplus: InfoPlusClient,
  rawStepInput: string,
  opts?: {
    readonly includeHistory?: boolean;
    readonly saveRawPath?: string;
  },
): Promise<InspectFormResult> {
  const stepId = parseStepId(rawStepInput);
  const rendered = await infoplus.render(stepId);
  const warnings = [...rendered.warnings];

  if (opts?.saveRawPath) {
    writeFileSync(opts.saveRawPath, JSON.stringify(rendered.entity, null, 2), "utf8");
  }

  const form = compileRenderEntity(stepId, rendered.entity);
  let history: MergedHistory | null = null;

  if (opts?.includeHistory !== false) {
    if (form.entryId) {
      try {
        const prog = await infoplus.progress(form.entryId, stepId);
        warnings.push(...prog.warnings);
        history = mergeHistory(form.entryId, prog.entries, form);
      } catch (err) {
        warnings.push(
          `Progress fetch failed for entryId ${form.entryId}: ${err instanceof Error ? err.message : String(err)}`,
        );
        history = mergeHistory(form.entryId, [], form);
      }
    } else {
      history = mergeHistory(null, [], form);
    }
  }

  return {
    form,
    history,
    warnings,
    ...(opts?.saveRawPath ? { rawSavedTo: opts.saveRawPath } : {}),
  };
}

export interface FieldsFilterOptions {
  readonly editableOnly?: boolean;
  readonly missingOnly?: boolean;
  readonly emptyOnly?: boolean;
  readonly includeUnrendered?: boolean;
  readonly groupQuery?: string;
  readonly searchQuery?: string;
  readonly exactField?: string;
  readonly limit?: number;
}

export interface QueryFieldsResult {
  readonly stepId: StepId;
  readonly entryId: EntryId | null;
  readonly instanceName: string | null;
  readonly stats: CompiledForm["stats"];
  readonly shownCount: number;
  readonly totalMatched: number;
  readonly fields: readonly CompiledField[];
  readonly missingRequired: CompiledForm["missingRequired"];
  readonly rawEntityMeta?: Pick<RenderEntity, "step" | "permission">;
  readonly warnings: readonly string[];
}

export function filterCompiledFields(
  form: CompiledForm,
  filter: FieldsFilterOptions,
): {
  readonly matched: readonly CompiledField[];
  readonly shown: readonly CompiledField[];
  readonly totalMatched: number;
} {
  const missingSet = new Set(form.missingRequired.map((m) => m.fieldName));
  const groupKw = filter.groupQuery?.trim().toLowerCase();
  const searchKw = filter.searchQuery?.trim().toLowerCase();

  const matched = form.fields.filter((f) => {
    if (filter.exactField) {
      return f.name === filter.exactField;
    }
    if (!filter.includeUnrendered && !filter.missingOnly && !f.renderedInView) {
      return false;
    }
    if (filter.editableOnly && !f.editable) return false;
    if (filter.missingOnly && !missingSet.has(f.name)) return false;
    if (filter.emptyOnly && !f.isEmpty) return false;
    if (groupKw && !(f.groupName ?? "").toLowerCase().includes(groupKw)) return false;
    if (searchKw) {
      const hay = [f.name, f.label ?? "", f.description ?? "", f.groupName ?? "", f.formattedValue ?? ""]
        .join("\n")
        .toLowerCase();
      if (!hay.includes(searchKw)) return false;
    }
    return true;
  });

  const shown =
    typeof filter.limit === "number" && filter.limit > 0 ? matched.slice(0, filter.limit) : matched;

  return {
    matched,
    shown,
    totalMatched: matched.length,
  };
}

export async function runQueryFields(
  infoplus: InfoPlusClient,
  rawStepInput: string,
  filter: FieldsFilterOptions,
): Promise<QueryFieldsResult> {
  const stepId = parseStepId(rawStepInput);
  const rendered = await infoplus.render(stepId);
  const form = compileRenderEntity(stepId, rendered.entity);
  const { shown, totalMatched } = filterCompiledFields(form, filter);

  return {
    stepId: form.stepId,
    entryId: form.entryId,
    instanceName: form.instanceName,
    stats: form.stats,
    shownCount: shown.length,
    totalMatched,
    fields: shown,
    missingRequired: form.missingRequired,
    warnings: rendered.warnings,
  };
}

export async function runHistory(
  infoplus: InfoPlusClient,
  rawStepInput: string,
  explicitEntryId?: string,
): Promise<{ readonly history: MergedHistory; readonly warnings: readonly string[] }> {
  const stepId = parseStepId(rawStepInput);
  const rendered = await infoplus.render(stepId);
  const form = compileRenderEntity(stepId, rendered.entity);
  const warnings = [...rendered.warnings];

  const targetEntryId = explicitEntryId ? asEntryId(explicitEntryId) : form.entryId;
  if (!targetEntryId) {
    return {
      history: mergeHistory(null, [], form),
      warnings: [...warnings, "No numeric entryId found in render.step; returning form-field remarks only."],
    };
  }

  const prog = await infoplus.progress(targetEntryId, stepId);
  warnings.push(...prog.warnings);
  return {
    history: mergeHistory(targetEntryId, prog.entries, form),
    warnings,
  };
}

export interface SuggestWorkflowOptions {
  readonly fieldName?: string;
  readonly codeType?: string;
  readonly prefix?: string;
  readonly parent?: string;
  readonly type?: "Code" | "User";
  readonly pageNo?: number;
  readonly pageSize?: number;
}

export interface SuggestWorkflowResult {
  readonly stepId: StepId;
  readonly fieldName: string | null;
  readonly fieldId: string;
  readonly code: string;
  readonly prefix: string;
  readonly total: number;
  readonly items: readonly {
    readonly codeId: string;
    readonly codeName: string;
    readonly parentId?: string | null;
    readonly description?: string;
    readonly enabled?: boolean;
    readonly attributes?: Readonly<Record<string, unknown>>;
  }[];
  readonly warnings: readonly string[];
}

export async function runSuggest(
  infoplus: InfoPlusClient,
  rawStepInput: string,
  opts: SuggestWorkflowOptions,
): Promise<SuggestWorkflowResult> {
  const stepId = parseStepId(rawStepInput);
  const rendered = await infoplus.render(stepId);
  const form = compileRenderEntity(stepId, rendered.entity);
  const warnings = [...rendered.warnings];

  let resolvedCode = opts.codeType?.trim() ?? "";
  let resolvedFieldId = "";
  let resolvedType: "Code" | "User" = opts.type ?? "Code";
  let resolvedFieldName: string | null = null;

  if (opts.fieldName?.trim()) {
    const targetName = opts.fieldName.trim();
    const field = form.fields.find((f) => f.name === targetName);
    if (!field) {
      throw new ValidationError(`Field "${targetName}" not found in stepId ${stepId}.`);
    }
    resolvedFieldName = field.name;
    resolvedFieldId = field.fieldId ?? "";
    if (!resolvedCode) {
      resolvedCode = field.codeType ?? "";
    }
    if (!opts.type && field.valueKind === "user") {
      resolvedType = "User";
    }
  }

  if (!resolvedCode && resolvedType === "Code") {
    throw new ValidationError(
      "Specify --code <codeType> or --field <fieldName> with a codeType.",
    );
  }

  const res = await infoplus.suggest({
    stepId,
    queryContext: form.queryContext,
    code: resolvedCode,
    fieldId: resolvedFieldId,
    type: resolvedType,
    ...(opts.prefix !== undefined ? { prefix: opts.prefix } : {}),
    ...(opts.parent !== undefined ? { parent: opts.parent } : {}),
    ...(opts.pageNo !== undefined ? { pageNo: opts.pageNo } : {}),
    ...(opts.pageSize !== undefined ? { pageSize: opts.pageSize } : {}),
  });

  warnings.push(...res.warnings);
  return {
    stepId,
    fieldName: resolvedFieldName,
    fieldId: resolvedFieldId,
    code: res.code,
    prefix: res.prefix,
    total: res.total,
    items: res.items,
    warnings,
  };
}
