import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RawCookieJar } from "../src/auth/cookie-jar.js";
import { OriginHttpClient } from "../src/client/http.js";
import { InfoPlusClient } from "../src/client/infoplus.js";
import { PortalClient } from "../src/client/portal.js";
import { compileRenderEntity } from "../src/core/schema-compiler.js";
import { ApiError, EXIT_CODES, SessionExpiredError } from "../src/domain/errors.js";
import { asEntryId, parseStepId } from "../src/domain/ids.js";
import { ORIGINS } from "../src/domain/types.js";

function makeJar(): RawCookieJar {
  const jar = new RawCookieJar();
  jar.setRawCookieHeader(ORIGINS.portal, "JSESSIONID=PORTAL_COOKIE; keepalive='P_KA='", "test");
  jar.setRawCookieHeader(ORIGINS.form, "JSESSIONID=FORM_COOKIE.tomcat8m66; keepalive='F_KA='", "test");
  return jar;
}

describe("HTTP Transport, PortalClient & InfoPlusClient", () => {
  it("isolates cookies per origin and handles errno 9999 partial timeout as warning", async () => {
    const seenCookies: Record<string, string | null> = {};
    const http = new OriginHttpClient({
      jar: makeJar(),
      fetchImpl: async (url, init) => {
        const headers = new Headers(init?.headers);
        seenCookies[new URL(url).hostname] = headers.get("Cookie");
        return new Response(
          JSON.stringify({
            errno: 9999,
            error: "请求张江科学园数据时发生超时",
            total: 1,
            entities: [
              {
                id: "f2bdb32b-0000-0000-0000-000000000001",
                code: "ModifyRequest",
                name: "退回修改申请表",
                assignTime: 1793610382,
                uri: "https://form.sjtu.edu.cn/infoplus/form/41090368/render",
                process: {
                  entry: "21847712",
                  id: "018003ba-0000-0000-0000-000000000002",
                  status: "doing",
                  name: "张三的申请",
                  app: { code: "fao_new_aboard_flow", name: "因公出国(境)申请", department: "国际交流处" },
                  tags: "出访时间:2027/02/26",
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    const portal = new PortalClient(http);
    const res = await portal.listProcesses("todo");
    assert.equal(seenCookies[ORIGINS.portal], "JSESSIONID=PORTAL_COOKIE; keepalive='P_KA='");
    assert.equal(res.warnings.length, 1);
    assert.equal(res.tasks[0]?.stepId, "41090368");
    assert.equal(res.tasks[0]?.entryId, "21847712");
  });

  it("throws SessionExpiredError immediately on 302 redirect to /infoplus/login", async () => {
    const http = new OriginHttpClient({
      jar: makeJar(),
      fetchImpl: async () =>
        new Response("", {
          status: 302,
          headers: { Location: "https://form.sjtu.edu.cn/infoplus/login?retUrl=..." },
        }),
    });

    const infoplus = new InfoPlusClient(http);
    await assert.rejects(
      () => infoplus.fetchCsrfToken(parseStepId("41090368")),
      (err: unknown) => err instanceof SessionExpiredError && err.exitCode === EXIT_CODES.AUTH,
    );
  });

  it("extracts CSRF from render HTML and retries once on 10091 SAFETY_PROTECTION_CSRF", async () => {
    const calls: Array<{ url: string; cookie: string | null; body?: string }> = [];
    let renderPostCount = 0;

    const jar = makeJar();
    const http = new OriginHttpClient({
      jar,
      fetchImpl: async (url, init) => {
        const headers = new Headers(init?.headers);
        calls.push({
          url,
          cookie: headers.get("Cookie"),
          ...(typeof init?.body === "string" ? { body: init.body } : {}),
        });

        if (url.endsWith("/infoplus/form/41090368/render")) {
          return new Response(
            '<html><head><meta itemscope="csrfToken" content="INITIAL_TOKEN_123456" /></head></html>',
            { status: 200 },
          );
        }

        if (url.endsWith("/infoplus/interface/render")) {
          renderPostCount += 1;
          if (renderPostCount === 1) {
            return new Response(
              JSON.stringify({
                errno: 10091,
                ecode: "SAFETY_PROTECTION_CSRF",
                entities: ["FRESH_TOKEN_789012"],
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              errno: 0,
              entities: [
                {
                  fields: {},
                  data: {},
                  views: [],
                  actions: [],
                  step: { stepId: 41090368, entryId: 21847712, timestamp: 1700000000 },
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
    const res = await infoplus.render(parseStepId("41090368"));

    assert.equal(renderPostCount, 2);
    assert.equal(res.retriedCsrf, true);
    assert.equal(res.csrfToken, "FRESH_TOKEN_789012");
    assert.equal(calls[0]?.cookie, "JSESSIONID=FORM_COOKIE.tomcat8m66; keepalive='F_KA='");
    assert.ok(calls[1]?.body?.includes("csrfToken=INITIAL_TOKEN_123456"));
    assert.ok(calls[2]?.body?.includes("csrfToken=FRESH_TOKEN_789012"));
  });

  it("maps 10005 ACCESS_DENIED to EXIT_CODES.PERMISSION", async () => {
    const jar = makeJar();
    jar.setCsrfToken(ORIGINS.form, "TOKEN_ABC");
    const http = new OriginHttpClient({
      jar,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ errno: 10005, ecode: "ACCESS_DENIED", error: "Access denied" }),
          { status: 200 },
        ),
    });

    const infoplus = new InfoPlusClient(http);
    await assert.rejects(
      () => infoplus.progress(asEntryId("21847712"), parseStepId("41090368")),
      (err: unknown) => err instanceof ApiError && err.exitCode === EXIT_CODES.PERMISSION,
    );
  });

  it("queries suggest with addFormParam query (flowStepId & fieldId UUID) and accepts items without errno", async () => {
    const jar = makeJar();
    jar.setCsrfToken(ORIGINS.form, "TOKEN_SUGGEST");
    let capturedUrl = "";
    let capturedBody = "";

    const http = new OriginHttpClient({
      jar,
      fetchImpl: async (url, init) => {
        capturedUrl = url;
        capturedBody = typeof init?.body === "string" ? init.body : "";
        return new Response(
          JSON.stringify({
            total: 1,
            items: [{ codeId: "276", codeName: "德国", enabled: true }],
          }),
          { status: 200 },
        );
      },
    });

    const compiled = compileRenderEntity(parseStepId("41090368"), {
      fields: {},
      data: {},
      views: [],
      step: {
        stepId: 9,
        flowStepId: 41090368,
        entryId: 21847712,
        instanceId: "018003ba-0000-0000-0000-000000000002",
        workflowId: null,
        entryRelease: true,
      },
    });

    const infoplus = new InfoPlusClient(http);
    const res = await infoplus.suggest({
      stepId: parseStepId("41090368"),
      queryContext: compiled.queryContext,
      code: "icaeCountry",
      fieldId: "4a682f09-70f0-4f13-b232-e044f34c6c5c",
      prefix: "德",
    });

    const u = new URL(capturedUrl);
    assert.equal(u.searchParams.get("stepId"), "41090368");
    assert.equal(u.searchParams.get("entryId"), "21847712");
    assert.equal(u.searchParams.get("fieldId"), "4a682f09-70f0-4f13-b232-e044f34c6c5c");
    assert.equal(u.searchParams.get("release"), "true");
    assert.equal(new URLSearchParams(capturedBody).has("fieldId"), false);
    assert.equal(res.items[0]?.codeId, "276");
  });
});
