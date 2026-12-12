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

  it("should escape unsafe characters (control and format characters, U+2028, U+2029 and stray variation selectors) in the line and give them back when it is parsed", () => {
    const { stderr, entries } = captureOutput();
    const text =
      "a\\\u007fb\u009bc\u202ed\u{E0041}e\u2028f\u2029g\u{FE00}\u{E0101}h\u{FE0F}i\u{200B}\u{FE01}\u{3164}\u{FE02} \u{FE03}\u{85}\u{FE04}j";
    const escapedLine = expect.stringMatching(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*\n$/u);

    logError(text, new Error(text), { [text]: text });
    logError(text, undefined, {
      get q() {
        throw text;
      },
    });

    expect(String(stderr.mock.calls[0][0])).toContain(
      String.raw`a\\\u007fb\u009bc\u202ed\udb40\udc41e\u2028f\u2029g\ufe00\udb40\udd01h${"\u{FE0F}"}i\u200b\ufe01${"\u{3164}"}\ufe02 \ufe03\u0085\ufe04j`
    );
    expect(stderr.mock.calls.map(([chunk]) => chunk)).toEqual([escapedLine, escapedLine]);
    expect(entries()).toEqual([
      {
        time: expect.any(String),
        level: "error",
        msg: text,
        context: { [text]: text },
        error: { name: "Error", message: text, stack: expect.stringContaining(text) },
      },
      { time: expect.any(String), level: "error", msg: text, serializationError: text },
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

  const withThrowingGetter = <T extends object>(target: T, property: string) =>
    Object.defineProperty(target, property, {
      get() {
        throw new Error(`${property} cannot be read`);
      },
    });

  const { proxy: revoked, revoke } = Proxy.revocable(new Error("boom"), {});
  revoke();
  const { proxy: revokedList, revoke: revokeList } = Proxy.revocable<unknown[]>([], {});
  revokeList();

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
      label: "an aggregate error whose errors are a revoked proxy",
      cause: Object.assign(new AggregateError([], "retrying"), { errors: revokedList }),
      logged: { name: "AggregateError", message: "retrying", errors: { unreadable: true } },
    },
    {
      label: "an aggregate error whose errors are not an array",
      cause: Object.assign(new AggregateError([], "retrying"), { errors: null }),
      logged: { name: "AggregateError", message: "retrying" },
    },
    {
      label: "an error with a throwing message getter",
      cause: withThrowingGetter(new Error("boom"), "message"),
      logged: { unreadable: true },
    },
    {
      label: "a fetch failure whose cause is a revoked proxy",
      cause: new TypeError("fetch failed", { cause: revoked }),
      logged: { name: "TypeError", message: "fetch failed", cause: { unreadable: true } },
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

  const fiveCausesDeepUnreadable = [1, 2, 3, 4, 5].reduce(
    (cause) => new Error("retrying", { cause }),
    withThrowingGetter(new Error("retrying"), "cause")
  );

  const withUnreadableErrors = new AggregateError(
    [refused("::1"), withThrowingGetter(new Error("boom"), "name"), refused("10.0.0.1")],
    ""
  );
  withThrowingGetter(withUnreadableErrors.errors, "2");

  it.each([
    { label: "loops", error: looping, cut: { truncated: true } },
    { label: "ends at the fifth cause", error: fiveCausesDeep, cut: undefined },
    {
      label: "has a fifth cause whose cause getter throws",
      error: fiveCausesDeepUnreadable,
      cut: { unreadable: true },
    },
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
    {
      label: "an error with a throwing code getter",
      error: withThrowingGetter(new Error("Request failed"), "code"),
      logged: { unreadable: true },
    },
    {
      label: "a fetch failure with a throwing stack getter",
      error: withThrowingGetter(
        new TypeError("fetch failed", { cause: refused("127.0.0.1") }),
        "stack"
      ),
      logged: {
        name: "TypeError",
        message: "fetch failed",
        cause: loggedRefused("127.0.0.1"),
        stack: { unreadable: true },
      },
    },
    {
      label: "an error with a throwing cause getter",
      error: withThrowingGetter(new Error("Request failed"), "cause"),
      logged: {
        name: "Error",
        message: "Request failed",
        stack: expect.any(String),
        cause: { unreadable: true },
      },
    },
    {
      label: "an aggregate error with a throwing errors getter",
      error: withThrowingGetter(new AggregateError([], "retrying"), "errors"),
      logged: {
        name: "AggregateError",
        message: "retrying",
        errors: { unreadable: true },
        stack: expect.any(String),
      },
    },
    {
      label:
        "an aggregate error whose second error has a throwing name getter and whose third error cannot be read",
      error: withUnreadableErrors,
      logged: {
        name: "AggregateError",
        message: "",
        errors: [loggedRefused("::1"), { unreadable: true }, { unreadable: true }],
        stack: expect.any(String),
      },
    },
    {
      label: "an error whose message is not a string and cannot be encoded",
      error: Object.assign(new Error("Request failed"), {
        message: {
          toJSON() {
            throw new Error("message cannot be encoded");
          },
        },
      }),
      logged: { name: "Error", stack: expect.any(String) },
    },
    {
      label:
        "an error whose message has 2000 characters on two lines, kept whole and cut before the frames",
      error: new Error(`fetch failed\n${"z".repeat(1987)}`),
      logged: {
        name: "Error",
        message: `fetch failed\n${"z".repeat(1987)}`,
        stack: expect.stringMatching(/^Error: fetch failed\nz{1980}… \[truncated\]\n {4}at /),
      },
    },
    {
      label: "an error whose message is cut inside an emoji",
      error: new Error(`${"z".repeat(1999)}😀`),
      logged: {
        name: "Error",
        message: `${"z".repeat(1999)}… [truncated]`,
        stack: expect.stringMatching(/^Error: z{1993}… \[truncated\]\n {4}at /),
      },
    },
    {
      label: "an error whose stack frames have more than 2000 characters",
      error: Object.assign(new Error("Request failed"), {
        stack: `Error: Request failed\n    at ${"f".repeat(2000)}`,
      }),
      logged: {
        name: "Error",
        message: "Request failed",
        stack: `Error: Request failed\n    at ${"f".repeat(1992)}… [truncated]`,
      },
    },
    {
      label: "an error whose stack has no frame and more than 2000 characters",
      error: Object.assign(new Error("Request failed"), { stack: "s".repeat(2001) }),
      logged: {
        name: "Error",
        message: "Request failed",
        stack: `${"s".repeat(2000)}… [truncated]`,
      },
    },
    {
      label: "an error whose name and code have more than 2000 characters",
      error: Object.assign(new Error("Request failed"), {
        name: "N".repeat(2001),
        code: "C".repeat(2001),
      }),
      logged: {
        name: `${"N".repeat(2000)}… [truncated]`,
        message: "Request failed",
        code: `${"C".repeat(2000)}… [truncated]`,
        stack: expect.any(String),
      },
    },
    {
      label: "an error proxy whose prototype cannot be read",
      error: new Proxy(new TypeError("terminated"), {
        getPrototypeOf() {
          throw new Error("prototype cannot be read");
        },
      }),
      logged: { unreadable: true },
    },
    { label: "a circular object", error: circular, logged: { unreadable: true } },
    { label: "undefined", error: undefined, logged: undefined },
    {
      label: "an object of 2000 characters of JSON",
      error: { body: "x".repeat(1989) },
      logged: { body: "x".repeat(1989) },
    },
    {
      label: "an object of more than 2000 characters of JSON",
      error: { body: "x".repeat(1990) },
      logged: { truncated: true, length: 2001, json: `{"body":"${"x".repeat(1990)}"` },
    },
    {
      label: "an object whose JSON is cut inside an emoji",
      error: { body: `${"x".repeat(1990)}😀` },
      logged: { truncated: true, length: 2003, json: `{"body":"${"x".repeat(1990)}` },
    },
  ])("should log $label with the message and context", ({ error, logged }) => {
    const { entries } = captureOutput();

    logError("Request failed", error, { endpoint: "/test" });

    expect(entries()).toEqual([
      {
        time: expect.any(String),
        level: "error",
        msg: "Request failed",
        context: { endpoint: "/test" },
        error: logged,
      },
    ]);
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
    logWarn("Rate limited", undefined, { attempt: 1 });

    expect(entries().map((entry) => ({ level: entry.level, context: entry.context }))).toEqual(
      expected.map((expectedLevel) => ({ level: expectedLevel, context: { attempt: 1 } }))
    );
  });

  it("should log the error of a warning as it logs that of an error, and no error when it has none", () => {
    const { entries } = captureOutput();

    logWarn("Unexpected alert in a Mention API alert list", new Error("boom"), {
      alert: "alert 1",
    });
    logWarn("Rate limited", undefined, { attempt: 1 });

    expect(entries()).toEqual([
      {
        time: expect.any(String),
        level: "warn",
        msg: "Unexpected alert in a Mention API alert list",
        context: { alert: "alert 1" },
        error: { name: "Error", message: "boom", stack: expect.any(String) },
      },
      { time: expect.any(String), level: "warn", msg: "Rate limited", context: { attempt: 1 } },
    ]);
  });

  it("should cut each string of the context over 2000 characters, at any depth", () => {
    const { entries } = captureOutput();

    logInfo("Tool call finished", {
      endpoint: `?q=${"q".repeat(1998)}`,
      cursor: "c".repeat(2000),
      count: 3,
      issues: [{ message: `${"z".repeat(1999)}😀`, path: ["alerts", 0] }],
    });

    expect(entries()[0].context).toEqual({
      endpoint: `?q=${"q".repeat(1997)}… [truncated]`,
      cursor: "c".repeat(2000),
      count: 3,
      issues: [{ message: `${"z".repeat(1999)}… [truncated]`, path: ["alerts", 0] }],
    });
  });

  it.each([
    {
      label: "has a cycle",
      context: circular,
      serializationError: expect.stringMatching(/^TypeError: Converting circular structure/),
    },
    {
      label: "throws a value without a string form",
      context: {
        get endpoint() {
          throw Object.create(null);
        },
      },
      serializationError: "object",
    },
    {
      label: "throws a string of more than 2000 characters",
      context: {
        get endpoint() {
          throw "x".repeat(2001);
        },
      },
      serializationError: `${"x".repeat(2000)}… [truncated]`,
    },
  ])(
    "should keep the message and error and replace the context with serializationError when the context $label",
    ({ context, serializationError }) => {
      const { entries } = captureOutput();

      logError("Tool call failed", new Error("boom"), context);

      expect(entries()).toEqual([
        {
          time: expect.any(String),
          level: "error",
          msg: "Tool call failed",
          error: { name: "Error", message: "boom", stack: expect.any(String) },
          serializationError,
        },
      ]);
    }
  );
});
