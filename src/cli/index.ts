#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runCdpLogin } from "../auth/cdp-login.js";
import { loadCookieJar } from "../auth/loader.js";
import { runCdpProbe } from "../probe/cdp-probe.js";
import { loadPatchFile, parseSetArguments, runFillDryRun } from "../workflows/plan.js";
import { runViewWorkflow } from "../workflows/view.js";
import { runSaveWorkflow, runSubmitWorkflow, runUploadWorkflow } from "../workflows/write.js";
import { AttachmentClient } from "../client/attachment.js";
import { OriginHttpClient } from "../client/http.js";
import { InfoPlusClient } from "../client/infoplus.js";
import { PortalClient } from "../client/portal.js";
import { EXIT_CODES, SjtuFormError, ValidationError } from "../domain/errors.js";
import { parseStepId } from "../domain/ids.js";
import type { TaskBucket } from "../domain/types.js";
import {
  runAuthCheck,
  runHistory,
  runListTasks,
  runProcessDetail,
  runQueryFields,
  runShowForm,
  runSuggest,
} from "../workflows/read.js";
import {
  formatAuthCheckText,
  formatAuthLoginText,
  formatFieldsText,
  formatFillPlanText,
  formatJsonError,
  formatJsonSuccess,
  formatSaveText,
  formatShowFormText,
  formatSubmitText,
  formatSuggestText,
  formatTasksText,
  formatUploadText,
  formatViewText,
} from "./formatter.js";

const CAPABILITIES = {
  name: "sjtu-form",
  version: "0.3.0",
  mode: "phase-3-guarded-write",
  auth: {
    envVars: [
      "SJTU_MY_COOKIE",
      "SJTU_FORM_COOKIE",
      "SJTU_API_COOKIE",
      "SJTU_MY_JSESSIONID",
      "SJTU_MY_KEEPALIVE",
      "SJTU_FORM_JSESSIONID",
      "SJTU_FORM_KEEPALIVE",
      "SJTU_COOKIE_FILE",
      "SJTU_FORM_OUTPUT",
    ],
    cookieFileFlag: "--cookie-file <path>",
    supportedFileFormats: ["json", "netscape-cookies-txt", "dotenv"],
  },
  exitCodes: EXIT_CODES,
  commands: [
    {
      name: "auth login",
      args: "[--out <path>] [--browser <path>] [--profile-dir <path>] [--cdp-url <url>] [--step <id>] [--timeout <sec>] [--keep-open]",
      readOnly: true,
    },
    { name: "auth check", args: "[--verify] [--step <stepId>]", readOnly: true },
    { name: "todo", args: "", readOnly: true },
    { name: "doing", args: "", readOnly: true },
    { name: "completed", args: "", readOnly: true },
    { name: "cc", args: "", readOnly: true },
    { name: "process", args: "<entryId|instanceId>", readOnly: true },
    { name: "show", args: "<stepId|uri> [--no-history] [--save-raw <path>]", readOnly: true },
    {
      name: "fields",
      args: "<stepId|uri> [--editable] [--missing] [--empty] [--all] [--group <kw>] [--search <kw>] [--field <name>] [--limit <n>]",
      readOnly: true,
    },
    { name: "history", args: "<stepId|uri> [--entry <entryId>]", readOnly: true },
    {
      name: "suggest",
      args: "<stepId|uri> [--field <name> | --code <codeType>] [--prefix <kw>] [--parent <id>] [--page <n>] [--limit <n>] [--type Code|User]",
      readOnly: true,
    },
    {
      name: "fill",
      args: "<stepId|uri> [--patch <file.json>] [--set field=val]... [--dry-run] [--linkage] [--force-linkage] [--allow-readonly]",
      readOnly: true,
    },
    {
      name: "view",
      args: "[<stepId|uri>] [--raw <render.json>] [--patch <file.json>] [--set field=val]... [--linkage] [--out <file.html>] [--archive-dir <dir>] [--no-archive] [--no-history] [--open]",
      readOnly: true,
    },
    {
      name: "save",
      args: "<stepId|uri> [--patch <file.json>] [--set field=val]... [--linkage] [--remark <text>] [--allow-empty-diff] [--skip-progress-check] [--audit-log <path>] --yes",
      readOnly: false,
    },
    {
      name: "submit",
      args: "<stepId|uri> [--action <id|code>] [--patch <file.json>] [--set field=val]... [--linkage] [--next-users <json>] [--remark <text>] [--skip-progress-check] [--audit-log <path>] --yes",
      readOnly: false,
    },
    {
      name: "upload",
      args: "<stepId|uri> --field <fieldName> --file <localPath> [--mime <mimeType>] [--audit-log <path>] --yes",
      readOnly: false,
    },
    {
      name: "probe",
      args: "<stepId|uri> [--endpoints <list>] [--out <path>] [--cdp-url <url>] [--timeout <sec>] [--max <n>]",
      readOnly: true,
    },
    { name: "capabilities", args: "", readOnly: true },
  ],
} as const;

