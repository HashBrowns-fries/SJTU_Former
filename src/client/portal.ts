import { asEntryId, asInstanceId, parseStepId, type EntryId, type InstanceId } from "../domain/ids.js";
import {
  ORIGINS,
  type NormalizedTask,
  type PortalListResponse,
  type PortalTaskEntity,
  type TaskBucket,
} from "../domain/types.js";
import { OriginHttpClient } from "./http.js";

const PORTAL_BASE = `https://${ORIGINS.portal}`;

function toIsoSeconds(ts: number | undefined): string | null {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return null;
  return new Date(ts * 1000).toISOString();
}

export function normalizePortalTask(entity: PortalTaskEntity): NormalizedTask {
  const proc = entity.process;
  const uri = entity.uri ?? proc?.uri ?? null;

  let stepId = null;
  if (uri) {
    try {
      stepId = parseStepId(uri);
    } catch {
      stepId = null;
    }
  }

  let entryId: EntryId | null = null;
  if (proc?.entry !== undefined && proc.entry !== null && String(proc.entry).trim() !== "") {
    try {
      entryId = asEntryId(proc.entry);
    } catch {
      entryId = null;
    }
  }

  let instanceId: InstanceId | null = null;
  if (proc?.id) {
    try {
      instanceId = asInstanceId(proc.id);
    } catch {
      instanceId = null;
    }
  }

  const tags = proc?.tags
    ? proc.tags
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean)
    : [];

  return {
    stepId,
    entryId,
    instanceId,
    taskId: entity.id ?? null,
    taskCode: entity.code ?? null,
    taskName: entity.name ?? null,
    processName: proc?.name ?? null,
    processStatus: proc?.status ?? null,
    appCode: proc?.app?.code ?? null,
    appName: proc?.app?.name ?? null,
    department: proc?.app?.department ?? null,
    contact: proc?.app?.contact ?? null,
    ownerName: proc?.owner?.name ?? null,
    ownerAccount: proc?.owner?.account ?? null,
    assignTime: typeof entity.assignTime === "number" ? entity.assignTime : null,
    assignTimeIso: toIsoSeconds(entity.assignTime),
    tags,
    uri,
  };
}

export class PortalClient {
  private readonly http: OriginHttpClient;

  constructor(http: OriginHttpClient) {
    this.http = http;
  }

  async listProcesses(bucket: TaskBucket): Promise<{
    readonly bucket: TaskBucket;
    readonly total: number;
    readonly tasks: readonly NormalizedTask[];
    readonly warnings: readonly string[];
  }> {
    const url = `${PORTAL_BASE}/api/task/me/processes/${bucket}`;
    const res = await this.http.getJson<PortalListResponse>(ORIGINS.portal, url);
    const entities = res.data.entities ?? [];
    const tasks = entities.map(normalizePortalTask);
    return {
      bucket,
      total: res.data.total ?? tasks.length,
      tasks,
      warnings: res.warnings,
    };
  }

  async getProcessDetail(id: EntryId | InstanceId): Promise<{
    readonly raw: unknown;
    readonly warnings: readonly string[];
  }> {
    const url = `${PORTAL_BASE}/api/task/process/${encodeURIComponent(id)}`;
    const res = await this.http.getJson<{ errno: number; error?: string; entities?: readonly unknown[] }>(
      ORIGINS.portal,
      url,
    );
    return {
      raw: res.data,
      warnings: res.warnings,
    };
  }
}
