import type { ActionId, EntryId, FlowStepId, InstanceId, StepId } from "./ids.js";

export type ServiceOrigin = "my.sjtu.edu.cn" | "form.sjtu.edu.cn" | "api.sjtu.edu.cn";

export const ORIGINS: Readonly<Record<"portal" | "form" | "api", ServiceOrigin>> = {
  portal: "my.sjtu.edu.cn",
  form: "form.sjtu.edu.cn",
  api: "api.sjtu.edu.cn",
};

// ============================================================================
// Portal (my.sjtu.edu.cn)
// ============================================================================

export type TaskBucket = "todo" | "doing" | "completed" | "cc";

export interface PortalAppInfo {
  readonly code?: string;
  readonly name?: string;
  readonly department?: string;
  readonly contact?: string;
}

export interface PortalOwnerInfo {
  readonly account?: string;
  readonly name?: string;
}

export interface PortalProcessRef {
  readonly entry?: string | number;
  readonly create?: number;
  readonly update?: number;
  readonly status?: string;
  readonly app?: PortalAppInfo;
  readonly owner?: PortalOwnerInfo;
  readonly id?: string;
  readonly name?: string;
  readonly uri?: string;
  readonly tags?: string;
}

export interface PortalTaskEntity {
  readonly process?: PortalProcessRef;
  readonly assignTime?: number;
  readonly status?: number;
  readonly code?: string;
  readonly name?: string;
  readonly id?: string;
  readonly uri?: string;
}

export interface PortalListResponse {
  readonly errno: number;
  readonly error?: string;
  readonly total?: number;
  readonly entities?: readonly PortalTaskEntity[];
}

export interface NormalizedTask {
  readonly stepId: StepId | null;
  readonly entryId: EntryId | null;
  readonly instanceId: InstanceId | null;
  readonly taskId: string | null;
  readonly taskCode: string | null;
  readonly taskName: string | null;
  readonly processName: string | null;
  readonly processStatus: string | null;
  readonly appCode: string | null;
  readonly appName: string | null;
  readonly department: string | null;
  readonly contact: string | null;
  readonly ownerName: string | null;
  readonly ownerAccount: string | null;
  readonly assignTime: number | null;
  readonly assignTimeIso: string | null;
  readonly tags: readonly string[];
  readonly uri: string | null;
}

// ============================================================================
// InfoPlus (form.sjtu.edu.cn) Raw Render Schema
// ============================================================================

export interface RawFieldPermission {
  readonly readable?: boolean;
  readonly editable?: boolean;
  readonly visible?: boolean;
  readonly required?: boolean;
  readonly [key: string]: unknown;
}

export interface RawFieldDef {
  readonly fieldId?: string | number;
  readonly name: string;
  readonly type: string;
  readonly label?: string;
  readonly description?: string;
  readonly groupName?: string;
  readonly repeatDepth?: number;
  readonly notNull?: boolean;
  readonly multipleValue?: boolean;
  readonly fieldChanging?: boolean;
  readonly fieldIntelligence?: boolean;
  readonly permission?: RawFieldPermission | string;
  readonly bound?: boolean;
  readonly code?: string;
  readonly codeType?: string;
  readonly [key: string]: unknown;
}

export interface ViewPropertyValue {
  readonly value?: string;
  readonly condition?: string;
}

export interface ViewProperty {
  readonly key: string;
  readonly values?: readonly ViewPropertyValue[];
}

export interface ViewNode {
  readonly renderType?: string;
  readonly bound?: string;
  readonly field?: string;
  readonly fieldName?: string;
  readonly name?: string;
  readonly label?: string;
  readonly title?: string;
  readonly visible?: boolean;
  readonly readonly?: boolean;
  readonly readOnly?: boolean;
  readonly editable?: boolean;
  readonly required?: boolean;
  readonly notNull?: boolean;
  readonly condition?: string;
  readonly code?: string;
  readonly codeType?: string;
  readonly properties?: readonly ViewProperty[];
  readonly renders?: readonly ViewNode[];
  readonly items?: readonly ViewNode[];
  readonly children?: readonly ViewNode[];
  readonly [key: string]: unknown;
}

export interface CodeItem {
  readonly codeId: string;
  readonly codeName: string;
  readonly parentId?: string | null;
  readonly description?: string;
  readonly enabled?: boolean;
  readonly attributes?: Readonly<Record<string, unknown>>;
}

export interface SuggestResponse {
  readonly errno?: number;
  readonly ecode?: string;
  readonly error?: string;
  readonly entities?: readonly unknown[];
  readonly total?: number;
  readonly items?: readonly CodeItem[];
}

export interface CodeTable {
  readonly codeType: string;
  readonly items?: readonly CodeItem[];
}

export interface RenderAction {
  readonly id: number;
  readonly name: string;
  readonly code: string;
  readonly skipValidation?: boolean;
  readonly remarkRequired?: boolean;
  readonly visible?: boolean;
  readonly [key: string]: unknown;
}

export interface RenderStep {
  readonly stepId?: string | number;
  readonly taskId?: string;
  readonly code?: string;
  readonly name?: string;
  readonly status?: number | string;
  readonly flowStepId?: string | number;
  readonly workflowId?: string | number | null;
  readonly release?: string | number;
  readonly entryRelease?: boolean | string;
  readonly assignTime?: number;
  readonly executorSelection?: unknown;
  readonly limitUsers?: readonly unknown[];
  readonly entryId?: string | number;
  readonly instanceId?: string;
  readonly instanceName?: string;
  readonly timestamp?: number;
  readonly [key: string]: unknown;
}