const HELP_TEXT = `sjtu-form — AI-Agent-friendly read-only CLI for SJTU Portal & InfoPlus (Phase 1)

Usage:
  sjtu-form <command> [args] [options]

Commands:
  auth login [options]                 Launch isolated Chrome/Edge via CDP to capture cookies
  auth check [--verify] [--step <id>]  Inspect configured cookies (never prints secrets)
  todo | doing | completed | cc        List portal tasks with normalized stepId/entryId
  process <entryId|instanceId>         Fetch raw portal process detail
  show <stepId|uri>                    Distilled form overview, permissions, actions & history
  fields <stepId|uri>                  Query compiled form fields (default: rendered in view)
  history <stepId|uri>                 Fetch progress log & in-form approval/rejection remarks
  suggest <stepId|uri>                 Query code table / suggester options (--field or --code)
  fill <stepId|uri>                    Encode patch, resolve codes & preview dry-run diffs
  view [<stepId|uri>]                  Generate standalone HTML table viewer + snapshot archive
  save <stepId|uri> --yes              Save draft via PreflightGate + RenderSession + audit log
  submit <stepId|uri> --yes            Execute workflow action (doAction) with strict gates
  upload <stepId|uri> --yes            Upload attachment via InfoPlus FineUploader endpoint
  probe <stepId|uri>                   Capture live suggest/fieldChanging calls via CDP
  capabilities                         Print machine-readable CLI schema (for AI Agents)

Global Options:
  --json                               Output deterministic JSON envelope { ok, command, data, warnings }
  --cookie-file <path>                 Load cookies from JSON / cookies.txt / .env file
  -h, --help                           Show this help

Fields Filter Options:
  --editable                           Only editable fields in current step view
  --missing                            Only empty required fields (visible & editable)
  --empty                              Only empty fields
  --all                                Include unrendered dictionary fields (default: rendered only)
  --group <keyword>                    Filter by groupName substring
  --search <keyword>                   Search name, label, description, or current value
  --field <exactName>                  Inspect a single field by exact name
  --limit <n>                          Limit number of returned fields

Exit Codes:
  0  Success (check warnings[] for errno 9999 partial timeouts)
  1  API or runtime error
  2  Invalid CLI usage or arguments
  3  Auth missing or session expired (302 login / USER_LOGIN_REQUIRED)
  4  Permission denied (10005 ACCESS_DENIED)
`;

export interface CliRuntimeOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function buildRuntime(cookieFile?: string, runtimeOpts?: CliRuntimeOptions) {
  const jar = loadCookieJar({
    ...(cookieFile ? { cookieFile } : {}),
    ...(runtimeOpts?.cwd ? { cwd: runtimeOpts.cwd } : {}),
    ...(runtimeOpts?.env ? { env: runtimeOpts.env } : {}),
  });
  const http = new OriginHttpClient({ jar });
  const portal = new PortalClient(http);
  const infoplus = new InfoPlusClient(http);
  const attachment = new AttachmentClient(http);
  return { jar, http, portal, infoplus, attachment };
}

