import { getEventListeners } from "node:events";
import { afterEach, beforeEach, describe, expect, it, type MockedFunction, vi } from "vitest";
import { z } from "zod";
import {
  apiPath,
  errorReason,
  MentionApiClient,
  MentionApiError,
  MentionApiNoResponseError,
  MentionApiResponseTooLargeError,
  parseResponse,
} from "../api-client.js";
import type { Config } from "../config.js";
import { logDebug, logError, logWarn } from "../logger.js";

const mockFetch = vi.fn() as MockedFunction<typeof fetch>;
global.fetch = mockFetch;

vi.mock("../logger.js", () => ({
  logError: vi.fn(),
  logWarn: vi.fn(),
  logDebug: vi.fn(),
}));

function spyOnRegExpWork() {
  const exec = RegExp.prototype.exec;
  const work = { between: 0, scanned: 0 };
  const spy = vi.spyOn(RegExp.prototype, "exec").mockImplementation(function (
    this: RegExp,
    subject: string
  ) {
    const start = this.global || this.sticky ? this.lastIndex : 0;
    const match = exec.call(this, subject);
    work.between += match ? match.index - start : 0;
    work.scanned += (match ? match.index + match[0].length : subject.length) - start;
    return match;
  });
  return { work, spy };
}

describe("MentionApiClient", () => {
  let client: MentionApiClient;
  let config: Config;

  beforeEach(() => {
    config = {
      apiKey: "test-api-key",
      apiBaseUrl: "https://api.test.com",
      requestTimeout: 5000,
      readOnly: false,
    };
    client = new MentionApiClient(config, "1.2.3");
    vi.clearAllMocks();
    mockFetch.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("makeRequest", () => {
    it("should make successful API request", async () => {
      mockFetch.mockResolvedValue(Response.json({ data: "test" }));

      const result = await client.makeRequest("/test");

      expect(mockFetch).toHaveBeenCalledWith(
        "https://api.test.com/test",
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: "Bearer test-api-key",
            "Content-Type": "application/json",
            "User-Agent": "mention-mcp-server/1.2.3",
            "Accept-Version": "1.21",
          }),
        })
      );
      expect(result).toEqual({ data: "test" });
    });

    it.each([
      {
        apiBaseUrl: "https://web.mention.com/api",
        endpoint: "/accounts/me",
        url: "https://web.mention.com/api/accounts/me",
      },
      {
        apiBaseUrl: "https://Example.COM:443/api",
        endpoint: "/accounts/me",
        url: "https://Example.COM:443/api/accounts/me",
      },
    ])(
      "should request $url for $apiBaseUrl followed by $endpoint",
      async ({ apiBaseUrl, endpoint, url }) => {
        mockFetch.mockResolvedValue(Response.json({}));

        await new MentionApiClient({ ...config, apiBaseUrl }, "1.2.3").makeRequest(endpoint);

        expect(mockFetch).toHaveBeenCalledWith(url, expect.anything());
      }
    );

    it.each([
      { apiBaseUrl: "http://127.0.0.1", endpoint: ".evil.com/accounts/me" },
      { apiBaseUrl: "http://localhost:80", endpoint: "80/x" },
      { apiBaseUrl: "https://api.test.com", endpoint: "@evil.com/accounts/me" },
      { apiBaseUrl: "http://localhost", endpoint: ":abc" },
      { apiBaseUrl: "https://web.mention.com/api", endpoint: "/../x" },
      { apiBaseUrl: "https://web.mention.com/api", endpoint: "/%2e%2e/x" },
      { apiBaseUrl: "https://web.mention.com/api", endpoint: "x" },
    ])(
      "should send nothing when $apiBaseUrl followed by $endpoint is not a URL under the base URL",
      async ({ apiBaseUrl, endpoint }) => {
        const otherClient = new MentionApiClient({ ...config, apiBaseUrl }, "1.2.3");

        await expect(otherClient.makeRequest(endpoint)).rejects.toThrow(
          new Error(`Endpoint ${JSON.stringify(endpoint)} does not stay under the API base URL`)
        );
        expect(mockFetch).not.toHaveBeenCalled();
      }
    );

    it.each([
      { method: undefined, redirect: "follow" },
      { method: "POST" as const, redirect: "manual" },
    ])("should send redirect $redirect for method $method", async ({ method, redirect }) => {
      mockFetch.mockResolvedValue(Response.json({}));

      await client.makeRequest("/test", { method });

      expect(mockFetch).toHaveBeenCalledWith(
        "https://api.test.com/test",
        expect.objectContaining({ redirect })
      );
    });

    it.each([
      { label: "204", status: 204, body: null },
      { label: "200 with an empty body", status: 200, body: "" },
    ])("should resolve to null for a $label response", async ({ status, body }) => {
      mockFetch.mockResolvedValue(new Response(body, { status }));

      await expect(client.makeRequest("/test", { method: "POST" })).resolves.toBeNull();
    });

    it("should handle 401 error properly", async () => {
      mockFetch.mockResolvedValue(
        Response.json({ error: { code: 401, message: "Unauthorized" } }, { status: 401 })
      );

      await expect(client.makeRequest("/test")).rejects.toThrow(
        new MentionApiError("Invalid API key", { status: 401 })
      );
    });

    const syntaxError = (line: number, column: number) => ({
      message: `Syntax error, unexpected EOF on line ${line}, column ${column}`,
      level: "error",
      bounds: [
        {
          from: { row: line - 1, column: column - 1, column_utf16: column - 1 },
          to: { row: line - 1, column: column - 1, column_utf16: column - 1 },
        },
      ],
    });
    const reason = "This token cannot access this alert";
    const formErrorsAt32And33Levels = Array.from({ length: 32 }).reduce<object>(
      (node) => ({ children: { c: node } }),
      { errors: ["Read"], children: { c: { errors: ["Not read"] } } }
    );

    it.each([
      {
        label: "a 403 with an error field",
        status: 403,
        body: { error: reason },
        error: new MentionApiError(`Access denied: ${reason}`, { status: 403 }),
      },
      {
        label: "a 403 with a message field",
        status: 403,
        body: { code: 403, message: reason, max_alerts_reached: true },
        error: new MentionApiError(`Access denied: ${reason}`, { status: 403 }),
      },
      {
        label: "a 403 whose body is a JSON string",
        status: 403,
        body: reason,
        error: new MentionApiError(`Access denied: ${reason}`, { status: 403 }),
      },
      {
        label: "a 403 whose body is an empty JSON string",
        status: 403,
        body: "",
        error: new MentionApiError("Access denied", { status: 403 }),
      },
      {
        label: "a 403 without a reason",
        status: 403,
        body: { max_alerts_reached: "true" },
        error: new MentionApiError("Access denied", { status: 403 }),
      },
      {
        label: "a 403 at the alert limit whose message is whitespace only",
        status: 403,
        body: { message: " ", max_alerts_reached: true },
        error: new MentionApiError(
          "Access denied: The account has reached its alert limit (get_account's max_alerts)",
          { status: 403 }
        ),
      },
      {
        label: "a 400 with a field error",
        status: 400,
        body: {
          form: {
            children: {
              alerts: { children: [[]] },
              from: { errors: ["This value is not valid."] },
              to: [],
            },
          },
        },
        error: new MentionApiError("Mention API Error (HTTP 400): from: This value is not valid.", {
          status: 400,
        }),
      },
      {
        label: "a 400 with a form error",
        status: 400,
        body: {
          form: {
            errors: ["This form should not contain extra fields."],
            children: { alerts: { children: [[]] }, from: [], to: [] },
          },
        },
        error: new MentionApiError(
          "Mention API Error (HTTP 400): This form should not contain extra fields.",
          { status: 400 }
        ),
      },
      {
        label: "a 400 with nested field errors",
        status: 400,
        body: {
          form: {
            children: {
              name: [],
              query: {
                children: {
                  type: { errors: ["Query type can not be changed"] },
                  required_keywords: { errors: ["One keyword min."] },
                },
              },
            },
          },
          max_alerts_reached: false,
          boolean_errors: [],
        },
        error: new MentionApiError(
          "Mention API Error (HTTP 400): query.type: Query type can not be changed\nquery.required_keywords: One keyword min.",
          { status: 400 }
        ),
      },
      {
        label: "a 400 with Boolean query errors and a field error",
        status: 400,
        body: {
          form: {
            children: {
              name: { errors: ["This value should not be blank."] },
              query: {
                children: {
                  type: [],
                  query_string: {
                    errors: ["Syntax error, unexpected EOF on line 1, column 18"],
                  },
                },
              },
            },
          },
          max_alerts_reached: false,
          boolean_errors: [syntaxError(1, 18), syntaxError(2, 5)],
        },
        error: new MentionApiError(
          "Mention API Error (HTTP 400): Syntax error, unexpected EOF on line 1, column 18 (at line 1, column 18)\nSyntax error, unexpected EOF on line 2, column 5 (at line 2, column 5)\nname: This value should not be blank.",
          { status: 400 }
        ),
      },
      {
        label: "a 400 at the alert limit without a form error",
        status: 400,
        body: { form: { children: { name: [] } }, max_alerts_reached: true, boolean_errors: [] },
        error: new MentionApiError(
          "Mention API Error (HTTP 400): The account has reached its alert limit (get_account's max_alerts)",
          { status: 400 }
        ),
      },
      {
        label: "a 500 whose body is a JSON string",
        status: 500,
        body: reason,
        error: new MentionApiError(`Mention API Error (HTTP 500): ${reason}`, { status: 500 }),
      },
      {
        label: "a 500 without a known reason",
        status: 500,
        body: { foo: 1 },
        error: new MentionApiError('HTTP 500: Internal Server Error - {"foo":1}', { status: 500 }),
      },
      {
        label: "a 500 without a known reason whose body is above the cap",
        status: 500,
        body: { foo: "x".repeat(3000) },
        error: new MentionApiError(
          `HTTP 500: Internal Server Error - {"foo":"${"x".repeat(1992)}… [truncated]`,
          { status: 500 }
        ),
      },
      {
        label:
          "a 500 without a known reason whose body has line breaks, control and format characters and is above the cap until cleaned",
        status: 500,
        body: { foo: `a\u2028b\u2029\u0085 c\u007f\u009b${"\u200b".repeat(2000)}d\u202e\u2066e` },
        error: new MentionApiError('HTTP 500: Internal Server Error - {"foo":"a b c d e"}', {
          status: 500,
        }),
      },
      {
        label: "a 500 without a known reason whose body has a run of 70,000 spaces",
        status: 500,
        body: { foo: `a${" ".repeat(70_000)}b` },
        error: new MentionApiError('HTTP 500: Internal Server Error - {"foo":"a b"}', {
          status: 500,
        }),
      },
      {
        label: "a 502 without a known reason or status text",
        status: 502,
        body: { foo: 1 },
        error: new MentionApiError('HTTP 502 - {"foo":1}', { status: 502 }),
      },
      {
        label:
          "a 400 whose message has line breaks, control and format characters, variation selectors and a lone surrogate",
        status: 400,
        body: {
          message:
            "\u202eFirst\u2028\u0085second\u2029\u001b[31mthird\u0000\u001f\u007f\u009b\u200b\u2066fourth\ufe0f\u{e0100}fifth\ud800end\u{e0041}",
        },
        error: new MentionApiError(
          "Mention API Error (HTTP 400): First second [31mthird fourth fifth end",
          {
            status: 400,
          }
        ),
      },
      {
        label:
          "a 400 whose message has default-ignorable code points that are not format characters or variation selectors",
        status: 400,
        body: {
          message:
            "a\u{34f}b\u{115f}c\u{17b4}d\u{2065}e\u{3164}f\u{ffa0}g\u{fff8}h\u{e0000}i\u{e001f}j\u{e0080}k\u{e0fff}l",
        },
        error: new MentionApiError("Mention API Error (HTTP 400): a b c d e f g h i j k l", {
          status: 400,
        }),
      },
      {
        label: "a 400 whose message is above the cap, on several lines and cut within an emoji",
        status: 400,
        body: { message: `\n First line\r\n\tsecond line\n${"x".repeat(1976)}😀 end` },
        error: new MentionApiError(
          `Mention API Error (HTTP 400): First line second line ${"x".repeat(1976)}… [truncated]`,
          { status: 400 }
        ),
      },
      {
        label: "a 400 with many errors under one long field name",
        status: 400,
        body: {
          form: { children: { ["k".repeat(100_000)]: { errors: Array(6000).fill("Bad") } } },
        },
        error: new MentionApiError(
          `Mention API Error (HTTP 400): ${"k".repeat(2000)}… [truncated]`,
          {
            status: 400,
          }
        ),
      },
      {
        label: "a 400 whose first form error fills the cap",
        status: 400,
        body: {
          form: { children: { first: { errors: ["x".repeat(1993)] }, second: { errors: ["y"] } } },
        },
        error: new MentionApiError(
          `Mention API Error (HTTP 400): first: ${"x".repeat(1993)}… [truncated]`,
          { status: 400 }
        ),
      },
      {
        label: "a 400 with field errors 32 and 33 levels deep",
        status: 400,
        body: { form: formErrorsAt32And33Levels },
        error: new MentionApiError(`Mention API Error (HTTP 400): ${"c.".repeat(31)}c: Read`, {
          status: 400,
        }),
      },
    ])("should describe $label", async ({ status, body, error }) => {
      mockFetch.mockResolvedValue(
        Response.json(body, {
          status,
          statusText: status === 500 ? "Internal Server Error" : "",
        })
      );

      await expect(client.makeRequest("/test")).rejects.toThrow(error);
      expect(logError).toHaveBeenCalledExactlyOnceWith(
        "API response error",
        body,
        expect.objectContaining({ endpoint: "/test", status })
      );
    });

    it("should cut the body of an error without a known reason without cleaning all of it", async () => {
      const text = "x ".repeat(100_000);
      mockFetch.mockResolvedValue(
        Response.json({ foo: text }, { status: 500, statusText: "Internal Server Error" })
      );

      const { work, spy } = spyOnRegExpWork();
      let error: unknown;
      try {
        error = await client.makeRequest("/test").catch((caught: unknown) => caught);
      } finally {
        spy.mockRestore();
      }

      expect(error).toEqual(
        new MentionApiError(
          `HTTP 500: Internal Server Error - {"foo":"${"x ".repeat(996)}… [truncated]`,
          { status: 500 }
        )
      );
      expect(work.between).toBeLessThan(text.length / 10);
    });

    function chunkedBody(chunks: Uint8Array[], cancel?: () => void) {
      return new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            const chunk = chunks.shift();
            if (chunk === undefined) {
              controller.close();
            } else {
              controller.enqueue(chunk);
            }
          },
          cancel,
        },
        { highWaterMark: 0 }
      );
    }

    const encoder = new TextEncoder();
    const emojiBody = encoder.encode('{"message":"Bad 😀 query"}');
    const emojiSplitOffset = emojiBody.indexOf(0xf0) + 2;

    it.each([
      {
        label: "a character split between two chunks",
        body: () =>
          chunkedBody([
            emojiBody.subarray(0, emojiSplitOffset),
            emojiBody.subarray(emojiSplitOffset),
          ]),
        error: new MentionApiError("Mention API Error (HTTP 400): Bad 😀 query", { status: 400 }),
      },
      {
        label: "a byte order mark split between two chunks",
        body: () =>
          chunkedBody([
            Uint8Array.of(0xef, 0xbb),
            Uint8Array.of(0xbf, ...encoder.encode('{"message":"Bad query"}')),
          ]),
        error: new MentionApiError("Mention API Error (HTTP 400): Bad query", { status: 400 }),
      },
      {
        label: "a cut character after the JSON",
        body: () =>
          chunkedBody([encoder.encode('{"message":"Bad query"}'), Uint8Array.of(0xf0, 0x9f)]),
        error: new MentionApiError("HTTP 400: Bad Request", {
          status: 400,
          cause: expect.any(SyntaxError),
        }),
      },
      {
        label: "no body",
        body: () => null,
        error: new MentionApiError("HTTP 400: Bad Request", {
          status: 400,
          cause: expect.any(SyntaxError),
        }),
      },
    ])("should read an error response with $label", async ({ body, error }) => {
      mockFetch.mockResolvedValue(new Response(body(), { status: 400, statusText: "Bad Request" }));

      await expect(client.makeRequest("/test")).rejects.toThrow(error);
    });

    const head = `{"message":"${reason}","padding":"`;

    it.each([
      {
        label: "a 500 whose body passes 1 MiB by one byte in its second chunk",
        status: 500,
        statusText: "Internal Server Error",
        chunks: [`${head}${"x".repeat(1024 * 1024 - head.length)}`, "x", '"}'],
        unread: ['"}'],
        message: "HTTP 500: Internal Server Error",
      },
      {
        label: "a 403 whose body is over 1 MiB in bytes but not in UTF-16 code units",
        status: 403,
        statusText: "Forbidden",
        chunks: [`"${"€".repeat(349_525)}"`],
        unread: [],
        message: "Access denied",
      },
    ])(
      "should stop reading $label and describe it as a body that is not JSON",
      async ({ status, statusText, chunks, unread, message }) => {
        const unreadChunks = chunks.map((chunk) => encoder.encode(chunk));
        const cancel = vi.fn();
        mockFetch.mockResolvedValue(
          new Response(chunkedBody(unreadChunks, cancel), { status, statusText })
        );
        const overLimitError = new Error("The error response body is over 1048576 bytes");

        await expect(client.makeRequest("/test")).rejects.toThrow(
          new MentionApiError(message, { status, cause: overLimitError })
        );
        expect(logError).toHaveBeenCalledExactlyOnceWith(
          "Mention API request failed - could not parse error response",
          overLimitError,
          expect.objectContaining({ endpoint: "/test", status })
        );
        expect(cancel).toHaveBeenCalledOnce();
        expect(unreadChunks).toEqual(unread.map((chunk) => encoder.encode(chunk)));
      }
    );

    it("should read a 200 with a byte order mark and a character split between chunks", async () => {
      mockFetch.mockResolvedValue(
        new Response(
          chunkedBody([
            Uint8Array.of(0xef, 0xbb),
            Uint8Array.of(0xbf, ...emojiBody.subarray(0, emojiSplitOffset)),
            emojiBody.subarray(emojiSplitOffset),
          ])
        )
      );

      await expect(client.makeRequest("/test")).resolves.toEqual({ message: "Bad 😀 query" });
    });

    it("should stop reading a 200 whose body passes 16 MiB by one byte in its second chunk", async () => {
      const unreadChunks = [
        new Uint8Array(16 * 1024 * 1024),
        Uint8Array.of(0x20),
        Uint8Array.of(0x20),
      ];
      const cancel = vi.fn();
      mockFetch.mockResolvedValue(new Response(chunkedBody(unreadChunks, cancel)));
      const message =
        "The Mention API returned an unexpected response: the body is over 16777216 bytes";

      const request = client.makeRequest("/test");

      await expect(request).rejects.toThrow(
        new MentionApiResponseTooLargeError(message, { status: 200 })
      );
      await expect(request).rejects.toBeInstanceOf(MentionApiResponseTooLargeError);
      expect(logError).toHaveBeenCalledExactlyOnceWith(
        message,
        undefined,
        expect.objectContaining({ endpoint: "/test", status: 200 })
      );
      expect(cancel).toHaveBeenCalledOnce();
      expect(unreadChunks).toEqual([Uint8Array.of(0x20)]);
    });

    const depth = 20_000;

    it.each([
      {
        label: "form error",
        json: `{"form":${'{"children":{"child":'.repeat(depth)}{"errors":["Too deep"]}${"}}".repeat(depth)}}`,
        message: /^HTTP 400: Bad Request - (\(nested too deeply to show\)$|\{"form":)/,
      },
      {
        label: "form error message",
        json: `{"form":{"errors":[${"[".repeat(depth)}${"]".repeat(depth)}]}}`,
        message: /^Mention API Error \(HTTP 400\): (\(nested too deeply to show\)$|\[\[)/,
      },
    ])(
      "should keep the HTTP status when a $label is nested too deeply to read",
      async ({ json, message }) => {
        mockFetch.mockResolvedValue(new Response(json, { status: 400, statusText: "Bad Request" }));

        await expect(client.makeRequest("/test")).rejects.toMatchObject({
          name: "MentionApiError",
          status: 400,
          message: expect.stringMatching(message),
        });
      }
    );

    it("should handle 429 rate limit error properly", async () => {
      mockFetch.mockResolvedValue(
        Response.json({ error: { code: 429, message: "Rate limit exceeded" } }, { status: 429 })
      );

      await expect(client.makeRequest("/test")).rejects.toThrow(
        new MentionApiError("Rate limit exceeded - please try again later", { status: 429 })
      );
    });

    it.each([
      {
        status: 401,
        statusText: "Unauthorized",
        error: new MentionApiError("Invalid API key", {
          status: 401,
          cause: expect.any(SyntaxError),
        }),
      },
      {
        status: 403,
        statusText: "Forbidden",
        error: new MentionApiError("Access denied", {
          status: 403,
          cause: expect.any(SyntaxError),
        }),
      },
      {
        status: 429,
        statusText: "Too Many Requests",
        error: new MentionApiError("Rate limit exceeded - please try again later", {
          status: 429,
          cause: expect.any(SyntaxError),
        }),
      },
      {
        status: 502,
        statusText: "Bad Gateway",
        error: new MentionApiError("HTTP 502: Bad Gateway", {
          status: 502,
          cause: expect.any(SyntaxError),
        }),
      },
      {
        status: 503,
        statusText: "",
        error: new MentionApiError("HTTP 503", { status: 503, cause: expect.any(SyntaxError) }),
      },
    ])(
      "should describe a $status whose body is not JSON",
      async ({ status, statusText, error }) => {
        mockFetch.mockResolvedValue(
          new Response("<html><body><h1>Error</h1></body></html>", {
            status,
            statusText,
            headers: { "Content-Type": "text/html" },
          })
        );

        await expect(client.makeRequest("/test")).rejects.toThrow(error);
        expect(logError).toHaveBeenCalledExactlyOnceWith(
          "Mention API request failed - could not parse error response",
          expect.any(SyntaxError),
          expect.objectContaining({ endpoint: "/test", status })
        );
      }
    );

    const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");

    it.each([
      {
        status: 401,
        statusText: "Unauthorized",
        error: new MentionApiError("Invalid API key", { status: 401, cause: timeout }),
      },
      {
        status: 403,
        statusText: "Forbidden",
        error: new MentionApiError("Access denied (timed out reading the error details)", {
          status: 403,
          cause: timeout,
        }),
      },
      {
        status: 429,
        statusText: "Too Many Requests",
        error: new MentionApiError("Rate limit exceeded - please try again later", {
          status: 429,
          cause: timeout,
        }),
      },
      {
        status: 500,
        statusText: "Internal Server Error",
        error: new MentionApiError(
          "HTTP 500: Internal Server Error (timed out reading the error details)",
          { status: 500, cause: timeout }
        ),
      },
      {
        status: 504,
        statusText: " \u009b",
        error: new MentionApiError("HTTP 504 (timed out reading the error details)", {
          status: 504,
          cause: timeout,
        }),
      },
    ])(
      "should describe a $status whose error body timed out",
      async ({ status, statusText, error }) => {
        mockFetch.mockResolvedValue(
          new Response(new ReadableStream({ start: (controller) => controller.error(timeout) }), {
            status,
            statusText,
          })
        );

        await expect(client.makeRequest("/test")).rejects.toThrow(error);
        expect(logError).toHaveBeenCalledExactlyOnceWith(
          "Mention API request timed out while reading the error response",
          timeout,
          expect.objectContaining({ endpoint: "/test", status, timeout: 5000 })
        );
      }
    );

    const shownStatusText = `Bad Gateway ${"x".repeat(1988)}… [truncated]`;

    it.each([
      {
        label: "a JSON body without a reason",
        body: () => '{"foo":1}',
        error: new MentionApiError(`HTTP 502: ${shownStatusText} - {"foo":1}`, { status: 502 }),
        log: "API response error",
        logged: { foo: 1 },
      },
      {
        label: "a body that is not JSON",
        body: () => "<html></html>",
        error: new MentionApiError(`HTTP 502: ${shownStatusText}`, {
          status: 502,
          cause: expect.any(SyntaxError),
        }),
        log: "Mention API request failed - could not parse error response",
        logged: expect.any(SyntaxError),
      },
      {
        label: "a body whose read times out",
        body: () => new ReadableStream({ start: (controller) => controller.error(timeout) }),
        error: new MentionApiError(
          `HTTP 502: ${shownStatusText} (timed out reading the error details)`,
          { status: 502, cause: timeout }
        ),
        log: "Mention API request timed out while reading the error response",
        logged: timeout,
      },
    ])(
      "should single-space, trim and cap the status text of a 502 with $label in the error and the log",
      async ({ body, error, log, logged }) => {
        const response = new Response(body(), { status: 502 });
        // new Response rejects a status text with U+2028.
        Object.defineProperty(response, "statusText", {
          value: ` Bad\u2028\u202eGateway\u0085\u0000\u009b\u200b${"x".repeat(2000)}`,
        });
        mockFetch.mockResolvedValue(response);

        await expect(client.makeRequest("/test")).rejects.toThrow(error);
        expect(logError).toHaveBeenCalledExactlyOnceWith(
          log,
          logged,
          expect.objectContaining({ endpoint: "/test", status: 502, statusText: shownStatusText })
        );
      }
    );

    it("should describe a 200 whose body is not JSON as an unexpected response", async () => {
      mockFetch.mockResolvedValue(
        new Response("<html><body>OK</body></html>", {
          headers: { "Content-Type": "text/html" },
        })
      );

      await expect(client.makeRequest("/test")).rejects.toThrow(
        new MentionApiError(
          "The Mention API returned an unexpected response: the body is not JSON",
          { status: 200, cause: expect.any(SyntaxError) }
        )
      );
      expect(logError).toHaveBeenCalledWith(
        "The Mention API returned an unexpected response: the body is not JSON",
        expect.any(SyntaxError),
        expect.objectContaining({ endpoint: "/test", status: 200 })
      );
    });

    it.each([
      {
        failure: "a network error",
        phase: "before a response",
        cause: new TypeError("terminated"),
        status: undefined,
        respond: (error: Error) => Promise.reject(error),
        error: (cause: Error) =>
          new MentionApiNoResponseError("Network request failed: terminated", { cause }),
      },
      {
        failure: "a network error",
        phase: "while reading a 200 body",
        cause: new TypeError("terminated"),
        status: 200,
        respond: async (error: Error) =>
          new Response(new ReadableStream({ start: (controller) => controller.error(error) })),
        error: (cause: Error) =>
          new MentionApiError("Network request failed: terminated", { status: 200, cause }),
      },
      {
        failure: "a TimeoutError",
        phase: "before a response",
        cause: timeout,
        status: undefined,
        respond: (error: Error) => Promise.reject(error),
        error: (cause: Error) => new MentionApiNoResponseError("Request timeout", { cause }),
      },
    ])(
      "should report $failure $phase with its status",
      async ({ cause, status, respond, error }) => {
        mockFetch.mockImplementation(() => respond(cause));
        const expected = error(cause);

        await expect(client.makeRequest("/test")).rejects.toThrow(expected);
        expect(logError).toHaveBeenCalledExactlyOnceWith(
          expected.message,
          cause,
          expect.objectContaining({ endpoint: "/test", status })
        );
      }
    );

    const throwingOn = (property: string) =>
      Object.defineProperty(new TypeError("terminated"), property, {
        get() {
          throw new Error(`${property} cannot be read`);
        },
      });

    it.each([
      {
        label: "an error whose name getter throws",
        networkError: throwingOn("name"),
        message: "Network request failed: terminated",
      },
      {
        label: "an error whose message getter throws",
        networkError: throwingOn("message"),
        message: "Network request failed: (unreadable error)",
      },
      {
        label: "a value without a string form",
        networkError: Object.create(null),
        message: "Network request failed: (unreadable error)",
      },
      {
        label: "a proxy whose prototype cannot be read",
        networkError: new Proxy(new TypeError("terminated"), {
          getPrototypeOf() {
            throw new Error("prototype cannot be read");
          },
        }),
        message: "Network request failed: (unreadable error)",
      },
      {
        label: "a message above the cap",
        networkError: new TypeError("m".repeat(1_000_000)),
        message: `Network request failed: ${"m".repeat(2000)}… [truncated]`,
      },
      {
        label:
          "a message with line breaks, control and format characters, above the cap until cleaned",
        networkError: new TypeError(`\u202efetch\u2028\u001b[31mfailed${"\u200b".repeat(2000)}`),
        message: "Network request failed: fetch [31mfailed",
      },
      {
        label: "a message that cleaning empties",
        networkError: new TypeError(" \u{200b}\u{3164}\n"),
        message: "Network request failed",
      },
      {
        label: "a message with a run of 70,000 spaces",
        networkError: new TypeError(`fetch${" ".repeat(70_000)}failed`),
        message: "Network request failed: fetch failed",
      },
    ])("should report and log a network failure with $label", async ({ networkError, message }) => {
      mockFetch.mockRejectedValue(networkError);
      const sameError = expect.toSatisfy((value: unknown) => value === networkError);

      await expect(client.makeRequest("/test")).rejects.toThrow(
        new MentionApiNoResponseError(message, { cause: sameError })
      );
      expect(logError).toHaveBeenCalledExactlyOnceWith(
        message,
        sameError,
        expect.objectContaining({ endpoint: "/test", status: undefined })
      );
    });

    function stalledBody(signal: AbortSignal | null | undefined, reason?: unknown) {
      return new ReadableStream({
        start(controller) {
          signal?.addEventListener("abort", () => controller.error(reason ?? signal.reason));
        },
      });
    }

    const timedOut = expect.objectContaining({ name: "TimeoutError" });
    const nameThrowingError = throwingOn("name");

    it.each([
      { label: "without a caller signal", options: {}, cause: timedOut },
      {
        label: "with a caller signal",
        options: { signal: new AbortController().signal },
        cause: timedOut,
      },
      {
        label: "with an error whose name getter throws",
        options: {},
        reason: nameThrowingError,
        cause: nameThrowingError,
      },
    ])(
      "should time out when the response body stalls, $label",
      { timeout: 1000 },
      async ({ options, reason, cause }) => {
        const slowClient = new MentionApiClient({ ...config, requestTimeout: 10 }, "1.2.3");
        mockFetch.mockImplementation(
          async (_url, init) => new Response(stalledBody(init?.signal, reason))
        );

        await expect(slowClient.makeRequest("/test", options)).rejects.toThrow(
          new MentionApiError("Request timeout", { status: 200, cause })
        );
        expect(logError).toHaveBeenCalledExactlyOnceWith(
          "Request timeout",
          cause,
          expect.objectContaining({ endpoint: "/test", status: 200, timeout: 10 })
        );
      }
    );

    it("should say a 500 timed out reading its body when the read fails with an error whose name getter throws", {
      timeout: 1000,
    }, async () => {
      const slowClient = new MentionApiClient({ ...config, requestTimeout: 10 }, "1.2.3");
      mockFetch.mockImplementation(
        async (_url, init) =>
          new Response(stalledBody(init?.signal, nameThrowingError), {
            status: 500,
            statusText: "Internal Server Error",
          })
      );

      await expect(slowClient.makeRequest("/test")).rejects.toThrow(
        new MentionApiError(
          "HTTP 500: Internal Server Error (timed out reading the error details)",
          { status: 500, cause: nameThrowingError }
        )
      );
      expect(logError).toHaveBeenCalledExactlyOnceWith(
        "Mention API request timed out while reading the error response",
        nameThrowingError,
        expect.objectContaining({ endpoint: "/test", status: 500, timeout: 10 })
      );
    });

    const cancelledWhileWaiting = (signal: AbortSignal | null | undefined, cancel: () => void) =>
      new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason));
        cancel();
      });

    const cancelledMessage = "Mention API request cancelled";
    const cancelledByClient = new MentionApiNoResponseError("Request cancelled", {
      cause: "client cancelled",
    });
    const warnedOf = (method: string) => [
      [
        cancelledMessage,
        "client cancelled",
        expect.objectContaining({ endpoint: "/test", method }),
      ],
    ];

    it.each([
      {
        method: "GET" as const,
        phase: "waiting for the response",
        reason: "client cancelled",
        error: cancelledByClient,
        respond: cancelledWhileWaiting,
        debugged: 1,
        warned: [],
      },
      {
        method: "GET" as const,
        phase: "waiting for the response, with a TimeoutError as its reason",
        reason: timeout,
        error: new MentionApiNoResponseError("Request cancelled", { cause: timeout }),
        respond: cancelledWhileWaiting,
        debugged: 1,
        warned: [],
      },
      {
        method: "GET" as const,
        phase: "reading an error body",
        reason: "client cancelled",
        error: new MentionApiError("Request cancelled", { status: 500, cause: "client cancelled" }),
        respond: async (signal: AbortSignal | null | undefined, cancel: () => void) => {
          const response = new Response(stalledBody(signal), {
            status: 500,
            statusText: "Internal Server Error",
          });
          cancel();
          return response;
        },
        debugged: 1,
        warned: [],
      },
      {
        method: "POST" as const,
        phase: "waiting for the response",
        reason: "client cancelled",
        error: cancelledByClient,
        respond: cancelledWhileWaiting,
        debugged: 0,
        warned: warnedOf("POST"),
      },
      {
        method: "PUT" as const,
        phase: "waiting for the response",
        reason: "client cancelled",
        error: cancelledByClient,
        respond: cancelledWhileWaiting,
        debugged: 0,
        warned: warnedOf("PUT"),
      },
    ])(
      "should abort a $method and say it was cancelled when the caller cancels while $phase",
      async ({ method, reason, respond, error, debugged, warned }) => {
        const caller = new AbortController();
        mockFetch.mockImplementation((_url, init) =>
          respond(init?.signal, () => caller.abort(reason))
        );

        await expect(
          client.makeRequest("/test", { method, signal: caller.signal })
        ).rejects.toThrow(error);
        expect(logError).not.toHaveBeenCalled();
        expect(
          vi.mocked(logDebug).mock.calls.filter(([message]) => message === cancelledMessage)
        ).toHaveLength(debugged);
        expect(vi.mocked(logWarn).mock.calls).toEqual(warned);
      }
    );
  });

  describe("parseResponse", () => {
    const ItemsSchema = z.object({ items: z.array(z.object({ id: z.string() })) });

    const context = { what: "item list", endpoint: "/items?limit=2" };

    it("should name the first unexpected field and log only its issue with the endpoint", () => {
      expect(() =>
        parseResponse(ItemsSchema, { items: [{ id: "a" }, { id: 1 }, {}] }, context)
      ).toThrow(
        new MentionApiError("The Mention API returned an unexpected item list (items.1.id)", {
          cause: expect.any(z.ZodError),
        })
      );
      expect(logError).toHaveBeenCalledWith(
        "Unexpected Mention API response",
        [expect.objectContaining({ path: ["items", 1, "id"] })],
        { what: "item list", endpoint: "/items?limit=2" }
      );
    });

    it("should name no field when the whole response is unexpected", () => {
      expect(() => parseResponse(ItemsSchema, null, context)).toThrow(
        new MentionApiError("The Mention API returned an unexpected item list")
      );
    });
  });

  describe("getAccountId", () => {
    it("should cache the account id", async () => {
      mockFetch.mockImplementation(async () => Response.json({ account: { id: "test-account" } }));

      expect(await client.getAccountId()).toBe("test-account");
      expect(await client.getAccountId()).toBe("test-account");
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("should refresh the cached id after expiry", async () => {
      vi.useFakeTimers();
      mockFetch
        .mockImplementationOnce(async () => Response.json({ account: { id: "old" } }))
        .mockImplementationOnce(async () => Response.json({ account: { id: "new" } }));

      await client.getAccountId();
      vi.advanceTimersByTime(5 * 60 * 1000 - 1);
      expect(await client.getAccountId()).toBe("old");

      vi.advanceTimersByTime(1);
      expect(await Promise.all([client.getAccountId(), client.getAccountId()])).toEqual([
        "new",
        "new",
      ]);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it("should send one request for concurrent lookups", async () => {
      mockFetch.mockImplementation(async () => Response.json({ account: { id: "test-account" } }));

      expect(await Promise.all([client.getAccountId(), client.getAccountId()])).toEqual([
        "test-account",
        "test-account",
      ]);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("should share a failed lookup with concurrent calls and send a new request after it", async () => {
      const networkError = new TypeError("fetch failed");
      mockFetch
        .mockRejectedValueOnce(networkError)
        .mockResolvedValueOnce(Response.json({ account: { id: "test-account" } }));
      const failure = {
        status: "rejected",
        reason: new MentionApiNoResponseError("Network request failed: fetch failed", {
          cause: networkError,
        }),
      };

      expect(await Promise.allSettled([client.getAccountId(), client.getAccountId()])).toEqual([
        failure,
        failure,
      ]);
      expect(await client.getAccountId()).toBe("test-account");
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it("should stop a caller waiting on the lookup when its signal aborts and keep the lookup running for the next caller", async () => {
      let answerLookup: (response: Response) => void = () => {};
      const lookupAnswered = new Promise<Response>((resolve) => {
        answerLookup = resolve;
      });
      mockFetch.mockImplementation((_url, init) =>
        Promise.race([
          lookupAnswered,
          new Promise<never>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          }),
        ])
      );
      const caller = new AbortController();
      const nextCaller = new AbortController();

      const cancelledLookup = client.getAccountId({ signal: caller.signal });
      caller.abort("client cancelled");
      const nextLookup = client.getAccountId({ signal: nextCaller.signal });
      answerLookup(Response.json({ account: { id: "test-account" } }));

      expect(await Promise.allSettled([cancelledLookup, nextLookup])).toEqual([
        { status: "rejected", reason: "client cancelled" },
        { status: "fulfilled", value: "test-account" },
      ]);
      expect(mockFetch).toHaveBeenCalledOnce();
      expect(getEventListeners(nextCaller.signal, "abort")).toEqual([]);
    });

    it("should reject a caller whose signal has already aborted without sending a request", async () => {
      mockFetch.mockResolvedValue(Response.json({ account: { id: "test-account" } }));

      await expect(
        client.getAccountId({ signal: AbortSignal.abort("client cancelled") })
      ).rejects.toBe("client cancelled");
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("should return the id when the rest of the account is missing or null", async () => {
      mockFetch.mockResolvedValue(
        Response.json({ account: { id: "test-account-id", subscription: null, groups: null } })
      );

      expect(await client.getAccountId()).toBe("test-account-id");
    });

    it.each([1, "", ".", "..", "\ud800"])(
      "should report an account id of %j as unexpected, log it once and not cache it",
      async (id) => {
        mockFetch
          .mockResolvedValueOnce(Response.json({ account: { id } }))
          .mockResolvedValueOnce(Response.json({ account: { id: "test-account" } }));

        await expect(client.getAccountId()).rejects.toThrow(
          new MentionApiError("The Mention API returned an unexpected account (account.id)")
        );
        expect(logError).toHaveBeenCalledExactlyOnceWith(
          "Unexpected Mention API response",
          expect.any(Array),
          { what: "account", endpoint: "/accounts/me" }
        );
        expect(await client.getAccountId()).toBe("test-account");
        expect(mockFetch).toHaveBeenCalledTimes(2);
      }
    );
  });
});

describe("errorReason", () => {
  const unreadable = (property: PropertyKey, target: object = {}) =>
    Object.defineProperty(target, property, {
      enumerable: true,
      get() {
        throw new Error("read past the limit");
      },
    });

  it.each([
    {
      label: "form errors",
      limit: "the reason is over the cap",
      body: {
        form: {
          children: { first: { errors: ["x".repeat(2000)] }, second: unreadable("errors") },
        },
      },
      reason: `first: ${"x".repeat(1993)}… [truncated]`,
    },
    {
      label: "Boolean query errors",
      limit: "the reason is over the cap",
      body: { boolean_errors: [{ message: "x".repeat(2001) }, unreadable("message")] },
      reason: `${"x".repeat(2000)}… [truncated]`,
    },
    {
      label: "blank form errors",
      limit: "it has read 2000 lines",
      body: { form: { errors: unreadable(2000, [...Array(1999).fill(" "), "Bad"]) } },
      reason: "Bad",
    },
    {
      label: "form errors that Boolean query errors replace",
      limit: "it has read 2000 lines",
      body: {
        boolean_errors: [{ message: "Bad" }],
        form: {
          children: {
            query: {
              children: { query_string: { errors: unreadable(1999, Array(1999).fill(0)) } },
            },
          },
        },
      },
      reason: "Bad",
    },
    {
      label: "form fields",
      limit: "it has visited 100,000 fields",
      body: {
        form: {
          children: unreadable("last", {
            ...Object.fromEntries(Array.from({ length: 99_999 }, (_, i) => [`f${i}`, {}])),
            penultimate: { errors: ["Bad"] },
          }),
        },
      },
      reason: "penultimate: Bad",
    },
    {
      label: "an array of form fields",
      limit: "it has visited 100,000 fields",
      body: {
        form: {
          children: new Proxy(
            unreadable(100_000, [
              ...Array.from({ length: 99_999 }, () => ({})),
              { errors: ["Bad"] },
            ]),
            {
              get: (target, property) =>
                property === "length" ? 2 ** 32 : Reflect.get(target, property),
              ownKeys() {
                throw new Error("listed every index");
              },
            }
          ),
        },
      },
      reason: "99999: Bad",
    },
  ])("should stop reading $label once $limit", ({ body, reason }) => {
    expect(errorReason(body)).toBe(reason);
  });

  const message = "x".repeat(197);
  const fieldErrors = (errors: string[]) => (name: string) => ({
    form: { children: { [name]: { errors } } },
  });

  it.each([
    {
      label: "a field name of 15 MiB of spaces over many errors",
      text: " ".repeat(15 * 1024 * 1024),
      body: fieldErrors(Array(20).fill(message)),
      reason: `${`: ${message}\n`.repeat(10)}… [truncated]`,
    },
    {
      label: "a field name with a long run of spaces before its text",
      text: `${" ".repeat(2002)}${"x ".repeat(50_000)}`,
      body: fieldErrors(["Bad"]),
      reason: `${"x ".repeat(1000)}… [truncated]`,
    },
    {
      label: "a field name with a leading space and an emoji at the cap",
      text: ` ${"x".repeat(1999)}\u{1f600}${"y".repeat(100_000)}`,
      body: fieldErrors(["Bad"]),
      reason: `${"x".repeat(1999)}… [truncated]`,
    },
    {
      label: "a message of 100,000 runs of spaces with a space at each end of the cap",
      text: ` ${"x".repeat(2000)} ${"x ".repeat(100_000)}`,
      body: (text: string) => ({ message: text }),
      reason: `${"x".repeat(2000)}… [truncated]`,
    },
  ])(
    "should give the reason of $label without cleaning all of it",
    ({ text, body, reason: expected }) => {
      const { work, spy } = spyOnRegExpWork();
      let reason: string | undefined;
      try {
        reason = errorReason(body(text));
      } finally {
        spy.mockRestore();
      }

      expect(reason).toBe(expected);
      expect(work.between).toBeLessThan(text.length / 10);
      expect(work.scanned).toBeLessThan(2 * text.length);
    }
  );
});

describe("apiPath", () => {
  it.each([
    { segment: "2000001", path: "/accounts/a1/alerts/2000001" },
    { segment: "...", path: "/accounts/a1/alerts/..." },
    { segment: "1/../x?y=#z%2F", path: "/accounts/a1/alerts/1%2F..%2Fx%3Fy%3D%23z%252F" },
  ])("should put $segment in the path as $path", ({ segment, path }) => {
    expect(apiPath`/accounts/${"a1"}/alerts/${segment}`).toBe(path);
  });

  it.each(["", ".", "..", "\ud800"])("should reject the segment %j", (segment) => {
    expect(() => apiPath`/accounts/${"a1"}/alerts/${segment}`).toThrow(
      new Error(`Invalid path segment: ${JSON.stringify(segment)}`)
    );
  });
});
