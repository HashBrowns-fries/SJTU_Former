import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { RawCookieJar } from "../src/auth/cookie-jar.js";
import { AttachmentClient } from "../src/client/attachment.js";
import { OriginHttpClient } from "../src/client/http.js";
import { InfoPlusClient } from "../src/client/infoplus.js";
import { buildOutboundFormPayload, RenderSession } from "../src/core/render-session.js";
import { PermissionDeniedError, ValidationError } from "../src/domain/errors.js";
import { parseStepId } from "../src/domain/ids.js";
import { ORIGINS, type RenderEntity } from "../src/domain/types.js";
import { runSaveWorkflow, runSubmitWorkflow, runUploadWorkflow } from "../src/workflows/write.js";

const READY_ENTITY: RenderEntity = {
  fields: {
    fieldReason: {
      fieldId: "f-1",
      name: "fieldReason",
      type: "String",
      label: "事由",
      notNull: true,
    },
    fieldAttachmentFile: {
      fieldId: "f-2",
      name: "fieldAttachmentFile",
      type: "File",
      label: "附件",
      notNull: false,
    },
  },
  data: {
    fieldReason: "",
    fieldAttachmentFile: "",
  },
  views: [
    {
      renderType: "FormView",
      renders: [
        { renderType: "BoundTextArea", field: "fieldReason" },
        { renderType: "BoundFile", field: "fieldAttachmentFile" },
      ],
    },
  ],
  actions: [{ id: 145, name: "提交", code: "Submit", skipValidation: false, remarkRequired: false }],
  step: {
    stepId: 9,
    flowStepId: 41090368,
    entryId: 21847712,
    instanceId: "018003ba-0000-0000-0000-000000000002",
    instanceName: "测试流程",
    timestamp: 1793610400,
    entryRelease: true,
  },
  permission: {
    executable: true,
    operatable: true,
    withdrawable: false,
  },
};

