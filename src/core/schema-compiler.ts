import { asEntryId, asFlowStepId, asInstanceId, asActionId, type StepId } from "../domain/ids.js";
import type {
  CodeItem,
  CodeOptionSummary,
  CompiledAction,
  CompiledField,
  CompiledForm,
  ControlRole,
  FormQueryContext,
  RawFieldDef,
  RawFieldPermission,
  RenderEntity,
  ValidationIssue,
  ViewNode,
  ViewProperty,
} from "../domain/types.js";
import { evaluateInfoPlusCondition } from "./expr.js";
import { classifyFieldValueKind, formatFieldDisplayValue, isFieldValueEmpty } from "./value-codec.js";

const READONLY_RENDER_TYPES = new Set([
  "boundlabel",
  "boundviewer",
  "label",
  "static",
  "readonly",
  "textlabel",
]);

const AUXILIARY_RENDER_TYPES = new Set([
  "boundhelp",
  "boundbutton",
  "boundhidden",
  "boundanchor",
  "boundlinkbutton",
]);

const BOUND_RENDER_PREFIX = "bound";

interface ViewAccumulatedInfo {
  readonly renderTypes: Set<string>;
  visible: boolean;
  editable: boolean;
  controlRole: ControlRole;
  requiredInView: boolean;
  codeType: string | null;
  readonly inlineOptions: string[];
  readonly dynamicValidations: Array<{ readonly condition: string; readonly message: string }>;
}

function getBoundFieldName(node: ViewNode, fields: Readonly<Record<string, RawFieldDef>>): string | null {
  const candidates = [node.bound, node.field, node.fieldName, node.name];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim().length > 0 && c in fields) {
      return c.trim();
    }
  }
  if (typeof node.bound === "string" && node.bound.trim().length > 0) {
    return node.bound.trim();
  }
  return null;
}

function isReadonlyRenderType(renderType: string | undefined): boolean {
  if (!renderType) return false;
  return READONLY_RENDER_TYPES.has(renderType.trim().toLowerCase());
}

function isAuxiliaryRenderType(renderType: string | undefined): boolean {
  if (!renderType) return false;
  return AUXILIARY_RENDER_TYPES.has(renderType.trim().toLowerCase());
}

function getPropertyExpr(props: readonly ViewProperty[] | undefined, key: string): string | null {
  if (!Array.isArray(props)) return null;
  const found = props.find((p) => p?.key === key);
  const val = found?.values?.[0]?.value;
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
}

