import { RawCookieJar } from "../auth/cookie-jar.js";
import { ApiError, ConfigError, SessionExpiredError } from "../domain/errors.js";
import type { FormQueryContext, InfoPlusResponse, ServiceOrigin } from "../domain/types.js";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface HttpResult<T> {
  readonly data: T;
  readonly warnings: readonly string[];
  readonly status: number;
  readonly retriedCsrf: boolean;
}

export interface HttpClientOptions {
  readonly jar: RawCookieJar;
  readonly fetchImpl?: FetchLike;
  readonly userAgent?: string;
}

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const LOGIN_REDIRECT_PATTERNS = [
  /jaccount\.sjtu\.edu\.cn/i,
  /\/infoplus\/login/i,
  /\/oauth2\/authorize/i,
];

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function buildUrlWithFormQuery(baseUrl: string, query?: Partial<FormQueryContext>): string {
  if (!query) return baseUrl;
  const url = new URL(baseUrl);
  // InfoPlus `addFormParam: true` puts these keys in URL query even when empty.
  const keys: Array<keyof FormQueryContext> = [
    "instanceId",
    "stepId",
    "entryId",
    "workflowId",
    "fieldId",
    "release",
  ];
  for (const key of keys) {
    const val = query[key];
    url.searchParams.set(key, val ?? "");
  }
  return url.toString();
}

function extractCsrfFrom10091(entities: readonly unknown[] | undefined): string | null {
  if (!entities || entities.length === 0) return null;
  const first = entities[0];
  if (typeof first === "string" && first.trim().length > 0) {
    return first.trim();
  }
  if (first && typeof first === "object" && "csrfToken" in first) {
    const token = (first as { csrfToken?: unknown }).csrfToken;
    if (typeof token === "string" && token.trim().length > 0) {
      return token.trim();
    }
  }
  return null;
}

export class OriginHttpClient {
  private readonly jar: RawCookieJar;
  private readonly fetchImpl: FetchLike;
  private readonly userAgent: string;

  constructor(opts: HttpClientOptions) {
    this.jar = opts.jar;
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.userAgent = opts.userAgent ?? DEFAULT_UA;
  }

  getCookieJar(): RawCookieJar {
    return this.jar;
  }

  private requireCookieHeader(origin: ServiceOrigin): string {
    const cookie = this.jar.getRawCookieHeader(origin);
    if (!cookie) {
      throw new ConfigError(
        `No cookies configured for origin "${origin}".`,
        `Set ${origin === "my.sjtu.edu.cn" ? "SJTU_MY_COOKIE" : origin === "form.sjtu.edu.cn" ? "SJTU_FORM_COOKIE" : "SJTU_API_COOKIE"} or provide --cookie-file.`,
      );
    }
    return cookie;
  }

