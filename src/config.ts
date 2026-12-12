import { isIPv4 } from "node:net";

export interface Config {
  apiKey: string;
  apiBaseUrl: string;
  requestTimeout: number;
  readOnly: boolean;
}

// AbortSignal.timeout uses Node timers, which fire after 1 ms above a signed 32-bit delay.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

function parseRequestTimeout(value: string): number {
  const timeout = Number(value);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TIMER_DELAY_MS) {
    throw new Error(
      `MCP_REQUEST_TIMEOUT must be a whole number of milliseconds between 1 and ${MAX_TIMER_DELAY_MS}, got "${value}"`
    );
  }
  return timeout;
}

function parseReadOnly(value: string): boolean {
  if (value !== "true" && value !== "false") {
    throw new Error(`MENTION_READ_ONLY must be "true" or "false", got "${value}"`);
  }
  return value === "true";
}

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "[::1]" ||
    (isIPv4(hostname) && hostname.startsWith("127."))
  );
}

function parseApiBaseUrl(value: string): string {
  const url = /^[\x21-\x7E]+$/.test(value) && URL.canParse(value) ? new URL(value) : null;
  if (
    !url ||
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username !== "" ||
    url.password !== ""
  ) {
    throw new Error(
      "MENTION_API_BASE_URL must be an http or https URL of visible ASCII characters, with no spaces, user name or password"
    );
  }
  if (/^\.|\.\./.test(url.hostname)) {
    throw new Error(
      "MENTION_API_BASE_URL must not have a host name that starts with a dot or has two dots in a row"
    );
  }
  if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) {
    throw new Error(
      "MENTION_API_BASE_URL must use https unless its host is localhost, [::1] or an address in 127.0.0.0/8"
    );
  }
  // url.search and url.hash are empty for a bare ? or #, which still swallows the appended endpoint.
  if (/[?#]/.test(value)) {
    throw new Error("MENTION_API_BASE_URL must not have a query or fragment (? or #)");
  }
  // url.pathname has . and .. segments resolved already; the parser reads %2e as . and \ as /.
  if (/[/\\](?:\.|%2e){1,2}(?=[/\\]|$)/i.test(value)) {
    throw new Error(
      'MENTION_API_BASE_URL must not have a "." or ".." path segment (also when written with %2e)'
    );
  }
  if (/%2f|%5c/i.test(url.pathname)) {
    throw new Error(
      "MENTION_API_BASE_URL must not have an encoded / or \\ (%2f or %5c) in its path"
    );
  }
  if (/\/\/[^/]/.test(url.pathname)) {
    throw new Error(
      "MENTION_API_BASE_URL must not have an empty path segment (two / or \\ in a row) other than trailing slashes"
    );
  }
  return value.replace(/(?<![/\\])[/\\]+$/, "");
}

export function loadConfig(): Config {
  const apiKey = process.env.MENTION_API_KEY;
  if (!apiKey) {
    throw new Error("MENTION_API_KEY environment variable is required");
  }
  if (!/^[\x20-\x7E]+$/.test(apiKey)) {
    throw new Error(
      "MENTION_API_KEY must contain only printable ASCII characters, without line breaks or other control characters"
    );
  }

  return {
    apiKey,
    apiBaseUrl: parseApiBaseUrl(process.env.MENTION_API_BASE_URL || "https://api.mention.net/api"),
    requestTimeout: parseRequestTimeout(process.env.MCP_REQUEST_TIMEOUT || "30000"),
    readOnly: parseReadOnly(process.env.MENTION_READ_ONLY || "false"),
  };
}
