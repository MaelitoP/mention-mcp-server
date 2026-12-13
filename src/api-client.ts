import type { core, ZodError, ZodSafeParseResult, ZodType } from "zod";
import type { Config } from "./config.js";
import { logDebug, logError, logWarn } from "./logger.js";
import { type AccountId, AccountResponseSchema, isEncodablePathSegment } from "./types.js";

export function apiPath(strings: TemplateStringsArray, ...segments: string[]): string {
  for (const segment of segments) {
    if (!isEncodablePathSegment(segment)) {
      throw new Error(`Invalid path segment: ${JSON.stringify(segment)}`);
    }
  }
  return String.raw({ raw: strings }, ...segments.map(encodeURIComponent));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isTimeout(error: unknown): boolean {
  try {
    return error instanceof Error && error.name === "TimeoutError";
  } catch {
    return false;
  }
}

function thrownErrorText(error: unknown): string {
  try {
    return String(error instanceof Error ? error.message : error);
  } catch {
    return "(unreadable error)";
  }
}

function isMentionApiError(error: unknown): boolean {
  try {
    return error instanceof MentionApiError;
  } catch {
    return false;
  }
}

export class MentionApiError extends Error {
  readonly status: number | undefined;

  constructor(message: string, options: ErrorOptions & { status?: number } = {}) {
    super(message, options);
    this.name = "MentionApiError";
    this.status = options.status;
  }
}

export class MentionApiNoResponseError extends MentionApiError {
  declare readonly status: undefined;

  constructor(message: string, options: ErrorOptions = {}) {
    super(message, { ...options, status: undefined });
    this.name = "MentionApiNoResponseError";
  }
}

export class MentionApiResponseTooLargeError extends MentionApiError {
  declare readonly status: number;

  constructor(message: string, options: ErrorOptions & { status: number }) {
    super(message, options);
    this.name = "MentionApiResponseTooLargeError";
  }
}

// abortEarly is internal to zod (only validate sets it): this annotation catches its removal, not safeParse ignoring it.
const ABORT_EARLY_CONTEXT: core.ParseContextInternal<core.$ZodIssue> = { abortEarly: true };

export function safeParseAbortEarly<T>(schema: ZodType<T>, data: unknown): ZodSafeParseResult<T> {
  return schema.safeParse(data, ABORT_EARLY_CONTEXT);
}

export function parseResponse<T>(
  schema: ZodType<T>,
  data: unknown,
  { what, endpoint, partial }: { what: string; endpoint: string; partial?: boolean }
): T {
  const result = safeParseAbortEarly(schema, data);
  if (result.success) {
    return result.data;
  }
  logError("Unexpected Mention API response", result.error.issues, { what, endpoint, partial });
  throw new MentionApiError(
    withFirstIssuePath(`The Mention API returned an unexpected ${what}`, result.error),
    { cause: result.error }
  );
}

export function withFirstIssuePath(text: string, error: ZodError): string {
  const path = singleSpaced(capped(error.issues[0]?.path.map(String).join(".") ?? "")).trim();
  return path ? `${text} (${path})` : text;
}

const MAX_ERROR_TEXT_LENGTH = 2000;
const MAX_ERROR_BODY_BYTES = 1024 * 1024;
const MAX_RESPONSE_BODY_BYTES = 16 * 1024 * 1024;
const MAX_FORM_DEPTH = 32;
const MAX_FORM_FIELDS = 100_000;
// Twice the lines a full reason can show, a character and a line break each, to leave room for blank errors and those Boolean query errors replace.
const MAX_REASON_LINES = MAX_ERROR_TEXT_LENGTH;

function capped(text: string): string {
  if (text.length <= MAX_ERROR_TEXT_LENGTH) {
    return text;
  }
  return `${text.slice(0, MAX_ERROR_TEXT_LENGTH).replace(/\p{Cs}$/u, "")}… [truncated]`;
}

async function bodyText(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number
): Promise<string | undefined> {
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for await (const chunk of body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) {
      return undefined;
    }
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    // Node 22 and 24 overflow the stack on JSON nested a few thousand levels deep, which JSON.parse accepts.
    return "(nested too deeply to show)";
  }
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : jsonText(value);
}

