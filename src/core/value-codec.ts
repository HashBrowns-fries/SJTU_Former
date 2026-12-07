import { ValidationError } from "../domain/errors.js";
import type { CompiledField, FieldDiff, FieldValueKind, RawFieldDef } from "../domain/types.js";

const SHANGHAI_DATE_FMT = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const SHANGHAI_DATETIME_FMT = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

/**
 * Formats an InfoPlus Unix timestamp (seconds) in `Asia/Shanghai` (`YYYY-MM-DD`).
 */
export function formatUnixSecondsDate(seconds: number): string | null {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return null;
  return SHANGHAI_DATE_FMT.format(date);
}

export function formatUnixSecondsDateTime(seconds: number): string | null {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return null;
  return SHANGHAI_DATETIME_FMT.format(date);
}

/**
 * Checks whether an InfoPlus field value should be treated as empty.
 * Recursively inspects arrays/repeat-groups so `[""]` or `[[], []]` are empty.
 */
export function isFieldValueEmpty(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim().length === 0;
  if (typeof value === "number") return !Number.isFinite(value);
  if (typeof value === "boolean") return false;
  if (Array.isArray(value)) {
    if (value.length === 0) return true;
    return value.every((item) => isFieldValueEmpty(item));
  }
  if (typeof value === "object") {
    return Object.keys(value).length === 0;
  }
  return false;
}

export function classifyFieldValueKind(
  field: RawFieldDef,
  renderTypes: readonly string[],
  rawValue: unknown,
): FieldValueKind {
  if ((field.repeatDepth ?? 0) > 0) return "repeat";
  const t = (field.type ?? "").toLowerCase();
  const rt = renderTypes.join(",").toLowerCase();

  if (t === "code" || rt.includes("suggester") || rt.includes("select") || rt.includes("radio")) {
    return "code";
  }
  if (t === "date" || t === "datetime" || rt.includes("date")) {
    return "date";
  }
  if (t === "boolean" || t === "bool" || rt.includes("check")) {
    return "boolean";
  }
  if (t === "file" || t === "attachment" || rt.includes("upload") || rt.includes("attach")) {
    return "attachment";
  }
  if (t === "user" || t === "person" || rt.includes("user")) {
    return "user";
  }
  if (typeof rawValue === "string" && /^https:\/\/api\.sjtu\.edu\.cn\/v1\/file\//i.test(rawValue)) {
    return "attachment";
  }
  if (t === "string" || t === "text" || t === "number" || rt.includes("edit") || rt.includes("textarea")) {
    return "text";
  }
  return "unknown";
}

/**
 * Formats a field's raw + companion `_Name` value into a concise string for CLI / AI-Agent inspection.
 */
export function formatFieldDisplayValue(
  kind: FieldValueKind,
  rawValue: unknown,
  displayValue: unknown,
): string | null {
  if (isFieldValueEmpty(rawValue) && isFieldValueEmpty(displayValue)) {
    return null;
  }

  if (kind === "date" && typeof rawValue === "number") {
    return formatUnixSecondsDate(rawValue);
  }

  if (displayValue !== undefined && displayValue !== null && !isFieldValueEmpty(displayValue)) {
    if (Array.isArray(displayValue)) {
      const flat = displayValue.flat(3).filter((v) => !isFieldValueEmpty(v));
      if (flat.length > 0) {
        if (Array.isArray(rawValue)) {
          const rawFlat = rawValue.flat(3).filter((v) => !isFieldValueEmpty(v));
          if (rawFlat.length === flat.length) {
            return flat.map((label, i) => `${String(label)} [${String(rawFlat[i])}]`).join(", ");
          }
        }
        return flat.map(String).join(", ");
      }
    }
    return String(displayValue);
  }

  if (typeof rawValue === "string") return rawValue;
  if (typeof rawValue === "number" || typeof rawValue === "boolean") return String(rawValue);
  if (Array.isArray(rawValue)) {
    return JSON.stringify(rawValue);
  }
  return JSON.stringify(rawValue);
}

/**
 * Computes field-level diff between two `formData` snapshots, ignoring read-only companion keys (`*_Name`, `*_Attr`).
 */
export function diffFormData(
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>,
  fields: Readonly<Record<string, RawFieldDef>>,
): readonly FieldDiff[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const diffs: FieldDiff[] = [];

  for (const key of keys) {
    if (key.endsWith("_Name") || key.endsWith("_Attr")) continue;
    const prev = before[key];
    const next = after[key];
    if (JSON.stringify(prev) !== JSON.stringify(next)) {
      diffs.push({
        fieldName: key,
        label: fields[key]?.label ?? null,
        before: prev ?? null,
        after: next ?? null,
      });
    }
  }

  return diffs;
}

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2})(?::(\d{2}))?)?$/;

/**
 * Converts a `YYYY-MM-DD` (or `YYYY-MM-DD HH:mm[:ss]`) date string into
 * Asia/Shanghai (`UTC+8`) Unix seconds, matching InfoPlus's stored timestamp convention.
 */
export function parseShanghaiDateToUnixSeconds(input: string | number): number {
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input < 0) {
      throw new ValidationError(`Invalid Unix timestamp number: ${input}`);
    }
    return Math.trunc(input);
  }
  const trimmed = input.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed);
  }
  const m = ISO_DATE_RE.exec(trimmed);
  if (!m) {
    throw new ValidationError(`Invalid date "${input}": expected YYYY-MM-DD or Unix seconds.`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4] ?? "0");
  const min = Number(m[5] ?? "0");
  const sec = Number(m[6] ?? "0");
  // Asia/Shanghai is permanently UTC+8 without DST
  const utcMs = Date.UTC(year, month - 1, day, hour - 8, min, sec);
  return Math.trunc(utcMs / 1000);
}