  private async rawRequest(
    origin: ServiceOrigin,
    url: string,
    init: RequestInit,
  ): Promise<Response> {
    const cookie = this.requireCookieHeader(origin);
    const headers = new Headers(init.headers);
    headers.set("Cookie", cookie);
    headers.set("User-Agent", this.userAgent);

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        ...init,
        headers,
        redirect: "manual",
      });
    } catch (err) {
      const msg = this.jar.redactSecrets(err instanceof Error ? err.message : String(err));
      throw new ApiError({
        origin,
        message: `Network request failed for ${url}: ${msg}`,
        retryable: true,
      });
    }

    if (isRedirectStatus(res.status)) {
      const location = res.headers.get("location") ?? "";
      if (LOGIN_REDIRECT_PATTERNS.some((re) => re.test(location)) || location.length > 0) {
        throw new SessionExpiredError(
          origin,
          `Session expired or unauthenticated for ${origin} (HTTP ${res.status} redirect to ${location || "login"}).`,
        );
      }
    }

    if (res.status === 401 || res.status === 403) {
      throw new SessionExpiredError(origin, `HTTP ${res.status} from ${origin} at ${url}.`);
    }

    return res;
  }

  async getText(origin: ServiceOrigin, url: string): Promise<{ text: string; status: number }> {
    const res = await this.rawRequest(origin, url, { method: "GET" });
    const text = await res.text();
    if (!res.ok) {
      throw new ApiError({
        origin,
        message: `HTTP ${res.status} GET ${url}: ${this.jar.redactSecrets(text.slice(0, 200))}`,
      });
    }
    return { text, status: res.status };
  }

  async getJson<T extends { errno: number; error?: string; ecode?: string }>(
    origin: ServiceOrigin,
    url: string,
  ): Promise<HttpResult<T>> {
    const res = await this.rawRequest(origin, url, {
      method: "GET",
      headers: { Accept: "application/json, text/plain, */*" },
    });
    const text = await res.text();
    const parsed = this.parseJsonPayload<T>(origin, url, res.status, text);
    return this.handleErrno(origin, url, res.status, parsed, false);
  }

  /**
   * Sends a form-urlencoded POST to InfoPlus with automatic `addFormParam` query injection
   * and single-flight CSRF `10091` retry (extracts fresh token from `entities[0]` and retries once).
   */
  async postInfoPlusForm<T, R extends { errno?: number; ecode?: string; error?: string; entities?: readonly T[] } = InfoPlusResponse<T>>(
    origin: ServiceOrigin,
    baseUrl: string,
    bodyParams: Record<string, string>,
    opts?: {
      readonly formQuery?: Partial<FormQueryContext>;
      readonly includeCsrf?: boolean;
      readonly csrfProvider?: () => Promise<string>;
      readonly allowMissingErrno?: boolean;
    },
  ): Promise<HttpResult<R>> {
    const targetUrl = buildUrlWithFormQuery(baseUrl, opts?.formQuery);
    const includeCsrf = opts?.includeCsrf ?? true;

    const sendOnce = async (csrfToken: string | null): Promise<{ status: number; json: R }> => {
      const form = new URLSearchParams();
      for (const [k, v] of Object.entries(bodyParams)) {
        form.set(k, v);
      }
      if (includeCsrf && csrfToken) {
        form.set("csrfToken", csrfToken);
      }

      const res = await this.rawRequest(origin, targetUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
          Accept: "application/json, text/javascript, */*; q=0.01",
          "X-Requested-With": "XMLHttpRequest",
        },
        body: form.toString(),
      });
      const text = await res.text();
      const json = this.parseJsonPayload<R>(origin, targetUrl, res.status, text);
      return { status: res.status, json };
    };

    let token = includeCsrf ? this.jar.getCsrfToken(origin) : null;
    if (includeCsrf && !token && opts?.csrfProvider) {
      token = await opts.csrfProvider();
      this.jar.setCsrfToken(origin, token);
    }

    const first = await sendOnce(token);
    if (first.json.errno === 10091) {
      const freshToken = extractCsrfFrom10091(first.json.entities);
      if (!freshToken) {
        throw new ApiError({
          origin,
          errno: 10091,
          ecode: first.json.ecode ?? "SAFETY_PROTECTION_CSRF",
          message: `CSRF validation failed (10091) at ${targetUrl} and response did not include a replacement token.`,
        });
      }
      this.jar.setCsrfToken(origin, freshToken);
      const second = await sendOnce(freshToken);
      return this.handleErrno(origin, targetUrl, second.status, second.json, true, opts?.allowMissingErrno);
    }

    return this.handleErrno(origin, targetUrl, first.status, first.json, false, opts?.allowMissingErrno);
  }

  /**
   * Sends a `multipart/form-data` POST (used by InfoPlus FineUploader `/infoplus/interface/attachment`).
   */
  async postMultipart<T>(
    origin: ServiceOrigin,
    url: string,
    formData: FormData,
  ): Promise<{ readonly data: T; readonly status: number }> {
    const res = await this.rawRequest(origin, url, {
      method: "POST",
      headers: {
        Accept: "application/json, text/plain, */*",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: formData,
    });
    const text = await res.text();
    const data = this.parseJsonPayload<T>(origin, url, res.status, text);
    if (!res.ok) {
      throw new ApiError({
        origin,
        message: `HTTP ${res.status} POST ${url}: ${this.jar.redactSecrets(text.slice(0, 200))}`,
      });
    }
    return { data, status: res.status };
  }

  private parseJsonPayload<T>(origin: ServiceOrigin, url: string, status: number, text: string): T {
    const trimmed = text.trim();
    if (trimmed.startsWith("<")) {
      if (LOGIN_REDIRECT_PATTERNS.some((re) => re.test(trimmed)) || /jaccount/i.test(trimmed)) {
        throw new SessionExpiredError(origin, `Received HTML login page instead of JSON from ${url}.`);
      }
      throw new ApiError({
        origin,
        message: `Expected JSON from ${url} (HTTP ${status}), got HTML/XML: ${this.jar.redactSecrets(trimmed.slice(0, 160))}`,
      });
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ApiError({
        origin,
        message: `Invalid JSON response from ${url} (HTTP ${status}): ${this.jar.redactSecrets(trimmed.slice(0, 160))}`,
      });
    }
  }

  private handleErrno<T extends { errno?: number; ecode?: string; error?: string }>(
    origin: ServiceOrigin,
    url: string,
    status: number,
    payload: T,
    retriedCsrf: boolean,
    allowMissingErrno = false,
  ): HttpResult<T> {
    const warnings: string[] = [];
    if (payload.errno === 0 || (allowMissingErrno && payload.errno === undefined)) {
      return { data: payload, warnings, status, retriedCsrf };
    }
    if (payload.errno === 9999) {
      warnings.push(
        `Partial timeout (errno 9999) from ${url}: ${payload.error ?? "partial upstream timeout"}`,
      );
      return { data: payload, warnings, status, retriedCsrf };
    }
    if (payload.ecode === "USER_LOGIN_REQUIRED") {
      throw new SessionExpiredError(origin, `InfoPlus reported USER_LOGIN_REQUIRED at ${url}.`);
    }
    throw new ApiError({
      origin,
      ...(payload.errno !== undefined ? { errno: payload.errno } : {}),
      ...(payload.ecode !== undefined ? { ecode: payload.ecode } : {}),
      message: `API error ${payload.errno ?? "unknown"}${payload.ecode ? ` (${payload.ecode})` : ""} at ${url}: ${this.jar.redactSecrets(payload.error ?? "Unknown error")}`,
    });
  }
}
