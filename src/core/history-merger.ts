import type { EntryId } from "../domain/ids.js";
import type {
  CompiledField,
  CompiledForm,
  FieldRejection,
  MergedHistory,
  ProgressEntry,
} from "../domain/types.js";
import { formatUnixSecondsDateTime, isFieldValueEmpty } from "./value-codec.js";

const REMARK_FIELD_RE = /^(.*Approve.*?)(?:Item)?Remark$/i;
const RESULT_FIELD_RE = /^(.*Approve.*?)Result$/i;

function firstNonEmptyString(val: unknown): string | null {
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (Array.isArray(val)) {
    for (const item of val) {
      const found = firstNonEmptyString(item);
      if (found) return found;
    }
  }
  return null;
}

function flattenProgressEntries(rawEntries: readonly ProgressEntry[]): ProgressEntry[] {
  const flat: ProgressEntry[] = [];
  for (const entry of rawEntries) {
    if (Array.isArray(entry.remarks)) {
      for (const r of entry.remarks) {
        if (r && typeof r === "object") {
          flat.push(r);
        }
      }
    } else {
      flat.push(entry);
    }
  }
  return flat;
}

/**
 * Combines InfoPlus `progress` remarks with in-form approval/rejection fields
 * (e.g. `fieldApproveDepartmentMemberApproveItemRemark` + `*ApproveResult`)
 * because return/rejection reasons often live in form fields rather than `progress[].remark`.
 */
export function mergeHistory(
  entryId: EntryId | null,
  progressEntries: readonly ProgressEntry[],
  compiledForm?: CompiledForm,
): MergedHistory {
  const flatEntries = flattenProgressEntries(progressEntries);
  const formattedProgress = flatEntries.map((entry) => ({
    ...entry,
    assignTimeIso:
      typeof entry.assignTime === "number" ? formatUnixSecondsDateTime(entry.assignTime) : null,
    actionTimeIso:
      typeof entry.actionTime === "number" ? formatUnixSecondsDateTime(entry.actionTime) : null,
  }));

  const fieldRejections: FieldRejection[] = [];
  if (compiledForm) {
    const byPrefix = new Map<
      string,
      { remarkField?: CompiledField; resultField?: CompiledField }
    >();

    for (const field of compiledForm.fields) {
      const remarkMatch = REMARK_FIELD_RE.exec(field.name);
      if (remarkMatch?.[1]) {
        const prefix = remarkMatch[1];
        const bucket = byPrefix.get(prefix) ?? {};
        bucket.remarkField = field;
        byPrefix.set(prefix, bucket);
        continue;
      }

      const resultMatch = RESULT_FIELD_RE.exec(field.name);
      if (resultMatch?.[1]) {
        const prefix = resultMatch[1];
        const bucket = byPrefix.get(prefix) ?? {};
        bucket.resultField = field;
        byPrefix.set(prefix, bucket);
      }
    }

    for (const { remarkField, resultField } of byPrefix.values()) {
      const remark = remarkField ? firstNonEmptyString(remarkField.rawValue) : null;
      const resultCode = resultField ? firstNonEmptyString(resultField.rawValue) : null;
      const resultLabel = resultField ? firstNonEmptyString(resultField.displayValue) : null;

      const hasRemark = remark !== null;
      const isPendingPlaceholder = resultCode === "未审核" || resultCode === "待审核";
      const isNonApproveCode =
        resultCode !== null &&
        !isFieldValueEmpty(resultCode) &&
        resultCode !== "1" &&
        !isPendingPlaceholder;

      if (hasRemark || isNonApproveCode) {
        const primary = remarkField ?? resultField!;
        fieldRejections.push({
          fieldName: primary.name,
          label: primary.label,
          resultCode,
          resultLabel,
          remark,
        });
      }
    }
  }

  return {
    entryId,
    progressEntries: formattedProgress,
    fieldRejections,
  };
}
