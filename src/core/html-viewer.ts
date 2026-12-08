import { evaluateInfoPlusCondition } from "./expr.js";
import { formatFieldDisplayValue, formatUnixSecondsDate, isFieldValueEmpty } from "./value-codec.js";
import type {
  CompiledField,
  CompiledForm,
  FieldDiff,
  MergedHistory,
  RenderEntity,
  ViewNode,
  ViewProperty,
} from "../domain/types.js";

export interface ViewerRenderInput {
  readonly entity: RenderEntity;
  readonly beforeCompiled: CompiledForm;
  readonly afterCompiled: CompiledForm;
  readonly beforeData: Readonly<Record<string, unknown>>;
  readonly afterData: Readonly<Record<string, unknown>>;
  readonly diffs: readonly FieldDiff[];
  readonly history?: MergedHistory | null;
  readonly preflight: {
    readonly readyToSave: boolean;
    readonly readyToSubmit: boolean;
    readonly blockedReasons: readonly string[];
  };
  readonly generatedAt: string;
  readonly sourceMode: "live" | "raw-file";
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getAttrMap(node: ViewNode): Record<string, string> {
  const map: Record<string, string> = {};
  const attrs = node.attributes as ReadonlyArray<{ key?: string; value?: string }> | undefined;
  if (Array.isArray(attrs)) {
    for (const a of attrs) {
      if (a && typeof a.key === "string" && typeof a.value === "string") {
        map[a.key.toLowerCase()] = a.value;
      }
    }
  }
  return map;
}

function getPropertyExpr(props: readonly ViewProperty[] | undefined, key: string): string | null {
  if (!Array.isArray(props)) return null;
  const found = props.find((p) => p?.key === key);
  const val = found?.values?.[0]?.value;
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
}

function isNodeVisible(node: ViewNode, data: Readonly<Record<string, unknown>>, rowIndex = 0): boolean {
  if (node.visible === false) return false;
  if (typeof node.condition === "string" && node.condition.trim()) {
    if (evaluateInfoPlusCondition(node.condition, data, rowIndex) === false) return false;
  }
  for (const key of ["visible", "rowVisible"] as const) {
    const expr = getPropertyExpr(node.properties, key);
    if (expr && evaluateInfoPlusCondition(expr, data, rowIndex) === false) return false;
  }
  return true;
}

function getBoundName(node: ViewNode, fields: Readonly<Record<string, unknown>>): string | null {
  for (const c of [node.bound, node.field, node.fieldName, node.name]) {
    if (typeof c === "string" && c.trim().length > 0 && c.trim() in fields) {
      return c.trim();
    }
  }
  if (typeof node.bound === "string" && node.bound.trim().length > 0) {
    return node.bound.trim();
  }
  return null;
}

function collectBoundFieldsInSubtree(node: ViewNode, fields: Readonly<Record<string, unknown>>): string[] {
  const names: string[] = [];
  const walk = (n: ViewNode) => {
    const b = getBoundName(n, fields);
    if (b) names.push(b);
    for (const key of ["renders", "items", "children"] as const) {
      const list = n[key];
      if (Array.isArray(list)) {
        for (const child of list) {
          if (child && typeof child === "object") walk(child);
        }
      }
    }
  };
  walk(node);
  return names;
}

function getValueAtPath(val: unknown, rowPath: readonly number[]): unknown {
  let cur = val;
  for (const idx of rowPath) {
    if (!Array.isArray(cur)) return idx === 0 ? cur : null;
    cur = cur[idx];
  }
  return cur;
}

function inferRepeatCount(
  node: ViewNode,
  fields: Readonly<Record<string, unknown>>,
  data: Readonly<Record<string, unknown>>,
  rowPath: readonly number[],
): number {
  const boundNames = collectBoundFieldsInSubtree(node, fields);
  let maxLen = 0;
  for (const name of boundNames) {
    const slice = getValueAtPath(data[name], rowPath);
    if (Array.isArray(slice) && slice.length > maxLen) {
      maxLen = slice.length;
    }
  }
  return maxLen > 0 ? maxLen : 1;
}

function tryFormatFileJson(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const obj = JSON.parse(trimmed) as { name?: string; size?: number; uri?: string; mime?: string };
    if (obj && typeof obj.name === "string") {
      const kb = typeof obj.size === "number" ? `${(obj.size / 1024).toFixed(1)} KB` : "";
      const meta = [kb, obj.mime].filter(Boolean).join(" · ");
      if (obj.uri) {
        return `<a class="file-chip" href="${escapeHtml(obj.uri)}" target="_blank" rel="noopener">📎 ${escapeHtml(obj.name)}${meta ? ` <span class="file-meta">(${escapeHtml(meta)})</span>` : ""}</a>`;
      }
      return `<span class="file-chip">📎 ${escapeHtml(obj.name)}${meta ? ` (${escapeHtml(meta)})` : ""}</span>`;
    }
  } catch {
    // ignore
  }
  return null;
}

