import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RawCookieJar } from "../src/auth/cookie-jar.js";
import { buildAttachmentUploadUrl } from "../src/client/attachment.js";
import { OriginHttpClient } from "../src/client/http.js";
import { InfoPlusClient } from "../src/client/infoplus.js";
import { evaluateInfoPlusCondition } from "../src/core/expr.js";
import { compileRenderEntity } from "../src/core/schema-compiler.js";
import {
  applyEncodedPatchValue,
  parsePatchTarget,
  parseShanghaiDateToUnixSeconds,
} from "../src/core/value-codec.js";
import { ValidationError } from "../src/domain/errors.js";
import { parseStepId } from "../src/domain/ids.js";
import { ORIGINS, type RenderEntity } from "../src/domain/types.js";
import { parseSetArguments, runFillDryRun } from "../src/workflows/plan.js";

const DYNAMIC_ENTITY: RenderEntity = {
  fields: {
    fieldSFCGJCF: {
      fieldId: "id-1",
      name: "fieldSFCGJCF",
      type: "Code",
      label: "是否境内出发",
      notNull: true,
    },
    fieldCFGJDQ: {
      fieldId: "id-2",
      name: "fieldCFGJDQ",
      type: "Code",
      code: "icaeCountry",
      label: "出发国家",
      notNull: true,
    },
    fieldLeaveChinaDate: {
      fieldId: "id-3",
      name: "fieldLeaveChinaDate",
      type: "Date",
      label: "启程时间",
      notNull: true,
    },
    fieldScheduleContent: {
      fieldId: "id-4",
      name: "fieldScheduleContent",
      type: "String",
      label: "行程",
      repeatDepth: 1,
      notNull: true,
      fieldChanging: true,
    },
    fieldHelpTip: {
      fieldId: "id-5",
      name: "fieldHelpTip",
      type: "String",
      label: "帮助文本",
    },
    fieldComputedCount: {
      fieldId: "id-6",
      name: "fieldComputedCount",
      type: "Integer",
      label: "国家总数",
    },
  },
  data: {
    fieldSFCGJCF: "1",
    fieldSFCGJCF_Name: "境内出发",
    fieldCFGJDQ: "",
    fieldLeaveChinaDate: 1803571200,
    fieldScheduleContent: [""],
    fieldHelpTip: "提示",
    fieldComputedCount: 1,
  },
  views: [
    {
      renderType: "FormView",
      renders: [
        { renderType: "BoundSelect", field: "fieldSFCGJCF" },
        {
          renderType: "BoundSuggester",
          field: "fieldCFGJDQ",
          properties: [{ key: "rowVisible", values: [{ value: "$fieldSFCGJCF=='2'" }] }],
        },
        { renderType: "BoundDate", field: "fieldLeaveChinaDate" },
        { renderType: "BoundTextArea", field: "fieldScheduleContent" },
        { renderType: "BoundHelp", field: "fieldHelpTip" },
        { renderType: "BoundHidden", field: "fieldComputedCount" },
      ],
    },
  ],
  codes: [
    {
      codeType: "icaeCountry",
      items: [
        { codeId: "276", codeName: "德国" },
        { codeId: "156", codeName: "中国" },
      ],
    },
  ],
  actions: [{ id: 145, name: "提交", code: "Submit" }],
  step: {
    stepId: 9,
    flowStepId: 41090368,
    entryId: 21847712,
    instanceId: "018003ba-0000-0000-0000-000000000002",
    instanceName: "测试申请",
    timestamp: 1793610400,
    entryRelease: true,
  },
  permission: { executable: true, operatable: true },
};

