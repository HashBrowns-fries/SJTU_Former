/**
 * Branded identifier types to prevent mixing Portal UUIDs (`instanceId`),
 * InfoPlus numeric process IDs (`entryId`), and step IDs (`stepId`).
 */

declare const brandSymbol: unique symbol;

export type Brand<T, B extends string> = T & { readonly [brandSymbol]: B };

export type StepId = Brand<string, "StepId">;
export type EntryId = Brand<string, "EntryId">;
export type InstanceId = Brand<string, "InstanceId">;
export type FlowStepId = Brand<string, "FlowStepId">;
export type ActionId = Brand<number, "ActionId">;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGITS_RE = /^\d+$/;
const FORM_URI_STEP_RE = /\/infoplus\/form\/(\d+)(?:\/render)?(?:[?#]|$)/i;

export class InvalidIdError extends Error {
  readonly code = "INVALID_ID";
  constructor(message: string) {
    super(message);
    this.name = "InvalidIdError";
  }
}

export function isUuid(value: string): boolean {
  return UUID_RE.test(value.trim());
}

/**
 * Parses a numeric `StepId` from either a bare numeric string (e.g. "41090368")
 * or a form render URI (e.g. "https://form.sjtu.edu.cn/infoplus/form/41090368/render").
 */
export function parseStepId(input: string): StepId {
  const trimmed = input.trim();
  if (DIGITS_RE.test(trimmed)) {
    return trimmed as StepId;
  }
  const match = FORM_URI_STEP_RE.exec(trimmed);
  if (match?.[1]) {
    return match[1] as StepId;
  }
  if (isUuid(trimmed)) {
    throw new InvalidIdError(
      `Expected numeric stepId (from task.uri), got UUID "${trimmed}". ` +
        `Portal process.id / task.id is an instanceId, not an InfoPlus stepId.`,
    );
  }
  throw new InvalidIdError(`Invalid stepId "${trimmed}": expected digits or /infoplus/form/<stepId>/render URI.`);
}

/**
 * Validates and brands a numeric `EntryId` (e.g. 21847712).
 * Rejects UUIDs explicitly because InfoPlus `/instance/{entryId}/progress`
 * fails with a misleading 10005 ACCESS_DENIED if given an `instanceId` UUID.
 */
export function asEntryId(input: string | number): EntryId {
  const str = String(input).trim();
  if (isUuid(str)) {
    throw new InvalidIdError(
      `Expected numeric entryId, got UUID "${str}". ` +
        `Passing instanceId to InfoPlus progress triggers 10005 ACCESS_DENIED.`,
    );
  }
  if (!DIGITS_RE.test(str)) {
    throw new InvalidIdError(`Invalid entryId "${str}": expected positive integer digits.`);
  }
  return str as EntryId;
}

export function asInstanceId(input: string): InstanceId {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new InvalidIdError("instanceId cannot be empty.");
  }
  return trimmed as InstanceId;
}

export function asFlowStepId(input: string | number): FlowStepId {
  const str = String(input).trim();
  if (!str) {
    throw new InvalidIdError("flowStepId cannot be empty.");
  }
  return str as FlowStepId;
}

export function asActionId(input: number | string): ActionId {
  const num = typeof input === "number" ? input : Number(input.trim());
  if (!Number.isInteger(num) || num <= 0) {
    throw new InvalidIdError(`Invalid actionId "${String(input)}": expected positive integer.`);
  }
  return num as ActionId;
}
