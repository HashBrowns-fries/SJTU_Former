import { ORIGINS, type ServiceOrigin } from "../domain/types.js";

export interface OriginSessionState {
  readonly origin: ServiceOrigin;
  rawCookieHeader: string | null;
  csrfToken: string | null;
  source: string | null;
}

export interface OriginHealthReport {
  readonly origin: ServiceOrigin;
  readonly configured: boolean;
  readonly source: string | null;
  readonly cookieNames: readonly string[];
  readonly hasCsrfToken: boolean;
  readonly warnings: readonly string[];
}

const KNOWN_ORIGINS = new Set<string>(Object.values(ORIGINS));

export function normalizeOrigin(input: string): ServiceOrigin | null {
  const key = input.trim().toLowerCase();
  if (key === "my" || key === "portal" || key === ORIGINS.portal) return ORIGINS.portal;
  if (key === "form" || key === "infoplus" || key === ORIGINS.form) return ORIGINS.form;
  if (key === "api" || key === "file" || key === ORIGINS.api) return ORIGINS.api;
  if (KNOWN_ORIGINS.has(key)) return key as ServiceOrigin;
  return null;
}

/**
 * Splits a raw Cookie header into `[name, rawValue]` pairs without trimming quotes
 * or decoding values (important for `.tomcatXXXX` suffixes and `'...'` keepalive values).
 */
export function parseRawCookiePairs(rawHeader: string): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (const segment of rawHeader.split(";")) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = trimmed.slice(0, eqIdx).trim();
    const value = trimmed.slice(eqIdx + 1).trim();
    if (name) {
      pairs.push([name, value]);
    }
  }
  return pairs;
}

/**
 * Isolates raw Cookie headers and CSRF tokens strictly per origin.
 * Never shares cookies across `my.sjtu.edu.cn` and `form.sjtu.edu.cn`,
 * and never re-serializes or mutates `JSESSIONID` / `keepalive` raw strings.
 */
export class RawCookieJar {
  private readonly sessions = new Map<ServiceOrigin, OriginSessionState>();

  constructor() {
    for (const origin of Object.values(ORIGINS)) {
      this.sessions.set(origin, {
        origin,
        rawCookieHeader: null,
        csrfToken: null,
        source: null,
      });
    }
  }

  setRawCookieHeader(origin: ServiceOrigin, rawHeader: string, source: string): void {
    const cleaned = rawHeader.trim().replace(/^Cookie:\s*/i, "");
    if (!cleaned) return;
    const state = this.getState(origin);
    state.rawCookieHeader = cleaned;
    state.source = source;
  }

  setCookiePairs(origin: ServiceOrigin, pairs: Readonly<Record<string, string>>, source: string): void {
    const parts: string[] = [];
    for (const [k, v] of Object.entries(pairs)) {
      if (k.trim() && v !== undefined && v !== "") {
        parts.push(`${k.trim()}=${v}`);
      }
    }
    if (parts.length > 0) {
      this.setRawCookieHeader(origin, parts.join("; "), source);
    }
  }

  getRawCookieHeader(origin: ServiceOrigin): string | null {
    return this.getState(origin).rawCookieHeader;
  }

  hasCookie(origin: ServiceOrigin): boolean {
    const header = this.getRawCookieHeader(origin);
    return header !== null && header.length > 0;
  }

  getCsrfToken(origin: ServiceOrigin): string | null {
    return this.getState(origin).csrfToken;
  }

  setCsrfToken(origin: ServiceOrigin, token: string | null): void {
    this.getState(origin).csrfToken = token;
  }

  /**
   * Inspects configured sessions without ever exposing secret cookie values.
   */
  inspect(): readonly OriginHealthReport[] {
    const reports: OriginHealthReport[] = [];
    for (const origin of Object.values(ORIGINS)) {
      const state = this.getState(origin);
      const raw = state.rawCookieHeader;
      const pairs = raw ? parseRawCookiePairs(raw) : [];
      const names = pairs.map(([n]) => n);
      const warnings: string[] = [];

      if (raw) {
        const jsession = pairs.find(([n]) => n === "JSESSIONID")?.[1];
        const keepalive = pairs.find(([n]) => n === "keepalive")?.[1];

        if (!jsession) {
          warnings.push("Missing JSESSIONID cookie.");
        } else if (origin === ORIGINS.form && !jsession.includes(".")) {
          warnings.push(
            "form.sjtu.edu.cn JSESSIONID has no '.tomcatXXXX' node suffix; verify it was not truncated.",
          );
        }

        if (!keepalive) {
          warnings.push("Missing keepalive cookie (session may expire sooner).");
        }
      }

      reports.push({
        origin,
        configured: raw !== null && raw.length > 0,
        source: state.source,
        cookieNames: names,
        hasCsrfToken: state.csrfToken !== null,
        warnings,
      });
    }
    return reports;
  }

  /**
   * Redacts raw cookie headers, cookie values, and CSRF tokens from arbitrary strings
   * before logging or surfacing errors.
   */
  redactSecrets(text: string): string {
    let out = text;
    for (const state of this.sessions.values()) {
      if (state.rawCookieHeader) {
        out = out.split(state.rawCookieHeader).join("[REDACTED_COOKIE]");
        for (const [, val] of parseRawCookiePairs(state.rawCookieHeader)) {
          if (val.length >= 6) {
            out = out.split(val).join("[REDACTED]");
          }
        }
      }
      if (state.csrfToken && state.csrfToken.length >= 6) {
        out = out.split(state.csrfToken).join("[REDACTED_CSRF]");
      }
    }
    out = out.replace(/(JSESSIONID|keepalive)=([^;\s]+)/gi, "$1=[REDACTED]");
    return out;
  }

  private getState(origin: ServiceOrigin): OriginSessionState {
    const state = this.sessions.get(origin);
    if (!state) {
      throw new Error(`Unsupported origin: ${origin}`);
    }
    return state;
  }
}