function* formErrors(form: unknown): Generator<{ path: string; message: unknown }> {
  let fieldsLeft = MAX_FORM_FIELDS;
  function* walk(
    node: unknown,
    path: string,
    depth: number
  ): Generator<{ path: string; message: unknown }> {
    if (!isRecord(node) || depth > MAX_FORM_DEPTH) {
      return;
    }
    const errors: unknown[] = Array.isArray(node.errors) ? node.errors : [];
    for (const message of errors) {
      yield { path, message };
    }
    const children = node.children;
    if (isRecord(children)) {
      const names = Array.isArray(children)
        ? Array.from({ length: Math.min(children.length, fieldsLeft) }, (_, index) => String(index))
        : Object.keys(children);
      for (const name of names) {
        if (fieldsLeft === 0) {
          return;
        }
        fieldsLeft -= 1;
        // Two past the cap, since the reason can lose one character to its trim and one to a UTF-16 pair this cut splits.
        const segment = singleSpacedPrefix(name, MAX_ERROR_TEXT_LENGTH + 2);
        yield* walk(children[name], path ? `${path}.${segment}` : segment, depth + 1);
      }
    }
  }
  yield* walk(form, "", 0);
}

function formatBooleanError(error: unknown): string {
  if (!isRecord(error) || typeof error.message !== "string") {
    return asText(error);
  }
  const bounds: unknown[] = Array.isArray(error.bounds) ? error.bounds : [];
  const positions = bounds.flatMap((bound) =>
    isRecord(bound) &&
    isRecord(bound.from) &&
    typeof bound.from.row === "number" &&
    typeof bound.from.column === "number"
      ? [`line ${bound.from.row + 1}, column ${bound.from.column + 1}`]
      : []
  );
  return positions.length > 0 ? `${error.message} (at ${positions.join("; ")})` : error.message;
}

function* reasonLines(body: unknown): Generator<string> {
  if (typeof body === "string") {
    yield body;
    return;
  }
  if (!isRecord(body)) {
    return;
  }
  const booleanErrors: unknown[] = Array.isArray(body.boolean_errors) ? body.boolean_errors : [];
  let hasErrorLines = false;
  let linesLeft = MAX_REASON_LINES;
  for (const error of booleanErrors) {
    hasErrorLines = true;
    yield formatBooleanError(error);
    linesLeft -= 1;
    if (linesLeft === 0) {
      return;
    }
  }
  for (const { path, message } of formErrors(body.form)) {
    if (booleanErrors.length === 0 || path !== "query.query_string") {
      hasErrorLines = true;
      yield path ? `${path}: ${asText(message)}` : asText(message);
    }
    linesLeft -= 1;
    if (linesLeft === 0) {
      return;
    }
  }
  if (hasErrorLines) {
    return;
  }
  if (typeof body.message === "string") {
    yield body.message;
  } else if (typeof body.error === "string") {
    yield body.error;
  } else if (isRecord(body.error) && typeof body.error.message === "string") {
    yield typeof body.error.details === "string"
      ? `${body.error.message} - ${body.error.details}`
      : body.error.message;
  }
}

// In a two-byte string, as a character above U+00FF makes one, V8 keeps a backtrack entry per code point of a run and throws a RangeError past about 8.4 million: a longer run comes in several matches.
const SINGLE_SPACED_RUNS = /[\s\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]{1,65536}/gu;

function singleSpaced(text: string): string {
  return text.replace(SINGLE_SPACED_RUNS, " ").replace(/ {2,}/g, " ");
}

function singleSpacedPrefix(text: string, length: number): string {
  let prefix = "";
  let end = 0;
  for (const run of text.matchAll(SINGLE_SPACED_RUNS)) {
    if (prefix.length + run.index - end >= length) {
      break;
    }
    if (run.index !== end || end === 0) {
      prefix += `${text.slice(end, run.index)} `;
    }
    end = run.index + run[0].length;
  }
  return prefix + text.slice(end, end + length - prefix.length);
}

