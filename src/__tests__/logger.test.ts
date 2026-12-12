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

  it("should log the code of an error but not its other fields", () => {
    const { entries } = captureOutput();

    logError(
      "Failed to start MCP server",
      Object.assign(new Error("ENOENT: no such file or directory, open '/app/package.json'"), {
        code: "ENOENT",
        errno: -2,
        syscall: "open",
        path: "/app/package.json",
      })
    );

    expect(entries()[0].error).toEqual({
      name: "Error",
      message: "ENOENT: no such file or directory, open '/app/package.json'",
      code: "ENOENT",
      stack: expect.any(String),
    });
  });

  const circular: Record<string, unknown> = {};
  circular.self = circular;

  const refused = (address: string) =>
    Object.assign(new Error(`connect ECONNREFUSED ${address}:443`), {
      code: "ECONNREFUSED",
      syscall: "connect",
      address,
      port: 443,
    });
  const loggedRefused = (address: string) => ({
    name: "Error",
    message: `connect ECONNREFUSED ${address}:443`,
    code: "ECONNREFUSED",
  });

  const listingItself = new AggregateError([], "retrying");
  listingItself.errors.push(listingItself);

  it.each([
    {
      label: "a fetch failure",
      cause: new TypeError("fetch failed", { cause: refused("127.0.0.1") }),
      logged: { name: "TypeError", message: "fetch failed", cause: loggedRefused("127.0.0.1") },
    },
    {
      label: "a timeout",
      cause: new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      logged: { name: "TimeoutError", message: "The operation was aborted due to timeout" },
    },
    {
      label: "an aggregate error with more errors than are listed",
      cause: Object.assign(
        new AggregateError(
          [refused("127.0.0.1"), "Bearer test-api-key", refused("::1"), refused("10.0.0.1")],
          ""
        ),
        { code: "ECONNREFUSED" }
      ),
      logged: {
        name: "AggregateError",
        message: "",
        code: "ECONNREFUSED",
        errors: [
          loggedRefused("127.0.0.1"),
          { type: "string" },
          loggedRefused("::1"),
          { truncated: true },
        ],
      },
    },
    {
      label: "an aggregate error with as many errors as are listed",
      cause: new AggregateError([refused("127.0.0.1"), refused("::1"), refused("10.0.0.1")], ""),
      logged: {
        name: "AggregateError",
        message: "",
        errors: [loggedRefused("127.0.0.1"), loggedRefused("::1"), loggedRefused("10.0.0.1")],
      },
    },
    {
      label: "an aggregate error that lists itself, without following its errors",
      cause: listingItself,
      logged: {
        name: "AggregateError",
        message: "retrying",
        errors: [{ name: "AggregateError", message: "retrying" }],
      },
    },
    {
      label: "an aggregate error whose errors are not an array",
      cause: Object.assign(new AggregateError([], "retrying"), { errors: null }),
      logged: { name: "AggregateError", message: "retrying" },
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

  const looping = new Error("retrying");
  looping.cause = looping;
  const fiveCausesDeep = [1, 2, 3, 4, 5].reduce(
    (cause) => new Error("retrying", { cause }),
    new Error("retrying")
  );

  it.each([
    { label: "loops", error: looping, cut: { truncated: true } },
    { label: "ends at the fifth cause", error: fiveCausesDeep, cut: undefined },
  ])(
    "should log five levels of causes and mark a cut only when the chain $label",
    ({ error, cut }) => {
      const { entries } = captureOutput();
      const retrying = (cause?: object) => ({ name: "Error", message: "retrying", cause });

      logError("Request failed", error);

      expect(entries()[0].error.cause).toEqual(
        retrying(retrying(retrying(retrying(retrying(cut)))))
      );
    }
  );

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