function formatCellValueHtml(
  field: CompiledField,
  rawVal: unknown,
  dispVal: unknown,
): string {
  if (isFieldValueEmpty(rawVal) && isFieldValueEmpty(dispVal)) {
    return `<span class="empty-val">—</span>`;
  }

  if (field.valueKind === "date" && typeof rawVal === "number") {
    const d = formatUnixSecondsDate(rawVal);
    return escapeHtml(d ?? String(rawVal));
  }

  if (typeof rawVal === "string") {
    const fileHtml = tryFormatFileJson(rawVal);
    if (fileHtml) return fileHtml;
  }

  if (Array.isArray(rawVal)) {
    const fileItems = rawVal
      .map((item) => (typeof item === "string" ? tryFormatFileJson(item) : null))
      .filter((x): x is string => x !== null);
    if (fileItems.length > 0) {
      return `<div class="file-list">${fileItems.join("")}</div>`;
    }
  }

  const formatted = formatFieldDisplayValue(field.valueKind, rawVal, dispVal);
  if (formatted === null) return `<span class="empty-val">—</span>`;
  return escapeHtml(formatted).replace(/\n/g, "<br>");
}

function getPhraseTag(phraseType: unknown): string {
  switch (phraseType) {
    case "Emphasized":
      return "em";
    case "Strong":
      return "strong";
    case "Code":
      return "code";
    case "Keyboard":
      return "kbd";
    case "Underline":
      return "u";
    case "Italic":
      return "i";
    case "Small":
      return "small";
    case "StrikeThrough":
      return "s";
    case "Superscript":
      return "sup";
    case "Subscript":
      return "sub";
    default:
      return "span";
  }
}

function sanitizeInlineStyle(style: string | undefined): string {
  if (!style) return "";
  // Drop fixed pixel widths that break responsive tables while keeping colors/weights/text-align
  return style
    .split(";")
    .map((s) => s.trim())
    .filter((s) => {
      if (!s) return false;
      const lower = s.toLowerCase();
      return !lower.startsWith("font-family:") && !lower.startsWith("mso-");
    })
    .join("; ");
}

/**
 * Pure, self-contained HTML viewer generator that reconstructs InfoPlus's `views` table layout,
 * overlays pre-submit diffs, highlights validation issues, and embeds a structured snapshot.
 */
