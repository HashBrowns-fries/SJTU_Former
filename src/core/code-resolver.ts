import type { InfoPlusClient } from "../client/infoplus.js";
import { ValidationError } from "../domain/errors.js";
import type { StepId } from "../domain/ids.js";
import type {
  CodeItem,
  CodeTable,
  CompiledField,
  FormQueryContext,
  RenderEntity,
} from "../domain/types.js";

export interface ResolvedCodeValue {
  readonly codeId: string;
  readonly codeName: string;
  readonly source: "direct-codeId" | "embedded-codes" | "suggest";
}

function getEmbeddedCodeItems(entity: RenderEntity, codeType: string): readonly CodeItem[] {
  const codes = entity.codes;
  if (!codes) return [];
  if (Array.isArray(codes)) {
    const found = codes.find((c) => c?.codeType === codeType);
    return found?.items ?? [];
  }
  const record = codes as Readonly<Record<string, CodeTable | readonly CodeItem[]>>;
  const entry = record[codeType];
  if (!entry) return [];
  if (Array.isArray(entry)) return entry;
  return (entry as { items?: readonly CodeItem[] }).items ?? [];
}

/**
 * Resolves a user-provided value (either exact `codeId` or human `codeName` / search term)
 * for a Code/Suggester field using embedded `render.codes` first and falling back to
 * `InfoPlusClient.suggest()` when needed.
 */
export async function resolveCodeValue(opts: {
  readonly infoplus: InfoPlusClient;
  readonly stepId: StepId;
  readonly queryContext: FormQueryContext;
  readonly entity: RenderEntity;
  readonly field: CompiledField;
  readonly input: string;
}): Promise<ResolvedCodeValue> {
  const term = opts.input.trim();
  if (!term) {
    return { codeId: "", codeName: "", source: "direct-codeId" };
  }

  // 1. Check inline dataSource options (e.g. BoundCheckList)
  if (opts.field.inlineOptions.length > 0) {
    const exactInline = opts.field.inlineOptions.find((o) => o === term);
    if (exactInline) {
      return { codeId: exactInline, codeName: exactInline, source: "embedded-codes" };
    }
  }

  // 2. Check embedded render.codes
  if (opts.field.codeType) {
    const embedded = getEmbeddedCodeItems(opts.entity, opts.field.codeType);
    const byId = embedded.find((item) => item.codeId === term);
    if (byId) {
      return { codeId: byId.codeId, codeName: byId.codeName, source: "embedded-codes" };
    }
    const byName = embedded.find((item) => item.codeName.trim() === term);
    if (byName) {
      return { codeId: byName.codeId, codeName: byName.codeName, source: "embedded-codes" };
    }
  }

  // 3. Fallback to live InfoPlus suggest endpoint when codeType exists
  if (opts.field.codeType) {
    const suggestRes = await opts.infoplus.suggest({
      stepId: opts.stepId,
      queryContext: opts.queryContext,
      code: opts.field.codeType,
      fieldId: opts.field.fieldId ?? "",
      prefix: term,
      pageSize: 25,
    });

    const exactName = suggestRes.items.find((item) => item.codeName.trim() === term);
    if (exactName) {
      return { codeId: exactName.codeId, codeName: exactName.codeName, source: "suggest" };
    }
    const exactId = suggestRes.items.find((item) => item.codeId === term);
    if (exactId) {
      return { codeId: exactId.codeId, codeName: exactId.codeName, source: "suggest" };
    }
    if (suggestRes.items.length === 1) {
      const only = suggestRes.items[0]!;
      return { codeId: only.codeId, codeName: only.codeName, source: "suggest" };
    }
    if (suggestRes.items.length > 1) {
      const preview = suggestRes.items
        .slice(0, 5)
        .map((i) => `${i.codeId}:${i.codeName}`)
        .join(", ");
      throw new ValidationError(
        `Ambiguous code value "${term}" for field "${opts.field.name}" (${opts.field.codeType}). Candidates: ${preview}`,
        `Pass the exact codeId using "sjtu-form suggest ${opts.stepId} --field ${opts.field.name} --prefix ${term}".`,
      );
    }
  }

  // 4. If user passed a numeric/code-like identifier with no suggest hit, reject ambiguous Chinese text unless embedded
  if (/^[A-Za-z0-9_-]+$/.test(term)) {
    return { codeId: term, codeName: term, source: "direct-codeId" };
  }

  throw new ValidationError(
    `Could not resolve code "${term}" for field "${opts.field.name}" (codeType=${opts.field.codeType ?? "none"}).`,
  );
}