export interface ParsedPatchTarget {
  readonly fieldName: string;
  readonly indices: readonly number[];
}

/**
 * Parses `fieldName` or `fieldName[0]` or `fieldName[0][1]` into base name + repeat indices.
 */
export function parsePatchTarget(rawKey: string): ParsedPatchTarget {
  const trimmed = rawKey.trim();
  const bracketIdx = trimmed.indexOf("[");
  if (bracketIdx === -1) {
    if (!trimmed) throw new ValidationError("Patch field name cannot be empty.");
    return { fieldName: trimmed, indices: [] };
  }
  const fieldName = trimmed.slice(0, bracketIdx).trim();
  const suffix = trimmed.slice(bracketIdx);
  if (!fieldName || !/^(?:\[\d+\])+$/.test(suffix)) {
    throw new ValidationError(
      `Invalid patch target "${rawKey}": expected "fieldName" or "fieldName[i]" / "fieldName[i][j]".`,
    );
  }
  const indices = [...suffix.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]));
  return { fieldName, indices };
}

export function encodeScalarForField(field: CompiledField, value: unknown): unknown {
  if (value === null || value === undefined) return "";
  const rawType = field.rawType.toLowerCase();

  if (rawType === "date" || rawType === "datetime") {
    if (value === "") return "";
    if (typeof value === "string" || typeof value === "number") {
      return parseShanghaiDateToUnixSeconds(value);
    }
    throw new ValidationError(`Field "${field.name}" expects a date string (YYYY-MM-DD) or Unix seconds.`);
  }

  if (rawType === "boolean" || rawType === "bool") {
    if (typeof value === "boolean") return value;
    if (typeof value === "string") {
      const s = value.trim().toLowerCase();
      if (s === "true" || s === "1" || s === "是") return true;
      if (s === "false" || s === "0" || s === "否") return false;
    }
    if (value === 1) return true;
    if (value === 0) return false;
    throw new ValidationError(`Field "${field.name}" expects a boolean (true/false).`);
  }

  if (rawType === "integer" || rawType === "int") {
    const n = typeof value === "number" ? value : Number(String(value).trim());
    if (!Number.isInteger(n)) {
      throw new ValidationError(`Field "${field.name}" expects an integer, got ${JSON.stringify(value)}.`);
    }
    return n;
  }

  if (rawType === "double" || rawType === "float" || rawType === "number") {
    const n = typeof value === "number" ? value : Number(String(value).trim());
    if (!Number.isFinite(n)) {
      throw new ValidationError(`Field "${field.name}" expects a number, got ${JSON.stringify(value)}.`);
    }
    return n;
  }

  if (rawType === "file" || rawType === "attachment") {
    if (typeof value === "object") {
      return JSON.stringify(value);
    }
    return String(value);
  }

  return typeof value === "string" ? value : String(value);
}

function wrapToDepth(scalarVal: unknown, depth: number): unknown {
  let out = scalarVal;
  for (let d = 0; d < depth; d++) {
    out = [out];
  }
  return out;
}

function encodeAtDepth(field: CompiledField, value: unknown, remainingDepth: number): unknown {
  if (remainingDepth <= 0) {
    return encodeScalarForField(field, value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => encodeAtDepth(field, item, remainingDepth - 1));
  }
  // Convenience: if caller passed a scalar for a depth>0 field, wrap it automatically
  return wrapToDepth(encodeScalarForField(field, value), remainingDepth);
}

function setNestedIndex(
  existing: unknown,
  indices: readonly number[],
  encodedLeaf: unknown,
  depthRemaining: number,
): unknown {
  if (indices.length === 0) {
    return encodedLeaf;
  }
  const idx = indices[0]!;
  const rest = indices.slice(1);
  const arr = Array.isArray(existing) ? [...existing] : [];
  while (arr.length <= idx) {
    arr.push(depthRemaining > 1 ? [] : "");
  }
  arr[idx] = setNestedIndex(arr[idx], rest, encodedLeaf, depthRemaining - 1);
  return arr;
}

/**
 * Encodes a user patch value according to the target field's `rawType` and `repeatDepth`,
 * writing into a cloned `formData` map (plus optional `_Name` companion display label).
 */
export function applyEncodedPatchValue(
  formData: Record<string, unknown>,
  field: CompiledField,
  indices: readonly number[],
  value: unknown,
  displayName?: string,
): void {
  if (indices.length > field.repeatDepth) {
    throw new ValidationError(
      `Field "${field.name}" has repeatDepth=${field.repeatDepth}, cannot index ${indices.length} levels deep.`,
    );
  }

  if (indices.length === 0) {
    formData[field.name] = encodeAtDepth(field, value, field.repeatDepth);
    if (displayName !== undefined) {
      const nameKey = `${field.name}_Name`;
      if (nameKey in formData || field.rawType.toLowerCase() === "code" || field.rawType.toLowerCase() === "user") {
        formData[nameKey] =
          field.repeatDepth > 0 && !Array.isArray(displayName)
            ? wrapToDepth(displayName, field.repeatDepth)
            : displayName;
      }
    }
    return;
  }

  const remainingDepth = field.repeatDepth - indices.length;
  const encodedLeaf = encodeAtDepth(field, value, remainingDepth);
  formData[field.name] = setNestedIndex(formData[field.name], indices, encodedLeaf, field.repeatDepth);

  if (displayName !== undefined) {
    const nameKey = `${field.name}_Name`;
    if (nameKey in formData || field.rawType.toLowerCase() === "code" || field.rawType.toLowerCase() === "user") {
      formData[nameKey] = setNestedIndex(
        formData[nameKey],
        indices,
        wrapToDepth(displayName, remainingDepth),
        field.repeatDepth,
      );
    }
  }
}