function makeTestEnv(entityOverride?: Partial<RenderEntity>) {
  const jar = new RawCookieJar();
  jar.setRawCookieHeader(ORIGINS.form, "JSESSIONID=TEST.tomcat8m66; keepalive='KA=", "test");
  jar.setCsrfToken(ORIGINS.form, "CSRF_TOKEN_999");

  const requests: Array<{ url: string; body?: string }> = [];
  const entity: RenderEntity = { ...READY_ENTITY, ...entityOverride };

  const http = new OriginHttpClient({
    jar,
    fetchImpl: async (url, init) => {
      const bodyStr = typeof init?.body === "string" ? init.body : undefined;
      requests.push({ url, ...(bodyStr !== undefined ? { body: bodyStr } : {}) });

      if (url.endsWith("/infoplus/interface/render")) {
        return new Response(JSON.stringify({ errno: 0, entities: [entity] }), { status: 200 });
      }
      if (url.includes("/progress")) {
        return new Response(
          JSON.stringify({
            errno: 0,
            entities: [
              {
                entry: 21847712,
                status: "doing",
                remarks: [{ formStepId: 41090368, stepName: "退回修改", status: 1 }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/infoplus/interface/save")) {
        return new Response(JSON.stringify({ errno: 0, entities: [] }), { status: 200 });
      }
      if (url.includes("/infoplus/interface/doAction")) {
        return new Response(
          JSON.stringify({ errno: 0, entities: [{ entryId: 21847712, stepId: 41090369 }] }),
          { status: 200 },
        );
      }
      if (url.includes("/infoplus/interface/attachment")) {
        return new Response(
          JSON.stringify({
            success: true,
            infoPlusFile: {
              id: "file-uuid-1",
              name: "proof.pdf",
              size: 12,
              uri: "https://api.sjtu.edu.cn/v1/file/file-uuid-1",
              mime: "application/pdf",
              createTime: 1793610500,
            },
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 404 });
    },
  });

  return {
    requests,
    infoplus: new InfoPlusClient(http),
    attachment: new AttachmentClient(http),
  };
}

describe("Phase 3: RenderSession, PreflightGate, save, doAction, upload & AuditLog", () => {
  it("rejects stale RenderSession timestamps", () => {
    const stale = new RenderSession({
      stepId: parseStepId("41090368"),
      entity: READY_ENTITY,
      csrfToken: "tok",
      fetchedAtMs: Date.now() - 10 * 60 * 1000,
    });
    assert.throws(() => stale.assertFresh(60 * 1000), (e: unknown) => e instanceof ValidationError);
  });

  it("blocks save and submit without --yes confirmation", async () => {
    const { infoplus, requests } = makeTestEnv();

    await assert.rejects(
      () =>
        runSaveWorkflow(infoplus, "41090368", {
          patches: [{ target: "fieldReason", value: "参加国际会议" }],
          yes: false,
        }),
      (e: unknown) => e instanceof PermissionDeniedError && e.message.includes("--yes"),
    );

    await assert.rejects(
      () =>
        runSubmitWorkflow(infoplus, "41090368", {
          patches: [{ target: "fieldReason", value: "参加国际会议" }],
          yes: false,
        }),
      (e: unknown) => e instanceof PermissionDeniedError && e.message.includes("withdrawable=false"),
    );

    assert.equal(requests.some((r) => r.url.includes("/save") || r.url.includes("/doAction")), false);
  });

  it("blocks submit when permission.executable is false or required fields are missing", async () => {
    const blockedPerm = makeTestEnv({ permission: { executable: false, operatable: true } });
    await assert.rejects(
      () =>
        runSubmitWorkflow(blockedPerm.infoplus, "41090368", {
          patches: [{ target: "fieldReason", value: "ok" }],
          yes: true,
        }),
      (e: unknown) => e instanceof PermissionDeniedError,
    );

    const missingReq = makeTestEnv();
    await assert.rejects(
      () => runSubmitWorkflow(missingReq.infoplus, "41090368", { patches: [], yes: true }),
      (e: unknown) => e instanceof ValidationError && e.message.includes("fieldReason"),
    );
  });

  it("executes save and doAction with addFormParam query, formText, and writes desensitized audit log", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sjtuformer-p3-"));
    try {
      const auditPath = join(dir, "audit.jsonl");
      const { infoplus, requests } = makeTestEnv();

      const saveRes = await runSaveWorkflow(infoplus, "41090368", {
        patches: [{ target: "fieldReason", value: "参加学术交流" }],
        yes: true,
        auditLogPath: auditPath,
      });
      assert.equal(saveRes.executed, true);
      assert.equal(saveRes.diffs.length, 1);

      const submitRes = await runSubmitWorkflow(infoplus, "41090368", {
        patches: [{ target: "fieldReason", value: "参加学术交流" }],
        actionSelector: "145",
        yes: true,
        auditLogPath: auditPath,
      });
      assert.equal(submitRes.executed, true);
      assert.equal(submitRes.action.id, 145);

      const saveReq = requests.find((r) => r.url.includes("/infoplus/interface/save"))!;
      const saveUrl = new URL(saveReq.url);
      assert.equal(saveUrl.searchParams.get("stepId"), "41090368");
      assert.equal(saveUrl.searchParams.get("entryId"), "21847712");
      const saveBody = new URLSearchParams(saveReq.body);
      assert.equal(saveBody.get("timestamp"), "1793610400");
      assert.ok(saveBody.get("formText")?.includes("参加学术交流"));

      const doReq = requests.find((r) => r.url.includes("/infoplus/interface/doAction"))!;
      const doBody = new URLSearchParams(doReq.body);
      assert.equal(doBody.get("actionId"), "145");
      assert.equal(doBody.get("stepId"), "41090368");
      assert.equal(doBody.get("nextUsers"), "{}");

      const lines = readFileSync(auditPath, "utf8").trim().split(/\r?\n/);
      assert.equal(lines.length, 2);
      assert.equal(lines[0]!.includes("CSRF_TOKEN_999"), false);
      assert.equal(lines[0]!.includes("JSESSIONID"), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uploads attachment via FineUploader multipart endpoint and logs audit record", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sjtuformer-up-"));
    try {
      const pdfPath = join(dir, "proof.pdf");
      const auditPath = join(dir, "audit.jsonl");
      writeFileSync(pdfPath, "%PDF-1.4 test");

      const { infoplus, attachment } = makeTestEnv();
      const res = await runUploadWorkflow(infoplus, attachment, "41090368", {
        fieldName: "fieldAttachmentFile",
        filePath: pdfPath,
        yes: true,
        auditLogPath: auditPath,
      });

      assert.equal(res.executed, true);
      assert.equal(res.file.uri, "https://api.sjtu.edu.cn/v1/file/file-uuid-1");
      assert.ok(res.serializedValue.includes("file-uuid-1"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("filters read-only fields and injects repeat group keyIndex arrays in buildOutboundFormPayload", () => {
    const entity: RenderEntity = {
      fields: {
        fieldEditable: { name: "fieldEditable", type: "String", permission: "rw", bound: true },
        fieldRepeat: {
          name: "fieldRepeat",
          type: "String",
          repeatDepth: 1,
          groupName: "Root//groupItems",
          permission: "rwid",
          bound: true,
        },
        fieldReadOnly: { name: "fieldReadOnly", type: "String", permission: "r", bound: true },
      },
      groups: {
        groupItems: { name: "groupItems", groupName: "Root//groupItems", permission: "rwid" },
      },
      data: {
        fieldEditable: "ok",
        fieldRepeat: ["row0", "row1"],
        fieldReadOnly: "secret-ro",
      },
      views: [
        {
          renderType: "FormView",
          renders: [
            { renderType: "BoundEdit", field: "fieldEditable" },
            { renderType: "BoundEdit", field: "fieldRepeat" },
            { renderType: "BoundLabel", field: "fieldReadOnly" },
          ],
        },
      ],
      step: { stepId: 1, flowStepId: 41090368, timestamp: 100 },
    };

    const session = new RenderSession({ stepId: parseStepId("41090368"), entity, csrfToken: "x" });
    const { outboundFormData, outboundBoundFields } = buildOutboundFormPayload(
      entity,
      session.compiled,
      entity.data,
    );

    assert.deepEqual(outboundBoundFields, ["fieldEditable", "fieldRepeat"]);
    assert.equal("fieldReadOnly" in outboundFormData, false);
    assert.deepEqual(outboundFormData.groupItems, [0, 1]);
  });
});