export async function runCli(
  argv: readonly string[],
  runtimeOpts?: CliRuntimeOptions,
): Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}> {
  const env = runtimeOpts?.env ?? process.env;
  let jsonMode = (env.SJTU_FORM_OUTPUT ?? "").toLowerCase() === "json";
  let commandLabel = "sjtu-form";

  try {
    const parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        "cookie-file": { type: "string" },
        out: { type: "string" },
        browser: { type: "string" },
        "profile-dir": { type: "string" },
        "cdp-url": { type: "string" },
        timeout: { type: "string" },
        "keep-open": { type: "boolean", default: false },
        verify: { type: "boolean", default: false },
        step: { type: "string" },
        "no-history": { type: "boolean", default: false },
        "save-raw": { type: "string" },
        editable: { type: "boolean", default: false },
        missing: { type: "boolean", default: false },
        empty: { type: "boolean", default: false },
        all: { type: "boolean", default: false },
        group: { type: "string" },
        search: { type: "string" },
        field: { type: "string" },
        limit: { type: "string" },
        entry: { type: "string" },
        endpoints: { type: "string" },
        max: { type: "string" },
        code: { type: "string" },
        prefix: { type: "string" },
        parent: { type: "string" },
        page: { type: "string" },
        type: { type: "string" },
        patch: { type: "string" },
        set: { type: "string", multiple: true },
        "dry-run": { type: "boolean", default: true },
        linkage: { type: "boolean", default: false },
        "force-linkage": { type: "boolean", default: false },
        "allow-readonly": { type: "boolean", default: false },
        yes: { type: "boolean", default: false },
        remark: { type: "string" },
        action: { type: "string" },
        "next-users": { type: "string" },
        "allow-empty-diff": { type: "boolean", default: false },
        "skip-progress-check": { type: "boolean", default: false },
        "audit-log": { type: "string" },
        file: { type: "string" },
        mime: { type: "string" },
        raw: { type: "string" },
        "archive-dir": { type: "string" },
        "no-archive": { type: "boolean", default: false },
        open: { type: "boolean", default: false },
      },
    });

    if (parsed.values.json) {
      jsonMode = true;
    }

    const pos = parsed.positionals;
    if (parsed.values.help || pos.length === 0) {
      if (jsonMode && pos.length === 0) {
        return {
          exitCode: EXIT_CODES.OK,
          stdout: formatJsonSuccess("help", CAPABILITIES),
          stderr: "",
        };
      }
      return { exitCode: EXIT_CODES.OK, stdout: HELP_TEXT, stderr: "" };
    }

    const cmd = pos[0]!;
    commandLabel = cmd;
    const cookieFile = parsed.values["cookie-file"];

    if (cmd === "capabilities") {
      return {
        exitCode: EXIT_CODES.OK,
        stdout: jsonMode ? formatJsonSuccess("capabilities", CAPABILITIES) : JSON.stringify(CAPABILITIES, null, 2),
        stderr: "",
      };
    }

    if (cmd === "auth") {
      const sub = pos[1] ?? "check";
      commandLabel = `auth ${sub}`;
      if (sub === "login") {
        let timeoutMs: number | undefined;
        if (parsed.values.timeout !== undefined) {
          const sec = Number(parsed.values.timeout);
          if (!Number.isFinite(sec) || sec < 5) {
            throw new ValidationError(`Invalid --timeout "${parsed.values.timeout}": expected seconds >= 5.`);
          }
          timeoutMs = Math.round(sec * 1000);
        }
        const outFile = parsed.values.out ?? cookieFile;
        const stepOpt = parsed.values.step ? parseStepId(parsed.values.step) : undefined;
        const result = await runCdpLogin({
          ...(outFile ? { outFile } : {}),
          ...(parsed.values.browser ? { browserPath: parsed.values.browser } : {}),
          ...(parsed.values["profile-dir"] ? { profileDir: parsed.values["profile-dir"] } : {}),
          ...(parsed.values["cdp-url"] ? { cdpUrl: parsed.values["cdp-url"] } : {}),
          ...(stepOpt ? { stepId: stepOpt } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          keepOpen: parsed.values["keep-open"],
          ...(!jsonMode ? { onProgress: (msg: string) => process.stderr.write(`[auth login] ${msg}\n`) } : {}),
        });
        return {
          exitCode: EXIT_CODES.OK,
          stdout: jsonMode ? formatJsonSuccess(commandLabel, result, result.warnings) : formatAuthLoginText(result),
          stderr: "",
        };
      }
      if (sub !== "check") {
        throw new ValidationError(`Unknown auth subcommand "${sub}". Expected "auth login" or "auth check".`);
      }
      const { jar, portal, infoplus } = buildRuntime(cookieFile, runtimeOpts);
      const stepOpt = parsed.values.step ? parseStepId(parsed.values.step) : undefined;
      const { result, warnings } = await runAuthCheck(jar, {
        verify: parsed.values.verify,
        ...(stepOpt !== undefined ? { stepId: stepOpt } : {}),
        portal,
        infoplus,
      });
      return {
        exitCode: EXIT_CODES.OK,
        stdout: jsonMode
          ? formatJsonSuccess(commandLabel, result, warnings)
          : formatAuthCheckText(result, warnings),
        stderr: "",
      };
    }

    if (cmd === "todo" || cmd === "doing" || cmd === "completed" || cmd === "cc") {
      const { portal } = buildRuntime(cookieFile, runtimeOpts);
      const res = await runListTasks(portal, cmd as TaskBucket);
      return {
        exitCode: EXIT_CODES.OK,
        stdout: jsonMode
          ? formatJsonSuccess(cmd, res, res.warnings)
          : formatTasksText(res.bucket, res.total, res.tasks, res.warnings),
        stderr: "",
      };
    }

    if (cmd === "process") {
      const id = pos[1];
      if (!id) throw new ValidationError("Usage: sjtu-form process <entryId|instanceId>");
      const { portal } = buildRuntime(cookieFile, runtimeOpts);
      const res = await runProcessDetail(portal, id);
      return {
        exitCode: EXIT_CODES.OK,
        stdout: jsonMode
          ? formatJsonSuccess("process", res.raw, res.warnings)
          : JSON.stringify(res.raw, null, 2),
        stderr: "",
      };
    }

    if (cmd === "show") {
      const target = pos[1];
      if (!target) throw new ValidationError("Usage: sjtu-form show <stepId|uri>");
      const { infoplus } = buildRuntime(cookieFile, runtimeOpts);
      const res = await runShowForm(infoplus, target, {
        includeHistory: !parsed.values["no-history"],
        ...(parsed.values["save-raw"] ? { saveRawPath: parsed.values["save-raw"] } : {}),
      });
      return {
        exitCode: EXIT_CODES.OK,
        stdout: jsonMode
          ? formatJsonSuccess("show", { form: res.form, history: res.history, rawSavedTo: res.rawSavedTo }, res.warnings)
          : formatShowFormText(res),
        stderr: "",
      };
    }

    if (cmd === "fields") {
      const target = pos[1];
      if (!target) throw new ValidationError("Usage: sjtu-form fields <stepId|uri>");
      let limitNum: number | undefined;
      if (parsed.values.limit !== undefined) {
        limitNum = Number(parsed.values.limit);
        if (!Number.isInteger(limitNum) || limitNum <= 0) {
          throw new ValidationError(`Invalid --limit "${parsed.values.limit}": expected positive integer.`);
        }
      }
      const { infoplus } = buildRuntime(cookieFile, runtimeOpts);
      const res = await runQueryFields(infoplus, target, {
        editableOnly: parsed.values.editable,
        missingOnly: parsed.values.missing,
        emptyOnly: parsed.values.empty,
        includeUnrendered: parsed.values.all,
        ...(parsed.values.group !== undefined ? { groupQuery: parsed.values.group } : {}),
        ...(parsed.values.search !== undefined ? { searchQuery: parsed.values.search } : {}),
        ...(parsed.values.field !== undefined ? { exactField: parsed.values.field } : {}),
        ...(limitNum !== undefined ? { limit: limitNum } : {}),
      });
      return {
        exitCode: EXIT_CODES.OK,
        stdout: jsonMode ? formatJsonSuccess("fields", res, res.warnings) : formatFieldsText(res),
        stderr: "",
      };
    }

    if (cmd === "history") {
      const target = pos[1];
      if (!target) throw new ValidationError("Usage: sjtu-form history <stepId|uri> [--entry <entryId>]");
      const { infoplus } = buildRuntime(cookieFile, runtimeOpts);
      const res = await runHistory(infoplus, target, parsed.values.entry);
      return {
        exitCode: EXIT_CODES.OK,
        stdout: jsonMode
          ? formatJsonSuccess("history", res.history, res.warnings)
          : JSON.stringify(res.history, null, 2),
        stderr: "",
      };
    }

    if (cmd === "suggest") {
      const target = pos[1];
      if (!target) {
        throw new ValidationError(
          "Usage: sjtu-form suggest <stepId|uri> [--field <name> | --code <codeType>] [--prefix <kw>]",
        );
      }
      let pageNo: number | undefined;
      if (parsed.values.page !== undefined) {
        pageNo = Number(parsed.values.page);
        if (!Number.isInteger(pageNo) || pageNo < 0) {
          throw new ValidationError(`Invalid --page "${parsed.values.page}": expected integer >= 0.`);
        }
      }
      let pageSize: number | undefined;
      if (parsed.values.limit !== undefined) {
        pageSize = Number(parsed.values.limit);
        if (!Number.isInteger(pageSize) || pageSize <= 0) {
          throw new ValidationError(`Invalid --limit "${parsed.values.limit}": expected positive integer.`);
        }
      }
      const rawType = parsed.values.type?.trim();
      let suggestType: "Code" | "User" | undefined;
      if (rawType !== undefined) {
        if (rawType !== "Code" && rawType !== "User") {
          throw new ValidationError(`Invalid --type "${rawType}": expected "Code" or "User".`);
        }
        suggestType = rawType;
      }

      const { infoplus } = buildRuntime(cookieFile, runtimeOpts);
      const res = await runSuggest(infoplus, target, {
        ...(parsed.values.field !== undefined ? { fieldName: parsed.values.field } : {}),
        ...(parsed.values.code !== undefined ? { codeType: parsed.values.code } : {}),
        ...(parsed.values.prefix !== undefined ? { prefix: parsed.values.prefix } : {}),
        ...(parsed.values.parent !== undefined ? { parent: parsed.values.parent } : {}),
        ...(suggestType !== undefined ? { type: suggestType } : {}),
        ...(pageNo !== undefined ? { pageNo } : {}),
        ...(pageSize !== undefined ? { pageSize } : {}),
      });
      return {
        exitCode: EXIT_CODES.OK,
        stdout: jsonMode ? formatJsonSuccess("suggest", res, res.warnings) : formatSuggestText(res),
        stderr: "",
      };
    }

    if (cmd === "fill") {
      const target = pos[1];
      if (!target) {
        throw new ValidationError(
          "Usage: sjtu-form fill <stepId|uri> [--patch <file.json>] [--set field=val] [--dry-run]",
        );
      }
      const patches = [
        ...(parsed.values.patch ? loadPatchFile(parsed.values.patch, runtimeOpts?.cwd) : []),
        ...(parsed.values.set ? parseSetArguments(parsed.values.set) : []),
      ];
      const { infoplus } = buildRuntime(cookieFile, runtimeOpts);
      const res = await runFillDryRun(infoplus, target, {
        patches,
        linkage: parsed.values.linkage,
        forceLinkage: parsed.values["force-linkage"],
        allowReadonly: parsed.values["allow-readonly"],
      });
      return {
        exitCode: EXIT_CODES.OK,
        stdout: jsonMode ? formatJsonSuccess("fill", res, res.warnings) : formatFillPlanText(res),
        stderr: "",
      };
    }

    if (cmd === "view") {
      const target = pos[1];
      const rawFile = parsed.values.raw;
      if (!target && !rawFile) {
        throw new ValidationError(
          "Usage: sjtu-form view <stepId|uri> [--patch file.json] [--set k=v] [--out viewer.html] [--open] OR --raw render.json",
        );
      }
      const patches = [
        ...(parsed.values.patch ? loadPatchFile(parsed.values.patch, runtimeOpts?.cwd) : []),
        ...(parsed.values.set ? parseSetArguments(parsed.values.set) : []),
      ];
      const infoplus = rawFile ? undefined : buildRuntime(cookieFile, runtimeOpts).infoplus;
      const res = await runViewWorkflow(infoplus, target, {
        ...(rawFile ? { rawRenderFile: rawFile } : {}),
        patches,
        linkage: parsed.values.linkage,
        forceLinkage: parsed.values["force-linkage"],
        allowReadonly: parsed.values["allow-readonly"],
        includeHistory: !parsed.values["no-history"],
        ...(parsed.values.out ? { outHtmlPath: parsed.values.out } : {}),
        ...(parsed.values["archive-dir"] ? { archiveDir: parsed.values["archive-dir"] } : {}),
        noArchive: parsed.values["no-archive"],
        openInBrowser: parsed.values.open,
        ...(runtimeOpts?.cwd ? { cwd: runtimeOpts.cwd } : {}),
      });
      return {
        exitCode: EXIT_CODES.OK,
        stdout: jsonMode ? formatJsonSuccess("view", res, res.warnings) : formatViewText(res),
        stderr: "",
      };
    }

    if (cmd === "save") {
      const target = pos[1];
      if (!target) {
        throw new ValidationError("Usage: sjtu-form save <stepId|uri> [--patch file.json] [--set k=v] --yes");
      }
      const patches = [
        ...(parsed.values.patch ? loadPatchFile(parsed.values.patch, runtimeOpts?.cwd) : []),
        ...(parsed.values.set ? parseSetArguments(parsed.values.set) : []),
      ];
      const { infoplus } = buildRuntime(cookieFile, runtimeOpts);
      const res = await runSaveWorkflow(infoplus, target, {
        patches,
        linkage: parsed.values.linkage,
        forceLinkage: parsed.values["force-linkage"],
        allowReadonly: parsed.values["allow-readonly"],
        allowEmptyDiff: parsed.values["allow-empty-diff"],
        skipProgressCheck: parsed.values["skip-progress-check"],
        yes: parsed.values.yes,
        ...(parsed.values.remark !== undefined ? { remark: parsed.values.remark } : {}),
        ...(parsed.values["audit-log"] !== undefined ? { auditLogPath: parsed.values["audit-log"] } : {}),
      });
      return {
        exitCode: EXIT_CODES.OK,
        stdout: jsonMode ? formatJsonSuccess("save", res, res.warnings) : formatSaveText(res),
        stderr: "",
      };
    }

    if (cmd === "submit") {
      const target = pos[1];
      if (!target) {
        throw new ValidationError("Usage: sjtu-form submit <stepId|uri> [--action <id|code>] --yes");
      }
      const patches = [
        ...(parsed.values.patch ? loadPatchFile(parsed.values.patch, runtimeOpts?.cwd) : []),
        ...(parsed.values.set ? parseSetArguments(parsed.values.set) : []),
      ];
      let nextUsers: Record<string, string[]> | undefined;
      if (parsed.values["next-users"] !== undefined) {
        try {
          nextUsers = JSON.parse(parsed.values["next-users"]) as Record<string, string[]>;
        } catch {
          throw new ValidationError("Invalid --next-users JSON string.");
        }
      }
      const { infoplus } = buildRuntime(cookieFile, runtimeOpts);
      const res = await runSubmitWorkflow(infoplus, target, {
        patches,
        linkage: parsed.values.linkage,
        forceLinkage: parsed.values["force-linkage"],
        allowReadonly: parsed.values["allow-readonly"],
        skipProgressCheck: parsed.values["skip-progress-check"],
        yes: parsed.values.yes,
        ...(parsed.values.action !== undefined ? { actionSelector: parsed.values.action } : {}),
        ...(nextUsers !== undefined ? { nextUsers } : {}),
        ...(parsed.values.remark !== undefined ? { remark: parsed.values.remark } : {}),
        ...(parsed.values["audit-log"] !== undefined ? { auditLogPath: parsed.values["audit-log"] } : {}),
      });
      return {
        exitCode: EXIT_CODES.OK,
        stdout: jsonMode ? formatJsonSuccess("submit", res, res.warnings) : formatSubmitText(res),
        stderr: "",
      };
    }

    if (cmd === "upload") {
      const target = pos[1];
      const fieldName = parsed.values.field;
      const filePath = parsed.values.file;
      if (!target || !fieldName || !filePath) {
        throw new ValidationError("Usage: sjtu-form upload <stepId|uri> --field <name> --file <path> --yes");
      }
      const { infoplus, attachment } = buildRuntime(cookieFile, runtimeOpts);
      const res = await runUploadWorkflow(infoplus, attachment, target, {
        fieldName,
        filePath,
        yes: parsed.values.yes,
        ...(parsed.values.mime !== undefined ? { mimeType: parsed.values.mime } : {}),
        ...(parsed.values["audit-log"] !== undefined ? { auditLogPath: parsed.values["audit-log"] } : {}),
      });
      return {
        exitCode: EXIT_CODES.OK,
        stdout: jsonMode ? formatJsonSuccess("upload", res, res.warnings) : formatUploadText(res),
        stderr: "",
      };
    }

    if (cmd === "probe") {
      const target = pos[1];
      if (!target) {
        throw new ValidationError(
          "Usage: sjtu-form probe <stepId|uri> [--endpoints suggest,fieldChanging] [--out captures.json]",
        );
      }
      let timeoutMs: number | undefined;
      if (parsed.values.timeout !== undefined) {
        const sec = Number(parsed.values.timeout);
        if (!Number.isFinite(sec) || sec < 3) {
          throw new ValidationError(`Invalid --timeout "${parsed.values.timeout}": expected seconds >= 3.`);
        }
        timeoutMs = Math.round(sec * 1000);
      }
      let maxCaptures: number | undefined;
      if (parsed.values.max !== undefined) {
        maxCaptures = Number(parsed.values.max);
        if (!Number.isInteger(maxCaptures) || maxCaptures <= 0) {
          throw new ValidationError(`Invalid --max "${parsed.values.max}": expected positive integer.`);
        }
      }
      const endpoints = parsed.values.endpoints
        ? parsed.values.endpoints
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;

      const res = await runCdpProbe({
        stepId: target,
        ...(endpoints ? { endpoints } : {}),
        ...(parsed.values.out ? { outFile: parsed.values.out } : {}),
        ...(parsed.values.browser ? { browserPath: parsed.values.browser } : {}),
        ...(parsed.values["profile-dir"] ? { profileDir: parsed.values["profile-dir"] } : {}),
        ...(parsed.values["cdp-url"] ? { cdpUrl: parsed.values["cdp-url"] } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(maxCaptures !== undefined ? { maxCaptures } : {}),
        ...(!jsonMode
          ? {
              onProgress: (msg: string) => process.stderr.write(`[probe] ${msg}\n`),
              onCapture: (ex) =>
                process.stderr.write(
                  `[probe] captured ${ex.method} ${ex.endpoint} status=${ex.status} bodyKeys=${Object.keys(ex.formBody ?? {}).join(",")}\n`,
                ),
            }
          : {}),
      });

      return {
        exitCode: EXIT_CODES.OK,
        stdout: jsonMode ? formatJsonSuccess("probe", res) : JSON.stringify(res, null, 2),
        stderr: "",
      };
    }

    throw new ValidationError(`Unknown command "${cmd}". Run "sjtu-form --help" for usage.`);
  } catch (err) {
    if (err instanceof SjtuFormError) {
      const payload = err.toPayload();
      return {
        exitCode: payload.exitCode,
        stdout: jsonMode ? formatJsonError(commandLabel, payload) : "",
        stderr: jsonMode ? "" : `Error [${payload.code}]: ${payload.message}${payload.hint ? `\nHint: ${payload.hint}` : ""}`,
      };
    }

    const message = err instanceof Error ? err.message : String(err);
    const isArgParseErr =
      err instanceof Error && "code" in err && String((err as { code?: unknown }).code).startsWith("ERR_PARSE_ARGS");
    const wrapped = new ValidationError(message);
    const exitCode = isArgParseErr ? EXIT_CODES.USAGE : EXIT_CODES.RUNTIME_OR_API;
    const payload = { ...wrapped.toPayload(), code: isArgParseErr ? "INVALID_ARGS" : "UNEXPECTED_ERROR", exitCode };

    return {
      exitCode,
      stdout: jsonMode ? formatJsonError(commandLabel, payload) : "",
      stderr: jsonMode ? "" : `Error: ${message}`,
    };
  }
}

// Execute only when invoked as main entrypoint (handles npm bin symlinks/shims safely)
function isMainEntry(): boolean {
  if (typeof process.argv[1] !== "string") return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  const result = await runCli(process.argv.slice(2));
  if (result.stdout) process.stdout.write(`${result.stdout}\n`);
  if (result.stderr) process.stderr.write(`${result.stderr}\n`);
  process.exitCode = result.exitCode;
}
