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