export function errorReason(body: unknown): string | undefined {
  let reason = "";
  for (const line of reasonLines(body)) {
    // Three past the cap, since the trim can take a space from each end and the reason must still be over the cap.
    const oneLine = singleSpacedPrefix(line, MAX_ERROR_TEXT_LENGTH + 3).trim();
    if (oneLine !== "") {
      reason = reason ? `${reason}\n${oneLine}` : oneLine;
    }
    // Lines share their form path: cleaning them all can take far more memory than the body itself.
    if (reason.length > MAX_ERROR_TEXT_LENGTH) {
      break;
    }
  }
  if (reason) {
    return capped(reason);
  }
  return isRecord(body) && body.max_alerts_reached === true
    ? "The account has reached its alert limit (get_account's max_alerts)"
    : undefined;
}

function isUnderPathname(pathname: string, basePathname: string): boolean {
  return (
    basePathname === "/" || pathname === basePathname || pathname.startsWith(`${basePathname}/`)
  );
}

const ACCOUNT_CACHE_TTL_MS = 5 * 60 * 1000;

export class MentionApiClient {
  private readonly config: Config;
  private readonly apiOrigin: string;
  private readonly apiPathname: string;
  private readonly userAgent: string;
  private cachedAccountId: string | null = null;
  private accountCacheExpiry = 0;
  private pendingAccountId: Promise<string> | null = null;

  constructor(config: Config, serverVersion: string) {
    this.config = config;
    const { origin, pathname } = new URL(config.apiBaseUrl);
    this.apiOrigin = origin;
    this.apiPathname = pathname;
    this.userAgent = `mention-mcp-server/${serverVersion}`;
  }

