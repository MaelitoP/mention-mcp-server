import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logDebug, logError, logInfo, logWarn } from "../logger.js";

describe("Logger", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  function captureOutput() {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const entries = () => stderr.mock.calls.map(([chunk]) => JSON.parse(String(chunk)));
    return { stderr, stdout, entries };
  }

  it("should write one JSON line per entry to stderr and nothing to stdout", () => {
    const { stderr, stdout, entries } = captureOutput();

    logError(
      "Failed to load configuration",
      new Error("MENTION_API_KEY environment variable is required"),
      { attempt: 1 }
    );

    expect(stdout).not.toHaveBeenCalled();
    expect(String(stderr.mock.calls[0][0])).toMatch(/^\{.*\}\n$/);
    expect(entries()).toEqual([
      {
        time: expect.any(String),
        level: "error",
        msg: "Failed to load configuration",
        context: { attempt: 1 },
        error: {
          name: "Error",
          message: "MENTION_API_KEY environment variable is required",
          stack: expect.any(String),
        },
      },
    ]);
  });

  const circular: Record<string, unknown> = {};
  circular.self = circular;

  it.each([
    {
      label: "a fetch failure",
      cause: new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), {
          code: "ECONNREFUSED",
          syscall: "connect",
          address: "127.0.0.1",
          port: 443,
        }),
      }),
      logged: {
        name: "TypeError",
        message: "fetch failed",
        cause: {
          name: "Error",
          message: "connect ECONNREFUSED 127.0.0.1:443",
          code: "ECONNREFUSED",
        },
      },
    },
    {
      label: "a timeout",
      cause: new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      logged: { name: "TimeoutError", message: "The operation was aborted due to timeout" },
    },
    { label: "a string", cause: "Bearer test-api-key", logged: { type: "string" } },
    { label: "a circular object", cause: circular, logged: { type: "object" } },
  ])("should log the cause of an error when it is $label", ({ cause, logged }) => {
    const { entries } = captureOutput();

    logError("Request failed", new Error("Request failed", { cause }), { endpoint: "/test" });

    expect(entries()).toEqual([
      {
        time: expect.any(String),
        level: "error",
        msg: "Request failed",
        context: { endpoint: "/test" },
        error: {
          name: "Error",
          message: "Request failed",
          stack: expect.any(String),
          cause: logged,
        },
      },
    ]);
  });

  it("should stop after five levels of causes even when the chain loops", () => {
    const { entries } = captureOutput();
    const error = new Error("retrying");
    error.cause = error;
    const retrying = (cause?: object) => ({ name: "Error", message: "retrying", cause });

    logError("Request failed", error);

    expect(entries()[0].error.cause).toEqual(retrying(retrying(retrying(retrying(retrying())))));
  });

  it.each([
    { level: undefined, expected: ["info", "warn"] },
    { level: "verbose", expected: ["info", "warn"] },
    { level: "toString", expected: ["info", "warn"] },
    { level: "debug", expected: ["debug", "info", "warn"] },
    { level: "warn", expected: ["warn"] },
  ])("should log $expected when MCP_LOG_LEVEL is $level", ({ level, expected }) => {
    process.env.MCP_LOG_LEVEL = level;
    const { entries } = captureOutput();

    logDebug("Making API request", { attempt: 1 });
    logInfo("Tool call started", { attempt: 1 });
    logWarn("Rate limited", { attempt: 1 });

    expect(entries().map((entry) => ({ level: entry.level, context: entry.context }))).toEqual(
      expected.map((expectedLevel) => ({ level: expectedLevel, context: { attempt: 1 } }))
    );
  });

  it("should still write the message when the context cannot be serialized", () => {
    const { entries } = captureOutput();
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    logError("Tool call failed", new Error("boom"), circular);

    expect(entries()).toEqual([
      expect.objectContaining({ level: "error", msg: "Tool call failed" }),
    ]);
  });
});
