import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mergeHistory } from "../src/core/history-merger.js";
import { compileRenderEntity } from "../src/core/schema-compiler.js";
import { diffFormData, formatUnixSecondsDate, isFieldValueEmpty } from "../src/core/value-codec.js";
import { asEntryId, parseStepId } from "../src/domain/ids.js";
import type { RenderEntity } from "../src/domain/types.js";

const SAMPLE_RENDER_ENTITY: RenderEntity = {
  fields: {
    fieldVisitReason: {
      fieldId: 1,
      name: "fieldVisitReason",
      type: "String",
      label: "出访事由",
      groupName: "基本信息",
      notNull: true,
    },
    fieldLeaveChinaDate: {
      fieldId: 2,
      name: "fieldLeaveChinaDate",
      type: "Date",
      label: "离境日期",
      groupName: "基本信息",
      notNull: true,
    },
    fieldCountry: {
      fieldId: 3,
      name: "fieldCountry",
      type: "Code",
      label: "出访国家",
      groupName: "基本信息",
      notNull: true,
    },
    fieldCity: {
      fieldId: 4,
      name: "fieldCity",
      type: "Code",
      label: "出访城市",
      groupName: "基本信息",
      notNull: true,
      codeType: "CityCodes",
    },
    fieldApproveDepartmentMemberBirthday: {
      fieldId: 5,
      name: "fieldApproveDepartmentMemberBirthday",
      type: "String",
      label: "成员出生日期",
      groupName: "成员信息",
      repeatDepth: 1,
      notNull: false,
    },
    fieldApproveDepartmentMemberApproveResult: {
      fieldId: 6,
      name: "fieldApproveDepartmentMemberApproveResult",
      type: "Code",
      label: "院系审批结果",
      groupName: "审批意见",
      notNull: true,
    },
    fieldApproveDepartmentMemberApproveItemRemark: {
      fieldId: 7,
      name: "fieldApproveDepartmentMemberApproveItemRemark",
      type: "String",
      label: "院系审批意见",
      groupName: "审批意见",
      notNull: true,
    },
    fieldUnrenderedAdminSecretField: {
      fieldId: 8,
      name: "fieldUnrenderedAdminSecretField",
      type: "String",
      label: "财务复核归档号",
      groupName: "归档",
      notNull: true,
    },
  },
  data: {
    fieldVisitReason: "",
    fieldLeaveChinaDate: 1803571200, // 2027-02-26 00:00:00 +08:00
    fieldCountry: ["276"],
    fieldCountry_Name: ["德国"],
    fieldCity: [],
    fieldApproveDepartmentMemberBirthday: [["2006-03-18"]],
    fieldApproveDepartmentMemberApproveResult: "2",
    fieldApproveDepartmentMemberApproveResult_Name: "不同意",
    fieldApproveDepartmentMemberApproveItemRemark: "请先完成院内审批流程",
    fieldUnrenderedAdminSecretField: "",
  },
  views: [
    {
      renderType: "Panel",
      renders: [
        { renderType: "BoundEdit", bound: "fieldVisitReason" },
        { renderType: "BoundDate", bound: "fieldLeaveChinaDate" },
        { renderType: "BoundSuggester", bound: "fieldCountry", codeType: "Country" },
        { renderType: "BoundSuggester", bound: "fieldCity", codeType: "CityCodes" },
        { renderType: "BoundEdit", bound: "fieldApproveDepartmentMemberBirthday" },
        { renderType: "BoundLabel", bound: "fieldApproveDepartmentMemberApproveResult" },
        { renderType: "BoundLabel", bound: "fieldApproveDepartmentMemberApproveItemRemark" },
        { renderType: "BoundEdit", bound: "fieldHiddenConditional", visible: false },
      ],
    },
  ],
  codes: [
    {
      codeType: "Country",
      items: [{ codeId: "276", codeName: "德国" }],
    },
    {
      codeType: "CityCodes",
      items: [], // Simulates incomplete embedded code table requiring suggest
    },
  ],
  actions: [{ id: 145, name: "提交", code: "Submit", skipValidation: false, remarkRequired: false }],
  step: {
    stepId: 41090368,
    flowStepId: 901,
    code: "ModifyRequest",
    name: "退回修改申请表",
    entryId: 21847712,
    instanceId: "018003ba-0000-0000-0000-000000000002",
    instanceName: "因公出国(境)申请",
    timestamp: 1793610400,
    workflowId: 55,
    release: 3,
  },
  permission: {
    executable: true,
    operatable: true,
    withdrawable: false,
  },
  app: {
    code: "fao_new_aboard_flow",
    name: "因公出国(境)申请",
    department: "国际交流处",
  },
};

