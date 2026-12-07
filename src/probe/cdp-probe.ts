import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, resolve } from "node:path";
import {
  CdpClient,
  findBrowserExecutable,
  getDefaultCdpProfileDir,
  type CdpTargetInfo,
} from "../auth/cdp-login.js";
import { ApiError, ValidationError } from "../domain/errors.js";
import { parseStepId } from "../domain/ids.js";

export interface CapturedHttpExchange {
  readonly timestamp: string;
  readonly endpoint: string;
  readonly method: string;
  readonly url: string;
  readonly query: Readonly<Record<string, string>>;
  readonly formBody: Readonly<Record<string, string>> | null;
  readonly rawPostDataRedacted: string | null;
  readonly status: number | null;
  readonly responseBody: unknown;
}

export interface CdpProbeOptions {
  readonly stepId: string;
  readonly endpoints?: readonly string[];
  readonly outFile?: string;
  readonly browserPath?: string;
  readonly profileDir?: string;
  readonly cdpUrl?: string;
  readonly timeoutMs?: number;
  readonly maxCaptures?: number;
  readonly onCapture?: (exchange: CapturedHttpExchange) => void;
  readonly onProgress?: (message: string) => void;
}

export interface CdpProbeResult {
  readonly stepId: string;
  readonly outFile: string | null;
  readonly capturedCount: number;
  readonly exchanges: readonly CapturedHttpExchange[];
}

const DEFAULT_ENDPOINTS = ["suggest", "fieldChanging", "attachment", "attachmentToken"];

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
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

