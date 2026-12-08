import type { CompiledForm, RenderEntity } from "../domain/types.js";
import type { StepId } from "../domain/ids.js";
import { ValidationError } from "../domain/errors.js";
import { compileRenderEntity } from "./schema-compiler.js";
import { formatFieldDisplayValue } from "./value-codec.js";

export const DEFAULT_RENDER_SESSION_MAX_AGE_MS = 5 * 60 * 1000;

/**
 * Short-lived render session holding the exact `timestamp`, `csrfToken`, and `entity`
 * from a single `POST /infoplus/interface/render` call. Never persisted across runs.
 */
export class RenderSession {
  readonly stepId: StepId;
  readonly entity: RenderEntity;
  readonly compiled: CompiledForm;
  readonly csrfToken: string | null;
  readonly fetchedAtMs: number;

  constructor(opts: {
    readonly stepId: StepId;
    readonly entity: RenderEntity;
    readonly csrfToken: string | null;
    readonly fetchedAtMs?: number;
  }) {
    this.stepId = opts.stepId;
    this.entity = opts.entity;
    this.compiled = compileRenderEntity(opts.stepId, opts.entity);
    this.csrfToken = opts.csrfToken;
    this.fetchedAtMs = opts.fetchedAtMs ?? Date.now();
  }

  get timestamp(): number {
    if (this.compiled.timestamp === null) {
      throw new ValidationError(
        `Render payload for stepId ${this.stepId} did not include a numeric step.timestamp.`,
      );
    }
    return this.compiled.timestamp;
  }

  assertFresh(maxAgeMs = DEFAULT_RENDER_SESSION_MAX_AGE_MS, nowMs = Date.now()): void {
    const age = nowMs - this.fetchedAtMs;
    if (age > maxAgeMs) {
      throw new ValidationError(
        `RenderSession for stepId ${this.stepId} is stale (${Math.round(age / 1000)}s old > ${Math.round(maxAgeMs / 1000)}s). Re-render before writing.`,
      );
    }
  }
}

/**
 * Synthesizes InfoPlus full-text search string (`formText`, equivalent to `$IU.getFormContent()`)
 * from visible rendered labels and display values.
 */
export function synthesizeFormText(
  compiled: CompiledForm,
  workingData: Readonly<Record<string, unknown>>,
): string {
  const parts: string[] = [];
  for (const f of compiled.fields) {
    if (!f.renderedInView || !f.visible) continue;
    const rawVal = f.name in workingData ? workingData[f.name] : null;
    const nameKey = `${f.name}_Name`;
    const dispVal = nameKey in workingData ? workingData[nameKey] : null;
    const textVal = formatFieldDisplayValue(f.valueKind, rawVal, dispVal);
    if (f.label) parts.push(f.label);
    if (textVal) parts.push(textVal);
  }
  return parts.join("\t");
}

function buildGroupKeyIndices(sampleVal: unknown, depth: number): unknown {
  if (depth <= 0 || !Array.isArray(sampleVal)) {
    return [];
  }
  if (depth === 1) {
    return sampleVal.map((_, idx) => idx);
  }
  return sampleVal.map((sub) => buildGroupKeyIndices(sub, depth - 1));
}

/**
 * Builds the exact authorized `formData` and `boundFields` payload expected by
 * InfoPlus `fieldChanging`, `save`, and `doAction`:
 * 1) Includes ONLY editable fields in the current step (never `'r'`/`'rt'` read-only fields
 *    that trigger `14052 FORM_DATA_UNAUTHORIZED`).
 * 2) Injects `keyIndex` arrays for writable repeat groups (matching `FormRender.save`).
 */
export function buildOutboundFormPayload(
  entity: RenderEntity,
  compiled: CompiledForm,
  workingData: Readonly<Record<string, unknown>>,
): {
  readonly outboundFormData: Record<string, unknown>;
  readonly outboundBoundFields: readonly string[];
} {
  const outboundFormData: Record<string, unknown> = {};
  const outboundBoundFields: string[] = [];

  for (const f of compiled.fields) {
    if (!f.editable) continue;
    outboundBoundFields.push(f.name);
    if (f.name in workingData) {
      outboundFormData[f.name] = workingData[f.name];
      const nameKey = `${f.name}_Name`;
      if (nameKey in workingData) {
        outboundFormData[nameKey] = workingData[nameKey];
      }
      const attrKey = `${f.name}_Attr`;
      if (attrKey in workingData) {
        outboundFormData[attrKey] = workingData[attrKey];
      }
    }
  }

  // Inject group keyIndex arrays (`groupMembers: [0]`, `groupYQDWList: [[0]]`, etc.)
  const groupsObj = entity.groups as
    | Readonly<Record<string, { name?: string; groupName?: string; permission?: string }>>
    | undefined;
  if (groupsObj && typeof groupsObj === "object") {
    for (const [groupKey, groupMeta] of Object.entries(groupsObj)) {
      const perm = String(groupMeta?.permission ?? "").toLowerCase();
      if (!perm.includes("w")) continue;
      const fullGroupName = groupMeta?.groupName ?? groupKey;
      const memberField = compiled.fields.find(
        (f) => f.editable && f.repeatDepth > 0 && f.groupName === fullGroupName,
      );
      if (!memberField) continue;
      const shortName = groupMeta?.name ?? groupKey;
      outboundFormData[shortName] = buildGroupKeyIndices(
        workingData[memberField.name],
        memberField.repeatDepth,
      );
    }
  }

  return { outboundFormData, outboundBoundFields };
}
