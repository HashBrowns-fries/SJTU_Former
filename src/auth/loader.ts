import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { ConfigError } from "../domain/errors.js";
import { ORIGINS, type ServiceOrigin } from "../domain/types.js";
import { normalizeOrigin, RawCookieJar } from "./cookie-jar.js";

export interface LoadCookiesOptions {
  readonly cookieFile?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
}

const DEFAULT_COOKIE_FILENAMES = [
  ".sjtu-cookies.json",
  ".sjtu-cookies.txt",
  ".env.cookies",
];

function getDefaultCookiePaths(cwd: string): string[] {
  const paths: string[] = [];
  for (const name of DEFAULT_COOKIE_FILENAMES) {
    paths.push(resolve(cwd, name));
  }
  const home = homedir();
  if (home) {
    paths.push(resolve(home, ".config", "sjtu-form", "cookies.json"));
    paths.push(resolve(home, ".sjtu-form", "cookies.json"));
  }
  return paths;
}

function loadFromJson(jar: RawCookieJar, content: string, sourceLabel: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    throw new ConfigError(
      `Failed to parse cookie JSON file (${sourceLabel}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConfigError(`Cookie JSON file (${sourceLabel}) must be a JSON object keyed by domain/alias.`);
  }

  const record = parsed as Record<string, unknown>;
  // Also support wrapped `{ cookies: { ... } }`
  const root =
    record.cookies && typeof record.cookies === "object" && !Array.isArray(record.cookies)
      ? (record.cookies as Record<string, unknown>)
      : record;

  for (const [key, val] of Object.entries(root)) {
    const origin = normalizeOrigin(key);
    if (!origin) continue;
    if (typeof val === "string") {
      jar.setRawCookieHeader(origin, val, sourceLabel);
    } else if (val && typeof val === "object" && !Array.isArray(val)) {
      const pairs: Record<string, string> = {};
      for (const [ck, cv] of Object.entries(val as Record<string, unknown>)) {
        if (typeof cv === "string" && cv.length > 0) {
          pairs[ck] = cv;
        }
      }
      jar.setCookiePairs(origin, pairs, sourceLabel);
    }
  }
}

/**
 * Parses Netscape cookies.txt export format (7 tab-separated columns).
 * Keeps values verbatim without stripping quotes or `.tomcat` suffixes.
 */
function loadFromNetscapeTxt(jar: RawCookieJar, content: string, sourceLabel: string): void {
  const byOrigin = new Map<ServiceOrigin, Record<string, string>>();
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const cols = rawLine.split("\t");
    if (cols.length < 7) continue;
    const domain = (cols[0] ?? "").trim().replace(/^\./, "").toLowerCase();
    const name = (cols[5] ?? "").trim();
    const value = (cols[6] ?? "").replace(/\r$/, "");
    const origin = normalizeOrigin(domain);
    if (!origin || !name) continue;
    let map = byOrigin.get(origin);
    if (!map) {
      map = {};
      byOrigin.set(origin, map);
    }
    map[name] = value;
  }

  for (const [origin, pairs] of byOrigin.entries()) {
    jar.setCookiePairs(origin, pairs, sourceLabel);
  }
}

/**
 * Parses `.env` / `KEY=VALUE` lines without stripping internal single quotes
 * inside values like `SJTU_FORM_COOKIE="JSESSIONID=...; keepalive='...'"` or raw unquoted lines.
 */
function loadFromKeyValueFile(jar: RawCookieJar, content: string, sourceLabel: string): void {
  const envMap: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const cleaned = line.startsWith("export ") ? line.slice("export ".length).trim() : line;
    const eqIdx = cleaned.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = cleaned.slice(0, eqIdx).trim();
    let val = cleaned.slice(eqIdx + 1).trim();
    // Only unwrap outer double quotes if the entire value is double-quoted.
    // Do NOT strip single quotes globally because `keepalive` values legitimately start/end with `'`.
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1);
    }
    envMap[key] = val;
  }
  loadFromEnv(jar, envMap, sourceLabel);
}

function loadFromFile(jar: RawCookieJar, filePath: string): void {
  if (!existsSync(filePath)) {
    throw new ConfigError(`Cookie file not found: ${filePath}`);
  }
  const content = readFileSync(filePath, "utf8");
  const trimmed = content.trim();
  if (!trimmed) {
    throw new ConfigError(`Cookie file is empty: ${filePath}`);
  }

  const sourceLabel = `file:${filePath}`;
  if (trimmed.startsWith("{")) {
    loadFromJson(jar, content, sourceLabel);
    return;
  }
  // Heuristic: Netscape cookies.txt has `# Netscape HTTP Cookie File` or tab-delimited 7 columns
  if (
    trimmed.includes("Netscape HTTP Cookie File") ||
    trimmed.split(/\r?\n/).some((l) => !l.startsWith("#") && l.split("\t").length >= 7)
  ) {
    loadFromNetscapeTxt(jar, content, sourceLabel);
    return;
  }
  loadFromKeyValueFile(jar, content, sourceLabel);
}

function loadFromEnv(
  jar: RawCookieJar,
  env: Readonly<Record<string, string | undefined>>,
  sourcePrefix = "env",
): void {
  const directPairs: Array<[ServiceOrigin, string]> = [
    [ORIGINS.portal, "SJTU_MY_COOKIE"],
    [ORIGINS.form, "SJTU_FORM_COOKIE"],
    [ORIGINS.api, "SJTU_API_COOKIE"],
  ];

  for (const [origin, varName] of directPairs) {
    const val = env[varName];
    if (val && val.trim().length > 0) {
      jar.setRawCookieHeader(origin, val, `${sourcePrefix}:${varName}`);
    }
  }

  const splitMappings: Array<{ origin: ServiceOrigin; jsidKey: string; kaKey: string }> = [
    { origin: ORIGINS.portal, jsidKey: "SJTU_MY_JSESSIONID", kaKey: "SJTU_MY_KEEPALIVE" },
    { origin: ORIGINS.form, jsidKey: "SJTU_FORM_JSESSIONID", kaKey: "SJTU_FORM_KEEPALIVE" },
  ];

  for (const { origin, jsidKey, kaKey } of splitMappings) {
    const jsid = env[jsidKey]?.trim();
    const ka = env[kaKey]?.trim();
    if (jsid || ka) {
      const pairs: Record<string, string> = {};
      if (jsid) pairs.JSESSIONID = jsid;
      if (ka) pairs.keepalive = ka;
      jar.setCookiePairs(origin, pairs, `${sourcePrefix}:${jsidKey}/${kaKey}`);
    }
  }
}

/**
 * Loads session cookies from default files, `SJTU_COOKIE_FILE`, environment variables,
 * and an explicit `--cookie-file` flag (highest precedence).
 */
export function loadCookieJar(opts: LoadCookiesOptions = {}): RawCookieJar {
  const jar = new RawCookieJar();
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();

  // 1. Auto-discovered default file (lowest precedence)
  for (const candidate of getDefaultCookiePaths(cwd)) {
    if (existsSync(candidate)) {
      loadFromFile(jar, candidate);
      break;
    }
  }

  // 2. SJTU_COOKIE_FILE env path
  const envFile = env.SJTU_COOKIE_FILE?.trim();
  if (envFile) {
    loadFromFile(jar, resolve(cwd, envFile));
  }

  // 3. Direct env variables
  loadFromEnv(jar, env, "env");

  // 4. Explicit CLI --cookie-file flag (highest precedence)
  if (opts.cookieFile?.trim()) {
    loadFromFile(jar, resolve(cwd, opts.cookieFile.trim()));
  }

  return jar;
}
