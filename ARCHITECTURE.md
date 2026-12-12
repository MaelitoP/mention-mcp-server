# Architecture

The server is a Node.js process that speaks MCP over standard input and output and calls the Mention REST API with `fetch`. Its runtime dependencies are `@modelcontextprotocol/server` and `zod`.

## Files

| File | Role |
|------|------|
| `src/index.ts` | Entry point, the package's `bin`: loads the configuration, creates the API client and starts `serveStdio` |
| `src/config.ts` | `loadConfig`: reads and validates the environment variables |
| `src/server.ts` | `createServer`: builds the `McpServer` with its instructions, tools and prompt |
| `src/tools/index.ts` | `registerTools`: registers the tools, the ones that change data only outside read-only mode |
| `src/tools/<tool>.ts` | One file per tool, each exporting `register<Name>Tool(server, apiClient)` |
| `src/tools/alert_settings.ts` | `alertSettings`: the compact alert that `get_alert`, `create_alert` and `update_alert` return |
| `src/prompts/` | The `weekly-brand-report` prompt |
| `src/types.ts` | zod schemas: tool and prompt inputs (`...ArgsSchema`) and Mention API responses (`...ResponseSchema`) |
| `src/api-client.ts` | `MentionAPIClient`, `MentionApiError`, `parseResponse` and `apiPath` |
| `src/logger.ts` | JSON-line logging to standard error |
| `src/__tests__/` | Vitest tests |

## Startup

