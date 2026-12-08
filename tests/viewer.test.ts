import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runCli } from "../src/cli/index.js";
import { EXIT_CODES } from "../src/domain/errors.js";
import type { RenderEntity } from "../src/domain/types.js";
import { runViewWorkflow } from "../src/workflows/view.js";

const SAMPLE_LAYOUT_ENTITY: RenderEntity = {
  fields: {
    fieldLeaveChinaDate: {
      fieldId: "f1",
      name: "fieldLeaveChinaDate",
      type: "date",
      label: "启程时间",
      notNull: true,
      permission: "rw",
      bound: true,
    },
    fieldFlightNo: {
      fieldId: "f2",
      name: "fieldFlightNo",
      type: "string",
      label: "航班号",
      repeatDepth: 1,
      notNull: true,
      permission: "rw",
      bound: true,
    },
    fieldSecretNotes: {
      fieldId: "f3",
      name: "fieldSecretNotes",
      type: "string",
      label: "条件隐藏备注",
      notNull: true,
      permission: "rw",
      bound: true,
    },
    fieldAttachmentFile: {
      fieldId: "f4",
      name: "fieldAttachmentFile",
      type: "File",
      label: "附件",
      permission: "r",
      bound: true,
    },
  },
  data: {
    fieldLeaveChinaDate: 1803571200,
    fieldFlightNo: ["GF125", "GF017"],
    fieldSecretNotes: "",
    fieldAttachmentFile: JSON.stringify({
      id: "uuid-1",
      name: "Admission.pdf",
      size: 2048,
      uri: "https://api.sjtu.edu.cn/v1/file/uuid-1",
      mime: "application/pdf",
    }),
  },
  views: [
    {
      renderType: "FormView",
      renders: [
        {
          renderType: "LayoutHeader",
          size: 2,
          renders: [{ renderType: "DisplayText", text: "因公出国(境)申请表" }],
        },
        {
          renderType: "LayoutTable",
          columns: [{ width: 160 }, { width: 320 }],
          renders: [
            {
              renderType: "LayoutTableRow",
              renders: [
                {
                  renderType: "LayoutTableCell",
                  renders: [{ renderType: "DisplayText", text: "启程时间" }],
                },
                {
                  renderType: "LayoutTableCell",
                  renders: [{ renderType: "BoundDate", field: "fieldLeaveChinaDate" }],
                },
              ],
            },
            {
              renderType: "LayoutTableRow",
              repeatable: true,
              renders: [
                {
                  renderType: "LayoutTableCell",
                  renders: [{ renderType: "DisplayText", text: "航班号" }],
                },
                {
                  renderType: "LayoutTableCell",
                  renders: [{ renderType: "BoundEdit", field: "fieldFlightNo" }],
                },
              ],
            },
            {
              renderType: "LayoutTableRow",
              properties: [{ key: "rowVisible", values: [{ value: "$fieldLeaveChinaDate == 999999" }] }],
              renders: [
                {
                  renderType: "LayoutTableCell",
                  attributes: [{ key: "colspan", value: "2" }],
                  renders: [{ renderType: "BoundEdit", field: "fieldSecretNotes" }],
                },
              ],
            },
            {
              renderType: "LayoutTableRow",
              renders: [
                {
                  renderType: "LayoutTableCell",
                  renders: [{ renderType: "DisplayText", text: "附件" }],
                },
                {
                  renderType: "LayoutTableCell",
                  renders: [{ renderType: "BoundFile", field: "fieldAttachmentFile" }],
                },
              ],
            },
          ],
        },
      ],
    },
  ],
  actions: [{ id: 145, name: "提交", code: "Submit" }],
  step: {
    stepId: 9,
    flowStepId: 41090368,
    entryId: 21847712,
    instanceId: "018003ba-0000-0000-0000-000000000002",
    instanceName: "赴德国交换申请",
    timestamp: 1793610382,
    entryRelease: true,
  },
  permission: {
    executable: true,
    withdrawable: false,
  },
};

describe("HTML Form Viewer & Snapshot Archive", () => {
  it("reconstructs InfoPlus tables, repeat rows, attachments, and pre-submit diffs offline", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sjtuformer-view-"));
    try {
      const rawPath = join(dir, "raw-render.json");
      const outHtml = join(dir, "preview.view.html");
      const archiveDir = join(dir, "archive");
      writeFileSync(rawPath, JSON.stringify({ entity: SAMPLE_LAYOUT_ENTITY }), "utf8");

      const res = await runViewWorkflow(undefined, "41090368", {
        rawRenderFile: rawPath,
        patches: [
          { target: "fieldLeaveChinaDate", value: "2027-02-28" },
          { target: "fieldFlightNo[1]", value: "GF17" },
        ],
        outHtmlPath: outHtml,
        archiveDir,
        cwd: dir,
      });

      assert.equal(res.sourceMode, "raw-file");
      assert.equal(res.diffsCount, 2);
      assert.equal(res.preflight.readyToSave, true);
      assert.equal(res.preflight.readyToSubmit, true);
      assert.equal(existsSync(res.htmlPath), true);
      assert.equal(existsSync(res.snapshotJsonPath), true);
      assert.ok(res.archivedHtmlPath && existsSync(res.archivedHtmlPath));
      assert.ok(res.archivedJsonPath && existsSync(res.archivedJsonPath));

      const html = readFileSync(res.htmlPath, "utf8");
      assert.ok(html.includes("<table class=\"ip-table\">"));
      assert.ok(html.includes("因公出国(境)申请表"));
      // Both repeat rows rendered
      assert.ok(html.includes("GF125"));
      assert.ok(html.includes("GF17"));
      // Pre-submit diff badges & previous values shown
      assert.ok(html.includes("badge-diff"));
      assert.ok(html.includes("2027-02-28"));
      assert.ok(html.includes("2027-02-26"));
      // Attachment chip formatted cleanly
      assert.ok(html.includes("Admission.pdf"));
      // Conditional hidden row marked
      assert.ok(html.includes('data-hidden-node="1"'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports CLI view --raw --set --json cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sjtuformer-view-cli-"));
    try {
      const rawPath = join(dir, "raw.json");
      const outPath = join(dir, "out.html");
      writeFileSync(rawPath, JSON.stringify(SAMPLE_LAYOUT_ENTITY), "utf8");

      const res = await runCli(
        ["view", "--raw", rawPath, "--set", "fieldFlightNo[1]=GF17", "--out", outPath, "--no-archive", "--json"],
        { cwd: dir, env: {} },
      );

      assert.equal(res.exitCode, EXIT_CODES.OK);
      const parsed = JSON.parse(res.stdout) as { ok: boolean; data: { diffsCount: number; htmlPath: string } };
      assert.equal(parsed.ok, true);
      assert.equal(parsed.data.diffsCount, 1);
      assert.equal(existsSync(parsed.data.htmlPath), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
