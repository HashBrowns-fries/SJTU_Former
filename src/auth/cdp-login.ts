import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { ApiError, ConfigError, ValidationError } from "../domain/errors.js";
import { ORIGINS, type ServiceOrigin } from "../domain/types.js";
import { RawCookieJar } from "./cookie-jar.js";

export interface CdpCookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path?: string;
  readonly expires?: number;
  readonly httpOnly?: boolean;
  readonly secure?: boolean;
}

export interface CdpTargetInfo {
  readonly id: string;
  readonly type: string;
  readonly title?: string;
  readonly url?: string;
  readonly webSocketDebuggerUrl?: string;
}

export interface CdpLoginOptions {
  readonly outFile?: string;
  readonly browserPath?: string;
  readonly profileDir?: string;
  readonly cdpUrl?: string;
  readonly stepId?: string;
  readonly timeoutMs?: number;
  readonly keepOpen?: boolean;
  readonly onProgress?: (message: string) => void;
}

export interface CdpLoginResult {
  readonly outFile: string;
  readonly browserUsed: string;
  readonly profileDir: string | null;
  readonly capturedOrigins: readonly ServiceOrigin[];
  readonly discoveredStepId: string | null;
  readonly warnings: readonly string[];
}

const DEFAULT_BROWSER_CANDIDATES_WIN = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
];

const DEFAULT_BROWSER_CANDIDATES_POSIX = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/microsoft-edge",
];

export function findBrowserExecutable(explicitPath?: string): string {
  if (explicitPath?.trim()) {
    const resolved = resolve(explicitPath.trim());
    if (!existsSync(resolved)) {
      throw new ConfigError(`Browser executable not found at: ${resolved}`);
    }
    return resolved;
  }

  const candidates: string[] = [];
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      candidates.push(resolve(localAppData, "Google", "Chrome", "Application", "chrome.exe"));
      candidates.push(resolve(localAppData, "Microsoft", "Edge", "Application", "msedge.exe"));
    }
    candidates.push(...DEFAULT_BROWSER_CANDIDATES_WIN);
  } else {
    candidates.push(...DEFAULT_BROWSER_CANDIDATES_POSIX);
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  throw new ConfigError(
    "Could not locate Chrome or Edge executable automatically.",
    "Pass --browser <path> or launch Chrome manually with --remote-debugging-port=9222 and pass --cdp-url http://127.0.0.1:9222.",
  );
}

export function getDefaultCdpProfileDir(): string {
  const home = homedir() || process.cwd();
  return resolve(home, ".config", "sjtu-form", "cdp-profile");
}

async function allocateFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Failed to allocate TCP port.")));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Filters CDP cookies strictly to host-matching cookies for a given SJTU origin,
 * preserving raw values verbatim (e.g. `.tomcatXXXX` and `'...'`).
 */
export function extractOriginCookiePairs(
  cookies: readonly CdpCookie[],
  origin: ServiceOrigin,
): Record<string, string> {
  const pairs: Record<string, string> = {};
  const dotted = `.${origin}`;
  for (const c of cookies) {
    const dom = c.domain.trim().toLowerCase();
    if (dom !== origin && dom !== dotted) continue;
    if (!c.name || c.value === undefined || c.value === "") continue;
    pairs[c.name] = c.value;
  }
  return pairs;
}

export function hasPortalSessionCookies(pairs: Readonly<Record<string, string>>): boolean {
  return Boolean(pairs.JSESSIONID);
}

export function hasFormSessionCookies(pairs: Readonly<Record<string, string>>): boolean {
  return Boolean(pairs.JSESSIONID);
}

/**
 * Minimal zero-dependency CDP JSON-RPC client over Node 24's built-in WebSocket.
 */