describe("Phase 2: Expressions, ValueCodec, fieldChanging & Fill Dry-Run", () => {
  it("evaluates InfoPlus view conditions safely without eval", () => {
    const data = { fieldSFCGJCF: "1", fieldMemberWorkStatus: ["11"], fieldCountry: ["276"] };
    assert.equal(evaluateInfoPlusCondition("$fieldSFCGJCF=='2'", data), false);
    assert.equal(evaluateInfoPlusCondition("$fieldSFCGJCF=='1'", data), true);
    assert.equal(
      evaluateInfoPlusCondition("$fieldMemberWorkStatus =='01' || $fieldMemberWorkStatus =='21'", data),
      false,
    );
    assert.equal(evaluateInfoPlusCondition("count($fieldCountry) == 1", data), true);
  });

  it("hides conditional rowVisible fields and excludes BoundHelp/BoundHidden from editable inputs", () => {
    const compiled = compileRenderEntity(parseStepId("41090368"), DYNAMIC_ENTITY);
    const countryField = compiled.fields.find((f) => f.name === "fieldCFGJDQ")!;
    const helpField = compiled.fields.find((f) => f.name === "fieldHelpTip")!;
    const hiddenField = compiled.fields.find((f) => f.name === "fieldComputedCount")!;

    assert.equal(countryField.visible, false);
    assert.equal(countryField.effectiveRequired, false);
    assert.equal(helpField.controlRole, "auxiliary");
    assert.equal(helpField.editable, false);
    assert.equal(hiddenField.controlRole, "auxiliary");
    assert.equal(hiddenField.editable, false);

    // Only fieldScheduleContent is visible, editable, required, and empty!
    assert.deepEqual(
      compiled.missingRequired.map((m) => m.fieldName),
      ["fieldScheduleContent"],
    );
  });

  it("encodes Shanghai dates and indexed repeat rows accurately", () => {
    assert.equal(parseShanghaiDateToUnixSeconds("2027-02-26"), 1803571200);
    const parsed = parsePatchTarget("fieldScheduleContent[1]");
    assert.deepEqual(parsed, { fieldName: "fieldScheduleContent", indices: [1] });

    const compiled = compileRenderEntity(parseStepId("41090368"), DYNAMIC_ENTITY);
    const schedField = compiled.fields.find((f) => f.name === "fieldScheduleContent")!;
    const data: Record<string, unknown> = { fieldScheduleContent: ["第一天"] };
    applyEncodedPatchValue(data, schedField, [1], "第二天");
    assert.deepEqual(data.fieldScheduleContent, ["第一天", "第二天"]);
  });

  it("builds attachment upload URL and runs fill --dry-run with code resolution & fieldChanging linkage", async () => {
    const jar = new RawCookieJar();
    jar.setRawCookieHeader(ORIGINS.form, "JSESSIONID=FORM.tomcat8m66; keepalive='KA=", "test");
    jar.setCsrfToken(ORIGINS.form, "CSRF_123");

    let fieldChangingCalled = false;
    const http = new OriginHttpClient({
      jar,
      fetchImpl: async (url) => {
        if (url.endsWith("/infoplus/interface/render")) {
          return new Response(JSON.stringify({ errno: 0, entities: [DYNAMIC_ENTITY] }), { status: 200 });
        }
        if (url.includes("/infoplus/interface/fieldChanging")) {
          fieldChangingCalled = true;
          return new Response(
            JSON.stringify({
              errno: 0,
              entities: [
                {
                  fieldName: "fieldComputedCount",
                  fieldPath: "",
                  fieldValue: 2,
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 404 });
      },
    });

    const infoplus = new InfoPlusClient(http);
    const patches = parseSetArguments([
      "fieldLeaveChinaDate=2027-03-01",
      "fieldScheduleContent[0]=萨尔大学报到",
    ]);

    const plan = await runFillDryRun(infoplus, "41090368", {
      patches,
      linkage: true,
    });

    assert.equal(plan.dryRun, true);
    assert.equal(fieldChangingCalled, true);
    assert.equal(plan.preflight.readyToSave, true);
    assert.equal(plan.preflight.readyToSubmit, true);
    assert.equal(plan.afterStats.missingRequiredCount, 0);
    assert.ok(plan.diffs.some((d) => d.fieldName === "fieldComputedCount" && d.after === 2));

    const uploadUrl = buildAttachmentUploadUrl(plan.savePreview.queryContext, "fieldAttachmentFile");
    assert.ok(uploadUrl.includes("stepId=41090368"));
    assert.ok(uploadUrl.includes("field=fieldAttachmentFile"));

    // Reject patching auxiliary/readonly field without --allow-readonly
    await assert.rejects(
      () =>
        runFillDryRun(infoplus, "41090368", {
          patches: [{ target: "fieldHelpTip", value: "hack" }],
        }),
      (err: unknown) => err instanceof ValidationError,
    );
  });
});
