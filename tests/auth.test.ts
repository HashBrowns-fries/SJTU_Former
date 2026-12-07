import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { extractOriginCookiePairs, hasFormSessionCookies, hasPortalSessionCookies } from "../src/auth/cdp-login.js";
import { RawCookieJar } from "../src/auth/cookie-jar.js";
import { loadCookieJar } from "../src/auth/loader.js";
import { ORIGINS } from "../src/domain/types.js";

describe("RawCookieJar & Cookie Loader", () => {
  it("preserves .tomcat suffix and single-quoted keepalive verbatim", () => {
    const jar = new RawCookieJar();
    const formCookie = "JSESSIONID=ABCDEF1234567890ABCDEF1234567890.tomcat8m66; keepalive='PcUmDs25abc='";
    const myCookie = "JSESSIONID=11112222333344445555666677778888; keepalive='MyKeepAlive='";

    jar.setRawCookieHeader(ORIGINS.form, formCookie, "env:SJTU_FORM_COOKIE");
    jar.setRawCookieHeader(ORIGINS.portal, myCookie, "env:SJTU_MY_COOKIE");

    assert.equal(jar.getRawCookieHeader(ORIGINS.form), formCookie);
    assert.equal(jar.getRawCookieHeader(ORIGINS.portal), myCookie);

    const reports = jar.inspect();
    const formReport = reports.find((r) => r.origin === ORIGINS.form)!;
    assert.equal(formReport.configured, true);
    assert.deepEqual(formReport.cookieNames, ["JSESSIONID", "keepalive"]);
    assert.deepEqual(formReport.warnings, []);
  });

  it("warns when form JSESSIONID lacks .tomcat suffix or keepalive is missing", () => {
    const jar = new RawCookieJar();
    jar.setRawCookieHeader(
      ORIGINS.form,
      "JSESSIONID=ABCDEF1234567890ABCDEF1234567890",
      "test",
    );
    const formReport = jar.inspect().find((r) => r.origin === ORIGINS.form)!;
    assert.equal(formReport.warnings.length, 2);
  });

  it("redacts cookie values and CSRF tokens from error messages", () => {
    const jar = new RawCookieJar();
    jar.setRawCookieHeader(ORIGINS.form, "JSESSIONID=SECRET_TOMCAT.tomcat8m66; keepalive='SECRET_KA='", "test");
    jar.setCsrfToken(ORIGINS.form, "SECRET_CSRF_TOKEN_123");

    const redacted = jar.redactSecrets(
      "Failed with JSESSIONID=SECRET_TOMCAT.tomcat8m66 and token SECRET_CSRF_TOKEN_123",
    );
    assert.equal(redacted.includes("SECRET_TOMCAT"), false);
    assert.equal(redacted.includes("SECRET_CSRF_TOKEN_123"), false);
  });

  it("loads cookies from JSON, Netscape cookies.txt, and .env files", () => {
    const dir = mkdtempSync(join(tmpdir(), "sjtuformer-auth-"));
    try {
      const jsonPath = join(dir, "cookies.json");
      writeFileSync(
        jsonPath,
        JSON.stringify({
          "my.sjtu.edu.cn": "JSESSIONID=MY_HEX; keepalive='MY_KA='",
          "form.sjtu.edu.cn": {
            JSESSIONID: "FORM_HEX.tomcat8m66",
            keepalive: "'FORM_KA='",
          },
        }),
      );
      const fromJson = loadCookieJar({ cookieFile: jsonPath, env: {}, cwd: dir });
      assert.equal(fromJson.getRawCookieHeader(ORIGINS.portal), "JSESSIONID=MY_HEX; keepalive='MY_KA='");
      assert.equal(
        fromJson.getRawCookieHeader(ORIGINS.form),
        "JSESSIONID=FORM_HEX.tomcat8m66; keepalive='FORM_KA='",
      );

      const txtPath = join(dir, "cookies.txt");
      writeFileSync(
        txtPath,
        [
          "# Netscape HTTP Cookie File",
          "my.sjtu.edu.cn\tFALSE\t/\tTRUE\t0\tJSESSIONID\tTXT_MY",
          "my.sjtu.edu.cn\tFALSE\t/\tTRUE\t0\tkeepalive\t'TXT_KA='",
          "form.sjtu.edu.cn\tFALSE\t/\tTRUE\t0\tJSESSIONID\tTXT_FORM.tomcat8m66",
        ].join("\n"),
      );
      const fromTxt = loadCookieJar({ cookieFile: txtPath, env: {}, cwd: dir });
      assert.equal(fromTxt.getRawCookieHeader(ORIGINS.portal), "JSESSIONID=TXT_MY; keepalive='TXT_KA='");
      assert.equal(fromTxt.getRawCookieHeader(ORIGINS.form), "JSESSIONID=TXT_FORM.tomcat8m66");

      const envPath = join(dir, ".env.cookies");
      writeFileSync(
        envPath,
        [
          'SJTU_MY_COOKIE="JSESSIONID=ENV_MY; keepalive=\'ENV_MY_KA=\'"',
          "SJTU_FORM_COOKIE=JSESSIONID=ENV_FORM.tomcat8m66; keepalive='ENV_FORM_KA='",
        ].join("\n"),
      );
      const fromEnvFile = loadCookieJar({ cookieFile: envPath, env: {}, cwd: dir });
      assert.equal(fromEnvFile.getRawCookieHeader(ORIGINS.portal), "JSESSIONID=ENV_MY; keepalive='ENV_MY_KA='");
      assert.equal(
        fromEnvFile.getRawCookieHeader(ORIGINS.form),
        "JSESSIONID=ENV_FORM.tomcat8m66; keepalive='ENV_FORM_KA='",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("extracts host-only origin cookies from CDP without leaking .sjtu.edu.cn GA cookies", () => {
    const cdpCookies = [
      { name: "_ga", value: "GA1.2.12345", domain: ".sjtu.edu.cn" },
      { name: "JSESSIONID", value: "PORTAL123", domain: "my.sjtu.edu.cn" },
      { name: "keepalive", value: "'PORTAL_KA='", domain: "my.sjtu.edu.cn" },
      { name: "JSESSIONID", value: "FORM456.tomcat8m66", domain: "form.sjtu.edu.cn" },
      { name: "keepalive", value: "'FORM_KA='", domain: "form.sjtu.edu.cn" },
    ];

    const portalPairs = extractOriginCookiePairs(cdpCookies, ORIGINS.portal);
    const formPairs = extractOriginCookiePairs(cdpCookies, ORIGINS.form);

    assert.deepEqual(portalPairs, { JSESSIONID: "PORTAL123", keepalive: "'PORTAL_KA='" });
    assert.deepEqual(formPairs, { JSESSIONID: "FORM456.tomcat8m66", keepalive: "'FORM_KA='" });
    assert.equal(hasPortalSessionCookies(portalPairs), true);
    assert.equal(hasFormSessionCookies(formPairs), true);
  });
});