  async makeRequest(
    endpoint: string,
    options:
      | { method?: "GET"; body?: never; signal?: AbortSignal }
      | { method: "POST" | "PUT"; body?: string; signal?: AbortSignal } = {}
  ): Promise<unknown> {
    const url = `${this.config.apiBaseUrl}${endpoint}`;
    const parsedUrl = URL.canParse(url) ? new URL(url) : null;
    if (
      !parsedUrl ||
      parsedUrl.origin !== this.apiOrigin ||
      !isUnderPathname(parsedUrl.pathname, this.apiPathname)
    ) {
      throw new Error(`Endpoint ${JSON.stringify(endpoint)} does not stay under the API base URL`);
    }
    const requestId = Math.random().toString(36).substring(7);
    const method = options.method ?? "GET";

    logDebug("Making API request", { requestId, endpoint, method });

    const timeoutSignal = AbortSignal.timeout(this.config.requestTimeout);
    let status: number | undefined;
    try {
      const response = await fetch(url, {
        method,
        body: options.body,
        // Node returns a 3xx as is: following it would re-send a write, or turn it into a GET.
        redirect: method === "GET" ? "follow" : "manual",
        signal: options.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal,
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          "Content-Type": "application/json",
          "User-Agent": this.userAgent,
          "Accept-Version": "1.21",
        },
      });
      status = response.status;

      if (!response.ok) {
        const statusText = capped(singleSpaced(response.statusText).trim());
        let rawErrorData: unknown;
        let isJson = false;
        let readFailure: unknown;
        let readTimedOut = false;

        try {
          const errorText = await bodyText(response.body, MAX_ERROR_BODY_BYTES);
          if (errorText === undefined) {
            throw new Error(`The error response body is over ${MAX_ERROR_BODY_BYTES} bytes`);
          }
          rawErrorData = JSON.parse(errorText);
          isJson = true;
          logError("API response error", rawErrorData, {
            requestId,
            endpoint,
            status: response.status,
            statusText,
          });
        } catch (readError) {
          if (options.signal?.aborted) {
            throw readError;
          }
          readFailure = readError;
          readTimedOut = timeoutSignal.aborted || isTimeout(readError);
          if (readTimedOut) {
            logError("Mention API request timed out while reading the error response", readError, {
              requestId,
              endpoint,
              status: response.status,
              statusText,
              timeout: this.config.requestTimeout,
            });
          } else {
            logError("Mention API request failed - could not parse error response", readError, {
              requestId,
              endpoint,
              status: response.status,
              statusText,
            });
          }
        }

        if (response.status === 401) {
          throw new MentionApiError("Invalid API key", {
            status: response.status,
            cause: readFailure,
          });
        }
        const reason = errorReason(rawErrorData);
        const timeoutNote = readTimedOut ? " (timed out reading the error details)" : "";
        if (response.status === 403) {
          throw new MentionApiError(
            reason ? `Access denied: ${reason}` : `Access denied${timeoutNote}`,
            { status: response.status, cause: readFailure }
          );
        }
        if (response.status === 429) {
          throw new MentionApiError("Rate limit exceeded - please try again later", {
            status: response.status,
            cause: readFailure,
          });
        }
        const statusLine = statusText
          ? `HTTP ${response.status}: ${statusText}`
          : `HTTP ${response.status}`;
        if (!isJson) {
          throw new MentionApiError(`${statusLine}${timeoutNote}`, {
            status: response.status,
            cause: readFailure,
          });
        }

        throw new MentionApiError(
          reason
            ? `Mention API Error (HTTP ${response.status}): ${reason}`
            : `${statusLine} - ${capped(singleSpacedPrefix(jsonText(rawErrorData), MAX_ERROR_TEXT_LENGTH + 1))}`,
          { status: response.status }
        );
      }

      const responseText = await bodyText(response.body, MAX_RESPONSE_BODY_BYTES);
      if (responseText === undefined) {
        const errorMsg = `The Mention API returned an unexpected response: the body is over ${MAX_RESPONSE_BODY_BYTES} bytes`;
        logError(errorMsg, undefined, { requestId, endpoint, status: response.status });
        throw new MentionApiResponseTooLargeError(errorMsg, { status: response.status });
      }
      let responseData: unknown;
      try {
        responseData = responseText ? JSON.parse(responseText) : null;
      } catch (parseError) {
        const errorMsg = "The Mention API returned an unexpected response: the body is not JSON";
        logError(errorMsg, parseError, { requestId, endpoint, status: response.status });
        throw new MentionApiError(errorMsg, { status: response.status, cause: parseError });
      }
      logDebug("API request successful", { requestId, endpoint });
      return responseData;
    } catch (error) {
      if (isMentionApiError(error)) {
        throw error;
      }
      const requestError = (message: string) =>
        status === undefined
          ? new MentionApiNoResponseError(message, { cause: error })
          : new MentionApiError(message, { status, cause: error });

      if (options.signal?.aborted) {
        if (method === "GET") {
          logDebug("Mention API request cancelled", { requestId, endpoint, status });
        } else {
          logWarn("Mention API request cancelled", error, { requestId, endpoint, method, status });
        }
        throw requestError("Request cancelled");
      }

      if (timeoutSignal.aborted || isTimeout(error)) {
        const errorMsg = "Request timeout";
        logError(errorMsg, error, {
          requestId,
          endpoint,
          status,
          timeout: this.config.requestTimeout,
        });
        throw requestError(errorMsg);
      }

      const detail = capped(singleSpaced(thrownErrorText(error)).trim());
      const errorMsg = detail ? `Network request failed: ${detail}` : "Network request failed";
      logError(errorMsg, error, { requestId, endpoint, status });
      throw requestError(errorMsg);
    }
  }

  async getAccountId({ signal }: { signal?: AbortSignal } = {}): Promise<string> {
    signal?.throwIfAborted();
    if (this.cachedAccountId !== null && Date.now() < this.accountCacheExpiry) {
      logDebug("Using cached account id");
      return this.cachedAccountId;
    }

    this.pendingAccountId ??= this.fetchAccountId().finally(() => {
      this.pendingAccountId = null;
    });
    if (signal === undefined) {
      return this.pendingAccountId;
    }
    let stopWaiting = () => {};
    const cancellation = new Promise<never>((_resolve, reject) => {
      stopWaiting = () => reject(signal.reason);
      signal.addEventListener("abort", stopWaiting, { once: true });
    });
    try {
      return await Promise.race([this.pendingAccountId, cancellation]);
    } finally {
      signal.removeEventListener("abort", stopWaiting);
    }
  }

  cacheAccountId(accountId: AccountId): void {
    this.cachedAccountId = accountId;
    this.accountCacheExpiry = Date.now() + ACCOUNT_CACHE_TTL_MS;
  }

  private async fetchAccountId(): Promise<string> {
    const endpoint = "/accounts/me";
    const rawData = await this.makeRequest(endpoint);
    const { account } = parseResponse(AccountResponseSchema, rawData, {
      what: "account",
      endpoint,
    });

    this.cacheAccountId(account.id);

    logDebug("Account id retrieved and cached", { accountId: account.id });
    return account.id;
  }
}
