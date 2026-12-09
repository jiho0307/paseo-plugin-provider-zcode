import { describe, expect, it } from "vitest";
import {
  createDefaultFetchJson,
  ProjectTokenError,
  retryAfterMs,
  transportFailureCode,
} from "./project-token-request";

describe("what a rate limit asks for", () => {
  it.each<[string, string | null, number | undefined]>([
    ["a number of seconds", " 1.5 ", 1_500],
    ["a whole second", "3", 3_000],
    ["a date", "Tue, 14 Nov 2023 22:30:10 GMT", 10_000],
    ["nothing", null, undefined],
    ["words", "soon", undefined],
    ["a number it cannot hold", "1e308", undefined],
  ])("reads %s", (_, value, expected) => {
    expect(retryAfterMs(value, Date.parse("2023-11-14T22:30:00Z"))).toBe(expected);
  });

  it("names the status and the wait on the error of a failed request", async () => {
    const fetchJson = createDefaultFetchJson(
      async () => new Response(null, { status: 429, headers: { "Retry-After": "2" } }),
    );

    const failure: unknown = await fetchJson("https://api.z.ai/api/biz/x", {
      method: "GET",
    }).catch((error: unknown) => error);

    expect(failure).toMatchObject({
      name: "ProjectTokenError",
      code: "project_token_http_error",
      message: "ZCode token exchange failed with HTTP 429",
      status: 429,
      retryAfterMs: 2_000,
    });
  });
});

describe("the body of an answer", () => {
  it("fails one that is not JSON with a code, and without quoting it", async () => {
    const fetchJson = createDefaultFetchJson(
      async () => new Response("pat-secret", { status: 200 }),
    );

    const failure: unknown = await fetchJson("https://api.z.ai/api/biz/x", {
      method: "GET",
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ProjectTokenError);
    expect(failure).toMatchObject({
      code: "project_token_invalid_response",
      message: "ZCode answered with a body that is not JSON",
    });
  });

  it("names a connection that broke while the body was read the way ZCode does", async () => {
    const body = new ReadableStream({
      pull(controller) {
        controller.error(new TypeError("terminated"));
      },
    });
    const fetchJson = createDefaultFetchJson(async () => new Response(body, { status: 200 }));

    const failure: unknown = await fetchJson("https://api.z.ai/api/biz/x", {
      method: "GET",
    }).catch((error: unknown) => error);

    expect(failure).toMatchObject({
      name: "ProjectTokenError",
      code: "project_token_network_error",
      message: "project_token_network_error",
    });
  });

  it("strips raw messages from unexpected fetch errors", async () => {
    const fetchJson = createDefaultFetchJson(async () => {
      throw new Error("Bearer secret-login-token failed TLS");
    });

    const failure: unknown = await fetchJson("https://api.z.ai/api/biz/x", {
      method: "GET",
    }).catch((error: unknown) => error);

    expect(failure).toMatchObject({
      name: "ProjectTokenError",
      code: "project_token_request_failed",
      message: "ZCode token exchange failed",
    });
  });
});

describe("transportFailureCode", () => {
  it.each<[string, unknown, string | undefined]>([
    [
      "a request that ran out of time",
      new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      "project_token_timeout",
    ],
    [
      "a request that was aborted",
      Object.assign(new Error("This operation was aborted"), { name: "AbortError" }),
      "project_token_timeout",
    ],
    [
      "a connection that failed",
      Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), {
          code: "ECONNREFUSED",
        }),
      }),
      "project_token_network_error",
    ],
    ["any other failure", new Error("redirect count exceeded"), undefined],
  ])("names %s the way ZCode does", (_, error, code) => {
    expect(transportFailureCode(error)).toBe(code);
  });
});