describe("Pure Core: SchemaCompiler, ValueCodec & HistoryMerger", () => {
  it("filters rendered fields via views and eliminates approval/unrendered notNull false positives", () => {
    const compiled = compileRenderEntity(parseStepId("41090368"), SAMPLE_RENDER_ENTITY);

    assert.equal(compiled.stats.totalDictionaryFields, 8);
    assert.equal(compiled.stats.totalNotNullInDictionary, 7);
    assert.equal(compiled.stats.renderedFields, 7);
    assert.equal(compiled.stats.editableFields, 5);
    // Only fieldVisitReason and fieldCity are visible, editable, notNull, and empty!
    assert.deepEqual(
      compiled.missingRequired.map((m) => m.fieldName),
      ["fieldVisitReason", "fieldCity"],
    );
    assert.equal(compiled.stats.unrenderedNotNullIgnored, 3);

    const cityField = compiled.fields.find((f) => f.name === "fieldCity")!;
    assert.equal(cityField.suggestRequired, true);

    const countryField = compiled.fields.find((f) => f.name === "fieldCountry")!;
    assert.equal(countryField.suggestRequired, false);
    assert.equal(countryField.formattedValue, "德国 [276]");

    const dateField = compiled.fields.find((f) => f.name === "fieldLeaveChinaDate")!;
    assert.equal(dateField.formattedValue, "2027-02-26");
  });

  it("merges progress entries (including nested remarks[]) and in-form approval rejection fields", () => {
    const compiled = compileRenderEntity(parseStepId("41090368"), SAMPLE_RENDER_ENTITY);
    const history = mergeHistory(
      asEntryId("21847712"),
      [
        {
          entry: 21847712,
          status: "doing",
          remarks: [
            {
              stepName: "学院审核",
              trueName: "张歆",
              actionName: "退回",
              remark: "",
              actionTime: 1793610382,
            },
          ],
        },
      ],
      compiled,
    );

    assert.equal(history.progressEntries.length, 1);
    assert.equal(history.progressEntries[0]?.trueName, "张歆");
    assert.equal(history.fieldRejections.length, 1);
    assert.equal(history.fieldRejections[0]?.resultCode, "2");
    assert.equal(history.fieldRejections[0]?.resultLabel, "不同意");
    assert.equal(history.fieldRejections[0]?.remark, "请先完成院内审批流程");
  });

  it("evaluates emptiness, Shanghai dates, and ignores _Name/_Attr in diffs", () => {
    assert.equal(isFieldValueEmpty([["", null], []]), true);
    assert.equal(isFieldValueEmpty(false), false);
    assert.equal(formatUnixSecondsDate(1803571200), "2027-02-26");

    const diffs = diffFormData(
      { fieldCountry: ["276"], fieldCountry_Name: ["德国"], fieldVisitReason: "old" },
      { fieldCountry: ["840"], fieldCountry_Name: ["美国"], fieldVisitReason: "new" },
      SAMPLE_RENDER_ENTITY.fields,
    );
    assert.equal(diffs.length, 2);
    assert.equal(diffs.some((d) => d.fieldName.endsWith("_Name")), false);
  });
});