export class CdpClient {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();
  private readonly eventListeners = new Set<(method: string, params: Record<string, unknown>) => void>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    this.ws.addEventListener("message", (event) => {
      const raw = typeof event.data === "string" ? event.data : String(event.data);
      let msg: {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
        error?: { message?: string; code?: number };
      };
      try {
        msg = JSON.parse(raw) as typeof msg;
      } catch {
        return;
      }
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(`CDP error ${msg.error.code ?? ""}: ${msg.error.message ?? "unknown"}`));
          } else {
            entry.resolve(msg.result);
          }
        }
      } else if (typeof msg.method === "string") {
        const params = msg.params ?? {};
        for (const listener of this.eventListeners) {
          listener(msg.method, params);
        }
      }
    });

    this.ws.addEventListener("close", () => {
      for (const [, entry] of this.pending) {
        entry.reject(new Error("CDP WebSocket closed."));
      }
      this.pending.clear();
    });
  }

  static async connect(wsUrl: string): Promise<CdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolveConn, rejectConn) => {
      const onOpen = () => {
        ws.removeEventListener("error", onErr);
        resolveConn();
      };
      const onErr = () => {
        ws.removeEventListener("open", onOpen);
        rejectConn(new Error(`Failed to connect to CDP WebSocket: ${wsUrl}`));
      };
      ws.addEventListener("open", onOpen, { once: true });
      ws.addEventListener("error", onErr, { once: true });
    });
    return new CdpClient(ws);
  }

  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, ...(params ? { params } : {}) });
    return new Promise<T>((resolveMsg, rejectMsg) => {
      this.pending.set(id, {
        resolve: (v) => resolveMsg(v as T),
        reject: rejectMsg,
      });
      this.ws.send(payload);
    });
  }

  onEvent(listener: (method: string, params: Record<string, unknown>) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function fetchCdpTargets(cdpHttpBase: string): Promise<readonly CdpTargetInfo[]> {
  const res = await fetch(`${cdpHttpBase}/json/list`);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${cdpHttpBase}/json/list`);
  }
  return (await res.json()) as readonly CdpTargetInfo[];
}

async function waitForCdpEndpoint(cdpHttpBase: string, timeoutMs = 15000): Promise<CdpTargetInfo> {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "timeout";
  while (Date.now() < deadline) {
    try {
      const targets = await fetchCdpTargets(cdpHttpBase);
      const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
      if (page) return page;
      lastErr = "no page target found yet";
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await sleep(250);
  }
  throw new ApiError({
    origin: ORIGINS.portal,
    message: `Timed out waiting for Chrome DevTools endpoint at ${cdpHttpBase}: ${lastErr}`,
  });
}

async function tryDiscoverStepIdFromPage(cdp: CdpClient): Promise<{
  readonly authenticated: boolean;
  readonly stepId: string | null;
}> {
  try {
    const res = await cdp.send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
      expression: `(async () => {
        try {
          if (location.hostname !== 'my.sjtu.edu.cn') {
            return { authenticated: false, stepId: null };
          }
          for (const bucket of ['todo', 'doing', 'completed']) {
            const r = await fetch('/api/task/me/processes/' + bucket, { credentials: 'include' });
            if (!r.ok) continue;
            const text = await r.text();
            if (text.trim().startsWith('<')) return { authenticated: false, stepId: null };
            const j = JSON.parse(text);
            if (j.errno !== 0 && j.errno !== 9999) continue;
            const list = Array.isArray(j.entities) ? j.entities : [];
            for (const item of list) {
              const uri = (item && (item.uri || (item.process && item.process.uri))) || '';
              const m = /\\/infoplus\\/form\\/(\\d+)/i.exec(uri);
              if (m && m[1]) return { authenticated: true, stepId: m[1] };
            }
            if (bucket === 'todo') {
              // Authenticated even if todo is empty; keep checking doing/completed for a stepId
              continue;
            }
            return { authenticated: true, stepId: null };
          }
          return { authenticated: false, stepId: null };
        } catch {
          return { authenticated: false, stepId: null };
        }
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    const val = res.result?.value as { authenticated?: unknown; stepId?: unknown } | undefined;
    return {
      authenticated: val?.authenticated === true,
      stepId: typeof val?.stepId === "string" && /^\d+$/.test(val.stepId) ? val.stepId : null,
    };
  } catch {
    return { authenticated: false, stepId: null };
  }
}

async function getCurrentHostname(cdp: CdpClient): Promise<string> {
  try {
    const res = await cdp.send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
      expression: "location.hostname",
      returnByValue: true,
    });
    return typeof res.result?.value === "string" ? res.result.value.toLowerCase() : "";
  } catch {
    return "";
  }
}

/**
 * Launches (or attaches to) an isolated Chromium browser via CDP, lets the user complete
 * jaccount login interactively, triggers OAuth2 handshakes on both `my.sjtu.edu.cn` and
 * `form.sjtu.edu.cn`, and writes the raw cookies into `outFile`.
 */
