import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, type MockedFunction, vi } from "vitest";
import { z } from "zod";
import { MentionAPIClient, parseResponse } from "../api-client.js";
import type { Config } from "../config.js";
import { logError } from "../logger.js";

const mockFetch = vi.fn() as MockedFunction<typeof fetch>;
global.fetch = mockFetch;

vi.mock("../logger.js", () => ({
  logError: vi.fn(),
  logDebug: vi.fn(),
}));

describe("MentionAPIClient", () => {
  let client: MentionAPIClient;
  let config: Config;

  beforeEach(() => {
    config = {
      apiKey: "test-api-key",
      apiBaseUrl: "https://api.test.com",
      logLevel: "info",
      requestTimeout: 5000,
      readOnly: false,
    };
    client = new MentionAPIClient(config, "1.2.3");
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
        new ProtocolError(ProtocolErrorCode.InvalidRequest, "Invalid API key", { status: 401 })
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
    const planReason = "Your plan has no statistics access";

    it.each([
      {
        label: "a 403 with an error field",
        status: 403,
        body: { error: planReason },
        error: new ProtocolError(ProtocolErrorCode.InvalidRequest, `Access denied: ${planReason}`, {
          status: 403,
        }),
      },
      {
        label: "a 403 with a message field",
        status: 403,
        body: { code: 403, message: planReason },
        error: new ProtocolError(ProtocolErrorCode.InvalidRequest, `Access denied: ${planReason}`, {
          status: 403,
        }),
      },
      {
        label: "a 403 without a reason",
        status: 403,
        body: {},
        error: new ProtocolError(ProtocolErrorCode.InvalidRequest, "Access denied", {
          status: 403,
        }),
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
        error: new ProtocolError(
          ProtocolErrorCode.InternalError,
          "Mention API Error (HTTP 400): from: This value is not valid.",
          { status: 400 }
        ),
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
        error: new ProtocolError(
          ProtocolErrorCode.InternalError,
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
        error: new ProtocolError(
          ProtocolErrorCode.InternalError,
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
        error: new ProtocolError(
          ProtocolErrorCode.InternalError,
          "Mention API Error (HTTP 400): Syntax error, unexpected EOF on line 1, column 18 (at line 1, column 18)\nSyntax error, unexpected EOF on line 2, column 5 (at line 2, column 5)\nname: This value should not be blank.",
          { status: 400 }
        ),
      },
      {
        label: "a 500 without a known reason",
        status: 500,
        body: { foo: 1 },
        error: new ProtocolError(
          ProtocolErrorCode.InternalError,
          'HTTP 500: Internal Server Error - {"foo":1}',
          { status: 500 }
        ),
      },
    ])("should describe $label", async ({ status, body, error }) => {
      mockFetch.mockResolvedValue(
        Response.json(body, {
          status,
          statusText: status === 500 ? "Internal Server Error" : "",
        })
      );

      await expect(client.makeRequest("/test")).rejects.toThrow(error);
    });

    it("should handle 429 rate limit error properly", async () => {
      mockFetch.mockResolvedValue(
        Response.json({ error: { code: 429, message: "Rate limit exceeded" } }, { status: 429 })
      );

      await expect(client.makeRequest("/test")).rejects.toThrow(
        new ProtocolError(
          ProtocolErrorCode.InternalError,
          "Rate limit exceeded - please try again later",
          { status: 429 }
        )
      );
    });

    it.each([
      {
        status: 401,
        statusText: "Unauthorized",
        error: new ProtocolError(ProtocolErrorCode.InvalidRequest, "Invalid API key", {
          status: 401,
        }),
      },
      {
        status: 403,
        statusText: "Forbidden",
        error: new ProtocolError(ProtocolErrorCode.InvalidRequest, "Access denied", {
          status: 403,
        }),
      },
      {
        status: 429,
        statusText: "Too Many Requests",
        error: new ProtocolError(
          ProtocolErrorCode.InternalError,
          "Rate limit exceeded - please try again later",
          { status: 429 }
        ),
      },
      {
        status: 502,
        statusText: "Bad Gateway",
        error: new ProtocolError(ProtocolErrorCode.InternalError, "HTTP 502: Bad Gateway", {
          status: 502,
        }),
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
      }
    );

    it("should describe a 200 whose body is not JSON as an unexpected response", async () => {
      mockFetch.mockResolvedValue(
        new Response("<html><body>OK</body></html>", {
          headers: { "Content-Type": "text/html" },
        })
      );

      await expect(client.makeRequest("/test")).rejects.toThrow(
        new ProtocolError(
          ProtocolErrorCode.InternalError,
          "The Mention API returned an unexpected response: the body is not JSON",
          { status: 200 }
        )
      );
      expect(logError).toHaveBeenCalledWith(
        "The Mention API returned an unexpected response: the body is not JSON",
        expect.any(SyntaxError),
        expect.objectContaining({ endpoint: "/test", status: 200 })
      );
    });

    it("should handle network errors", async () => {
      mockFetch.mockRejectedValue(new Error("Network error"));

      await expect(client.makeRequest("/test")).rejects.toThrow(
        new ProtocolError(ProtocolErrorCode.InternalError, "Network request failed: Network error")
      );
    });

    it("should time out when the response body stalls", { timeout: 1000 }, async () => {
      const slowClient = new MentionAPIClient({ ...config, requestTimeout: 10 }, "1.2.3");
      mockFetch.mockImplementation(async (_url, init) => {
        const signal = init?.signal;
        const body = new ReadableStream({
          start(controller) {
            signal?.addEventListener("abort", () => controller.error(signal.reason));
          },
        });
        return new Response(body);
      });

      await expect(slowClient.makeRequest("/test")).rejects.toThrow(
        new ProtocolError(ProtocolErrorCode.InternalError, "Request timeout")
      );
    });
  });

  describe("getAccountInfo", () => {
    it("should cache account info", async () => {
      const mockAccountData = {
        account: {
          id: "test-account",
          subscription: { advanced_query_access: true },
          groups: [{ id: "group1", name: "Test Group" }],
        },
      };

      mockFetch.mockResolvedValue(Response.json(mockAccountData));

      const result1 = await client.getAccountInfo();
      expect(result1).toEqual(mockAccountData);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      const result2 = await client.getAccountInfo();
      expect(result2).toEqual(mockAccountData);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("should refresh cache after expiry", async () => {
      vi.useFakeTimers();
      const mockAccountData = {
        account: {
          id: "test-account",
          subscription: { advanced_query_access: true },
        },
      };

      mockFetch.mockImplementation(async () => Response.json(mockAccountData));

      await client.getAccountInfo();
      vi.advanceTimersByTime(5 * 60 * 1000 - 1);
      await client.getAccountInfo();
      expect(mockFetch).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(1);
      await client.getAccountInfo();
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it("should report an account with an unexpected field", async () => {
      mockFetch.mockResolvedValue(
        Response.json({ account: { id: 1, subscription: { advanced_query_access: true } } })
      );

      await expect(client.getAccountInfo()).rejects.toThrow(
        new ProtocolError(
          ProtocolErrorCode.InternalError,
          "The Mention API returned an unexpected account (account.id)"
        )
      );
    });
  });

  describe("parseResponse", () => {
    const ItemsSchema = z.object({ items: z.array(z.object({ id: z.string() })) });

    it("should name the first unexpected field and log every issue", () => {
      expect(() =>
        parseResponse(ItemsSchema, { items: [{ id: "a" }, { id: 1 }, {}] }, "item list")
      ).toThrow(
        new ProtocolError(
          ProtocolErrorCode.InternalError,
          "The Mention API returned an unexpected item list (items.1.id)"
        )
      );
      expect(logError).toHaveBeenCalledWith(
        "Unexpected Mention API response",
        [
          expect.objectContaining({ path: ["items", 1, "id"] }),
          expect.objectContaining({ path: ["items", 2, "id"] }),
        ],
        { what: "item list" }
      );
    });

    it("should name no field when the whole response is unexpected", () => {
      expect(() => parseResponse(ItemsSchema, null, "item list")).toThrow(
        new ProtocolError(
          ProtocolErrorCode.InternalError,
          "The Mention API returned an unexpected item list"
        )
      );
    });
  });

  describe("getAccountId", () => {
    it("should return account ID from account info", async () => {
      const mockAccountData = {
        account: {
          id: "test-account-id",
          subscription: { advanced_query_access: true },
        },
      };

      mockFetch.mockResolvedValue(Response.json(mockAccountData));

      const accountId = await client.getAccountId();
      expect(accountId).toBe("test-account-id");
    });
  });
});
