import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../config.js";

describe("Config", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("should load config with required API key", () => {
    process.env.MENTION_API_KEY = "test-api-key";

    const config = loadConfig();

    expect(config.apiKey).toBe("test-api-key");
    expect(config.apiBaseUrl).toBe("https://web.mention.com/api");
    expect(config.requestTimeout).toBe(30000);
    expect(config.readOnly).toBe(false);
  });

  it("should throw error when API key is missing", () => {
    process.env.MENTION_API_KEY = undefined;

    expect(() => loadConfig()).toThrow("MENTION_API_KEY environment variable is required");
  });

  it("should use custom environment variables", () => {
    process.env.MENTION_API_KEY = "test-api-key";
    process.env.MENTION_API_BASE_URL = "https://custom.api.com";
    process.env.MCP_REQUEST_TIMEOUT = "60000";

    const config = loadConfig();

    expect(config.apiBaseUrl).toBe("https://custom.api.com");
    expect(config.requestTimeout).toBe(60000);
  });

  it.each([
    { name: "a line feed", apiKey: "test-api\nkey" },
    { name: "a carriage return", apiKey: "test-api\rkey" },
    { name: "a NUL", apiKey: "test-api\0key" },
    { name: "a trailing line feed", apiKey: "test-api-key\n" },
    { name: "a tab", apiKey: "test-api\tkey" },
    { name: "a unit separator", apiKey: "test-api\x1Fkey" },
    { name: "a DEL", apiKey: "test-api\x7Fkey" },
    { name: "a non-ASCII character", apiKey: "test-api-kéy" },
  ])("should reject a MENTION_API_KEY with $name without repeating it", ({ apiKey }) => {
    process.env.MENTION_API_KEY = apiKey;

    expect(() => loadConfig()).toThrow(
      new Error(
        "MENTION_API_KEY must contain only printable ASCII characters, without line breaks or other control characters"
      )
    );
  });

  it("should accept a MENTION_API_KEY with a space and a tilde", () => {
    process.env.MENTION_API_KEY = "test api~key";

    expect(loadConfig().apiKey).toBe("test api~key");
  });

  it.each([
    { apiBaseUrl: "", expected: "https://web.mention.com/api" },
    { apiBaseUrl: "http://127.0.0.1:8080/api", expected: "http://127.0.0.1:8080/api" },
    { apiBaseUrl: "http://127.1.2.3:8080/api", expected: "http://127.1.2.3:8080/api" },
    { apiBaseUrl: "http://localhost:8080/api", expected: "http://localhost:8080/api" },
    { apiBaseUrl: "http://LOCALHOST:8080/api", expected: "http://LOCALHOST:8080/api" },
    { apiBaseUrl: "http://[::1]:8080/api", expected: "http://[::1]:8080/api" },
    {
      apiBaseUrl: "http://[0:0:0:0:0:0:0:1]:8080/api",
      expected: "http://[0:0:0:0:0:0:0:1]:8080/api",
    },
    { apiBaseUrl: "http://2130706433:8080/api", expected: "http://2130706433:8080/api" },
    { apiBaseUrl: "http://127.0.0.1.:8080/api", expected: "http://127.0.0.1.:8080/api" },
    { apiBaseUrl: "https://web.mention.com/api%3Fx", expected: "https://web.mention.com/api%3Fx" },
    { apiBaseUrl: "https://web.mention.com/api/", expected: "https://web.mention.com/api" },
    { apiBaseUrl: "https://web.mention.com/api/\\/", expected: "https://web.mention.com/api" },
    {
      apiBaseUrl: "https://web.mention.com/.api/...",
      expected: "https://web.mention.com/.api/...",
    },
  ])("should accept MENTION_API_BASE_URL=$apiBaseUrl", ({ apiBaseUrl, expected }) => {
    process.env.MENTION_API_KEY = "test-api-key";
    process.env.MENTION_API_BASE_URL = apiBaseUrl;

    expect(loadConfig().apiBaseUrl).toBe(expected);
  });

  const invalidBaseUrlError =
    "MENTION_API_BASE_URL must be an http or https URL of visible ASCII characters, with no spaces, user name or password";
  const remoteHttpError =
    "MENTION_API_BASE_URL must use https unless its host is localhost, [::1] or an address in 127.0.0.0/8";
  const queryOrFragmentError = "MENTION_API_BASE_URL must not have a query or fragment (? or #)";
  const dotSegmentError =
    'MENTION_API_BASE_URL must not have a "." or ".." path segment (also when written with %2e)';
  const hostDotsError =
    "MENTION_API_BASE_URL must not have a host name that starts with a dot or has two dots in a row";
  const encodedSeparatorError =
    "MENTION_API_BASE_URL must not have an encoded / or \\ (%2f or %5c) in its path";
  const emptySegmentError =
    "MENTION_API_BASE_URL must not have an empty path segment (two / or \\ in a row) other than trailing slashes";

  it.each([
    ["web.mention.com/api", invalidBaseUrlError],
    ["https://web.mention.com ", invalidBaseUrlError],
    ["https://web.mention.com\x01", invalidBaseUrlError],
    ["ftp://web.mention.com/api", invalidBaseUrlError],
    ["https://user:secret@web.mention.com/api", invalidBaseUrlError],
    ["https://user@web.mention.com/api", invalidBaseUrlError],
    ["https://:secret@web.mention.com/api", invalidBaseUrlError],
    ["http://example.com/api", remoteHttpError],
    ["http://10.0.0.1/api", remoteHttpError],
    ["http://127.example.com/api", remoteHttpError],
    ["http://localhost.:8080/api", remoteHttpError],
    ["http://[::ffff:127.0.0.1]:8080/api", remoteHttpError],
    ["http://example.com/api?x=1", remoteHttpError],
    ["https://web.mention.com/api?x=1", queryOrFragmentError],
    ["https://web.mention.com/api#x", queryOrFragmentError],
    ["https://web.mention.com/api?", queryOrFragmentError],
    ["https://web.mention.com/api#", queryOrFragmentError],
    ["http://[::1]:8080/api?x=1", queryOrFragmentError],
    ["http://localhost/api/..", dotSegmentError],
    ["http://localhost/api/.", dotSegmentError],
    ["https://web.mention.com/api/..\\v2", dotSegmentError],
    ["https://web.mention.com/api/.%2E/", dotSegmentError],
    ["http://localhost/api\\..", dotSegmentError],
    ["https://./api", hostDotsError],
    ["https://%2Eweb.mention.com/api", hostDotsError],
    ["http://localhost../api", hostDotsError],
    ["https://web.mention.com/api%2f..", encodedSeparatorError],
    ["https://web.mention.com/api/%2F", encodedSeparatorError],
    ["https://web.mention.com/api%5cv2", encodedSeparatorError],
    ["http://localhost/api%5C..", encodedSeparatorError],
    ["https://web.mention.com.//api", emptySegmentError],
    ["http://localhost/api/\\v2", emptySegmentError],
  ])("should reject MENTION_API_BASE_URL=%j without repeating it", (apiBaseUrl, message) => {
    process.env.MENTION_API_KEY = "test-api-key";
    process.env.MENTION_API_BASE_URL = apiBaseUrl;

    expect(() => loadConfig()).toThrow(new Error(message));
  });

  it.each([
    { timeout: "", expected: 30000 },
    { timeout: "1", expected: 1 },
    { timeout: "2147483647", expected: 2147483647 },
  ])("should accept MCP_REQUEST_TIMEOUT=$timeout", ({ timeout, expected }) => {
    process.env.MENTION_API_KEY = "test-api-key";
    process.env.MCP_REQUEST_TIMEOUT = timeout;

    expect(loadConfig().requestTimeout).toBe(expected);
  });

  it.each(["abc", "30s", "0", "-1", "1.5", "2147483648"])(
    "should reject MCP_REQUEST_TIMEOUT=%s",
    (timeout) => {
      process.env.MENTION_API_KEY = "test-api-key";
      process.env.MCP_REQUEST_TIMEOUT = timeout;

      expect(() => loadConfig()).toThrow(
        `MCP_REQUEST_TIMEOUT must be a whole number of milliseconds between 1 and 2147483647, got "${timeout}"`
      );
    }
  );

  it.each([
    { readOnly: "", expected: false },
    { readOnly: "false", expected: false },
    { readOnly: "true", expected: true },
  ])("should accept MENTION_READ_ONLY=$readOnly", ({ readOnly, expected }) => {
    process.env.MENTION_API_KEY = "test-api-key";
    process.env.MENTION_READ_ONLY = readOnly;

    expect(loadConfig().readOnly).toBe(expected);
  });

  it.each(["1", "yes", "TRUE"])("should reject MENTION_READ_ONLY=%s", (readOnly) => {
    process.env.MENTION_API_KEY = "test-api-key";
    process.env.MENTION_READ_ONLY = readOnly;

    expect(() => loadConfig()).toThrow(
      `MENTION_READ_ONLY must be "true" or "false", got "${readOnly}"`
    );
  });
});