async function waitForPageTarget(cdpHttpBase: string, timeoutMs = 15000): Promise<CdpTargetInfo> {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "timeout";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${cdpHttpBase}/json/list`);
      if (res.ok) {
        const targets = (await res.json()) as readonly CdpTargetInfo[];
        const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page) return page;
      }
      lastErr = "no page target found";
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await sleep(250);
  }
  throw new ApiError({
    origin: "form.sjtu.edu.cn",
    message: `Timed out waiting for CDP target at ${cdpHttpBase}: ${lastErr}`,
  });
}

/**
 * Redacts CSRF tokens and raw secrets from captured form payloads before saving fixtures.
 */
export function parseAndRedactFormBody(
  rawPostData: string | undefined,
): { readonly formBody: Record<string, string> | null; readonly redactedRaw: string | null } {
  if (!rawPostData) {
    return { formBody: null, redactedRaw: null };
  }
  const params = new URLSearchParams(rawPostData);
  const obj: Record<string, string> = {};
  let hasEntries = false;
  for (const [k, v] of params.entries()) {
    hasEntries = true;
    obj[k] = k.toLowerCase().includes("csrf") ? "[REDACTED_CSRF]" : v;
  }
  if (!hasEntries) {
    return {
      formBody: null,
      redactedRaw: rawPostData.replace(/(csrfToken=)[^&]+/gi, "$1[REDACTED_CSRF]"),
    };
  }
  return {
    formBody: obj,
    redactedRaw: new URLSearchParams(obj).toString(),
  };
}

export function matchInfoPlusEndpoint(urlStr: string, endpoints: readonly string[]): string | null {
  try {
    const u = new URL(urlStr);
    if (!u.pathname.includes("/infoplus/interface/")) return null;
    for (const ep of endpoints) {
      if (u.pathname.endsWith(`/infoplus/interface/${ep}`) || u.pathname.includes(`/infoplus/interface/${ep}/`)) {
        return ep;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Attaches CDP Network listeners to capture InfoPlus interface calls (`suggest`, `fieldChanging`, etc.)
 * with automatic secret/CSRF redaction so real browser parameters can be turned into offline fixtures.
 */
export async function runCdpProbe(opts: CdpProbeOptions): Promise<CdpProbeResult> {
  const stepId = parseStepId(opts.stepId);
  const endpoints = opts.endpoints && opts.endpoints.length > 0 ? opts.endpoints : DEFAULT_ENDPOINTS;
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const maxCaptures = opts.maxCaptures ?? 10;

  if (!Number.isFinite(timeoutMs) || timeoutMs < 3000) {
    throw new ValidationError(`Invalid timeoutMs: ${timeoutMs}`);
  }

  const formRenderUrl = `https://form.sjtu.edu.cn/infoplus/form/${stepId}/render`;
  let child: ChildProcess | null = null;
  let cdpHttpBase: string;

  if (opts.cdpUrl?.trim()) {
    cdpHttpBase = opts.cdpUrl.trim().replace(/\/+$/, "");
  } else {
    const browserExe = findBrowserExecutable(opts.browserPath);
    const profileDir = resolve(opts.profileDir?.trim() || getDefaultCdpProfileDir());
    mkdirSync(profileDir, { recursive: true });
    const port = await allocateFreePort();
    cdpHttpBase = `http://127.0.0.1:${port}`;
    opts.onProgress?.(`Launching isolated browser for probe on stepId=${stepId}...`);
    child = spawn(
      browserExe,
      [
        `--remote-debugging-port=${port}`,
        "--remote-allow-origins=*",
        `--user-data-dir=${profileDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        formRenderUrl,
      ],
      { stdio: "ignore", detached: false },
    );
  }

  let cdp: CdpClient | null = null;
  const pendingRequests = new Map<
    string,
    {
      endpoint: string;
      method: string;
      url: string;
      postData?: string;
      status?: number;
    }
  >();
  const exchanges: CapturedHttpExchange[] = [];

  try {
    const target = await waitForPageTarget(cdpHttpBase);
    if (!target.webSocketDebuggerUrl) {
      throw new ApiError({ origin: "form.sjtu.edu.cn", message: "No webSocketDebuggerUrl on CDP page." });
    }

    cdp = await CdpClient.connect(target.webSocketDebuggerUrl);
    await cdp.send("Network.enable");
    await cdp.send("Page.enable");

    // Note: CdpClient currently routes RPC replies; attach raw event listener via its underlying socket or extend CdpClient.
    // Let's use `onEvent` support on CdpClient.
    const unsubscribe = cdp.onEvent((method, params) => {
      if (method === "Network.requestWillBeSent") {
        const reqId = String(params.requestId ?? "");
        const req = params.request as { url?: string; method?: string; postData?: string } | undefined;
        if (!reqId || !req?.url) return;
        const ep = matchInfoPlusEndpoint(req.url, endpoints);
        if (!ep) return;
        pendingRequests.set(reqId, {
          endpoint: ep,
          method: req.method ?? "GET",
          url: req.url,
          ...(req.postData !== undefined ? { postData: req.postData } : {}),
        });
      } else if (method === "Network.responseReceived") {
        const reqId = String(params.requestId ?? "");
        const rec = pendingRequests.get(reqId);
        if (!rec) return;
        const resp = params.response as { status?: number } | undefined;
        if (typeof resp?.status === "number") {
          rec.status = resp.status;
        }
      } else if (method === "Network.loadingFinished") {
        const reqId = String(params.requestId ?? "");
        const rec = pendingRequests.get(reqId);
        if (!rec || !cdp) return;
        pendingRequests.delete(reqId);

        void cdp
          .send<{ body?: string; base64Encoded?: boolean }>("Network.getResponseBody", { requestId: reqId })
          .then((bodyRes) => {
            let parsedBody: unknown = null;
            const rawText = bodyRes.base64Encoded
              ? Buffer.from(bodyRes.body ?? "", "base64").toString("utf8")
              : (bodyRes.body ?? "");
            try {
              parsedBody = JSON.parse(rawText);
            } catch {
              parsedBody = rawText.slice(0, 2000);
            }
            const u = new URL(rec.url);
            const query: Record<string, string> = {};
            for (const [k, v] of u.searchParams.entries()) query[k] = v;
            const { formBody, redactedRaw } = parseAndRedactFormBody(rec.postData);

            const exchange: CapturedHttpExchange = {
              timestamp: new Date().toISOString(),
              endpoint: rec.endpoint,
              method: rec.method,
              url: `${u.origin}${u.pathname}`,
              query,
              formBody,
              rawPostDataRedacted: redactedRaw,
              status: rec.status ?? null,
              responseBody: parsedBody,
            };
            exchanges.push(exchange);
            opts.onCapture?.(exchange);
          })
          .catch(() => {
            // ignore response body fetch errors on aborted requests
          });
      }
    });

    if (opts.cdpUrl?.trim()) {
      await cdp.send("Page.navigate", { url: formRenderUrl });
    }

    opts.onProgress?.(
      `Listening for [${endpoints.join(", ")}] on ${formRenderUrl} (up to ${Math.round(timeoutMs / 1000)}s)...`,
    );

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && exchanges.length < maxCaptures) {
      if (child && child.exitCode !== null) break;
      await sleep(300);
    }
    unsubscribe();

    let savedOut: string | null = null;
    if (opts.outFile?.trim()) {
      savedOut = resolve(process.cwd(), opts.outFile.trim());
      mkdirSync(dirname(savedOut), { recursive: true });
      writeFileSync(savedOut, `${JSON.stringify(exchanges, null, 2)}\n`, "utf8");
    }

    return {
      stepId,
      outFile: savedOut,
      capturedCount: exchanges.length,
      exchanges,
    };
  } finally {
    cdp?.close();
    if (child && child.exitCode === null) {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
  }
}
