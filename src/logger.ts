const severity = { debug: 0, info: 1, warn: 2, error: 3 } as const;

type Level = keyof typeof severity;

function isLevel(value: string | undefined): value is Level {
  return value !== undefined && Object.hasOwn(severity, value);
}

interface Fields {
  context: Record<string, unknown> | undefined;
  error?: unknown;
}

function serialize(time: string, level: Level, msg: string, fields: Fields) {
  try {
    const context = contextForLog(fields.context);
    return JSON.stringify({ time, level, msg, context, error: fields.error });
  } catch (error) {
    // errorForLog must only return values that JSON can encode, or this entry throws too.
    return JSON.stringify({
      time,
      level,
      msg,
      error: fields.error,
      serializationError: stringForLog(errorText(error)),
    });
  }
}

function errorText(error: unknown) {
  try {
    return String(error);
  } catch {
    return typeof error;
  }
}

function write(level: Level, msg: string, fields: Fields) {
  const configured = process.env.MCP_LOG_LEVEL;
  if (severity[level] < severity[isLevel(configured) ? configured : "info"]) {
    return;
  }

  const error = errorForLog(fields.error);
  const line = serialize(new Date().toISOString(), level, msg, { ...fields, error });
  process.stderr.write(`${escapeUnsafeCharacters(line)}\n`);
}

const UNSAFE_CHARACTERS =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|\p{Variation_Selector}(?<=[\s\p{Cc}\p{Default_Ignorable_Code_Point}]\p{Variation_Selector})|\p{Variation_Selector}(?=\p{Variation_Selector})/gu;

function escapeUnsafeCharacters(json: string) {
  return json.replace(UNSAFE_CHARACTERS, (character) =>
    character
      .split("")
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join("")
  );
}

const MAX_CAUSE_DEPTH = 5;
const MAX_AGGREGATED_ERRORS = 3;
const TRUNCATED = { truncated: true } as const;
const UNREADABLE = { unreadable: true } as const;
const MAX_LOGGED_LENGTH = 2000;

function cutToMaxLength(value: string) {
  return value.slice(0, MAX_LOGGED_LENGTH).replace(/\p{Cs}$/u, "");
}

function stringForLog(value: unknown) {
  if (typeof value !== "string") {
    return undefined;
  }
  return value.length > MAX_LOGGED_LENGTH ? `${cutToMaxLength(value)}… [truncated]` : value;
}

function describeError(error: unknown) {
  // Only the type of a non-Error value: it can hold secrets, or cycles that would void the whole entry.
  if (!(error instanceof Error)) {
    return { type: typeof error };
  }
  return {
    name: stringForLog(error.name),
    message: stringForLog(error.message),
    code: "code" in error ? stringForLog(error.code) : undefined,
  };
}

function describeErrors(errors: unknown[]) {
  const count = errors.length;
  const described = Array.from({ length: Math.min(count, MAX_AGGREGATED_ERRORS) }, (_, index) =>
    orUnreadable(() => describeError(errors[index]))
  );
  return count > MAX_AGGREGATED_ERRORS ? [...described, TRUNCATED] : described;
}

function summarizeError(error: unknown, depth: number): Record<string, unknown> | undefined {
  if (error === undefined) {
    return undefined;
  }
  if (depth > MAX_CAUSE_DEPTH) {
    return TRUNCATED;
  }
  if (!(error instanceof Error)) {
    return describeError(error);
  }
  return {
    ...describeError(error),
    errors: orUnreadable(() => {
      const errors: unknown = error instanceof AggregateError ? error.errors : undefined;
      return Array.isArray(errors) ? describeErrors(errors) : undefined;
    }),
    cause: orUnreadable(() => summarizeError(error.cause, depth + 1)),
  };
}

function orUnreadable<T>(read: () => T) {
  try {
    return read();
  } catch {
    return UNREADABLE;
  }
}

function valueForLog(value: unknown): unknown {
  const json = JSON.stringify(value);
  if (json === undefined) {
    return undefined;
  }
  return json.length > MAX_LOGGED_LENGTH
    ? { ...TRUNCATED, length: json.length, json: cutToMaxLength(json) }
    : JSON.parse(json);
}

function contextForLog(context: Record<string, unknown> | undefined): unknown {
  const json = JSON.stringify(context, (_key, value: unknown) => stringForLog(value) ?? value);
  return json === undefined ? undefined : JSON.parse(json);
}

function stackForLog(stack: unknown) {
  if (typeof stack !== "string") {
    return undefined;
  }
  const firstFrame = stack.indexOf("\n    at ");
  return firstFrame === -1
    ? stringForLog(stack)
    : `${stringForLog(stack.slice(0, firstFrame))}${stringForLog(stack.slice(firstFrame))}`;
}

function errorForLog(error: unknown) {
  return orUnreadable(() =>
    error instanceof Error
      ? { ...summarizeError(error, 0), stack: orUnreadable(() => stackForLog(error.stack)) }
      : valueForLog(error)
  );
}

export function logError(message: string, error?: unknown, context?: Record<string, unknown>) {
  write("error", message, { context, error });
}

export function logInfo(message: string, context?: Record<string, unknown>) {
  write("info", message, { context });
}

export function logWarn(message: string, error?: unknown, context?: Record<string, unknown>) {
  write("warn", message, { context, error });
}

export function logDebug(message: string, context?: Record<string, unknown>) {
  write("debug", message, { context });
}