function parseDataSourceOptions(props: readonly ViewProperty[] | undefined): string[] {
  const raw = getPropertyExpr(props, "dataSource");
  if (!raw) return [];
  // Matches literal list like `'科研经费,行政经费,其他'`
  if (
    ((raw.startsWith("'") && raw.endsWith("'")) || (raw.startsWith('"') && raw.endsWith('"'))) &&
    raw.length >= 2
  ) {
    return raw
      .slice(1, -1)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function extractDynamicValidations(
  props: readonly ViewProperty[] | undefined,
): Array<{ readonly condition: string; readonly message: string }> {
  if (!Array.isArray(props)) return [];
  const found = props.find((p) => p?.key === "validation");
  if (!found?.values) return [];
  const rules: Array<{ condition: string; message: string }> = [];
  for (const v of found.values) {
    if (typeof v.condition === "string" && v.condition.trim() && typeof v.value === "string") {
      const msg = v.value.trim().replace(/^["']|["']$/g, "");
      rules.push({ condition: v.condition.trim(), message: msg });
    }
  }
  return rules;
}

function resolveFieldPermissionEditable(permission: RawFieldDef["permission"]): boolean | null {
  if (permission === undefined || permission === null) return null;
  if (typeof permission === "string") {
    const p = permission.trim().toUpperCase();
    if (p === "READ" || p === "READONLY" || p === "HIDDEN" || p === "NONE" || p === "R") {
      return false;
    }
    if (p === "WRITE" || p === "EDIT" || p === "RW" || p === "W") {
      return true;
    }
    return null;
  }
  const obj = permission as RawFieldPermission;
  if (typeof obj.editable === "boolean") return obj.editable;
  if (typeof obj.visible === "boolean" && !obj.visible) return false;
  return null;
}

function buildCodeLookup(codes: RenderEntity["codes"]): Map<string, readonly CodeItem[]> {
  const map = new Map<string, readonly CodeItem[]>();
  if (!codes) return map;

  if (Array.isArray(codes)) {
    for (const table of codes) {
      if (table && typeof table.codeType === "string") {
        map.set(table.codeType, Array.isArray(table.items) ? table.items : []);
      }
    }
    return map;
  }

  for (const [codeType, entry] of Object.entries(codes)) {
    if (Array.isArray(entry)) {
      map.set(codeType, entry);
    } else if (entry && typeof entry === "object" && "items" in entry) {
      const items = (entry as { items?: readonly CodeItem[] }).items;
      map.set(codeType, Array.isArray(items) ? items : []);
    }
  }
  return map;
}

function safeEntryId(raw: string | number | undefined) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return null;
  try {
    return asEntryId(raw);
  } catch {
    return null;
  }
}

function safeInstanceId(raw: string | undefined) {
  if (!raw || !raw.trim()) return null;
  try {
    return asInstanceId(raw);
  } catch {
    return null;
  }
}

function safeFlowStepId(raw: string | number | undefined) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return null;
  try {
    return asFlowStepId(raw);
  } catch {
    return null;
  }
}

/**
 * Pure compiler that transforms a ~550KB InfoPlus `render` entity into a compact,
 * AI-agent-friendly `CompiledForm`, filtering rendered fields via `views` to avoid
 * `fields.notNull` false positives from approval-side placeholders.
 */
export function compileRenderEntity(
  stepId: StepId,
  entity: RenderEntity,
  dataOverride?: Readonly<Record<string, unknown>>,
): CompiledForm {
  const fieldsMap = entity.fields ?? {};
  const dataMap = dataOverride ?? entity.data ?? {};
  const codeLookup = buildCodeLookup(entity.codes);

  const viewFieldMap = new Map<string, ViewAccumulatedInfo>();
  const boundOrder: string[] = [];
  const boundSeen = new Set<string>();

  const visitView = (node: ViewNode, parentVisible: boolean, parentReadonly: boolean): void => {
    let nodeVisible = parentVisible && node.visible !== false;
    if (nodeVisible && typeof node.condition === "string" && node.condition.trim()) {
      const condRes = evaluateInfoPlusCondition(node.condition, dataMap);
      if (condRes === false) nodeVisible = false;
    }

    const visibleExpr = getPropertyExpr(node.properties, "visible");
    if (nodeVisible && visibleExpr) {
      const res = evaluateInfoPlusCondition(visibleExpr, dataMap);
      if (res === false) nodeVisible = false;
    }
    const rowVisibleExpr = getPropertyExpr(node.properties, "rowVisible");
    if (nodeVisible && rowVisibleExpr) {
      const res = evaluateInfoPlusCondition(rowVisibleExpr, dataMap);
      if (res === false) nodeVisible = false;
    }

    let nodeReadonly = parentReadonly || node.readonly === true || node.readOnly === true;
    const readOnlyExpr = getPropertyExpr(node.properties, "readOnly");
    if (!nodeReadonly && readOnlyExpr) {
      const res = evaluateInfoPlusCondition(readOnlyExpr, dataMap);
      if (res === true) nodeReadonly = true;
    }

    const renderType = typeof node.renderType === "string" ? node.renderType.trim() : undefined;
    const fieldName = getBoundFieldName(node, fieldsMap);

    if (fieldName) {
      const isBoundNode =
        renderType !== undefined && renderType.toLowerCase().startsWith(BOUND_RENDER_PREFIX);
      if ((isBoundNode || fieldName in fieldsMap) && !boundSeen.has(fieldName)) {
        boundSeen.add(fieldName);
        boundOrder.push(fieldName);
      }

      const fieldDef = fieldsMap[fieldName];
      const permEditable = fieldDef ? resolveFieldPermissionEditable(fieldDef.permission) : null;
      const auxiliary = isAuxiliaryRenderType(renderType);
      const readonlyCtrl = isReadonlyRenderType(renderType);
      const nodeEditable =
        nodeVisible &&
        !nodeReadonly &&
        !auxiliary &&
        !readonlyCtrl &&
        node.editable !== false &&
        permEditable !== false;
      const controlRole: ControlRole = auxiliary
        ? "auxiliary"
        : nodeEditable
          ? "input"
          : "readonly";

      const codeType =
        (typeof node.codeType === "string" && node.codeType) ||
        (typeof node.code === "string" && node.code) ||
        null;
      const inlineOptions = parseDataSourceOptions(node.properties);
      const dynamicValidations = extractDynamicValidations(node.properties);

      const existing = viewFieldMap.get(fieldName);
      if (existing) {
        if (renderType) existing.renderTypes.add(renderType);
        existing.visible = existing.visible || nodeVisible;
        existing.editable = existing.editable || nodeEditable;
        if (controlRole === "input") existing.controlRole = "input";
        else if (controlRole === "readonly" && existing.controlRole === "auxiliary") {
          existing.controlRole = "readonly";
        }
        existing.requiredInView =
          existing.requiredInView || node.required === true || node.notNull === true;
        if (!existing.codeType && codeType) existing.codeType = codeType;
        for (const opt of inlineOptions) {
          if (!existing.inlineOptions.includes(opt)) existing.inlineOptions.push(opt);
        }
        existing.dynamicValidations.push(...dynamicValidations);
      } else {
        const renderTypes = new Set<string>();
        if (renderType) renderTypes.add(renderType);
        viewFieldMap.set(fieldName, {
          renderTypes,
          visible: nodeVisible,
          editable: nodeEditable,
          controlRole,
          requiredInView: node.required === true || node.notNull === true,
          codeType,
          inlineOptions,
          dynamicValidations,
        });
      }
    }

    for (const childList of [node.renders, node.items, node.children]) {
      if (Array.isArray(childList)) {
        for (const child of childList) {
          if (child && typeof child === "object") {
            visitView(child, nodeVisible, nodeReadonly);
          }
        }
      }
    }
  };

  const rootViews = Array.isArray(entity.views) ? entity.views : entity.views ? [entity.views] : [];
  for (const root of rootViews) {
    if (root && typeof root === "object") {
      visitView(root, true, false);
    }
  }

  const compiledFields: CompiledField[] = [];
  const missingRequired: ValidationIssue[] = [];

  // Emit rendered fields in view order first, then unrendered dictionary fields
  const orderedFieldNames: string[] = [
    ...boundOrder.filter((name) => name in fieldsMap),
    ...Object.keys(fieldsMap).filter((name) => !boundSeen.has(name)),
  ];

  let totalNotNullInDictionary = 0;
  let renderedFields = 0;
  let visibleFields = 0;
  let editableFields = 0;
  let emptyEditableFields = 0;
  let unrenderedNotNullIgnored = 0;

  for (const name of orderedFieldNames) {
    const def = fieldsMap[name];
    if (!def) continue;

    if (def.notNull === true) {
      totalNotNullInDictionary += 1;
    }

    const viewInfo = viewFieldMap.get(name);
    const renderedInView = viewInfo !== undefined;
    const visible = viewInfo ? viewInfo.visible : false;
    const editable = viewInfo ? viewInfo.editable : false;
    const renderTypes = viewInfo ? Array.from(viewInfo.renderTypes) : [];

    const rawValue = name in dataMap ? dataMap[name] : null;
    const displayKey = `${name}_Name`;
    const displayValue = displayKey in dataMap ? dataMap[displayKey] : null;
    const isEmpty = isFieldValueEmpty(rawValue);
    const valueKind = classifyFieldValueKind(def, renderTypes, rawValue);

    const codeType: string | null =
      viewInfo?.codeType ??
      (typeof def.codeType === "string" && def.codeType.length > 0 ? def.codeType : null) ??
      (typeof def.code === "string" && def.code.length > 0 ? def.code : null);
    const codeItems = codeType ? (codeLookup.get(codeType) ?? []) : [];
    const codeOptionsPreview: CodeOptionSummary[] = codeItems.slice(0, 20).map((item) => ({
      codeId: item.codeId,
      codeName: item.codeName,
      ...(item.parentId !== undefined ? { parentId: item.parentId } : {}),
    }));

    const isSuggester = renderTypes.some((rt) => rt.toLowerCase().includes("suggester"));
    const suggestRequired = Boolean((isSuggester || valueKind === "code") && codeItems.length === 0);

    const effectiveRequired =
      renderedInView && visible && editable && (def.notNull === true || viewInfo?.requiredInView === true);

    if (def.notNull === true && !effectiveRequired) {
      unrenderedNotNullIgnored += 1;
    }
    if (renderedInView) renderedFields += 1;
    if (visible) visibleFields += 1;
    if (editable) editableFields += 1;
    if (editable && isEmpty) emptyEditableFields += 1;

    if (effectiveRequired && isEmpty) {
      missingRequired.push({
        fieldName: name,
        label: def.label ?? null,
        reason: "MISSING_REQUIRED",
        message: `Visible editable required field "${def.label ?? name}" (${name}) is empty.`,
      });
    }

    if (renderedInView && visible && viewInfo?.dynamicValidations) {
      for (const rule of viewInfo.dynamicValidations) {
        const violated = evaluateInfoPlusCondition(rule.condition, dataMap);
        if (violated === true) {
          missingRequired.push({
            fieldName: name,
            label: def.label ?? null,
            reason: "DYNAMIC_RULE_VIOLATION",
            message: rule.message,
          });
        }
      }
    }

    compiledFields.push({
      name,
      fieldId: def.fieldId !== undefined ? String(def.fieldId) : null,
      label: def.label ?? null,
      description: def.description ?? null,
      groupName: def.groupName ?? null,
      rawType: def.type ?? "unknown",
      valueKind,
      controlRole: viewInfo?.controlRole ?? "readonly",
      renderTypes,
      renderedInView,
      visible,
      editable,
      notNull: def.notNull === true,
      effectiveRequired,
      multipleValue: def.multipleValue === true,
      fieldChanging: def.fieldChanging === true,
      repeatDepth: def.repeatDepth ?? 0,
      isEmpty,
      rawValue,
      displayValue,
      formattedValue: formatFieldDisplayValue(valueKind, rawValue, displayValue),
      codeType,
      codeOptionsCount: codeItems.length,
      codeOptionsPreview,
      inlineOptions: viewInfo?.inlineOptions ?? [],
      suggestRequired,
    });
  }

  const step = entity.step ?? {};
  const entryId = safeEntryId(step.entryId);
  const instanceId = safeInstanceId(step.instanceId);
  const flowStepId = safeFlowStepId(step.flowStepId ?? step.stepId);

  const actions: CompiledAction[] = (entity.actions ?? []).map((a) => ({
    id: asActionId(a.id),
    name: a.name,
    code: a.code,
    skipValidation: a.skipValidation === true,
    remarkRequired: a.remarkRequired === true,
    visible: a.visible !== false,
  }));

  const queryContext: FormQueryContext = {
    instanceId: instanceId ?? "",
    stepId: String(step.flowStepId ?? stepId),
    entryId: entryId ?? "",
    workflowId:
      step.workflowId !== undefined && step.workflowId !== null ? String(step.workflowId) : "null",
    fieldId: "",
    release:
      step.entryRelease !== undefined
        ? String(step.entryRelease)
        : step.release !== undefined
          ? String(step.release)
          : "",
  };

  return {
    stepId,
    entryId,
    instanceId,
    instanceName: typeof step.instanceName === "string" ? step.instanceName : null,
    flowStepId,
    stepCode: typeof step.code === "string" ? step.code : null,
    stepName: typeof step.name === "string" ? step.name : null,
    timestamp: typeof step.timestamp === "number" ? step.timestamp : null,
    app: entity.app ?? null,
    permission: entity.permission ?? {},
    actions,
    boundFields: boundOrder,
    queryContext,
    fields: compiledFields,
    missingRequired,
    stats: {
      totalDictionaryFields: Object.keys(fieldsMap).length,
      totalNotNullInDictionary,
      renderedFields,
      visibleFields,
      editableFields,
      emptyEditableFields,
      missingRequiredCount: missingRequired.length,
      unrenderedNotNullIgnored,
    },
  };
}