`src/index.ts` reads the version from the `package.json` one directory above it, calls `loadConfig()` and creates one `MentionAPIClient`. A missing `package.json` or one without a `version` string, a missing `MENTION_API_KEY` or one with a character outside printable ASCII, a `MENTION_API_BASE_URL` that is not an `http` or `https` URL of visible ASCII characters without a user name, password, query, fragment, or `.` or `..` path segment (also written with `%2e` or after a `\`), or that uses `http` with a host other than `localhost`, `[::1]` or an address in `127.0.0.0/8`, or an invalid `MCP_REQUEST_TIMEOUT` or `MENTION_READ_ONLY` makes startup throw: the error is logged as `Failed to start MCP server` and the process exits with status 1. The errors for `MENTION_API_KEY` and `MENTION_API_BASE_URL` give the rule, never the value, because these values can hold secrets that `fetch` would otherwise repeat in its error messages. Then it starts the server:

```ts
serveStdio(() => createServer(apiClient, version, { readOnly: config.readOnly }), {
  onerror: (error) => logError("MCP server error", error),
});
```

`serveStdio`, from `@modelcontextprotocol/server/stdio`, reads JSON-RPC messages from standard input and writes to standard output. An `initialize` request, or any request without a protocol claim in its `_meta`, selects revision 2025-11-25 and earlier. A request that carries revision 2026-07-28 in its `_meta` is served without a handshake. `serveStdio` takes an `McpServer` from the factory for the first request. After `server/discover`, a client can still fall back to `initialize`: `serveStdio` then discards that `McpServer` and takes another from the factory, which it keeps for the rest of the connection. Transport errors and messages it discards go to `onerror`.

`createServer` creates `new McpServer({ name: "mention-mcp-server", version }, { instructions })`, where `instructions` says what `get_account` and `list_alerts` give the other tools and, outside read-only mode, to call `get_account` first. It then calls `registerTools(server, apiClient, readOnly)` and `registerPrompts(server)`. `tools/list` returns each tool's zod input schema converted to JSON Schema 2020-12.

When standard input ends, `serveStdio` closes the connection and aborts the requests still running without answering them, then `src/index.ts` waits for standard output to flush and exits with status 0. It exits explicitly because the shared `/accounts/me` request is not aborted, and because `fetch` keeps trying to connect to an unreachable host for several seconds after its request is aborted. SIGINT and SIGTERM exit at once with status 0.

## A tool call

1. The client sends `tools/call`, for example `get_alert` with `{ "alert_id": "123" }`.
2. `McpServer` looks the name up among the registered tools. An unknown name, including a tool that read-only mode leaves out, gets a JSON-RPC error `-32602`, `Tool <name> not found`.
3. `McpServer` validates the arguments against the tool's input schema from `src/types.ts`. The schema applies defaults and transforms, such as turning a date-only `from` of `search_mentions` into a date-time, and holds the checks across parameters in `.refine` or `.superRefine`. Invalid arguments give a result with `isError: true` and the text `Input validation error: Invalid arguments for tool <name>: <zod message>`, and the handler does not run.
4. The handler gets the parsed arguments. Every handler but `get_account` calls `apiClient.getAccountId()` before its request; it requests `/accounts/me` and caches the account id for 5 minutes. `get_account` sends its own `/accounts/me` request, with its own signal, and caches the account id it read in the same way when it succeeds. Calls made while a `getAccountId()` request runs wait for it and get its id or its error instead of sending their own; after an error, the next call sends a new request. Cancelling one of these calls does not abort that request, which runs until it ends, times out or the server exits, so the other calls still get the id. The account id and every path segment that comes from the arguments, such as `alert_id`, go through the `apiPath` template tag, which URL-encodes each one and rejects an empty, `.` or `..` segment or one with a lone surrogate. `/accounts/me` returning such an account id fails its response schema, so it is never cached. `alert_id`, and each id in `alerts` of `get_alert_stats`, must be 1 to 20 digits, as the alert ids the Mention API returns are strings of digits, so a route word such as `stats` cannot stand in for an alert in the path; the input schemas reject any other id. They also reject a lone surrogate in the free-form strings that go into a query string as given, such as `q`, `tag` or `cursor`, which would otherwise reach the Mention API as another value without an error: `URLSearchParams` writes a lone surrogate as U+FFFD. `search_mentions` sends `tag` in `q` as `tags:"…"`, escaping only `"` and `\`, and with a `q` as `(q) AND tags:"…"`, so its schema rejects a control character in `tag` and, with `tag`, a `q` whose parentheses or quotes are unbalanced or that ends with a lone `\`, which would close or escape those parentheses. `next_page` is not checked: it holds a query that `search_mentions` built.
5. `MentionAPIClient.makeRequest(endpoint, init)` calls `fetch` on `MENTION_API_BASE_URL` without its trailing slashes (`/` or `\`), followed by the endpoint, with the headers `Authorization: Bearer <MENTION_API_KEY>`, `Content-Type: application/json`, `User-Agent: mention-mcp-server/<version>` and `Accept-Version: 1.21`. When the joined URL does not parse or has another origin than `MENTION_API_BASE_URL`, as an endpoint that does not start with `/` can give when the base URL has no path, by continuing its host or port or, with `@`, turning it into a user name, it throws an `Error`, `Endpoint "<endpoint>" does not stay on the API base URL's origin`, and sends nothing. Its signal aborts the request at the `MCP_REQUEST_TIMEOUT` timeout, or when the signal in `init` aborts: every handler passes `ctx.mcpReq.signal`, which the SDK aborts on a `notifications/cancelled` for the call or when the connection closes. `fetch` sends nothing when that signal is already aborted, so a cancelled handler sends no request after the cancel, apart from the shared `/accounts/me` request when the account id is not cached. It returns the parsed JSON body as `unknown`, or `null` for an empty body. Every failure of a request it sent is thrown as a `MentionApiError`, with the HTTP `status` when there is one:
   - 401: `Invalid API key`
   - 403: `Access denied`, followed by the API's reason when it gives one, or by ` (timed out reading the error details)` when reading the body times out
   - 429: `Rate limit exceeded - please try again later`
   - another status with a JSON body: `Mention API Error (HTTP <status>): <reason>`, the reason taken from the body's Boolean query errors, form errors, `message` or `error`, or `HTTP <status>: <status text> - <body>` when the body gives no reason
   - another status with a body that is not JSON: `HTTP <status>: <status text>`, followed by ` (timed out reading the error details)` when reading the body times out
   - a successful status with a body that is not JSON, a timeout (`Request timeout`), a cancelled call (`Request cancelled`, logged at `debug`; the SDK does not send it to the client) or a network failure (`Network request failed: <cause>`)
6. The handler checks the body with `parseResponse(schema, data, { what, endpoint })`. A body that does not match the response schema is logged with every issue and the endpoint, and thrown as a `MentionApiError`: `The Mention API returned an unexpected <what> (<path of the first issue>)`. Response schemas declare only the fields the tool reads. `get_alert_stats` passes the statistics through, and `set_alert_paused` ignores the body. A list tool can keep an unexpected value from failing the whole page in two ways. A field the item is still useful without, such as one read only for display or to build a link, can be lenient: it accepts the value, or leaves out a value it cannot read with `.catch(undefined)`. `search_mentions` does this for the reach fields, `unique_id` and `metadata`, and `list_alerts` for `quota_used`. Otherwise the page schema takes the items as `unknown`, and the tool parses each item on its own and leaves out an item that does not match. `list_alerts` checks the page this way, then each alert against `ListedAlertSchema`, which picks from `AlertSchema` only the fields the list shows: an alert that does not match is logged at `warn` and left out. `AlertSchema` requires an id in the format that the alert tools accept, a string of 1 to 20 digits, so `get_alert`, `create_alert` and `update_alert` also read an alert with any other id as an unexpected response.
7. The other handlers map the body to a compact object that leaves out empty fields, logs one info line and returns `{ content: [{ type: "text", text: JSON.stringify(result) }] }`. `search_mentions` can put a text block of notes before the JSON, and `list_alerts` one that names the alerts it left out.
8. `McpServer` sends the result. An error thrown by the handler becomes a result with `isError: true` and the error message as its text. Three handlers catch an error to add advice: `list_alerts` when a call with `cursor` fails with HTTP 500, `create_alert` when the API accepted the alert but its response cannot be read, and `update_alert` when the API accepted the update but its response cannot be read. The last two return a result without `isError` that says not to repeat the call.

A `prompts/get` call for `weekly-brand-report` validates its arguments against `WeeklyBrandReportPromptArgsSchema` and returns one user message. An unknown prompt or invalid arguments get a JSON-RPC error `-32602`, not an `isError` result.

## Read-only mode

`MENTION_READ_ONLY=true` sets `readOnly` in the configuration. `registerTools` then skips `create_alert`, `update_alert` and `set_alert_paused`, so they are neither listed nor callable, and `createServer` leaves out the instructions about creating alerts. The API client and its token are the same in both modes.

## Logging

`src/logger.ts` writes one JSON object per line to standard error, with `time`, `level`, `msg`, `context` and, for an error, `error`. An `Error` is logged with its name, message, `code` and stack, and its `cause` chain up to 5 levels with the name, message and `code` of each cause, or only the type of a cause that is not an `Error`. A chain cut at that limit ends with `{"truncated": true}`. An `AggregateError`, logged or in the chain, also lists the name, message and `code` of its first 3 `errors`, or the type of one that is not an `Error`, followed by `{"truncated": true}` when it has more. Standard output carries only MCP messages. Each write reads the level from `MCP_LOG_LEVEL`: `debug`, `info`, `warn` or `error`, any other value counting as `info`. Each API request is logged at `debug`, each successful tool call at `info`, each alert that `list_alerts` leaves out at `warn`, and each failed request or unexpected response at `error`.

## Adding a tool

1. In `src/types.ts`, add the input schema `<Name>ArgsSchema`, with a `.describe()` on each parameter and the checks across parameters in `.refine` or `.superRefine`, and a response schema with only the fields the tool reads.
2. Add `src/tools/<tool_name>.ts` exporting `register<Name>Tool(server, apiClient)`, which calls `server.registerTool(name, { title, description, inputSchema, annotations }, handler)`. The description says what the result contains. The annotations set `readOnlyHint` and `openWorldHint: true`, and for a tool that changes data `destructiveHint` and `idempotentHint`.
3. In the handler, get the account id, call `makeRequest` with `apiPath` for the account id and the arguments in the path and `{ signal: ctx.mcpReq.signal }`, check the body with `parseResponse`, and return compact JSON as text.
4. Register the tool in `src/tools/index.ts`, inside `if (!readOnly)` when it changes data.
5. Test it in `src/__tests__/tools.test.ts` through an MCP client connected to `createServer`, with a mocked `makeRequest` or a stubbed `fetch`.
6. Add it to the tool table of `README.md`, and to the `MENTION_READ_ONLY` row for a read-only tool or to the count of tools that change data under the table, and add a line under `## [Unreleased]` in `CHANGELOG.md`.