export interface RenderPermission {
  readonly executable?: boolean;
  readonly operatable?: boolean;
  readonly inquireable?: boolean;
  readonly killable?: boolean;
  readonly withdrawable?: boolean;
  readonly startable?: boolean;
  readonly blocked?: boolean;
  readonly cc?: boolean;
  readonly [key: string]: unknown;
}

export interface RenderAppInfo {
  readonly id?: string | number;
  readonly code?: string;
  readonly name?: string;
  readonly department?: string;
  readonly [key: string]: unknown;
}

export interface RenderEntity {
  readonly fields: Readonly<Record<string, RawFieldDef>>;
  readonly data: Readonly<Record<string, unknown>>;
  readonly views: readonly ViewNode[] | ViewNode;
  readonly actions?: readonly RenderAction[];
  readonly step: RenderStep;
  readonly codes?: readonly CodeTable[] | Readonly<Record<string, CodeTable | readonly CodeItem[]>>;
  readonly permission?: RenderPermission;
  readonly groups?: unknown;
  readonly preferredWidth?: number;
  readonly app?: RenderAppInfo;
  readonly userId?: string;
  readonly viewId?: string | number;
  readonly previewId?: string | number;
  readonly [key: string]: unknown;
}

export interface InfoPlusResponse<T = unknown> {
  readonly errno: number;
  readonly ecode?: string;
  readonly error?: string;
  readonly entities?: readonly T[];
}

// ============================================================================
// Progress / History
// ============================================================================

export interface ProgressEntry {
  readonly remark?: string;
  readonly trueName?: string;
  readonly userName?: string;
  readonly account?: string;
  readonly stepName?: string;
  readonly stepCode?: string;
  readonly formStepId?: number;
  readonly actionName?: string;
  readonly actionCode?: string;
  readonly status?: number | string;
  readonly assignTime?: number;
  readonly actionTime?: number;
  readonly renderTime?: number;
  readonly remarks?: readonly ProgressEntry[];
  readonly [key: string]: unknown;
}

export interface FieldRejection {
  readonly fieldName: string;
  readonly label: string | null;
  readonly resultCode: string | null;
  readonly resultLabel: string | null;
  readonly remark: string | null;
}

export interface MergedHistory {
  readonly entryId: EntryId | null;
  readonly progressEntries: readonly (ProgressEntry & {
    readonly assignTimeIso: string | null;
    readonly actionTimeIso: string | null;
  })[];
  readonly fieldRejections: readonly FieldRejection[];
}

// ============================================================================
// Compiled Schema (Agent-optimized distilled representation)
// ============================================================================

export type FieldValueKind =
  | "code"
  | "date"
  | "boolean"
  | "text"
  | "attachment"
  | "user"
  | "repeat"
  | "unknown";

export interface CodeOptionSummary {
  readonly codeId: string;
  readonly codeName: string;
  readonly parentId?: string | null;
}

export type ControlRole = "input" | "readonly" | "auxiliary";

export interface CompiledField {
  readonly name: string;
  readonly fieldId: string | null;
  readonly label: string | null;
  readonly description: string | null;
  readonly groupName: string | null;
  readonly rawType: string;
  readonly valueKind: FieldValueKind;
  readonly controlRole: ControlRole;
  readonly renderTypes: readonly string[];
  readonly renderedInView: boolean;
  readonly visible: boolean;
  readonly editable: boolean;
  readonly notNull: boolean;
  readonly effectiveRequired: boolean;
  readonly multipleValue: boolean;
  readonly fieldChanging: boolean;
  readonly repeatDepth: number;
  readonly isEmpty: boolean;
  readonly rawValue: unknown;
  readonly displayValue: unknown;
  readonly formattedValue: string | null;
  readonly codeType: string | null;
  readonly codeOptionsCount: number;
  readonly codeOptionsPreview: readonly CodeOptionSummary[];
  readonly inlineOptions: readonly string[];
  readonly suggestRequired: boolean;
}

export interface ValidationIssue {
  readonly fieldName: string;
  readonly label: string | null;
  readonly reason: "MISSING_REQUIRED" | "SUGGEST_REQUIRED_EMPTY" | "DYNAMIC_RULE_VIOLATION";
  readonly message: string;
}

export interface CompiledAction {
  readonly id: ActionId;
  readonly name: string;
  readonly code: string;
  readonly skipValidation: boolean;
  readonly remarkRequired: boolean;
  readonly visible: boolean;
}

export interface FormQueryContext {
  readonly instanceId: string;
  readonly stepId: string;
  readonly entryId: string;
  readonly workflowId: string;
  readonly fieldId: string;
  readonly release: string;
}

export interface CompiledForm {
  readonly stepId: StepId;
  readonly entryId: EntryId | null;
  readonly instanceId: InstanceId | null;
  readonly instanceName: string | null;
  readonly flowStepId: FlowStepId | null;
  readonly stepCode: string | null;
  readonly stepName: string | null;
  readonly timestamp: number | null;
  readonly app: RenderAppInfo | null;
  readonly permission: RenderPermission;
  readonly actions: readonly CompiledAction[];
  readonly boundFields: readonly string[];
  readonly queryContext: FormQueryContext;
  readonly fields: readonly CompiledField[];
  readonly missingRequired: readonly ValidationIssue[];
  readonly stats: {
    readonly totalDictionaryFields: number;
    readonly totalNotNullInDictionary: number;
    readonly renderedFields: number;
    readonly visibleFields: number;
    readonly editableFields: number;
    readonly emptyEditableFields: number;
    readonly missingRequiredCount: number;
    readonly unrenderedNotNullIgnored: number;
  };
}

export interface FieldDiff {
  readonly fieldName: string;
  readonly label: string | null;
  readonly before: unknown;
  readonly after: unknown;
}