export function renderFormViewerHtml(input: ViewerRenderInput): string {
  const { entity, beforeCompiled, afterCompiled, beforeData, afterData, diffs, history, preflight } =
    input;

  const fieldByName = new Map(afterCompiled.fields.map((f) => [f.name, f]));
  const diffByName = new Map(diffs.map((d) => [d.fieldName, d]));
  const missingSet = new Set(afterCompiled.missingRequired.map((m) => m.fieldName));

  const renderBoundControl = (
    fieldName: string,
    node: ViewNode,
    rowPath: readonly number[],
    visible: boolean,
  ): string => {
    const field = fieldByName.get(fieldName);
    const renderType = String(node.renderType ?? "Bound");
    const isDiff = diffByName.has(fieldName);
    const isMissing = missingSet.has(fieldName);

    const afterRaw = getValueAtPath(afterData[fieldName], rowPath);
    const afterDisp = getValueAtPath(afterData[`${fieldName}_Name`], rowPath);
    const beforeRaw = getValueAtPath(beforeData[fieldName], rowPath);
    const beforeDisp = getValueAtPath(beforeData[`${fieldName}_Name`], rowPath);

    if (renderType === "BoundHelp") {
      const txt = field ? formatCellValueHtml(field, afterRaw, afterDisp) : escapeHtml(String(afterRaw ?? ""));
      return `<div class="ctrl-help">${txt}</div>`;
    }

    if (renderType === "BoundHidden") {
      return "";
    }

    if (renderType === "BoundButton") {
      const valStr = typeof afterRaw === "string" && afterRaw ? afterRaw : (field?.label ?? "按钮");
      return `<span class="ctrl-btn">${escapeHtml(valStr)}</span>`;
    }

    const classes = ["ctrl-box"];
    if (field?.editable) classes.push("ctrl-edit");
    else classes.push("ctrl-read");
    if (isDiff) classes.push("ctrl-diff");
    if (isMissing) classes.push("ctrl-missing");
    if (!visible) classes.push("ctrl-hidden");

    const badges: string[] = [];
    if (field?.effectiveRequired) badges.push(`<span class="badge badge-req">必填</span>`);
    if (isDiff) badges.push(`<span class="badge badge-diff">已变更</span>`);
    if (isMissing) badges.push(`<span class="badge badge-miss">缺失</span>`);

    const valHtml = field
      ? formatCellValueHtml(field, afterRaw, afterDisp)
      : escapeHtml(JSON.stringify(afterRaw ?? ""));

    let diffSubHtml = "";
    if (isDiff && field && JSON.stringify(beforeRaw) !== JSON.stringify(afterRaw)) {
      diffSubHtml = `<div class="diff-prev"><span class="diff-prev-label">原值:</span> <s>${formatCellValueHtml(field, beforeRaw, beforeDisp)}</s></div>`;
    }

    return `<div id="field-${escapeHtml(fieldName)}" class="${classes.join(" ")}" data-field="${escapeHtml(fieldName)}" data-diff="${isDiff ? "1" : "0"}" data-missing="${isMissing ? "1" : "0"}">
      <div class="ctrl-meta">
        <code class="ctrl-name" title="${escapeHtml(field?.label ?? fieldName)}">${escapeHtml(fieldName)}</code>
        <span class="ctrl-badges">${badges.join("")}</span>
      </div>
      <div class="ctrl-val">${valHtml}</div>
      ${diffSubHtml}
    </div>`;
  };

  const renderNode = (
    node: ViewNode,
    parentVisible: boolean,
    rowPath: readonly number[],
  ): string => {
    if (!node || typeof node !== "object") return "";
    const rowIndex = rowPath.length > 0 ? (rowPath[rowPath.length - 1] ?? 0) : 0;
    const nodeVisible = parentVisible && isNodeVisible(node, afterData, rowIndex);
    const rt = String(node.renderType ?? "");
    const attrs = getAttrMap(node);

    // Repeating container (row or division)
    if (node.repeatable === true && !rt.startsWith("Bound")) {
      const count = inferRepeatCount(node, entity.fields ?? {}, afterData, rowPath);
      const chunks: string[] = [];
      for (let i = 0; i < count; i++) {
        const clone = { ...node, repeatable: false };
        chunks.push(renderNode(clone, nodeVisible, [...rowPath, i]));
      }
      return chunks.join("");
    }

    // Bound field control
    const boundName = getBoundName(node, entity.fields ?? {});
    if (boundName && (rt.startsWith("Bound") || boundName in (entity.fields ?? {}))) {
      return renderBoundControl(boundName, node, rowPath, nodeVisible);
    }

    // Displayable nodes
    if (rt === "DisplayText") {
      const text = typeof (node as { text?: unknown }).text === "string"
        ? ((node as { text?: string }).text ?? "")
        : "";
      if (!text) return "";
      const style = sanitizeInlineStyle(attrs.style);
      return `<span class="disp-text"${style ? ` style="${escapeHtml(style)}"` : ""}>${escapeHtml(text).replace(/\n/g, "<br>")}</span>`;
    }
    if (rt === "DisplayBreak" || rt === "LayoutBreak") {
      return "<br>";
    }

    // Recurse children
    const childHtml: string[] = [];
    for (const key of ["renders", "items", "children"] as const) {
      const list = node[key];
      if (Array.isArray(list)) {
        for (const child of list) {
          if (child && typeof child === "object") {
            childHtml.push(renderNode(child, nodeVisible, rowPath));
          }
        }
      }
    }
    const inner = childHtml.join("");

    const hiddenAttr = !nodeVisible ? ' data-hidden-node="1"' : "";
    const hiddenClass = !nodeVisible ? " node-hidden" : "";
    const style = sanitizeInlineStyle(attrs.style);
    const styleAttr = style ? ` style="${escapeHtml(style)}"` : "";

    switch (rt) {
      case "FormView":
      case "LayoutDivision":
        return `<div class="ip-div${hiddenClass}"${hiddenAttr}${styleAttr}>${inner}</div>`;
      case "LayoutTable": {
        const cols = (node as { columns?: ReadonlyArray<{ width?: number }> }).columns;
        const colGroup = Array.isArray(cols)
          ? `<colgroup>${cols
              .map((c) => `<col${c?.width && c.width > 0 ? ` style="width:${c.width}px"` : ""}>`)
              .join("")}</colgroup>`
          : "";
        return `<div class="ip-table-wrap${hiddenClass}"${hiddenAttr}><table class="ip-table"${styleAttr}>${colGroup}<tbody>${inner}</tbody></table></div>`;
      }
      case "LayoutTableRow":
        return `<tr class="ip-tr${hiddenClass}"${hiddenAttr}${styleAttr}>${inner}</tr>`;
      case "LayoutTableCell": {
        const colSpan = attrs.colspan ? ` colspan="${escapeHtml(attrs.colspan)}"` : "";
        const rowSpan = attrs.rowspan ? ` rowspan="${escapeHtml(attrs.rowspan)}"` : "";
        const align = attrs.align ? ` align="${escapeHtml(attrs.align)}"` : "";
        const valign = attrs.valign ? ` valign="${escapeHtml(attrs.valign)}"` : "";
        return `<td class="ip-td${hiddenClass}"${colSpan}${rowSpan}${align}${valign}${hiddenAttr}${styleAttr}>${inner || "&nbsp;"}</td>`;
      }
      case "LayoutHeader": {
        const rawSize = Number((node as { size?: unknown }).size ?? 3);
        const hSize = Number.isInteger(rawSize) && rawSize >= 1 && rawSize <= 6 ? rawSize : 3;
        return `<h${hSize} class="ip-h${hiddenClass}"${hiddenAttr}${styleAttr}>${inner}</h${hSize}>`;
      }
      case "LayoutPhrase": {
        const tag = getPhraseTag((node as { phraseType?: unknown }).phraseType);
        return `<${tag}${styleAttr}>${inner}</${tag}>`;
      }
      case "LayoutOrderedList":
        return `<ol${hiddenClass}${hiddenAttr}${styleAttr}>${inner}</ol>`;
      case "LayoutUnorderedList":
        return `<ul${hiddenClass}${hiddenAttr}${styleAttr}>${inner}</ul>`;
      case "LayoutListItem":
        return `<li${hiddenClass}${hiddenAttr}${styleAttr}>${inner}</li>`;
      case "LayoutAnchor": {
        const uri = typeof (node as { uri?: unknown }).uri === "string" ? (node as { uri: string }).uri : "#";
        return `<a href="${escapeHtml(uri)}" target="_blank" rel="noopener"${styleAttr}>${inner}</a>`;
      }
      case "LayoutLabel":
        return `<label${styleAttr}>${inner}</label>`;
      default:
        return inner ? `<div class="${hiddenClass.trim()}"${hiddenAttr}${styleAttr}>${inner}</div>` : "";
    }
  };

  const rootViews = Array.isArray(entity.views) ? entity.views : entity.views ? [entity.views] : [];
  const formBodyHtml = rootViews.map((v) => renderNode(v, true, [])).join("\n");

  const diffRowsHtml =
    diffs.length > 0
      ? diffs
          .map((d) => {
            const f = fieldByName.get(d.fieldName);
            const beforeStr = f
              ? formatCellValueHtml(f, d.before, beforeData[`${d.fieldName}_Name`])
              : escapeHtml(JSON.stringify(d.before));
            const afterStr = f
              ? formatCellValueHtml(f, d.after, afterData[`${d.fieldName}_Name`])
              : escapeHtml(JSON.stringify(d.after));
            return `<tr>
              <td><a href="#field-${escapeHtml(d.fieldName)}"><code>${escapeHtml(d.fieldName)}</code></a></td>
              <td>${escapeHtml(d.label ?? "—")}</td>
              <td class="diff-before">${beforeStr}</td>
              <td class="diff-after">${afterStr}</td>
            </tr>`;
          })
          .join("")
      : `<tr><td colspan="4" class="empty-val">本次无变更（当前展示为线上留存只读快照）</td></tr>`;

  const issuesHtml =
    afterCompiled.missingRequired.length > 0
      ? `<div class="panel panel-warn">
          <div class="panel-title">待处理校验项 (${afterCompiled.missingRequired.length})</div>
          <ul class="issue-list">${afterCompiled.missingRequired
            .map(
              (m) =>
                `<li><a href="#field-${escapeHtml(m.fieldName)}"><code>${escapeHtml(m.fieldName)}</code></a> [${escapeHtml(m.reason)}] ${escapeHtml(m.message)}</li>`,
            )
            .join("")}</ul>
        </div>`
      : `<div class="panel panel-ok"><div class="panel-title">预检校验全部通过（无可见缺失必填项或动态规则冲突）</div></div>`;

  const historyRejections = history?.fieldRejections ?? [];
  const historyProgress = history?.progressEntries ?? [];
  const historyHtml =
    historyRejections.length > 0 || historyProgress.length > 0
      ? `<section class="panel">
          <div class="panel-title">审批意见与流转记录</div>
          ${
            historyRejections.length > 0
              ? `<div class="sub-block"><strong>表内审批字段：</strong><ul>${historyRejections
                  .map(
                    (r) =>
                      `<li><code>${escapeHtml(r.fieldName)}</code> · 结果=${escapeHtml(r.resultLabel ?? r.resultCode ?? "-")}${r.remark ? ` · 意见：${escapeHtml(r.remark)}` : ""}</li>`,
                  )
                  .join("")}</ul></div>`
              : ""
          }
          ${
            historyProgress.length > 0
              ? `<table class="meta-table"><thead><tr><th>时间</th><th>步骤</th><th>处理人</th><th>动作</th><th>批注</th></tr></thead><tbody>${historyProgress
                  .map(
                    (p) =>
                      `<tr><td>${escapeHtml(p.actionTimeIso ?? p.assignTimeIso ?? "-")}</td><td>${escapeHtml(p.stepName ?? "-")}</td><td>${escapeHtml(p.trueName ?? "-")}</td><td>${escapeHtml(p.actionName ?? "-")}</td><td>${escapeHtml(p.remark ?? "").replace(/\n/g, "<br>")}</td></tr>`,
                  )
                  .join("")}</tbody></table>`
              : ""
          }
        </section>`
      : "";

  const embeddedSnapshotJson = JSON.stringify({
    generatedAt: input.generatedAt,
    sourceMode: input.sourceMode,
    stepId: afterCompiled.stepId,
    entryId: afterCompiled.entryId,
    instanceId: afterCompiled.instanceId,
    instanceName: afterCompiled.instanceName,
    timestamp: afterCompiled.timestamp,
    permission: afterCompiled.permission,
    actions: afterCompiled.actions,
    preflight,
    diffs,
    stats: afterCompiled.stats,
  }).replace(/</g, "\\u003c");

  const title = afterCompiled.instanceName ?? afterCompiled.app?.name ?? `Step ${afterCompiled.stepId}`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>SJTUFormer Viewer · ${escapeHtml(title)}</title>
  <style>
    :root {
      --bg: #f5f7fa; --card: #ffffff; --ink: #1e293b; --muted: #64748b;
      --border: #cbd5e1; --grid: #dbe2ea; --accent: #0f4c81;
      --diff-bg: #ecfdf5; --diff-bd: #10b981;
      --miss-bg: #fef2f2; --miss-bd: #ef4444;
      --read-bg: #f8fafc;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: "Microsoft YaHei", "PingFang SC", system-ui, sans-serif; background: var(--bg); color: var(--ink); line-height: 1.5; }
    .topbar { position: sticky; top: 0; z-index: 50; background: #0f172a; color: #f8fafc; padding: 12px 20px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; box-shadow: 0 2px 8px rgba(0,0,0,.15); }
    .topbar h1 { margin: 0; font-size: 16px; font-weight: 600; }
    .topbar .sub { font-size: 12px; color: #94a3b8; }
    .toolbar { display: flex; flex-wrap: wrap; gap: 8px; }
    .toolbar button { border: 1px solid #475569; background: #1e293b; color: #f8fafc; border-radius: 6px; padding: 5px 10px; font-size: 12px; cursor: pointer; }
    .toolbar button.active { background: #2563eb; border-color: #3b82f6; }
    .container { max-width: 1240px; margin: 16px auto 48px; padding: 0 16px; }
    .panel { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 14px 16px; margin-bottom: 14px; }
    .panel-ok { border-left: 4px solid #10b981; }
    .panel-warn { border-left: 4px solid #ef4444; }
    .panel-title { font-weight: 700; font-size: 14px; margin-bottom: 8px; color: var(--accent); }
    .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px; font-size: 13px; }
    .kpi { background: var(--read-bg); border: 1px solid var(--grid); border-radius: 6px; padding: 8px 10px; }
    .kpi .k { font-size: 11px; color: var(--muted); }
    .kpi .v { font-weight: 600; margin-top: 2px; word-break: break-all; }
    .meta-table { width: 100%; border-collapse: collapse; font-size: 13px; }
    .meta-table th, .meta-table td { border: 1px solid var(--grid); padding: 6px 8px; text-align: left; vertical-align: top; }
    .meta-table th { background: #f1f5f9; font-weight: 600; }
    .diff-before { background: #fff1f2; }
    .diff-after { background: #ecfdf5; font-weight: 600; }
    .ip-table-wrap { overflow-x: auto; margin: 6px 0; }
    .ip-table { width: 100%; border-collapse: collapse; table-layout: auto; background: #fff; font-size: 13px; }
    .ip-td { border: 1px solid #cbd5e1; padding: 6px 8px; vertical-align: middle; }
    .ip-h { margin: 10px 0 6px; color: var(--accent); }
    .ctrl-box { padding: 4px 6px; border-radius: 4px; border: 1px solid transparent; }
    .ctrl-edit { background: #fff; border-color: #e2e8f0; }
    .ctrl-read { background: var(--read-bg); }
    .ctrl-diff { background: var(--diff-bg) !important; border-color: var(--diff-bd) !important; }
    .ctrl-missing { background: var(--miss-bg) !important; border-color: var(--miss-bd) !important; }
    .ctrl-meta { display: flex; justify-content: space-between; align-items: center; gap: 6px; margin-bottom: 2px; }
    .ctrl-name { font-size: 10px; color: #94a3b8; }
    .ctrl-val { font-size: 13px; word-break: break-word; }
    .ctrl-help { font-size: 12px; color: #64748b; }
    .ctrl-btn { display: inline-block; padding: 2px 8px; border: 1px solid #94a3b8; border-radius: 4px; background: #f1f5f9; font-size: 12px; }
    .badge { display: inline-block; font-size: 10px; padding: 1px 5px; border-radius: 99px; margin-left: 3px; font-weight: 600; }
    .badge-req { background: #e0f2fe; color: #0369a1; }
    .badge-diff { background: #10b981; color: #fff; }
    .badge-miss { background: #ef4444; color: #fff; }
    .diff-prev { margin-top: 4px; font-size: 11px; color: #b91c1c; }
    .empty-val { color: #94a3b8; font-style: italic; }
    .file-chip { display: inline-block; margin: 2px 4px 2px 0; padding: 2px 7px; background: #eff6ff; border: 1px solid #bfdbfe; border-radius: 4px; color: #1d4ed8; text-decoration: none; font-size: 12px; }
    .file-meta { color: #64748b; font-size: 11px; }
    .issue-list { margin: 4px 0 0 18px; padding: 0; font-size: 13px; }
    [data-hidden-node="1"], .ctrl-hidden { display: none; }
    body.show-hidden [data-hidden-node="1"] { display: revert; opacity: .55; background: #f1f5f9; }
    body.show-hidden .ctrl-hidden { display: block; opacity: .65; }
    body.only-diff .ip-td:not(:has([data-diff="1"])) { opacity: .35; }
    @media print {
      .topbar, .toolbar { display: none !important; }
      body { background: #fff; }
      .container { max-width: none; margin: 0; padding: 0; }
      .panel { border: 1px solid #ccc; page-break-inside: avoid; }
    }
  </style>
</head>
<body>
  <header class="topbar">
    <div>
      <h1>${escapeHtml(title)} <span class="sub">(${escapeHtml(afterCompiled.stepName ?? afterCompiled.stepCode ?? "")})</span></h1>
      <div class="sub">stepId=${escapeHtml(afterCompiled.stepId)} · entryId=${escapeHtml(afterCompiled.entryId ?? "-")} · timestamp=${escapeHtml(String(afterCompiled.timestamp ?? "-"))} · 生成=${escapeHtml(input.generatedAt)} (${escapeHtml(input.sourceMode)})</div>
    </div>
    <div class="toolbar">
      <button type="button" id="btnAll" class="active" onclick="setMode('all')">全部视图</button>
      <button type="button" id="btnDiff" onclick="setMode('diff')">高亮变更 (${diffs.length})</button>
      <button type="button" onclick="toggleHidden()">显隐条件分支</button>
      <button type="button" onclick="downloadSnapshot()">下载留存 JSON</button>
      <button type="button" onclick="window.print()">打印 / 存 PDF</button>
    </div>
  </header>

  <main class="container">
    <section class="panel">
      <div class="panel-title">预提交状态与安全闸概览</div>
      <div class="kpi-grid">
        <div class="kpi"><div class="k">权限 (executable / withdrawable)</div><div class="v">${String(afterCompiled.permission.executable ?? false)} / ${String(afterCompiled.permission.withdrawable ?? false)}</div></div>
        <div class="kpi"><div class="k">可用动作</div><div class="v">${escapeHtml(afterCompiled.actions.map((a) => `${a.id}:${a.name}(${a.code})`).join(", ") || "无")}</div></div>
        <div class="kpi"><div class="k">预检 (readyToSave / readyToSubmit)</div><div class="v">${String(preflight.readyToSave)} / ${String(preflight.readyToSubmit)}</div></div>
        <div class="kpi"><div class="k">字段统计 (变更 / 缺失 / 可编辑 / 渲染)</div><div class="v">${diffs.length} / ${afterCompiled.stats.missingRequiredCount} / ${afterCompiled.stats.editableFields} / ${afterCompiled.stats.renderedFields}</div></div>
      </div>
    </section>

    ${issuesHtml}

    <section class="panel">
      <div class="panel-title">预提交变更对比 (Diff · ${diffs.length} 项)</div>
      <table class="meta-table">
        <thead><tr><th>字段名</th><th>中文标签</th><th>原值 (Before)</th><th>预提交新值 (After)</th></tr></thead>
        <tbody>${diffRowsHtml}</tbody>
      </table>
    </section>

    ${historyHtml}

    <section class="panel">
      <div class="panel-title">还原表单视图 (InfoPlus Views)</div>
      ${formBodyHtml}
    </section>
  </main>

  <script id="snapshot-data" type="application/json">${embeddedSnapshotJson}</script>
  <script>
    function setMode(mode) {
      document.body.classList.toggle('only-diff', mode === 'diff');
      document.getElementById('btnAll').classList.toggle('active', mode === 'all');
      document.getElementById('btnDiff').classList.toggle('active', mode === 'diff');
    }
    function toggleHidden() {
      document.body.classList.toggle('show-hidden');
    }
    function downloadSnapshot() {
      const text = document.getElementById('snapshot-data').textContent;
      const blob = new Blob([JSON.stringify(JSON.parse(text), null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'sjtu-form-${escapeHtml(afterCompiled.stepId)}-snapshot.json';
      a.click();
    }
  </script>
</body>
</html>`;
}
