import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { InfoPlusClient } from "../client/infoplus.js";
import { mergeHistory } from "../core/history-merger.js";
import { renderFormViewerHtml } from "../core/html-viewer.js";
import { ValidationError } from "../domain/errors.js";
import { parseStepId, type EntryId, type InstanceId, type StepId } from "../domain/ids.js";
import type { CompiledForm, FieldDiff, MergedHistory, RenderEntity } from "../domain/types.js";
import { applyPatchesToEntity, type FillPatchItem } from "./plan.js";

export interface ViewWorkflowOptions {
  readonly rawRenderFile?: string;
  readonly patches?: readonly FillPatchItem[];
  readonly linkage?: boolean;
  readonly forceLinkage?: boolean;
  readonly allowReadonly?: boolean;
  readonly includeHistory?: boolean;
  readonly outHtmlPath?: string;
  readonly archiveDir?: string;
  readonly noArchive?: boolean;
  readonly openInBrowser?: boolean;
  readonly cwd?: string;
}

export interface ViewWorkflowResult {
  readonly stepId: StepId;
  readonly entryId: EntryId | null;
  readonly instanceId: InstanceId | null;
  readonly instanceName: string | null;
  readonly sourceMode: "live" | "raw-file";
  readonly htmlPath: string;
  readonly snapshotJsonPath: string;
  readonly archivedHtmlPath: string | null;
  readonly archivedJsonPath: string | null;
  readonly diffsCount: number;
  readonly diffs: readonly FieldDiff[];
  readonly preflight: {
    readonly readyToSave: boolean;
    readonly readyToSubmit: boolean;
    readonly blockedReasons: readonly string[];
  };
  readonly stats: CompiledForm["stats"];
  readonly warnings: readonly string[];
}

export function getDefaultSnapshotArchiveDir(): string {
  const home = homedir() || process.cwd();
  return resolve(home, ".config", "sjtu-form", "snapshots");
}

function makeFileStamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function loadRawRenderEntity(
  rawFile: string,
  explicitStepInput?: string,
  cwd = process.cwd(),
): { readonly stepId: StepId; readonly entity: RenderEntity } {
  const resolved = resolve(cwd, rawFile);
  if (!existsSync(resolved)) {
    throw new ValidationError(`Raw render JSON file not found: ${resolved}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolved, "utf8"));
  } catch (err) {
    throw new ValidationError(
      `Invalid JSON in ${resolved}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const obj = parsed as { entity?: RenderEntity; entities?: readonly RenderEntity[] } & RenderEntity;
  const entity: RenderEntity | undefined = obj.entity ?? obj.entities?.[0] ?? (obj.fields ? obj : undefined);
  if (!entity || !entity.fields || !entity.step) {
    throw new ValidationError(`File ${resolved} is not a valid InfoPlus render entity JSON.`);
  }
  const stepRaw = explicitStepInput ?? String(entity.step.flowStepId ?? entity.step.stepId ?? "");
  const stepId = parseStepId(stepRaw);
  return { stepId, entity };
}

function openFileInDefaultBrowser(filePath: string): void {
  if (process.platform === "win32") {
    spawn("cmd", ["/c", "start", "", filePath], { detached: true, stdio: "ignore" }).unref();
  } else if (process.platform === "darwin") {
    spawn("open", [filePath], { detached: true, stdio: "ignore" }).unref();
  } else {
    spawn("xdg-open", [filePath], { detached: true, stdio: "ignore" }).unref();
  }
}

/**
 * Reconstructs the InfoPlus form as a standalone interactive HTML viewer with pre-submit
 * state, validation gates, and field-level diffs, persisting both HTML and JSON snapshots.
 */
export async function runViewWorkflow(
  infoplus: InfoPlusClient | undefined,
  rawStepInput: string | undefined,
  opts: ViewWorkflowOptions = {},
): Promise<ViewWorkflowResult> {
  const cwd = opts.cwd ?? process.cwd();
  let stepId: StepId;
  let entity: RenderEntity;
  let csrfToken: string | null = null;
  let sourceMode: "live" | "raw-file";
  const warnings: string[] = [];

  if (opts.rawRenderFile) {
    const loaded = loadRawRenderEntity(opts.rawRenderFile, rawStepInput, cwd);
    stepId = loaded.stepId;
    entity = loaded.entity;
    sourceMode = "raw-file";
  } else {
    if (!infoplus || !rawStepInput) {
      throw new ValidationError("Provide <stepId|uri> or --raw <render.json>.");
    }
    stepId = parseStepId(rawStepInput);
    const rendered = await infoplus.render(stepId);
    entity = rendered.entity;
    csrfToken = rendered.csrfToken;
    warnings.push(...rendered.warnings);
    sourceMode = "live";
  }

  const ctx = await applyPatchesToEntity({
    ...(sourceMode === "live" && infoplus ? { infoplus } : {}),
    stepId,
    entity,
    csrfToken,
    patches: opts.patches ?? [],
    ...(opts.linkage !== undefined ? { linkage: opts.linkage } : {}),
    ...(opts.forceLinkage !== undefined ? { forceLinkage: opts.forceLinkage } : {}),
    ...(opts.allowReadonly !== undefined ? { allowReadonly: opts.allowReadonly } : {}),
    initialWarnings: warnings,
  });

  const { beforeCompiled, afterCompiled, workingData, diffs } = ctx;
  let history: MergedHistory | null = null;

  if (opts.includeHistory !== false) {
    if (sourceMode === "live" && infoplus && afterCompiled.entryId) {
      try {
        const prog = await infoplus.progress(afterCompiled.entryId, stepId);
        ctx.warnings.push(...prog.warnings);
        history = mergeHistory(afterCompiled.entryId, prog.entries, afterCompiled);
      } catch (err) {
        ctx.warnings.push(
          `Progress fetch skipped: ${err instanceof Error ? err.message : String(err)}`,
        );
        history = mergeHistory(afterCompiled.entryId, [], afterCompiled);
      }
    } else {
      history = mergeHistory(afterCompiled.entryId, [], afterCompiled);
    }
  }

  const blockedReasons: string[] = [];
  if (afterCompiled.permission.executable === false) {
    blockedReasons.push("permission.executable is false");
  }
  if (!afterCompiled.actions.some((a) => a.visible)) {
    blockedReasons.push("no visible workflow action available");
  }
  for (const issue of afterCompiled.missingRequired) {
    blockedReasons.push(issue.message);
  }
  const preflight = {
    readyToSave: diffs.length > 0,
    readyToSubmit: blockedReasons.length === 0,
    blockedReasons,
  };

  const generatedAt = new Date().toISOString();
  const html = renderFormViewerHtml({
    entity,
    beforeCompiled,
    afterCompiled,
    beforeData: entity.data ?? {},
    afterData: workingData,
    diffs,
    history,
    preflight,
    generatedAt,
    sourceMode,
  });

  const snapshotPayload = {
    generatedAt,
    sourceMode,
    stepId: afterCompiled.stepId,
    entryId: afterCompiled.entryId,
    instanceId: afterCompiled.instanceId,
    instanceName: afterCompiled.instanceName,
    timestamp: afterCompiled.timestamp,
    permission: afterCompiled.permission,
    actions: afterCompiled.actions,
    preflight,
    stats: afterCompiled.stats,
    diffs,
    missingRequired: afterCompiled.missingRequired,
    history,
    formData: workingData,
  };

  const stamp = makeFileStamp();
  let archivedHtmlPath: string | null = null;
  let archivedJsonPath: string | null = null;

  if (!opts.noArchive) {
    const archiveDir = resolve(cwd, opts.archiveDir?.trim() || getDefaultSnapshotArchiveDir());
    mkdirSync(archiveDir, { recursive: true });
    archivedHtmlPath = join(archiveDir, `${stepId}-${stamp}.html`);
    archivedJsonPath = join(archiveDir, `${stepId}-${stamp}.snapshot.json`);
    writeFileSync(archivedHtmlPath, html, "utf8");
    writeFileSync(archivedJsonPath, `${JSON.stringify(snapshotPayload, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  }

  let htmlPath: string;
  let snapshotJsonPath: string;
  if (opts.outHtmlPath?.trim()) {
    htmlPath = resolve(cwd, opts.outHtmlPath.trim());
    snapshotJsonPath = htmlPath.replace(/\.html?$/i, "") + ".snapshot.json";
    mkdirSync(dirname(htmlPath), { recursive: true });
    writeFileSync(htmlPath, html, "utf8");
    writeFileSync(snapshotJsonPath, `${JSON.stringify(snapshotPayload, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  } else if (archivedHtmlPath && archivedJsonPath) {
    htmlPath = archivedHtmlPath;
    snapshotJsonPath = archivedJsonPath;
  } else {
    htmlPath = resolve(cwd, `sjtu-form-${stepId}-${stamp}.html`);
    snapshotJsonPath = resolve(cwd, `sjtu-form-${stepId}-${stamp}.snapshot.json`);
    writeFileSync(htmlPath, html, "utf8");
    writeFileSync(snapshotJsonPath, `${JSON.stringify(snapshotPayload, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  }

  if (opts.openInBrowser) {
    openFileInDefaultBrowser(htmlPath);
  }

  return {
    stepId: afterCompiled.stepId,
    entryId: afterCompiled.entryId,
    instanceId: afterCompiled.instanceId,
    instanceName: afterCompiled.instanceName,
    sourceMode,
    htmlPath,
    snapshotJsonPath,
    archivedHtmlPath,
    archivedJsonPath,
    diffsCount: diffs.length,
    diffs,
    preflight,
    stats: afterCompiled.stats,
    warnings: ctx.warnings,
  };
}
