import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runCli } from "../src/cli/index.js";
import { EXIT_CODES } from "../src/domain/errors.js";
import { matchInfoPlusEndpoint, parseAndRedactFormBody } from "../src/probe/cdp-probe.js";

describe("CLI Agent Interface", () => {
  it("outputs self-describing capabilities JSON with exit code 0", async () => {
    const res = await runCli(["capabilities", "--json"]);
    assert.equal(res.exitCode, EXIT_CODES.OK);
    const parsed = JSON.parse(res.stdout) as { ok: boolean; data: { commands: unknown[] } };
    assert.equal(parsed.ok, true);
    assert.ok(Array.isArray(parsed.data.commands));
    assert.ok(parsed.data.commands.length >= 8);
  });

  it("runs auth check --json safely without printing cookie values", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sjtuformer-cli-"));
    try {
      const cookiePath = join(dir, "cookies.json");
      writeFileSync(
        cookiePath,
        JSON.stringify({
          "my.sjtu.edu.cn": "JSESSIONID=SECRET_MY; keepalive='SECRET_MY_KA='",
          "form.sjtu.edu.cn": "JSESSIONID=SECRET_FORM.tomcat8m66; keepalive='SECRET_FORM_KA='",
        }),
      );

      const res = await runCli(["auth", "check", "--cookie-file", cookiePath, "--json"]);
      assert.equal(res.exitCode, EXIT_CODES.OK);
      assert.equal(res.stdout.includes("SECRET_"), false);
      const parsed = JSON.parse(res.stdout) as {
        ok: boolean;
        data: { sessions: Array<{ origin: string; configured: boolean }> };
      };
      assert.equal(parsed.ok, true);
      assert.equal(parsed.data.sessions.find((s) => s.origin === "my.sjtu.edu.cn")?.configured, true);
      assert.equal(parsed.data.sessions.find((s) => s.origin === "form.sjtu.edu.cn")?.configured, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns structured JSON error with exitCode 3 when cookies are missing", async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), "sjtuformer-empty-"));
    try {
      const res = await runCli(["todo", "--json"], { cwd: emptyDir, env: {} });
      assert.equal(res.exitCode, EXIT_CODES.AUTH);
      const parsed = JSON.parse(res.stdout) as { ok: boolean; error: { code: string; exitCode: number } };
      assert.equal(parsed.ok, false);
      assert.equal(parsed.error.code, "CONFIG_ERROR");
      assert.equal(parsed.error.exitCode, EXIT_CODES.AUTH);
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it("returns exitCode 2 on invalid auth login timeout", async () => {
    const res = await runCli(["auth", "login", "--timeout", "1", "--json"]);
    assert.equal(res.exitCode, EXIT_CODES.USAGE);
    const parsed = JSON.parse(res.stdout) as { ok: boolean; error: { code: string } };
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error.code, "VALIDATION_ERROR");
  });

  it("returns exitCode 2 on missing required positional argument", async () => {
    const res = await runCli(["show", "--json"]);
    assert.equal(res.exitCode, EXIT_CODES.USAGE);
    const parsed = JSON.parse(res.stdout) as { ok: boolean; error: { code: string } };
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error.code, "VALIDATION_ERROR");
  });

  it("redacts csrfToken in probe form body captures and matches InfoPlus endpoints", () => {
    assert.equal(matchInfoPlusEndpoint("https://form.sjtu.edu.cn/infoplus/interface/suggest?stepId=1", ["suggest"]), "suggest");
    assert.equal(matchInfoPlusEndpoint("https://form.sjtu.edu.cn/infoplus/interface/render", ["suggest"]), null);

    const { formBody, redactedRaw } = parseAndRedactFormBody("prefix=abc&code=icaeCountry&csrfToken=SECRET_XYZ");
    assert.equal(formBody?.csrfToken, "[REDACTED_CSRF]");
    assert.equal(formBody?.code, "icaeCountry");
    assert.equal(redactedRaw?.includes("SECRET_XYZ"), false);
  });
});