export async function runCdpLogin(opts: CdpLoginOptions = {}): Promise<CdpLoginResult> {
  const outFile = resolve(process.cwd(), opts.outFile?.trim() || ".sjtu-cookies.json");
  const timeoutMs = opts.timeoutMs ?? 180_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 5000) {
    throw new ValidationError(`Invalid timeoutMs: ${timeoutMs}`);
  }

  let child: ChildProcess | null = null;
  let cdpHttpBase: string;
  let browserUsed = "external-cdp";
  let profileDir: string | null = null;

  if (opts.cdpUrl?.trim()) {
    cdpHttpBase = opts.cdpUrl.trim().replace(/\/+$/, "");
  } else {
    browserUsed = findBrowserExecutable(opts.browserPath);
    profileDir = resolve(opts.profileDir?.trim() || getDefaultCdpProfileDir());
    mkdirSync(profileDir, { recursive: true });
    const port = await allocateFreePort();
    cdpHttpBase = `http://127.0.0.1:${port}`;

    opts.onProgress?.(`Launching browser (${browserUsed}) with isolated profile: ${profileDir}`);
    child = spawn(
      browserUsed,
      [
        `--remote-debugging-port=${port}`,
        "--remote-allow-origins=*",
        `--user-data-dir=${profileDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "https://my.sjtu.edu.cn/ui/task/",
      ],
      {
        stdio: "ignore",
        detached: false,
      },
    );
  }

  let cdp: CdpClient | null = null;
  try {
    const target = await waitForCdpEndpoint(cdpHttpBase);
    if (!target.webSocketDebuggerUrl) {
      throw new ApiError({
        origin: ORIGINS.portal,
        message: "Browser page target did not expose webSocketDebuggerUrl.",
      });
    }

    cdp = await CdpClient.connect(target.webSocketDebuggerUrl);
    await cdp.send("Network.enable");
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");

    if (opts.cdpUrl?.trim()) {
      await cdp.send("Page.navigate", { url: "https://my.sjtu.edu.cn/ui/task/" });
    }

    opts.onProgress?.("Waiting for jaccount login on my.sjtu.edu.cn in the browser window...");

    const deadline = Date.now() + timeoutMs;
    let portalPairs: Record<string, string> = {};
    let formPairs: Record<string, string> = {};
    let apiPairs: Record<string, string> = {};
    let navigatedToForm = false;
    let discoveredStepId: string | null = opts.stepId ?? null;
    let portalReadyAnnounced = false;

    while (Date.now() < deadline) {
      if (child && child.exitCode !== null) {
        throw new ConfigError(
          `Browser process exited (code ${child.exitCode}) before login completed.`,
        );
      }

      const cookieRes = await cdp.send<{ cookies?: readonly CdpCookie[] }>("Network.getAllCookies");
      const allCookies = cookieRes.cookies ?? [];

      portalPairs = extractOriginCookiePairs(allCookies, ORIGINS.portal);
      formPairs = extractOriginCookiePairs(allCookies, ORIGINS.form);
      apiPairs = extractOriginCookiePairs(allCookies, ORIGINS.api);

      if (!navigatedToForm && hasPortalSessionCookies(portalPairs)) {
        const probe = await tryDiscoverStepIdFromPage(cdp);
        if (probe.authenticated) {
          if (!portalReadyAnnounced) {
            portalReadyAnnounced = true;
            opts.onProgress?.("my.sjtu.edu.cn session verified! Establishing form.sjtu.edu.cn session...");
          }
          if (!discoveredStepId && probe.stepId) {
            discoveredStepId = probe.stepId;
          }
          const formUrl = discoveredStepId
            ? `https://form.sjtu.edu.cn/infoplus/form/${discoveredStepId}/render`
            : `https://form.sjtu.edu.cn/infoplus/login?retUrl=${encodeURIComponent("https://form.sjtu.edu.cn/infoplus/")}`;
          navigatedToForm = true;
          await cdp.send("Page.navigate", { url: formUrl });
        }
      }

      if (navigatedToForm && hasPortalSessionCookies(portalPairs) && hasFormSessionCookies(formPairs)) {
        const host = await getCurrentHostname(cdp);
        if (host === ORIGINS.form) {
          // Give InfoPlus a brief moment to finish setting keepalive alongside JSESSIONID
          if (formPairs.keepalive || Date.now() + 2000 >= deadline) {
            break;
          }
          await sleep(500);
          const recheck = await cdp.send<{ cookies?: readonly CdpCookie[] }>("Network.getAllCookies");
          formPairs = extractOriginCookiePairs(recheck.cookies ?? [], ORIGINS.form);
          apiPairs = extractOriginCookiePairs(recheck.cookies ?? [], ORIGINS.api);
          if (formPairs.keepalive) break;
        }
      }

      await sleep(750);
    }

    if (!hasPortalSessionCookies(portalPairs) || !hasFormSessionCookies(formPairs)) {
      throw new ApiError({
        origin: !hasPortalSessionCookies(portalPairs) ? ORIGINS.portal : ORIGINS.form,
        message: `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for both my.sjtu.edu.cn and form.sjtu.edu.cn cookies.`,
        hint: "Complete login in the opened browser window, or pass --timeout <seconds> / --step <stepId>.",
      });
    }

    const jar = new RawCookieJar();
    jar.setCookiePairs(ORIGINS.portal, portalPairs, `file:${outFile}`);
    jar.setCookiePairs(ORIGINS.form, formPairs, `file:${outFile}`);
    if (Object.keys(apiPairs).length > 0) {
      jar.setCookiePairs(ORIGINS.api, apiPairs, `file:${outFile}`);
    }

    const payload: Record<string, string> = {
      [ORIGINS.portal]: jar.getRawCookieHeader(ORIGINS.portal) ?? "",
      [ORIGINS.form]: jar.getRawCookieHeader(ORIGINS.form) ?? "",
    };
    const apiHeader = jar.getRawCookieHeader(ORIGINS.api);
    if (apiHeader) {
      payload[ORIGINS.api] = apiHeader;
    }

    mkdirSync(dirname(outFile), { recursive: true });
    writeFileSync(outFile, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });

    const reports = jar.inspect();
    const warnings: string[] = [];
    const capturedOrigins: ServiceOrigin[] = [];
    for (const r of reports) {
      if (r.configured) capturedOrigins.push(r.origin);
      for (const w of r.warnings) warnings.push(`[${r.origin}] ${w}`);
    }

    return {
      outFile,
      browserUsed,
      profileDir,
      capturedOrigins,
      discoveredStepId,
      warnings,
    };
  } finally {
    cdp?.close();
    if (child && !opts.keepOpen && child.exitCode === null) {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
  }
}
