import { ApiError, SessionExpiredError } from "../domain/errors.js";
import type { EntryId, StepId } from "../domain/ids.js";
import {
  ORIGINS,
  type CodeItem,
  type FormQueryContext,
  type ProgressEntry,
  type RenderEntity,
  type SuggestResponse,
} from "../domain/types.js";
import { OriginHttpClient } from "./http.js";

const FORM_BASE = `https://${ORIGINS.form}`;

const META_CSRF_RE_1 = /<meta\b[^>]*\bitemscope\s*=\s*["']csrfToken["'][^>]*\bcontent\s*=\s*["']([^"']+)["'][^>]*>/i;
const META_CSRF_RE_2 = /<meta\b[^>]*\bcontent\s*=\s*["']([^"']+)["'][^>]*\bitemscope\s*=\s*["']csrfToken["'][^>]*>/i;
const META_NAME_CSRF_RE = /<meta\b[^>]*\bname\s*=\s*["']csrfToken["'][^>]*\bcontent\s*=\s*["']([^"']+)["'][^>]*>/i;
const INLINE_CSRF_RE = /csrfToken["']?\s*[:=]\s*["']([A-Za-z0-9_+/=-]{12,})["']/;

export function extractCsrfTokenFromHtml(html: string): string | null {
  for (const re of [META_CSRF_RE_1, META_CSRF_RE_2, META_NAME_CSRF_RE, INLINE_CSRF_RE]) {
    const m = re.exec(html);
    if (m?.[1]) return m[1].trim();
  }
  return null;
}

export interface RenderFetchResult {
  readonly stepId: StepId;
  readonly entity: RenderEntity;
  readonly csrfToken: string | null;
  readonly warnings: readonly string[];
  readonly retriedCsrf: boolean;
}

export interface SuggestParams {
  readonly stepId: StepId;
  readonly queryContext: FormQueryContext;
  readonly code: string;
  readonly prefix?: string;
  readonly type?: "Code" | "User";
  readonly parent?: string;
  readonly isTopLevel?: boolean;
  readonly pageNo?: number;
  readonly pageSize?: number;
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly fieldId?: string;
}

export interface SuggestFetchResult {
  readonly code: string;
  readonly prefix: string;
  readonly total: number;
  readonly items: readonly CodeItem[];
  readonly warnings: readonly string[];
  readonly retriedCsrf: boolean;
}

export interface FieldChangeDelta {
  readonly fieldName: string;
  readonly fieldPath: string;
  readonly fieldValue: unknown;
  readonly fieldDisplayValue?: unknown;
}

export interface FieldChangingParams {
  readonly stepId: StepId;
  readonly queryContext: FormQueryContext;
  readonly formData: Readonly<Record<string, unknown>>;
  readonly fieldName: string;
  readonly fieldValue: unknown;
  readonly path: string;
  readonly boundFields: readonly string[];
}

export interface FieldChangingResult {
  readonly mode: "delta" | "snapshot";
  readonly deltas: readonly FieldChangeDelta[];
  readonly updatedFormData: Readonly<Record<string, unknown>> | null;
  readonly path: string;
  readonly distrust: boolean;
  readonly warnings: readonly string[];
  readonly retriedCsrf: boolean;
}

export interface SaveParams {
  readonly stepId: StepId;
  readonly queryContext: FormQueryContext;
  readonly formData: Readonly<Record<string, unknown>>;
  readonly formText: string;
  readonly boundFields: readonly string[];
  readonly timestamp: number;
  readonly remark?: string;
}

export interface SaveResult {
  readonly ok: boolean;
  readonly entities: readonly unknown[];
  readonly warnings: readonly string[];
  readonly retriedCsrf: boolean;
}

export interface DoActionParams {
  readonly stepId: StepId;
  readonly flowStepId: string;
  readonly queryContext: FormQueryContext;
  readonly actionId: number;
  readonly formData: Readonly<Record<string, unknown>>;
  readonly formText: string;
  readonly boundFields: readonly string[];
  readonly timestamp: number;
  readonly nextUsers?: Readonly<Record<string, readonly string[]>>;
  readonly remark?: string;
  readonly thing?: string;
}

export interface DoActionResult {
  readonly ok: boolean;
  readonly entities: readonly unknown[];
  readonly warnings: readonly string[];
  readonly retriedCsrf: boolean;
}
export interface ProgressFetchResult {
  readonly entryId: EntryId;
  readonly entries: readonly ProgressEntry[];
  readonly warnings: readonly string[];
  readonly retriedCsrf: boolean;
}

export class InfoPlusClient {
  private readonly http: OriginHttpClient;

  constructor(http: OriginHttpClient) {
    this.http = http;
  }

  /**
   * Step 1 of InfoPlus read flow: GET `/infoplus/form/{stepId}/render` HTML
   * solely to validate session & extract `<meta itemscope="csrfToken" content="...">`.
   */
  async fetchCsrfToken(stepId: StepId): Promise<string> {
    const url = `${FORM_BASE}/infoplus/form/${encodeURIComponent(stepId)}/render`;
    const { text } = await this.http.getText(ORIGINS.form, url);
    if (/jaccount/i.test(text) && !/csrfToken/i.test(text)) {
      throw new SessionExpiredError(
        ORIGINS.form,
        `Form render page for stepId ${stepId} returned a jaccount login page.`,
      );
    }
    const token = extractCsrfTokenFromHtml(text);
    if (!token) {
      throw new ApiError({
        origin: ORIGINS.form,
        message: `Could not locate csrfToken in HTML from ${url}.`,
        hint: "Verify that form.sjtu.edu.cn cookies are valid and the stepId is accessible.",
      });
    }
    this.http.getCookieJar().setCsrfToken(ORIGINS.form, token);
    return token;
  }

  /**
   * Step 2 of InfoPlus read flow: POST `/infoplus/interface/render`.
   * Returns the complete ~550KB form payload (`fields`, `data`, `views`, `actions`, `step`, `codes`, `permission`).
   */
  async render(
    stepId: StepId,
    opts?: {
      readonly instanceId?: string;
      readonly width?: number;
      readonly lang?: string;
      readonly rand?: number;
    },
  ): Promise<RenderFetchResult> {
    const url = `${FORM_BASE}/infoplus/interface/render`;
    const res = await this.http.postInfoPlusForm<RenderEntity>(
      ORIGINS.form,
      url,
      {
        stepId,
        instanceId: opts?.instanceId ?? "",
        admin: "false",
        rand: String(opts?.rand ?? Math.random()),
        width: String(opts?.width ?? 1200),
        lang: opts?.lang ?? "zh",
      },
      {
        includeCsrf: true,
        csrfProvider: () => this.fetchCsrfToken(stepId),
      },
    );

    const entity = res.data.entities?.[0];
    if (!entity) {
      throw new ApiError({
        origin: ORIGINS.form,
        message: `InfoPlus render returned empty entities[] for stepId ${stepId}.`,
      });
    }

    return {
      stepId,
      entity,
      csrfToken: this.http.getCookieJar().getCsrfToken(ORIGINS.form),
      warnings: res.warnings,
      retriedCsrf: res.retriedCsrf,
    };
  }

  /**
   * Fetches approval / workflow progress history for a numeric `EntryId` (NEVER `instanceId`).
   */
  async progress(
    entryId: EntryId,
    stepId: StepId,
    opts?: {
      readonly includingTop?: boolean;
      readonly lang?: string;
    },
  ): Promise<ProgressFetchResult> {
    const url = `${FORM_BASE}/infoplus/interface/instance/${encodeURIComponent(entryId)}/progress`;
    const res = await this.http.postInfoPlusForm<ProgressEntry>(
      ORIGINS.form,
      url,
      {
        stepId,
        includingTop: String(opts?.includingTop ?? true),
        lang: opts?.lang ?? "zh",
      },
      {
        includeCsrf: true,
        csrfProvider: () => this.fetchCsrfToken(stepId),
      },
    );

    return {
      entryId,
      entries: res.data.entities ?? [],
      warnings: res.warnings,
      retriedCsrf: res.retriedCsrf,
    };
  }

  /**
   * Read-only code table / suggester lookup (`POST /infoplus/interface/suggest`).
   * Requires `addFormParam` query params (`instanceId`, `stepId` = flowStepId, `entryId`, `workflowId`,
   * `fieldId` = UUID or "", `release`) and returns `{ total, items }` without an `errno` wrapper on success.
   */
  async suggest(params: SuggestParams): Promise<SuggestFetchResult> {
    const url = `${FORM_BASE}/infoplus/interface/suggest`;
    const prefix = params.prefix ?? "";
    const parent = params.parent ?? "";
    const isTopLevel = params.isTopLevel ?? parent.length === 0;
    const pageNo = params.pageNo ?? 0;
    const pageSize = params.pageSize ?? (prefix.length === 0 ? 65534 : 50);

    const formQuery: FormQueryContext = {
      ...params.queryContext,
      fieldId: params.fieldId ?? params.queryContext.fieldId ?? "",
    };

    const res = await this.http.postInfoPlusForm<unknown, SuggestResponse>(
      ORIGINS.form,
      url,
      {
        prefix,
        type: params.type ?? "Code",
        code: params.code,
        parent,
        isTopLevel: String(isTopLevel),
        pageNo: String(pageNo),
        pageSize: String(pageSize),
        rand: String(Math.random() * 999),
        settings: JSON.stringify(params.settings ?? {}),
      },
      {
        formQuery,
        includeCsrf: true,
        allowMissingErrno: true,
        csrfProvider: () => this.fetchCsrfToken(params.stepId),
      },
    );

    const items = Array.isArray(res.data.items) ? res.data.items : [];
    return {
      code: params.code,
      prefix,
      total: typeof res.data.total === "number" ? res.data.total : items.length,
      items,
      warnings: res.warnings,
      retriedCsrf: res.retriedCsrf,
    };
  }

  /**
   * Executes InfoPlus server-side field linkage (`POST /infoplus/interface/fieldChanging`).
   * Supports both response shapes observed in `render.min.js`:
   *   1) Incremental list of `{ fieldName, fieldPath, fieldValue, fieldDisplayValue }`
   *   2) Full `formData` JSON string in `entities[0]`, `path` in `entities[1]`, `"distrust"` in `entities[2]`.
   */
  async fieldChanging(params: FieldChangingParams): Promise<FieldChangingResult> {
    const url = `${FORM_BASE}/infoplus/interface/fieldChanging`;
    const serializedValue =
      typeof params.fieldValue === "string"
        ? params.fieldValue
        : params.fieldValue === null || params.fieldValue === undefined
          ? ""
          : JSON.stringify(params.fieldValue);

    const formQuery: FormQueryContext = {
      ...params.queryContext,
      fieldId: "",
    };

    const res = await this.http.postInfoPlusForm<unknown>(
      ORIGINS.form,
      url,
      {
        formData: JSON.stringify(params.formData),
        fieldName: params.fieldName,
        fieldValue: serializedValue,
        path: params.path,
        boundFields: params.boundFields.join(","),
      },
      {
        formQuery,
        includeCsrf: true,
        csrfProvider: () => this.fetchCsrfToken(params.stepId),
      },
    );

    const entities = res.data.entities ?? [];
    if (entities.length === 0) {
      return {
        mode: "delta",
        deltas: [],
        updatedFormData: null,
        path: params.path,
        distrust: false,
        warnings: res.warnings,
        retriedCsrf: res.retriedCsrf,
      };
    }

    const first = entities[0];
    if (first && typeof first === "object" && "fieldName" in first) {
      const deltas = entities
        .filter((e): e is FieldChangeDelta => Boolean(e && typeof e === "object" && "fieldName" in e))
        .map((e) => ({
          fieldName: String(e.fieldName),
          fieldPath: typeof e.fieldPath === "string" ? e.fieldPath : "",
          fieldValue: e.fieldValue,
          ...(e.fieldDisplayValue !== undefined ? { fieldDisplayValue: e.fieldDisplayValue } : {}),
        }));
      return {
        mode: "delta",
        deltas,
        updatedFormData: null,
        path: params.path,
        distrust: entities[2] === "distrust",
        warnings: res.warnings,
        retriedCsrf: res.retriedCsrf,
      };
    }

    let snapshot: Record<string, unknown> | null = null;
    if (typeof first === "string" && first.trim().startsWith("{")) {
      const parsed = JSON.parse(first) as Record<string, unknown>;
      delete parsed.entityIndex;
      snapshot = parsed;
    }

    return {
      mode: "snapshot",
      deltas: [],
      updatedFormData: snapshot,
      path: typeof entities[1] === "string" ? entities[1] : params.path,
      distrust: entities[2] === "distrust",
      warnings: res.warnings,
      retriedCsrf: res.retriedCsrf,
    };
  }

  // ============================================================================
  // Phase 3 Write Interfaces (Always invoke through PreflightGate in workflows/write.ts)
  // ============================================================================

  /**
   * Saves draft (`POST /infoplus/interface/save` with `addFormParam: true`).
   */
  async save(params: SaveParams): Promise<SaveResult> {
    const url = `${FORM_BASE}/infoplus/interface/save`;
    const formQuery: FormQueryContext = {
      ...params.queryContext,
      fieldId: "",
    };

    const res = await this.http.postInfoPlusForm<unknown>(
      ORIGINS.form,
      url,
      {
        formData: JSON.stringify(params.formData),
        formText: params.formText,
        remark: params.remark ?? "",
        timestamp: String(params.timestamp),
        rand: String(Math.random() * 999),
        boundFields: params.boundFields.join(","),
        lang: "zh",
      },
      {
        formQuery,
        includeCsrf: true,
        csrfProvider: () => this.fetchCsrfToken(params.stepId),
      },
    );

    return {
      ok: true,
      entities: res.data.entities ?? [],
      warnings: res.warnings,
      retriedCsrf: res.retriedCsrf,
    };
  }

  /**
   * Executes a workflow action (`POST /infoplus/interface/doAction`).
   * Audited permanently in InfoPlus `remarks[]`; never call directly without PreflightGate & confirmation.
   */
  async doAction(params: DoActionParams): Promise<DoActionResult> {
    const url = `${FORM_BASE}/infoplus/interface/doAction`;
    const formQuery: FormQueryContext = {
      ...params.queryContext,
      fieldId: "",
    };

    const body: Record<string, string> = {
      actionId: String(params.actionId),
      nextUsers: JSON.stringify(params.nextUsers ?? {}),
      formData: JSON.stringify(params.formData),
      formText: params.formText,
      remark: params.remark ?? "",
      stepId: params.flowStepId,
      timestamp: String(params.timestamp),
      boundFields: params.boundFields.join(","),
      rand: String(Math.random() * 999),
      lang: "zh",
    };
    if (params.thing !== undefined) {
      body.thing = params.thing;
    }

    const res = await this.http.postInfoPlusForm<unknown>(
      ORIGINS.form,
      url,
      body,
      {
        formQuery,
        includeCsrf: true,
        csrfProvider: () => this.fetchCsrfToken(params.stepId),
      },
    );

    return {
      ok: true,
      entities: res.data.entities ?? [],
      warnings: res.warnings,
      retriedCsrf: res.retriedCsrf,
    };
  }
}
