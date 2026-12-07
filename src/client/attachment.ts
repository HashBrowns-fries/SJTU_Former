import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { OriginHttpClient } from "./http.js";
import { ApiError } from "../domain/errors.js";
import type { StepId } from "../domain/ids.js";
import { ORIGINS, type FormQueryContext } from "../domain/types.js";

const FORM_BASE = `https://${ORIGINS.form}`;

/**
 * Builds the exact FineUploader attachment upload endpoint observed in `render.min.js`:
 * `/infoplus/interface/attachment?stepId=<flowStepId>&field=<fieldName>&instanceId=...&workflowId=...&release=...`
 */
export function buildAttachmentUploadUrl(queryContext: FormQueryContext, fieldName: string): string {
  const u = new URL(`${FORM_BASE}/infoplus/interface/attachment`);
  u.searchParams.set("stepId", queryContext.stepId || "-1");
  u.searchParams.set("field", fieldName);
  if (queryContext.instanceId) u.searchParams.set("instanceId", queryContext.instanceId);
  if (queryContext.workflowId && queryContext.workflowId !== "null") {
    u.searchParams.set("workflowId", queryContext.workflowId);
  }
  if (queryContext.release) u.searchParams.set("release", queryContext.release);
  return u.toString();
}

export interface AttachmentTokenResult {
  readonly token: string;
  readonly expireIn: number | null;
  readonly signedUrl: string;
  readonly warnings: readonly string[];
}

export interface UploadedAttachmentInfo {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly uri: string;
  readonly mime: string;
  readonly createTime: number;
}

export interface FineUploaderResponse {
  readonly success?: boolean;
  readonly error?: string;
  readonly infoPlusFile?: UploadedAttachmentInfo;
}

export class AttachmentClient {
  constructor(private readonly http: OriginHttpClient) {}

  /**
   * Requests a short-lived `access_token` for `fileSecure` attachments
   * (`POST /infoplus/interface/attachmentToken`, `addFormParam: true`, `{ field, fileUri }`).
   */
  async getSecureFileAccessToken(opts: {
    readonly stepId: StepId;
    readonly queryContext: FormQueryContext;
    readonly fieldName: string;
    readonly fileUri: string;
    readonly csrfProvider: () => Promise<string>;
  }): Promise<AttachmentTokenResult> {
    const url = `${FORM_BASE}/infoplus/interface/attachmentToken`;
    const res = await this.http.postInfoPlusForm<string | { token?: string; expireIn?: number }>(
      ORIGINS.form,
      url,
      {
        field: opts.fieldName,
        fileUri: opts.fileUri,
      },
      {
        formQuery: { ...opts.queryContext, fieldId: "" },
        includeCsrf: true,
        csrfProvider: opts.csrfProvider,
      },
    );

    const first = res.data.entities?.[0];
    let token = "";
    let expireIn: number | null = null;
    if (typeof first === "string") {
      token = first;
    } else if (first && typeof first === "object" && typeof first.token === "string") {
      token = first.token;
      expireIn = typeof first.expireIn === "number" ? first.expireIn : null;
    }

    if (!token) {
      throw new ApiError({
        origin: ORIGINS.form,
        message: `attachmentToken returned empty token for field ${opts.fieldName}.`,
      });
    }

    const sep = opts.fileUri.includes("?") ? "&" : "?";
    return {
      token,
      expireIn,
      signedUrl: `${opts.fileUri}${sep}access_token=${encodeURIComponent(token)}`,
      warnings: res.warnings,
    };
  }

  /**
   * Uploads a local file to InfoPlus FineUploader endpoint (`/infoplus/interface/attachment`).
   * Returns `infoPlusFile` descriptor ready to serialize into `formData[fieldName]`.
   */
  async uploadAttachment(params: {
    readonly queryContext: FormQueryContext;
    readonly fieldName: string;
    readonly filePath: string;
    readonly mimeType?: string;
    readonly csrfToken?: string | null;
  }): Promise<UploadedAttachmentInfo> {
    const url = buildAttachmentUploadUrl(params.queryContext, params.fieldName);
    const bytes = readFileSync(params.filePath);
    const fileName = basename(params.filePath);
    const form = new FormData();
    form.set("qquuid", randomUUID());
    form.set("qqfilename", fileName);
    form.set("qqtotalfilesize", String(bytes.byteLength));
    if (params.csrfToken) {
      form.set("csrfToken", params.csrfToken);
    }
    form.set("qqfile", new Blob([bytes], { type: params.mimeType ?? "application/octet-stream" }), fileName);

    const { data } = await this.http.postMultipart<FineUploaderResponse>(ORIGINS.form, url, form);
    if (!data.success || !data.infoPlusFile) {
      throw new ApiError({
        origin: ORIGINS.form,
        message: `Attachment upload failed for "${fileName}": ${data.error ?? "missing infoPlusFile in response"}`,
      });
    }
    return data.infoPlusFile;
  }
}
