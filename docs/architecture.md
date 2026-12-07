# SJTUFormer Architecture

## Layer Boundaries

1. **`src/domain/`** — Branded IDs (`StepId`, `EntryId`, `InstanceId`, `FlowStepId`, `ActionId`), typed error hierarchy, exit codes, and InfoPlus/Portal contracts. Prevents passing UUID `instanceId` to endpoints expecting numeric `entryId` (`10005 ACCESS_DENIED`).
2. **`src/auth/`** — `RawCookieJar` isolates raw `Cookie` headers and CSRF tokens per origin (`my.sjtu.edu.cn`, `form.sjtu.edu.cn`, `api.sjtu.edu.cn`) without altering `.tomcatXXXX` suffixes or single-quoted `keepalive` values. `loadCookieJar` supports env vars, JSON, Netscape `cookies.txt`, and `.env` files.
3. **`src/client/`** — `OriginHttpClient` disables automatic redirects (`redirect: "manual"`) so `302` login redirects fail fast with `SessionExpiredError`, injects `addFormParam` URL queries, surfaces `errno: 9999` as non-fatal `warnings[]`, and implements single-flight CSRF `10091` retry.
4. **`src/core/`** — Pure, zero-I/O transformation layer:
   - `compileRenderEntity`: traverses `views` tree to separate rendered/editable fields from unrendered dictionary fields and `BoundLabel` placeholders, eliminating `notNull` false positives.
   - `mergeHistory`: merges `progress` log entries with in-form `*Approve*Remark` / `*Approve*Result` fields.
   - `value-codec`: Shanghai timezone Unix-second date formatting, recursive emptiness checks, and `_Name`/`_Attr`-aware diffing.
5. **`src/workflows/` & `src/cli/`** — High-level read workflows and deterministic `--json` CLI for AI Agents.

## Roadmap

- **Phase 2 (Completed)**:
  - Safe pure `$field` expression evaluator (`src/core/expr.ts`) for dynamic `rowVisible`/`visible`/`readOnly`/`validation` view rules and `auxiliary` control filtering (`BoundHelp`/`BoundButton`/`BoundHidden`/`BoundAnchor`).
  - `ValueCodec` (`src/core/value-codec.ts`) & `CodeResolver` (`src/core/code-resolver.ts`) supporting Shanghai timestamps, `Code` label→id resolution via `suggest`, and indexed repeat-group patching.
  - `InfoPlusClient.fieldChanging` dual-mode parser (`delta` and `snapshot`) + `AttachmentClient` (`attachmentToken` + FineUploader endpoint builder).
  - `runFillDryRun` (`src/workflows/plan.ts`) & `sjtu-form fill --dry-run` CLI.
- **Phase 3 (Completed)**:
  - Short-lived `RenderSession` (`src/core/render-session.ts`) enforcing staleness bounds (`5m`) and full-text `formText` synthesis.
  - `InfoPlusClient.save` & `doAction` (`src/client/infoplus.ts`) + `AttachmentClient.uploadAttachment` (`src/client/attachment.ts`) matching `render.min.js` `addFormParam` and FineUploader `qqfile` protocol.
  - `PreflightGate` & desensitized JSONL audit log (`src/workflows/write.ts`): verifies `progress` step alignment, `permission.executable`, action visibility, dynamic required validation, and mandatory `--yes` confirmation before any write request leaves the CLI.
