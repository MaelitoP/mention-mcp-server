import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client, InMemoryTransport, ProtocolErrorCode } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { afterEach, beforeEach, describe, expect, it, type Mock, onTestFinished, vi } from "vitest";
import {
  MentionApiClient,
  MentionApiError,
  MentionApiNoResponseError,
  MentionApiResponseTooLargeError,
} from "../api-client.js";
import { logError, logInfo, logWarn } from "../logger.js";
import { createServer } from "../server.js";
import {
  CreateAlertArgsSchema,
  UpdateAlertArgsSchema,
  UpdateMentionsArgsSchema,
} from "../types.js";

vi.mock("../logger.js", () => ({
  logError: vi.fn(),
  logWarn: vi.fn(),
  logInfo: vi.fn(),
  logDebug: vi.fn(),
}));

async function connect(apiClient: MentionApiClient, { readOnly = false } = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([
    createServer(apiClient, "1.0.0", { readOnly }).connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return client;
}

async function connectWithFetch(fetchImpl: typeof fetch) {
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(fetchImpl));
  const apiClient = new MentionApiClient(
    {
      apiKey: "test-api-key",
      apiBaseUrl: "https://api.test.com",
      requestTimeout: 5000,
      readOnly: false,
    },
    "1.0.0"
  );
  const client = await connect(apiClient);
  onTestFinished(() => client.close());
  return client;
}

const anySignal = expect.any(AbortSignal);

const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");

function failingBody(error: unknown) {
  return new ReadableStream({ start: (controller) => controller.error(error) });
}

function textResult(...texts: string[]) {
  return { content: texts.map((text) => ({ type: "text", text })) };
}

function errorResult(text: string | RegExp) {
  return {
    content: [
      { type: "text", text: typeof text === "string" ? text : expect.stringMatching(text) },
    ],
    isError: true,
  };
}

const blankQueryStringError = "Expected a query with a character other than whitespace";
const blankNameError = "Expected a name with a character other than whitespace";
const blankKeywordError = "Expected a keyword with a character other than whitespace";
const blankSourceError = "Expected a source code with a character other than whitespace";
const longQueryStringError = "Too big: expected string to have <=1700 characters";
const overLimitMessage =
  "The Mention API returned an unexpected response: the body is over 16777216 bytes";
const tooLarge = new MentionApiResponseTooLargeError(overLimitMessage, { status: 200 });

const retryWarning = "Do not call create_alert again for it: call list_alerts to find it.";

const updatedButUnreadableNote =
  "The API accepted the update, so it was probably saved, but the updated alert could not be read; get_alert may fail on it too. Do not repeat this update.";

const defaultSources = [
  "web",
  "news",
  "blogs",
  "forums",
  "reddit",
  "videos",
  "twitter",
  "facebook",
  "instagram",
];

describe("MCP server", () => {
  let client: Client;
  let mockApiClient: {
    getAccountId: Mock<MentionApiClient["getAccountId"]>;
    cacheAccountId: Mock<MentionApiClient["cacheAccountId"]>;
    makeRequest: Mock<MentionApiClient["makeRequest"]>;
  };

  const callTool = (name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: args });

  beforeEach(async () => {
    vi.clearAllMocks();
    mockApiClient = {
      getAccountId: vi.fn(async ({ signal }: { signal?: AbortSignal } = {}) => {
        if (!signal) {
          throw new Error("getAccountId was called without a signal");
        }
        return "test-account";
      }),
      cacheAccountId: vi.fn(),
      makeRequest: vi.fn(),
    };
    client = await connect(mockApiClient as unknown as MentionApiClient);
  });

  afterEach(async () => {
    await client.close();
    vi.unstubAllGlobals();
  });

  it("should advertise tools and prompts but not resources", () => {
    const capabilities = client.getServerCapabilities();

    expect(capabilities).toHaveProperty("tools");
    expect(capabilities).toHaveProperty("prompts");
    expect(capabilities).not.toHaveProperty("resources");
  });

  it("should return server instructions at initialisation", () => {
    expect(client.getInstructions()).toContain("Call get_account first.");
  });

  it.each([
    { mode: "legacy" as const, version: "2025-11-25" },
    { mode: { pin: "2026-07-28" }, version: "2026-07-28" },
  ])("should serve a $version client over serveStdio", async ({ mode, version }) => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const handle = serveStdio(
      () =>
        createServer(mockApiClient as unknown as MentionApiClient, "1.0.0", { readOnly: false }),
      { transport: serverTransport }
    );
    onTestFinished(() => handle.close());
    const eraClient = new Client(
      { name: "test-client", version: "1.0.0" },
      { versionNegotiation: { mode } }
    );
    await eraClient.connect(clientTransport);
    onTestFinished(() => eraClient.close());
    mockApiClient.makeRequest.mockResolvedValue(null);

    const result = await eraClient.callTool({
      name: "set_alert_paused",
      arguments: { alert_id: "2000123", paused: true },
    });

    expect(eraClient.getNegotiatedProtocolVersion()).toBe(version);
    expect(result).toMatchObject(textResult("Alert 2000123 paused."));
  });

  describe("tools/list", () => {
    const matching = (value: string) =>
      expect.toSatisfy((pattern: string) => new RegExp(pattern).test(value));

    it("should list all tools", async () => {
      const { tools } = await client.listTools();

      expect(tools.map((t) => t.name)).toEqual([
        "get_account",
        "list_alerts",
        "get_alert",
        "create_alert",
        "update_alert",
        "set_alert_paused",
        "update_mentions",
        "search_mentions",
        "get_alert_stats",
      ]);
    });

    it("should give every tool a title and annotations", async () => {
      const { tools } = await client.listTools();
      const read = { readOnlyHint: true, openWorldHint: true };
      const write = (destructiveHint: boolean, idempotentHint: boolean) => ({
        readOnlyHint: false,
        destructiveHint,
        idempotentHint,
        openWorldHint: true,
      });

      expect(Object.fromEntries(tools.map((t) => [t.name, [t.title, t.annotations]]))).toEqual({
        get_account: ["Get Account", read],
        list_alerts: ["List Alerts", read],
        get_alert: ["Get Alert", read],
        create_alert: ["Create Alert", write(false, false)],
        update_alert: ["Update Alert", write(true, true)],
        set_alert_paused: ["Set Alert Paused", write(false, true)],
        update_mentions: ["Update Mentions", write(true, true)],
        search_mentions: ["Search Mentions", read],
        get_alert_stats: ["Get Alert Stats", read],
      });
    });

    it("should list the search_mentions parameters with limit defaulting to 20", async () => {
      const { tools } = await client.listTools();
      const searchMentions = tools.find((t) => t.name === "search_mentions");

      expect(Object.keys(searchMentions?.inputSchema.properties ?? {})).toEqual([
        "alert_id",
        "from",
        "to",
        "tone",
        "source",
        "countries",
        "folder",
        "unread",
        "favorite",
        "q",
        "tag",
        "sort",
        "limit",
        "next_page",
      ]);
      expect(searchMentions?.inputSchema).toHaveProperty("required", ["alert_id"]);
      expect(searchMentions?.inputSchema).toHaveProperty(
        "properties.limit",
        expect.objectContaining({ default: 20, maximum: 100 })
      );
    });

    it("should publish search_mentions from and to patterns that reject T24:00:00 and more than 3 fractional digits", async () => {
      const { tools } = await client.listTools();
      const searchMentions = tools.find((t) => t.name === "search_mentions");

      for (const param of ["from", "to"]) {
        const path = `properties.${param}.pattern`;
        expect(searchMentions?.inputSchema).toHaveProperty(
          path,
          matching("2026-11-01T08:00:00.1Z")
        );
        expect(searchMentions?.inputSchema).not.toHaveProperty(
          path,
          matching("2026-11-01T24:00:00Z")
        );
        expect(searchMentions?.inputSchema).not.toHaveProperty(
          path,
          matching("2026-11-01T00:00:00.0001Z")
        );
      }
    });

    it.each([
      { name: "get_alert", path: "properties.alert_id.pattern" },
      { name: "update_alert", path: "properties.alert_id.pattern" },
      { name: "set_alert_paused", path: "properties.alert_id.pattern" },
      { name: "update_mentions", path: "properties.alert_id.pattern" },
      { name: "update_mentions", path: "properties.mention_ids.items.pattern" },
      { name: "search_mentions", path: "properties.alert_id.pattern" },
      { name: "get_alert_stats", path: "properties.alerts.items.pattern" },
    ])(
      "should publish an id pattern on $name at $path that rejects a leading zero",
      async ({ name, path }) => {
        const { tools } = await client.listTools();
        const tool = tools.find((t) => t.name === name);

        expect(tool?.inputSchema).toHaveProperty(path, matching("2000123"));
        expect(tool?.inputSchema).not.toHaveProperty(path, matching("02000123"));
      }
    );

    it.each([
      { name: "create_alert", schema: CreateAlertArgsSchema },
      { name: "update_alert", schema: UpdateAlertArgsSchema },
      { name: "update_mentions", schema: UpdateMentionsArgsSchema },
    ])("should list every parameter of $name", async ({ name, schema }) => {
      const { tools } = await client.listTools();
      const tool = tools.find((t) => t.name === name);

      expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual(Object.keys(schema.shape));
    });

    it("should not expose noise_detection on any tool", async () => {
      const { tools } = await client.listTools();

      for (const tool of tools) {
        expect(tool.inputSchema).not.toHaveProperty("properties.noise_detection");
      }
    });

    it("should require only alerts and interval on get_alert_stats and not expose important or week_day_by_hour_stats", async () => {
      const { tools } = await client.listTools();
      const getAlertStats = tools.find((t) => t.name === "get_alert_stats");

      expect(getAlertStats?.inputSchema).toHaveProperty("required", ["alerts", "interval"]);
      expect(getAlertStats?.inputSchema).toHaveProperty("properties.to.pattern");
      expect(getAlertStats?.inputSchema).toHaveProperty(
        ["properties", "author_influence.score", "pattern"],
        "^(\\d+:\\d*|:\\d+)$"
      );
      expect(getAlertStats?.inputSchema).toHaveProperty(
        "properties.timezone.pattern",
        "^(UTC|[A-Z][A-Za-z_-]+(\\/[A-Z][A-Za-z0-9_+-]*)+)$"
      );
      expect(getAlertStats?.inputSchema).not.toHaveProperty("properties.important");
      expect(getAlertStats?.inputSchema).not.toHaveProperty("properties.week_day_by_hour_stats");
    });

    it("should require only group_id and name on create_alert and default languages, sources, block_self and dry_run", async () => {
      const { tools } = await client.listTools();
      const createAlert = tools.find((t) => t.name === "create_alert");

      expect(createAlert?.inputSchema).toHaveProperty("required", ["group_id", "name"]);
      expect(createAlert?.inputSchema).toHaveProperty("properties.query_string");
      expect(createAlert?.inputSchema).toHaveProperty("properties.included_keywords");
      expect(createAlert?.inputSchema).toHaveProperty("properties.languages.default", ["en"]);
      expect(createAlert?.inputSchema).toHaveProperty("properties.sources.default", defaultSources);
      expect(createAlert?.inputSchema).toHaveProperty(
        "properties.monitored_website.properties.block_self.default",
        false
      );
      expect(createAlert?.inputSchema).toHaveProperty("properties.dry_run.default", false);
    });

    it.each(["create_alert", "update_alert"])(
      "should publish the bounds of name, query_string, the keyword lists and sources on %s",
      async (name) => {
        const { tools } = await client.listTools();
        const tool = tools.find((t) => t.name === name);

        for (const path of [
          "name",
          "query_string",
          "included_keywords.items",
          "required_keywords.items",
          "excluded_keywords.items",
          "sources.items",
        ]) {
          expect(tool?.inputSchema).toHaveProperty(`properties.${path}.pattern`, "\\S");
        }
        expect(tool?.inputSchema).toHaveProperty("properties.name.maxLength", 255);
        expect(tool?.inputSchema).toHaveProperty("properties.query_string.maxLength", 1700);
        expect(tool?.inputSchema).toHaveProperty("properties.included_keywords.minItems", 1);
        expect(tool?.inputSchema).toHaveProperty("properties.sources.minItems", 1);
      }
    );

    it("should list both query field kinds on update_alert", async () => {
      const { tools } = await client.listTools();
      const updateAlert = tools.find((t) => t.name === "update_alert");

      expect(updateAlert?.inputSchema).toHaveProperty("properties.query_string");
      expect(updateAlert?.inputSchema).toHaveProperty("properties.included_keywords");
      expect(updateAlert?.inputSchema).toHaveProperty("required", ["alert_id"]);
    });
  });

  describe("read-only mode", () => {
    async function connectReadOnly() {
      const readOnlyClient = await connect(mockApiClient as unknown as MentionApiClient, {
        readOnly: true,
      });
      onTestFinished(() => readOnlyClient.close());
      return readOnlyClient;
    }

    it("should list only the tools annotated readOnlyHint", async () => {
      const readOnlyClient = await connectReadOnly();
      const { tools: allTools } = await client.listTools();
      const { tools } = await readOnlyClient.listTools();

      expect(tools).toEqual(allTools.filter((t) => t.annotations?.readOnlyHint === true));
    });

    it("should not mention unregistered tools in the instructions", async () => {
      const readOnlyClient = await connectReadOnly();
      const { tools: allTools } = await client.listTools();
      const { tools } = await readOnlyClient.listTools();
      const registered = new Set(tools.map((t) => t.name));
      const instructions = readOnlyClient.getInstructions();

      expect(instructions).toContain("get_account");
      expect(instructions).toContain("list_alerts");
      for (const { name } of allTools.filter((t) => !registered.has(t.name))) {
        expect(instructions).not.toContain(name);
      }
    });
  });

  describe("tool errors", () => {
    it("should return a missing required argument as an error result", async () => {
      const result = await callTool("get_alert", {});

      expect(result).toEqual(
        errorResult(
          "Input validation error: Invalid arguments for tool get_alert: alert_id: Invalid input: expected string, received undefined"
        )
      );
      expect(mockApiClient.makeRequest).not.toHaveBeenCalled();
    });

    const rangeToolArgs = {
      search_mentions: { alert_id: "2000001" },
      get_alert_stats: { alerts: ["2000001"], interval: "P1D" },
    };

    it.each([
      ["search_mentions", "from", "2026-11-32"],
      ["search_mentions", "to", "2026-11-00"],
      ["search_mentions", "from", "2026-13-01T08:00:00+01:00"],
      ["search_mentions", "to", "2026-11-31"],
      ["get_alert_stats", "to", "2026-11-32"],
      ["get_alert_stats", "from", "2026-11-00"],
      ["get_alert_stats", "to", "2026-13-01T08:00:00"],
      ["get_alert_stats", "from", "2026-11-31"],
    ] as const)("should reject %s with %s %s", async (tool, param, date) => {
      const result = await callTool(tool, { ...rangeToolArgs[tool], [param]: date });

      expect(result).toEqual(
        errorResult(
          `Input validation error: Invalid arguments for tool ${tool}: ${param}: Expected a date that exists in the calendar, with a month from 01 to 12 and a day within that month`
        )
      );
      expect(mockApiClient.makeRequest).not.toHaveBeenCalled();
    });

    it("should return an API 4xx as an error result", async () => {
      const realClient = await connectWithFetch(async () =>
        Response.json({ error: { code: 400, message: "Invalid alert" } }, { status: 400 })
      );

      const result = await realClient.callTool({ name: "get_account", arguments: {} });

      expect(result).toEqual(errorResult(/Mention API Error \(HTTP 400\): Invalid alert$/));
    });

    it.each([
      {
        tool: "create_alert",
        args: { group_id: "group-1", name: "Example Corp", included_keywords: ["Example Corp"] },
      },
      { tool: "update_alert", args: { alert_id: "2000001" } },
    ])(
      "should send more than 5 languages with $tool and return the API's reason",
      async ({ tool, args }) => {
        const languages = ["en", "fr", "de", "es", "it", "pt"];
        const realClient = await connectWithFetch(async (url) =>
          String(url).endsWith("/accounts/me")
            ? Response.json({ account: { id: "test-account" } })
            : Response.json(
                {
                  form: {
                    children: { languages: { errors: ["Too many languages for this plan."] } },
                  },
                },
                { status: 400 }
              )
        );

        const result = await realClient.callTool({
          name: tool,
          arguments: { ...args, languages },
        });

        expect(fetch).toHaveBeenLastCalledWith(
          expect.stringMatching(/\/accounts\/test-account\/alerts(\/2000001)?$/),
          expect.objectContaining({ body: expect.stringContaining(JSON.stringify(languages)) })
        );
        expect(result).toEqual(
          errorResult("Mention API Error (HTTP 400): languages: Too many languages for this plan.")
        );
      }
    );

    const mayHaveBeenCreatedNote =
      "The alert may have been created. Call list_alerts to check before calling create_alert again.";
    const createArgs = { group_id: "group-1", name: "Example Corp", included_keywords: ["A"] };
    const updateArgs = { alert_id: "2000001", name: "B" };
    const unclosedParenthesis = {
      message: "Syntax error, unexpected EOF, expecting ')' on line 1, column 15",
      level: "error",
      bounds: [
        {
          from: { row: 0, column: 14, column_utf16: 14 },
          to: { row: 0, column: 14, column_utf16: 14 },
        },
      ],
    };

    it.each([
      {
        tool: "create_alert",
        args: createArgs,
        failure: "times out before a response",
        respond: () => Promise.reject(timeout),
        text: `Request timeout\n${mayHaveBeenCreatedNote}`,
      },
      {
        tool: "create_alert",
        args: createArgs,
        failure: "fails on the network before a response",
        respond: () => Promise.reject(new TypeError("fetch failed")),
        text: `Network request failed: fetch failed\n${mayHaveBeenCreatedNote}`,
      },
      {
        tool: "create_alert",
        args: createArgs,
        failure: "is rejected by the API",
        respond: async () => Response.json({ message: "Internal error" }, { status: 500 }),
        text: "Mention API Error (HTTP 500): Internal error",
      },
      {
        tool: "create_alert",
        args: createArgs,
        failure: "gets a 502 from a gateway",
        respond: async () =>
          new Response("<html></html>", { status: 502, statusText: "Bad Gateway" }),
        text: `HTTP 502: Bad Gateway\n${mayHaveBeenCreatedNote}`,
      },
      {
        tool: "create_alert",
        args: createArgs,
        failure: "gets a 504 from a gateway",
        respond: async () =>
          new Response("<html></html>", { status: 504, statusText: "Gateway Timeout" }),
        text: `HTTP 504: Gateway Timeout\n${mayHaveBeenCreatedNote}`,
      },
      {
        tool: "create_alert",
        args: createArgs,
        failure: "gets a 503",
        respond: async () =>
          new Response("<html></html>", { status: 503, statusText: "Service Unavailable" }),
        text: "HTTP 503: Service Unavailable",
      },
      {
        tool: "create_alert",
        args: { ...createArgs, dry_run: true },
        failure: "is a dry run with a Boolean query error",
        respond: async () =>
          Response.json(
            {
              form: {
                children: {
                  query: {
                    children: { query_string: { errors: [unclosedParenthesis.message] } },
                  },
                },
              },
              max_alerts_reached: false,
              boolean_errors: [unclosedParenthesis],
            },
            { status: 400 }
          ),
        text: `Mention API Error (HTTP 400): ${unclosedParenthesis.message} (at line 1, column 15)`,
      },
      {
        tool: "create_alert",
        args: { ...createArgs, dry_run: true },
        failure: "is a dry run that times out before a response",
        respond: () => Promise.reject(timeout),
        text: "Request timeout",
      },
      {
        tool: "create_alert",
        args: { ...createArgs, dry_run: true },
        failure: "is a dry run that gets a 502 from a gateway",
        respond: async () =>
          new Response("<html></html>", { status: 502, statusText: "Bad Gateway" }),
        text: "HTTP 502: Bad Gateway",
      },
      {
        tool: "create_alert",
        args: { ...createArgs, dry_run: true },
        failure: "is a dry run that gets a 504 from a gateway",
        respond: async () =>
          new Response("<html></html>", { status: 504, statusText: "Gateway Timeout" }),
        text: "HTTP 504: Gateway Timeout",
      },
      {
        tool: "create_alert",
        args: { ...createArgs, dry_run: true },
        failure: "is a dry run answered with an alert that has an id",
        respond: async () =>
          Response.json({ alert: { id: "2000001", name: "A", query: { type: "basic" } } }),
        text: `The Mention API answered the dry run with an alert that has an id\n${mayHaveBeenCreatedNote}`,
      },
      {
        tool: "update_alert",
        args: { ...updateArgs, dry_run: true },
        failure: "is a dry run with a Boolean query error",
        respond: async () =>
          Response.json({ boolean_errors: [unclosedParenthesis] }, { status: 400 }),
        text: `Mention API Error (HTTP 400): ${unclosedParenthesis.message} (at line 1, column 15)`,
      },
      {
        tool: "update_alert",
        args: { ...updateArgs, dry_run: true },
        failure: "is a dry run that times out before a response",
        respond: () => Promise.reject(timeout),
        text: "Request timeout",
      },
      {
        tool: "update_alert",
        args: { ...updateArgs, dry_run: true },
        failure: "is a dry run answered with another alert",
        respond: async () =>
          Response.json(
            { alert: { id: "2000002", name: "A", query: { type: "basic" } } },
            { status: 202 }
          ),
        text: "The Mention API returned alert 2000002 instead of alert 2000001",
      },
      {
        tool: "update_alert",
        args: { ...updateArgs, dry_run: true },
        failure: "is a dry run answered with a message instead of the alert",
        respond: async () => Response.json({ error: "Alert is locked" }, { status: 202 }),
        text: "The Mention API returned a message instead of the alert: Alert is locked",
      },
      {
        tool: "create_alert",
        args: { ...createArgs, dry_run: true },
        failure: "is a dry run that gets a 500",
        respond: async () =>
          new Response("<html></html>", { status: 500, statusText: "Internal Server Error" }),
        text: "HTTP 500: Internal Server Error\nNothing was created. On a dry run, the Mention API has so far answered an alert without errors with HTTP 500 instead of returning it, and an alert with errors with HTTP 400 and the errors.",
      },
      {
        tool: "update_alert",
        args: updateArgs,
        failure: "times out before a response",
        respond: () => Promise.reject(timeout),
        text: "Request timeout",
      },
      {
        tool: "update_alert",
        args: updateArgs,
        failure: "fails on the network before a response",
        respond: () => Promise.reject(new TypeError("fetch failed")),
        text: "Network request failed: fetch failed",
      },
      {
        tool: "update_alert",
        args: updateArgs,
        failure: "gets a 504 from a gateway",
        respond: async () =>
          new Response("<html></html>", { status: 504, statusText: "Gateway Timeout" }),
        text: "HTTP 504: Gateway Timeout",
      },
    ])("should fail $tool when its request $failure", async ({ tool, args, respond, text }) => {
      const realClient = await connectWithFetch(async (url) =>
        String(url).endsWith("/accounts/me")
          ? Response.json({ account: { id: "test-account" } })
          : respond()
      );

      const result = await realClient.callTool({ name: tool, arguments: args });

      expect(result).toEqual(errorResult(text));
    });

    it("should fail create_alert without the note when makeRequest throws before sending the request", async () => {
      const message =
        'Endpoint "/accounts/test-account/alerts" does not stay under the API base URL';
      mockApiClient.makeRequest.mockRejectedValue(new Error(message));

      const result = await callTool("create_alert", createArgs);

      expect(result).toEqual(errorResult(message));
    });

    it.each([
      {
        tool: "create_alert",
        args: createArgs,
        note: `The alert was probably created anyway. ${retryWarning}`,
      },
      { tool: "update_alert", args: updateArgs, note: updatedButUnreadableNote },
    ])(
      "should keep $tool's note when parsing the accepted alert throws an error other than a MentionApiError",
      async ({ tool, args, note }) => {
        vi.mocked(logError).mockImplementationOnce(() => {
          throw new RangeError("Maximum call stack size exceeded");
        });
        onTestFinished(() => {
          vi.mocked(logError).mockReset();
        });
        mockApiClient.makeRequest.mockResolvedValue({ alert: {} });

        const result = await callTool(tool, args);

        expect(result).toEqual(textResult(`Maximum call stack size exceeded\n${note}`));
      }
    );

    const notJson = "The Mention API returned an unexpected response: the body is not JSON";

    it.each([
      {
        name: "advise list_alerts without limit to pass one when the response is over the body limit",
        tool: "list_alerts",
        args: {},
        error: tooLarge,
        text: `${overLimitMessage}\nCall list_alerts again with a limit such as 10: fewer alerts per page make a smaller response.`,
      },
      {
        name: "advise list_alerts with cursor to lower limit and start again from the first page when the response is over the body limit",
        tool: "list_alerts",
        args: { limit: 50, cursor: "next" },
        error: tooLarge,
        text: `${overLimitMessage}\nCall list_alerts again with a limit below 50 and without cursor, which starts again from the first page: fewer alerts per page make a smaller response.`,
      },
      {
        name: "advise search_mentions to lower limit when the first page of a reach order is over the body limit",
        tool: "search_mentions",
        args: { alert_id: "2000001", limit: 50, sort: "direct_reach" },
        error: tooLarge,
        text: `${overLimitMessage}\nCall search_mentions again with a limit below 50: fewer mentions per page make a smaller response.`,
      },
      {
        name: "give no advice to list_alerts at limit 1 when the response is over the body limit",
        tool: "list_alerts",
        args: { limit: 1 },
        error: tooLarge,
        text: overLimitMessage,
      },
      {
        name: "give no advice to search_mentions at limit 1 when the response is over the body limit",
        tool: "search_mentions",
        args: { alert_id: "2000001", limit: 1 },
        error: tooLarge,
        text: overLimitMessage,
      },
      {
        name: "fail a dry run of create_alert without a note when its 2xx response cannot be read",
        tool: "create_alert",
        args: { ...createArgs, dry_run: true },
        error: new MentionApiError(notJson, { status: 200 }),
        text: notJson,
      },
      {
        name: "fail a dry run of update_alert without a note when its 2xx response cannot be read",
        tool: "update_alert",
        args: { ...updateArgs, dry_run: true },
        error: new MentionApiError(notJson, { status: 200 }),
        text: notJson,
      },
      {
        name: "keep the message of another unreadable 2xx response of list_alerts",
        tool: "list_alerts",
        args: {},
        error: new MentionApiError(notJson, { status: 200 }),
        text: notJson,
      },
      {
        name: "keep the message of another unreadable 2xx response of search_mentions",
        tool: "search_mentions",
        args: { alert_id: "2000001" },
        error: new MentionApiError(notJson, { status: 200 }),
        text: notJson,
      },
    ])("should $name", async ({ tool, args, error, text }) => {
      mockApiClient.makeRequest.mockRejectedValue(error);

      const result = await callTool(tool, args);

      expect(result).toEqual(errorResult(text));
    });

    const alert = { id: "2000001", name: "A", query: { type: "basic", included_keywords: ["A"] } };
    const statsArgs = { alerts: [alert.id], from: "2026-11-01", to: "2026-11-07", interval: "P1D" };
    const statsEndpoint = `/accounts/test-account/stats?alerts%5B%5D=${alert.id}&from=2026-11-01T00%3A00%3A00.0&to=2026-11-07T23%3A59%3A59.0&interval=P1D`;

    it.each([
      {
        name: "an alert list without an alerts array",
        tool: "list_alerts",
        args: { limit: 10 },
        response: { alert },
        error: "The Mention API returned an unexpected alert list (alerts)",
        what: "alert list",
        endpoint: "/accounts/test-account/alerts?limit=10",
      },
      {
        name: "the alert of get_alert",
        tool: "get_alert",
        args: { alert_id: alert.id },
        response: { alert: { ...alert, name: null } },
        error: "The Mention API returned an unexpected alert (alert.name)",
        what: "alert",
        endpoint: "/accounts/test-account/alerts/2000001",
      },
      {
        name: "a word as the alert id of get_alert",
        tool: "get_alert",
        args: { alert_id: alert.id },
        response: { alert: { ...alert, id: "stats" } },
        error: "The Mention API returned an unexpected alert (alert.id)",
        what: "alert",
        endpoint: "/accounts/test-account/alerts/2000001",
      },
      {
        name: "an id with a leading zero as the alert id of get_alert",
        tool: "get_alert",
        args: { alert_id: alert.id },
        response: { alert: { ...alert, id: `0${alert.id}` } },
        error: "The Mention API returned an unexpected alert (alert.id)",
        what: "alert",
        endpoint: "/accounts/test-account/alerts/2000001",
      },
      {
        name: "the alert of a create_alert dry run",
        tool: "create_alert",
        args: { ...createArgs, dry_run: true },
        response: { alert: { ...alert, id: null, name: null } },
        error: "The Mention API returned an unexpected alert (alert.name)",
        what: "alert",
        endpoint: "/accounts/test-account/alerts?validate_only=true",
      },
      {
        name: "the alert of an update_alert dry run",
        tool: "update_alert",
        args: { ...updateArgs, dry_run: true },
        response: { alert: { ...alert, name: null } },
        error: "The Mention API returned an unexpected alert (alert.name)",
        what: "alert",
        endpoint: "/accounts/test-account/alerts/2000001?validate_only=true",
      },
      {
        name: "a tag id that is not a whole number in the tag list of update_mentions",
        tool: "update_mentions",
        args: { alert_id: alert.id, mention_ids: ["5001"], tags: ["Press"] },
        response: { tags: [{ id: 1.5, name: "Press" }] },
        error: "The Mention API returned an unexpected tag list (tags.0.id)",
        what: "tag list",
        endpoint: "/accounts/test-account/alerts/2000001/tags",
      },
      {
        name: "one malformed mention of search_mentions",
        tool: "search_mentions",
        args: { alert_id: alert.id },
        response: { mentions: [{ id: "m1" }, { id: 2 }] },
        error: "The Mention API returned an unexpected mention list (mentions.1.id)",
        what: "mention list",
        endpoint: "/accounts/test-account/alerts/2000001/mentions?limit=20",
      },
      {
        name: "a mention with 16 MiB of invalid tags",
        tool: "search_mentions",
        args: { alert_id: alert.id },
        response: { mentions: [{ id: "m1", tags: Array(8_388_600).fill(1) }] },
        error: "The Mention API returned an unexpected mention list (mentions.0.tags.0)",
        what: "mention list",
        endpoint: "/accounts/test-account/alerts/2000001/mentions?limit=20",
      },
      {
        name: "a word as an alert id in the stats of get_alert_stats",
        tool: "get_alert_stats",
        args: statsArgs,
        response: { stats: { [alert.id]: {}, stats: {} } },
        error: "The Mention API returned an unexpected stats response (stats)",
        what: "stats response",
        endpoint: statsEndpoint,
        partial: false,
      },
      {
        name: "an alert id with digits and other characters in the stats of get_alert_stats",
        tool: "get_alert_stats",
        args: statsArgs,
        response: { stats: { [alert.id]: {}, "4, alert 6": {} } },
        error: "The Mention API returned an unexpected stats response (stats)",
        what: "stats response",
        endpoint: statsEndpoint,
        partial: false,
      },
      {
        name: "an alert id with a leading zero in the stats of get_alert_stats",
        tool: "get_alert_stats",
        args: statsArgs,
        response: { stats: { [alert.id]: {}, [`0${alert.id}`]: {} } },
        error: "The Mention API returned an unexpected stats response (stats)",
        what: "stats response",
        endpoint: statsEndpoint,
        partial: false,
      },
      {
        name: "__proto__ as an alert id in the stats of get_alert_stats",
        tool: "get_alert_stats",
        args: statsArgs,
        response: JSON.parse(`{ "stats": { "${alert.id}": {}, "__proto__": {} } }`),
        error: "The Mention API returned an unexpected stats response (stats)",
        what: "stats response",
        endpoint: statsEndpoint,
        partial: false,
      },
      {
        name: "a null entry in the stats of get_alert_stats",
        tool: "get_alert_stats",
        args: statsArgs,
        response: { stats: { [alert.id]: null } },
        error: "The Mention API returned an unexpected stats response (stats)",
        what: "stats response",
        endpoint: statsEndpoint,
        partial: false,
      },
      {
        name: "an array entry in the stats of get_alert_stats",
        tool: "get_alert_stats",
        args: statsArgs,
        response: { stats: { [alert.id]: [] } },
        error: "The Mention API returned an unexpected stats response (stats)",
        what: "stats response",
        endpoint: statsEndpoint,
        partial: false,
      },
      {
        name: "an alert_id beyond Number.MAX_SAFE_INTEGER in an entry of get_alert_stats",
        tool: "get_alert_stats",
        args: { ...statsArgs, alerts: ["9007199254740992"] },
        response: { stats: { "9007199254740992": { alert_id: 9007199254740992 } } },
        error:
          "The Mention API returned an unexpected stats response (stats.9007199254740992.alert_id)",
        what: "stats response",
        endpoint: statsEndpoint.replace(alert.id, "9007199254740992"),
        partial: false,
      },
      {
        name: "a null alert_id in an entry of get_alert_stats",
        tool: "get_alert_stats",
        args: statsArgs,
        response: { stats: { [alert.id]: { alert_id: null } } },
        error: `The Mention API returned an unexpected stats response (stats.${alert.id}.alert_id)`,
        what: "stats response",
        endpoint: statsEndpoint,
        partial: false,
      },
      {
        name: "an alert_id other than its key in an entry of get_alert_stats",
        tool: "get_alert_stats",
        args: statsArgs,
        response: { stats: { [alert.id]: { alert_id: 2000002 } } },
        error: `The Mention API returned an unexpected stats response (stats.${alert.id}.alert_id)`,
        what: "stats response",
        endpoint: statsEndpoint,
        partial: false,
      },
      {
        name: "an empty body of get_alert_stats",
        tool: "get_alert_stats",
        args: statsArgs,
        response: null,
        error: "The Mention API returned an unexpected stats response",
        what: "stats response",
        endpoint: statsEndpoint,
        partial: false,
      },
      {
        name: "a response of get_alert_stats without stats",
        tool: "get_alert_stats",
        args: statsArgs,
        response: { from: "2026-11-01T00:00:00.0+00:00", to: "2026-11-07T23:59:59.0+00:00" },
        error: "The Mention API returned an unexpected stats response (stats)",
        what: "stats response",
        endpoint: statsEndpoint,
        partial: false,
      },
      {
        name: "an empty stats array of a partial get_alert_stats response",
        tool: "get_alert_stats",
        args: statsArgs,
        response: { stats: [], partial: true },
        error: "The Mention API returned an unexpected stats response (stats)",
        what: "stats response",
        endpoint: statsEndpoint,
        partial: true,
      },
      {
        name: "a null stats of get_alert_stats",
        tool: "get_alert_stats",
        args: statsArgs,
        response: { stats: null },
        error: "The Mention API returned an unexpected stats response (stats)",
        what: "stats response",
        endpoint: statsEndpoint,
        partial: false,
      },
      {
        name: "a string stats of get_alert_stats",
        tool: "get_alert_stats",
        args: statsArgs,
        response: { stats: alert.id },
        error: "The Mention API returned an unexpected stats response (stats)",
        what: "stats response",
        endpoint: statsEndpoint,
        partial: false,
      },
      {
        name: "a stats array of get_alert_stats whose index is in alerts",
        tool: "get_alert_stats",
        args: { ...statsArgs, alerts: ["0"] },
        response: { stats: [{ alert_id: 0 }] },
        error: "The Mention API returned an unexpected stats response (stats)",
        what: "stats response",
        endpoint: statsEndpoint.replace(alert.id, "0"),
        partial: false,
      },
      {
        name: "the app data of get_account with control and format characters in a source code",
        tool: "get_account",
        args: {},
        response: {
          account: { id: "test-account" },
          alert_sources: { "w\u202eeb\u009b": { name: "Web" } },
        },
        error:
          "The Mention API returned an unexpected list of languages, sources and countries (alert_sources.w eb .hidden)",
        what: "list of languages, sources and countries",
        endpoint: "/app/data",
      },
      {
        name: "a source code over the cap, cut before its spaces are cleaned, in the app data of get_account",
        tool: "get_account",
        args: {},
        response: {
          account: { id: "test-account" },
          alert_sources: { ["a".repeat(1980) + " ".repeat(100)]: { name: "Web" } },
        },
        error: `The Mention API returned an unexpected list of languages, sources and countries (alert_sources.${"a".repeat(1980)} … [truncated])`,
        what: "list of languages, sources and countries",
        endpoint: "/app/data",
      },
      {
        name: "two invalid languages in the app data of get_account",
        tool: "get_account",
        args: {},
        response: { account: { id: "test-account" }, alert_languages: { en: 1, fr: 1 } },
        error:
          "The Mention API returned an unexpected list of languages, sources and countries (alert_languages.en)",
        what: "list of languages, sources and countries",
        endpoint: "/app/data",
      },
      {
        name: "two invalid sources in the app data of get_account",
        tool: "get_account",
        args: {},
        response: { account: { id: "test-account" }, alert_sources: { web: 1, news: 1 } },
        error:
          "The Mention API returned an unexpected list of languages, sources and countries (alert_sources.web)",
        what: "list of languages, sources and countries",
        endpoint: "/app/data",
      },
      {
        name: "two invalid countries in the app data of get_account",
        tool: "get_account",
        args: {},
        response: { account: { id: "test-account" }, alert_countries: { US: 1, FR: 1 } },
        error:
          "The Mention API returned an unexpected list of languages, sources and countries (alert_countries.US)",
        what: "list of languages, sources and countries",
        endpoint: "/app/data",
      },
      {
        name: "a source code ending in a space in the app data of get_account",
        tool: "get_account",
        args: {},
        response: { account: { id: "test-account" }, alert_sources: { "web ": null } },
        error:
          "The Mention API returned an unexpected list of languages, sources and countries (alert_sources.web)",
        what: "list of languages, sources and countries",
        endpoint: "/app/data",
      },
    ])(
      "should report $name as an unexpected API response and log only its first issue with its endpoint",
      async ({ tool, args, response, error, what, endpoint, partial }) => {
        mockApiClient.makeRequest.mockResolvedValue(response);

        const result = await callTool(tool, args);

        expect(result).toEqual(errorResult(error));
        expect(logError).toHaveBeenCalledExactlyOnceWith(
          "Unexpected Mention API response",
          [expect.anything()],
          { what, endpoint, partial }
        );
      }
    );

    it("should reject an unknown tool as invalid params", async () => {
      await expect(callTool("unknown_tool", {})).rejects.toMatchObject({
        code: ProtocolErrorCode.InvalidParams,
        message: "Tool unknown_tool not found",
      });
    });
  });

  describe("cancellation", () => {
    function requestSignalOf(init: RequestInit | undefined) {
      if (!init?.signal) {
        throw new Error("fetch was called without a signal");
      }
      return init.signal;
    }

    function rejectWhenAborted(requestSignal: AbortSignal) {
      return new Promise<never>((_resolve, reject) => {
        if (requestSignal.aborted) {
          reject(requestSignal.reason);
        }
        requestSignal.addEventListener("abort", () => reject(requestSignal.reason));
      });
    }

    it.each([
      {
        event: "the client cancels the call",
        stop: (call: AbortController, _client: Client) => call.abort("stopped by the user"),
        error: "stopped by the user",
        reason: "stopped by the user",
      },
      {
        event: "the connection closes",
        stop: (_call: AbortController, client: Client) => client.close(),
        error: "Connection closed",
        reason: expect.objectContaining({ message: "Connection closed" }),
      },
    ])(
      "should abort the pending Mention API request when $event",
      async ({ stop, error, reason }) => {
        let reportRequestSignal: (requestSignal: AbortSignal) => void = () => {};
        const requestSignalReceived = new Promise<AbortSignal>((resolve) => {
          reportRequestSignal = resolve;
        });
        const realClient = await connectWithFetch(async (url, init) => {
          if (String(url).endsWith("/accounts/me")) {
            return Response.json({ account: { id: "test-account" } });
          }
          const requestSignal = requestSignalOf(init);
          reportRequestSignal(requestSignal);
          return rejectWhenAborted(requestSignal);
        });
        const call = new AbortController();

        const result = realClient.callTool(
          { name: "update_alert", arguments: { alert_id: "2000001", name: "B" } },
          { signal: call.signal }
        );
        const requestAborted = rejectWhenAborted(await requestSignalReceived);
        await stop(call, realClient);

        await expect(result).rejects.toThrow(error);
        await expect(requestAborted).rejects.toEqual(reason);
      }
    );

    it("should keep the shared account lookup running for the other calls when one is cancelled", async () => {
      const sentRequests: string[] = [];
      let releaseAccount: () => void = () => {};
      const accountReleased = new Promise<void>((resolve) => {
        releaseAccount = resolve;
      });
      let accountRequested: () => void = () => {};
      const accountRequestSent = new Promise<void>((resolve) => {
        accountRequested = resolve;
      });
      const realClient = await connectWithFetch(async (url, init) => {
        const requestSignal = requestSignalOf(init);
        requestSignal.throwIfAborted();
        sentRequests.push(String(url));
        if (String(url).endsWith("/accounts/me")) {
          accountRequested();
          await Promise.race([accountReleased, rejectWhenAborted(requestSignal)]);
          return Response.json({ account: { id: "test-account" } });
        }
        return Response.json({
          alert: { id: "2", name: "A", query: { type: "basic", included_keywords: ["A"] } },
        });
      });
      const call = new AbortController();

      const cancelled = realClient.callTool(
        { name: "get_alert", arguments: { alert_id: "1" } },
        { signal: call.signal }
      );
      await accountRequestSent;
      const other = realClient.callTool({ name: "get_alert", arguments: { alert_id: "2" } });
      call.abort("stopped by the user");
      await expect(cancelled).rejects.toThrow("stopped by the user");
      await realClient.ping();
      releaseAccount();

      expect(await other).toEqual(
        textResult(
          JSON.stringify({ id: "2", name: "A", query_type: "basic", included_keywords: ["A"] })
        )
      );
      expect(sentRequests).toEqual([
        "https://api.test.com/accounts/me",
        "https://api.test.com/accounts/test-account/alerts/2",
      ]);
    });

    it("should abort the pending update and send no other when update_mentions is cancelled", async () => {
      const sentRequests: string[] = [];
      let reportRequestSignal: (requestSignal: AbortSignal) => void = () => {};
      const requestSignalReceived = new Promise<AbortSignal>((resolve) => {
        reportRequestSignal = resolve;
      });
      const realClient = await connectWithFetch(async (url, init) => {
        const requestSignal = requestSignalOf(init);
        requestSignal.throwIfAborted();
        sentRequests.push(String(url));
        if (String(url).endsWith("/accounts/me")) {
          return Response.json({ account: { id: "test-account" } });
        }
        if (String(url).endsWith("/5001")) {
          return Response.json({ mention: { id: "5001" } });
        }
        reportRequestSignal(requestSignal);
        return rejectWhenAborted(requestSignal);
      });
      const call = new AbortController();

      const result = realClient.callTool(
        {
          name: "update_mentions",
          arguments: { alert_id: "2000123", mention_ids: ["5001", "5002", "5003"], read: true },
        },
        { signal: call.signal }
      );
      const requestAborted = rejectWhenAborted(await requestSignalReceived);
      call.abort("stopped by the user");

      await expect(result).rejects.toThrow("stopped by the user");
      await expect(requestAborted).rejects.toEqual("stopped by the user");
      await vi.waitFor(() =>
        expect(logInfo).toHaveBeenCalledWith("Mentions updated", {
          accountId: "test-account",
          alertId: "2000123",
          count: 1,
        })
      );
      expect(sentRequests).toEqual([
        "https://api.test.com/accounts/me",
        "https://api.test.com/accounts/test-account/alerts/2000123/mentions/5001",
        "https://api.test.com/accounts/test-account/alerts/2000123/mentions/5002",
      ]);
    });
  });

  describe("get_account", () => {
    function mockResponses(responses: Record<string, unknown>) {
      mockApiClient.makeRequest.mockImplementation(async (endpoint) => responses[endpoint]);
    }

    it("should return the groups, plan limits and the codes that alerts accept as compact JSON", async () => {
      mockResponses({
        "/accounts/me": {
          account: {
            id: "account-1",
            name: "Jane Doe",
            subscription: {
              advanced_query_access: true,
              statistics_access: true,
              search_access: true,
              max_alerts: 20,
              max_languages_per_alert: 100,
              plan_name: "Example plan",
            },
            groups: [
              { id: "1000001", name: "Example Brand", number_of_alerts: 3, permissions: {} },
              { id: "1000002", name: "Example Agency", number_of_alerts: 0 },
              { id: "1000003", name: "Example Shop", number_of_alerts: null },
            ],
          },
        },
        "/app/data": {
          alert_languages: {
            en: { code: "en", name: "English", order: 1 },
            fr: { code: "fr", name: "French", order: 0 },
          },
          alert_countries: { FR: "France", GB: "United Kingdom" },
          alert_sources: {
            web: { code: "web", name: "Web", hidden: false, icons: {} },
            twitter: { code: "twitter", name: "X (Twitter)", hidden: false },
            youtube: { code: "youtube", name: "Youtube", hidden: true },
            tiktok: { code: "tiktok", name: "Tiktok", hidden: true },
            pinterest: { code: "pinterest", name: "Pinterest", hidden: true },
            radio: { code: "radio", name: "Radio in US & Canada", hidden: true },
            tv: { code: "tv", name: "TV in US & Canada", hidden: true },
            linkedin: { code: "linkedin", name: "LinkedIn", hidden: true },
            reviews: { code: "reviews", name: "Reviews", hidden: true },
            linkedin_self: { code: "linkedin_self", name: "LinkedIn", hidden: true },
            demo: { code: "demo", name: "alert.source_group.demo", hidden: true },
          },
          alert_colors: ["#05e363"],
        },
      });

      const result = await callTool("get_account", {});

      expect(result).toEqual(
        textResult(
          JSON.stringify({
            account_id: "account-1",
            groups: [
              { id: "1000001", name: "Example Brand", alert_count: 3 },
              { id: "1000002", name: "Example Agency", alert_count: 0 },
              { id: "1000003", name: "Example Shop" },
            ],
            max_alerts: 20,
            max_languages_per_alert: 100,
            languages: { en: "English", fr: "French" },
            sources: {
              web: "Web",
              twitter: "X (Twitter)",
              youtube: "Youtube",
              tiktok: "Tiktok",
              pinterest: "Pinterest",
              radio: "Radio in US & Canada",
              tv: "TV in US & Canada",
              linkedin: "LinkedIn",
            },
            countries: ["FR", "GB"],
          })
        )
      );
      expect(mockApiClient.makeRequest.mock.calls).toEqual([
        ["/accounts/me", { signal: anySignal }],
        ["/app/data", { signal: anySignal }],
      ]);
    });

    it.each([
      {
        name: "the limits are null",
        account: { subscription: { max_alerts: null, max_languages_per_alert: null } },
      },
      { name: "subscription is null", account: { subscription: null } },
      { name: "the account has no subscription", account: {} },
      { name: "subscription is an empty list", account: { subscription: [] } },
      {
        name: "the limits are 0",
        account: { subscription: { max_alerts: 0, max_languages_per_alert: 0 } },
      },
      {
        name: "the limits are -1",
        account: { subscription: { max_alerts: -1, max_languages_per_alert: -1 } },
      },
      {
        name: "the limits are fractions",
        account: { subscription: { max_alerts: 2.5, max_languages_per_alert: 1.5 } },
      },
      {
        name: "the limits are strings",
        account: { subscription: { max_alerts: "100", max_languages_per_alert: "100" } },
      },
    ])("should leave out missing, empty or unusable fields when $name", async ({ account }) => {
      mockResponses({
        "/accounts/me": {
          account: { id: "account-1", groups: [], ...account },
        },
        "/app/data": {
          alert_languages: {},
          alert_countries: {},
          alert_sources: { demo: { name: "alert.source_group.demo", hidden: true } },
        },
      });

      const result = await callTool("get_account", {});

      expect(result).toEqual(textResult(JSON.stringify({ account_id: "account-1" })));
    });

    it("should leave out a limit or alert count that is out of range or not a number instead of failing", async () => {
      const account = JSON.stringify({
        account: {
          id: "account-1",
          subscription: { max_alerts: "overflow", max_languages_per_alert: "-overflow" },
          groups: [
            { id: "1000001", name: "Example Brand", number_of_alerts: "overflow" },
            { id: "1000002", name: "Example Agency", number_of_alerts: "3" },
          ],
        },
      })
        .replaceAll('"overflow"', "1e400")
        .replace('"-overflow"', "-1e400");
      const realClient = await connectWithFetch(async (url) =>
        String(url).endsWith("/accounts/me") ? new Response(account) : Response.json({})
      );

      const result = await realClient.callTool({ name: "get_account", arguments: {} });

      expect(result).toEqual(
        textResult(
          JSON.stringify({
            account_id: "account-1",
            groups: [
              { id: "1000001", name: "Example Brand" },
              { id: "1000002", name: "Example Agency" },
            ],
          })
        )
      );
    });

    const sentUrls = () => vi.mocked(fetch).mock.calls.map(([url]) => String(url));

    it("should give the next tool calls its account id until the cache expires", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      vi.setSystemTime(new Date("2026-12-11T12:00:00.000Z"));
      const realClient = await connectWithFetch(async (url) => {
        if (String(url).endsWith("/accounts/me")) {
          return Response.json({ account: { id: "account-1" } });
        }
        if (String(url).endsWith("/app/data")) {
          return Response.json({});
        }
        return Response.json({ alert: { id: "2", name: "A", query: { type: "basic" } } });
      });
      const getAlert = () =>
        realClient.callTool({ name: "get_alert", arguments: { alert_id: "2" } });

      await realClient.callTool({ name: "get_account", arguments: {} });
      vi.setSystemTime(new Date("2026-12-11T12:04:59.999Z"));
      await getAlert();
      vi.setSystemTime(new Date("2026-12-11T12:05:00.000Z"));
      await getAlert();

      expect(sentUrls()).toEqual([
        "https://api.test.com/accounts/me",
        "https://api.test.com/app/data",
        "https://api.test.com/accounts/account-1/alerts/2",
        "https://api.test.com/accounts/me",
        "https://api.test.com/accounts/account-1/alerts/2",
      ]);
    });

    it.each([1, "", ".", "..", "\ud800"])(
      "should report an account id of %j as unexpected and not give it to the next tool call",
      async (id) => {
        const realClient = await connectWithFetch(async (url) =>
          String(url).endsWith("/accounts/me")
            ? Response.json({ account: { id } })
            : Response.json({})
        );
        const error = errorResult("The Mention API returned an unexpected account (account.id)");

        const accountResult = await realClient.callTool({ name: "get_account", arguments: {} });
        const alertResult = await realClient.callTool({
          name: "get_alert",
          arguments: { alert_id: "2" },
        });

        expect(accountResult).toEqual(error);
        expect(alertResult).toEqual(error);
        expect(sentUrls()).toEqual([
          "https://api.test.com/accounts/me",
          "https://api.test.com/app/data",
          "https://api.test.com/accounts/me",
        ]);
      }
    );

    it.each([
      {
        name: "fails",
        appData: () => Response.json({ error: "Internal error" }, { status: 500 }),
        error: "Mention API Error (HTTP 500): Internal error",
      },
      {
        name: "returns an unexpected body",
        appData: () => Response.json({ alert_sources: { web: { name: "Web" } } }),
        error:
          "The Mention API returned an unexpected list of languages, sources and countries (alert_sources.web.hidden)",
      },
    ])(
      "should not give the next tool call its account id when /app/data $name",
      async ({ appData, error }) => {
        const realClient = await connectWithFetch(async (url) => {
          if (String(url).endsWith("/accounts/me")) {
            return Response.json({ account: { id: "account-1" } });
          }
          if (String(url).endsWith("/app/data")) {
            return appData();
          }
          return Response.json({ alert: { id: "2", name: "A", query: { type: "basic" } } });
        });

        const result = await realClient.callTool({ name: "get_account", arguments: {} });
        await realClient.callTool({ name: "get_alert", arguments: { alert_id: "2" } });

        expect(result).toEqual(errorResult(error));
        expect(sentUrls()).toEqual([
          "https://api.test.com/accounts/me",
          "https://api.test.com/app/data",
          "https://api.test.com/accounts/me",
          "https://api.test.com/accounts/account-1/alerts/2",
        ]);
      }
    );
  });

  const share = {
    id: "share-1",
    account: { id: "user-1", name: "Jane Doe", email: "jane@example.com", groups: [] },
    role: "admin",
    permissions: { edit: true, delete: true },
  };
  const basicAlert = {
    id: "2000001",
    graphQLID: "QWxlcnQ6MjAwMDAwMQ==",
    name: "Example Corp brand",
    type: "custom_3",
    group_id: "group-1",
    query: {
      type: "basic",
      included_keywords: ["Example Corp", "examplecorp"],
      required_keywords: ["launch"],
      excluded_keywords: ["Example Corpus"],
      monitored_website: [],
    },
    languages: ["en", "fr"],
    countries: ["GB"],
    sources: ["news", "web"],
    blocked_sites: ["spam.example.net"],
    role: "admin",
    stats: [],
    shares: [share],
    permissions: { edit: true, share: true },
    read_access_secret: "secret",
    slack_configuration: { is_configured: false },
    quota_used: 545,
    description: "Brand watch",
    color: "#05e363",
    paused: false,
    monitored_facebook_pages: [],
  };
  const advancedQueryString =
    '("Example Corp" OR examplecorp OR "Example Co")\n  AND NOT (job OR jobs OR hiring OR careers OR internship OR vacancy)\n  AND NOT site:jobs.example.com';
  const advancedAlert = {
    id: "2000002",
    name: "Example Corp, no jobs",
    type: "custom_3",
    group_id: "group-1",
    query: {
      type: "advanced",
      sub_type: "advanced",
      query_string: advancedQueryString,
      highlighting_query_terms: { needles: ["example corp"], startTerms: [], wildTerms: [] },
    },
    languages: [],
    countries: [],
    sources: ["twitter"],
    blocked_sites: [],
    shares: [share],
    permissions: { edit: true, share: true },
    quota_used: 0,
    description: "",
    color: "#6735ee",
    paused: true,
  };
  const basicAlertSettings = {
    id: "2000001",
    name: "Example Corp brand",
    description: "Brand watch",
    color: "#05e363",
    group_id: "group-1",
    quota_used: 545,
    query_type: "basic",
    included_keywords: ["Example Corp", "examplecorp"],
    required_keywords: ["launch"],
    excluded_keywords: ["Example Corpus"],
    languages: ["en", "fr"],
    countries: ["GB"],
    sources: ["news", "web"],
    blocked_sites: ["spam.example.net"],
  };
  const advancedAlertSettings = {
    id: "2000002",
    name: "Example Corp, no jobs",
    color: "#6735ee",
    group_id: "group-1",
    paused: true,
    query_type: "advanced",
    query_string: advancedQueryString,
    sources: ["twitter"],
  };

  describe("list_alerts", () => {
    it("should return compact alerts and the cursor of the next page", async () => {
      mockApiClient.makeRequest.mockResolvedValue({
        alerts: [basicAlert, advancedAlert],
        _links: {
          more: {
            href: "/api/accounts/test-account/alerts?limit=2&cursor=page2",
            params: { limit: 2, cursor: "page2" },
          },
        },
      });

      const result = await callTool("list_alerts", { limit: 2, cursor: "page1" });

      expect(mockApiClient.makeRequest).toHaveBeenCalledWith(
        "/accounts/test-account/alerts?limit=2&cursor=page1",
        { signal: anySignal }
      );
      expect(result).toEqual(
        textResult(
          JSON.stringify({
            alerts: [
              {
                id: "2000001",
                name: "Example Corp brand",
                group_id: "group-1",
                query:
                  "included: Example Corp, examplecorp; required: launch; excluded: Example Corpus",
                sources: ["news", "web"],
                languages: ["en", "fr"],
                quota_used: 545,
              },
              {
                id: "2000002",
                name: "Example Corp, no jobs",
                group_id: "group-1",
                paused: true,
                query:
                  '("Example Corp" OR examplecorp OR "Example Co") AND NOT (job OR jobs OR hiring OR careers OR intern…',
                sources: ["twitter"],
              },
            ],
            cursor: "page2",
          })
        )
      );
    });

    it.each([null, {}, { more: { params: { cursor: "" } } }])(
      "should return no cursor when _links is %j",
      async (links) => {
        mockApiClient.makeRequest.mockResolvedValue({ alerts: [], _links: links });

        const result = await callTool("list_alerts", {});

        expect(mockApiClient.makeRequest).toHaveBeenCalledWith("/accounts/test-account/alerts", {
          signal: anySignal,
        });
        expect(result).toEqual(textResult(JSON.stringify({ alerts: [] })));
      }
    );

    it("should reject an empty cursor", async () => {
      const result = await callTool("list_alerts", { cursor: "" });

      expect(result).toEqual(
        errorResult(
          "Input validation error: Invalid arguments for tool list_alerts: cursor: Too small: expected string to have >=1 characters"
        )
      );
      expect(mockApiClient.makeRequest).not.toHaveBeenCalled();
    });

    it.each([
      {
        name: "a 100-character query without cutting it",
        query: { type: "advanced", query_string: `\n${"a".repeat(100)}\n` },
        summary: "a".repeat(100),
      },
      {
        name: "only the keyword lists that are set",
        query: { type: "basic", required_keywords: ["launch"], excluded_keywords: ["spam"] },
        summary: "required: launch; excluded: spam",
      },
      {
        name: "a keyword that contains a separator or a double quote in double quotes",
        query: {
          type: "basic",
          included_keywords: ["Smith, John", "acme", "Smith,John", "Doe,\nJane"],
          required_keywords: ["a;b"],
          excluded_keywords: ['"hi" \\o/'],
        },
        summary:
          'included: "Smith, John", acme, Smith,John, "Doe, Jane"; required: "a;b"; excluded: "\\"hi\\" \\\\o/"',
      },
      {
        name: "an empty query as nothing",
        query: { type: "basic", included_keywords: [], required_keywords: [] },
        summary: undefined,
      },
    ])("should summarise $name", async ({ query, summary }) => {
      mockApiClient.makeRequest.mockResolvedValue({ alerts: [{ id: "1", name: "A", query }] });

      const result = await callTool("list_alerts", {});

      expect(result).toEqual(
        textResult(JSON.stringify({ alerts: [{ id: "1", name: "A", query: summary }] }))
      );
    });

    it("should return the alerts it can read and name the ones it leaves out", async () => {
      mockApiClient.makeRequest.mockResolvedValue({
        alerts: [
          { id: "1", name: "A", query: { type: "basic" } },
          {
            id: "2",
            name: "B",
            description: 1,
            countries: "FR",
            query: { monitored_website: {} },
          },
          null,
          { id: "2000004", name: null, query: { type: "basic" } },
          { id: "5", name: "", query: { type: "basic" } },
        ],
        _links: { more: { params: { cursor: "page2" } } },
      });

      const result = await callTool("list_alerts", {});

      expect(result).toEqual({
        content: [
          {
            type: "text",
            text: "Left out of alerts because of an unexpected shape in the Mention API response: the alert at position 3 on this page of the Mention API response, alert 2000004 (name).",
          },
          {
            type: "text",
            text: JSON.stringify({
              alerts: [{ id: "1", name: "A" }, { id: "2", name: "B" }, { id: "5" }],
              cursor: "page2",
            }),
          },
        ],
      });
      const warning = "Unexpected alert in a Mention API alert list";
      expect(vi.mocked(logWarn).mock.calls).toEqual([
        [
          warning,
          [expect.objectContaining({ path: [] })],
          { alert: "the alert at position 3 on this page of the Mention API response" },
        ],
        [
          warning,
          [expect.objectContaining({ path: ["name"] })],
          { alert: "alert 2000004", id: '"2000004"' },
        ],
      ]);
      expect(logInfo).toHaveBeenCalledExactlyOnceWith("Alerts listed", {
        accountId: "test-account",
        limit: undefined,
        cursor: undefined,
        count: 3,
        leftOut: 2,
      });
    });

    it.each([
      { leftOut: 11, others: 1 },
      { leftOut: 12, others: 2 },
    ])(
      "should name the first 10 of $leftOut alerts it leaves out and give the number of the others",
      async ({ leftOut, others }) => {
        const ids = Array.from({ length: leftOut }, (_, i) => String(2000001 + i));
        mockApiClient.makeRequest.mockResolvedValue({
          alerts: [
            ...ids.map((id) => ({ id, name: null, query: {} })),
            { id: "1", name: "A", query: {} },
          ],
        });

        const result = await callTool("list_alerts", {});

        const named = ids.slice(0, 10);
        expect(result).toEqual({
          content: [
            {
              type: "text",
              text: `Left out of alerts because of an unexpected shape in the Mention API response: ${named.map((id) => `alert ${id} (name)`).join(", ")}, and ${others} more.`,
            },
            { type: "text", text: JSON.stringify({ alerts: [{ id: "1", name: "A" }] }) },
          ],
        });
        expect(vi.mocked(logWarn).mock.calls).toEqual([
          ...named.map((id) => [
            "Unexpected alert in a Mention API alert list",
            [expect.objectContaining({ path: ["name"] })],
            { alert: `alert ${id}`, id: `"${id}"` },
          ]),
          ["More unexpected alerts in a Mention API alert list", undefined, { count: others }],
        ]);
        expect(logInfo).toHaveBeenCalledExactlyOnceWith("Alerts listed", {
          accountId: "test-account",
          limit: undefined,
          cursor: undefined,
          count: 1,
          leftOut,
        });
      }
    );

    const firstOnPage = "the alert at position 1 on this page of the Mention API response";

    it.each([
      {
        name: "by its position when the other alert tools would reject its id",
        alert: { id: "4, alert 6", name: "D", query: {} },
        note: `${firstOnPage} (id)`,
        loggedId: '"4, alert 6"',
      },
      {
        name: "by its position when its id starts with a zero",
        alert: { id: "02000123", name: "Z", query: {} },
        note: `${firstOnPage} (id)`,
        loggedId: '"02000123"',
      },
      {
        name: "by its position when its id is a word, not digits",
        alert: { id: "stats", name: "S", query: {} },
        note: `${firstOnPage} (id)`,
        loggedId: '"stats"',
      },
      {
        name: "by its position when its id is a number, not a string of digits",
        alert: { id: 2000001, name: "N", query: {} },
        note: `${firstOnPage} (id)`,
        loggedId: "2000001",
      },
      {
        name: "by its position and log the first 100 characters of a longer id",
        alert: { id: "😀".repeat(200), name: "L", query: {} },
        note: `${firstOnPage} (id)`,
        loggedId: `"${"😀".repeat(100)}"`,
      },
      {
        name: "by its position and log only the type of an object id",
        alert: { id: { value: "2000001" }, name: "O", query: {} },
        note: `${firstOnPage} (id)`,
        loggedId: "object",
      },
    ])("should name a left-out alert $name", async ({ alert, note, loggedId }) => {
      mockApiClient.makeRequest.mockResolvedValue({ alerts: [alert] });

      const result = await callTool("list_alerts", {});

      expect(result).toEqual({
        content: [
          {
            type: "text",
            text: `Left out of alerts because of an unexpected shape in the Mention API response: ${note}.`,
          },
          { type: "text", text: JSON.stringify({ alerts: [] }) },
        ],
      });
      expect(logWarn).toHaveBeenCalledExactlyOnceWith(
        "Unexpected alert in a Mention API alert list",
        [expect.objectContaining({ path: ["id"] })],
        expect.objectContaining({ id: loggedId })
      );
    });

    it("should log only the first issue of a left-out alert, as the warning's error", async () => {
      mockApiClient.makeRequest.mockResolvedValue({
        alerts: [{ id: "1", name: "A", query: { type: "basic" }, languages: Array(50).fill(1) }],
      });

      await callTool("list_alerts", {});

      expect(logWarn).toHaveBeenCalledExactlyOnceWith(
        "Unexpected alert in a Mention API alert list",
        [expect.objectContaining({ path: ["languages", 0] })],
        { alert: "alert 1", id: '"1"' }
      );
    });

    it("should leave out a quota_used that is out of range or not a number instead of failing the page", async () => {
      const body = JSON.stringify({
        alerts: [
          { id: "1", name: "A", query: { type: "basic" }, quota_used: "overflow" },
          { id: "2", name: "B", query: { type: "basic" }, quota_used: "545" },
        ],
      }).replace('"overflow"', "1e400");
      const realClient = await connectWithFetch(async (url) =>
        String(url).endsWith("/accounts/me")
          ? Response.json({ account: { id: "test-account" } })
          : new Response(body)
      );

      const result = await realClient.callTool({ name: "list_alerts", arguments: {} });

      expect(result).toEqual(
        textResult(
          JSON.stringify({
            alerts: [
              { id: "1", name: "A" },
              { id: "2", name: "B" },
            ],
          })
        )
      );
    });

    it.each([
      {
        name: "blame the cursor for a 500 when one was passed",
        args: { cursor: "stale" },
        failingPath: "/alerts",
        status: 500,
        statusText: "Internal Server Error",
        error:
          "HTTP 500: Internal Server Error\nThe cursor may be invalid or expired: call list_alerts without cursor to start again from the first page.",
      },
      {
        name: "keep the message of a 500 without cursor",
        args: {},
        failingPath: "/alerts",
        status: 500,
        statusText: "Internal Server Error",
        error: "HTTP 500: Internal Server Error",
      },
      {
        name: "keep the message of another error with cursor",
        args: { cursor: "stale" },
        failingPath: "/alerts",
        status: 502,
        statusText: "Bad Gateway",
        error: "HTTP 502: Bad Gateway",
      },
      {
        name: "keep the message of a 500 on the account with cursor",
        args: { cursor: "stale" },
        failingPath: "/accounts/me",
        status: 500,
        statusText: "Internal Server Error",
        error: "HTTP 500: Internal Server Error",
      },
    ])("should $name", async ({ args, failingPath, status, statusText, error }) => {
      const realClient = await connectWithFetch(async (url) =>
        String(url).includes(failingPath)
          ? new Response("<html><body>Error</body></html>", {
              status,
              statusText,
              headers: { "Content-Type": "text/html; charset=UTF-8" },
            })
          : Response.json({ account: { id: "test-account" } })
      );

      const result = await realClient.callTool({ name: "list_alerts", arguments: args });

      expect(result).toEqual(errorResult(error));
    });
  });

  describe("get_alert", () => {
    it.each([
      { name: "a basic alert", alert: basicAlert, expected: basicAlertSettings },
      {
        name: "a basic alert with a monitored website",
        alert: {
          ...basicAlert,
          query: {
            type: "basic",
            included_keywords: ["Example Corp"],
            monitored_website: { domain: "www.example.com", block_self: true },
          },
        },
        expected: {
          id: "2000001",
          name: "Example Corp brand",
          description: "Brand watch",
          color: "#05e363",
          group_id: "group-1",
          quota_used: 545,
          query_type: "basic",
          included_keywords: ["Example Corp"],
          monitored_website: { domain: "www.example.com", block_self: true },
          languages: ["en", "fr"],
          countries: ["GB"],
          sources: ["news", "web"],
          blocked_sites: ["spam.example.net"],
        },
      },
      { name: "an advanced alert", alert: advancedAlert, expected: advancedAlertSettings },
      {
        name: "an alert that monitors social pages",
        alert: {
          ...basicAlert,
          monitored_facebook_pages: [
            {
              type: "url",
              url: "https://www.facebook.com/examplecorp",
              facebook_id: "100000000000001",
              name: "Example Corp",
              block_self: false,
              block_comments: true,
              valid: true,
            },
          ],
          monitored_twitter_accounts: [
            {
              type: "url",
              url: "https://twitter.com/examplecorp",
              name: "",
              block_self: false,
              block_comments: false,
              block_retweets: false,
              valid: true,
            },
          ],
          monitored_instagram_accounts: [
            {
              type: "url",
              url: "https://instagram.com/examplecorp",
              name: "examplecorp",
              block_self: false,
              valid: true,
            },
          ],
          monitored_linkedin_pages: [
            { url: "https://www.linkedin.com/company/examplecorp", name: null },
          ],
        },
        expected: {
          ...basicAlertSettings,
          monitored_pages: [
            "facebook: Example Corp",
            "twitter: https://twitter.com/examplecorp",
            "instagram: examplecorp",
            "linkedin: https://www.linkedin.com/company/examplecorp",
          ],
        },
      },
      {
        name: "an alert that monitors 100 pages or more of a network",
        alert: {
          ...basicAlert,
          monitored_facebook_pages: Array(100_000).fill(1),
          monitored_twitter_accounts: Array(100).fill({ name: "Example Corp" }),
          monitored_instagram_accounts: [...Array(100).fill(1), { name: "examplecorp" }],
        },
        expected: {
          ...basicAlertSettings,
          monitored_pages: [
            ...Array(100).fill("facebook: page without name or URL"),
            "facebook: and 99900 more",
            ...Array(100).fill("twitter: Example Corp"),
            ...Array(100).fill("instagram: page without name or URL"),
            "instagram: and 1 more",
          ],
        },
      },
    ])(
      "should return the query and settings of $name without shares or permissions",
      async ({ alert, expected }) => {
        mockApiClient.makeRequest.mockResolvedValue({ alert });

        const result = await callTool("get_alert", { alert_id: alert.id });

        expect(mockApiClient.makeRequest).toHaveBeenCalledWith(
          `/accounts/test-account/alerts/${alert.id}`,
          { signal: anySignal }
        );
        expect(result).toEqual(textResult(JSON.stringify(expected)));
      }
    );

    it.each([false, null])("should leave out a block_self of %s", async (block_self) => {
      mockApiClient.makeRequest.mockResolvedValue({
        alert: {
          id: "1",
          name: "A",
          query: { type: "basic", monitored_website: { domain: "www.example.com", block_self } },
        },
      });

      const result = await callTool("get_alert", { alert_id: "1" });

      expect(result).toEqual(
        textResult(
          JSON.stringify({
            id: "1",
            name: "A",
            query_type: "basic",
            monitored_website: { domain: "www.example.com" },
          })
        )
      );
    });

    it("should keep a monitored page of an unexpected shape as a page without name or URL", async () => {
      mockApiClient.makeRequest.mockResolvedValue({
        alert: {
          id: "1",
          name: "A",
          query: { type: "basic" },
          monitored_facebook_pages: [
            { url: "https://www.facebook.com/examplecorp", name: "Example Corp" },
            42,
          ],
          monitored_twitter_accounts: "not a list",
          monitored_linkedin_pages: [{ id: 5, title: "Example Corp" }],
        },
      });

      const result = await callTool("get_alert", { alert_id: "1" });

      expect(result).toEqual(
        textResult(
          JSON.stringify({
            id: "1",
            name: "A",
            query_type: "basic",
            monitored_pages: [
              "facebook: Example Corp",
              "facebook: page without name or URL",
              "linkedin: page without name or URL",
            ],
          })
        )
      );
    });

    it.each([
      {
        name: "a page marked as not valid",
        page: { name: "Example Corp", valid: false },
        entry: "facebook: Example Corp (Mention marks this page as not valid)",
      },
      {
        name: "a page marked as valid",
        page: { name: "Example Corp", valid: true },
        entry: "facebook: Example Corp",
      },
      {
        name: "a page without valid",
        page: { name: "Example Corp" },
        entry: "facebook: Example Corp",
      },
      {
        name: "a page whose valid is not a boolean",
        page: { name: "Example Corp", valid: "false" },
        entry: "facebook: Example Corp",
      },
      {
        name: "a page marked as not valid whose name is not a string",
        page: { name: 123, url: "https://www.facebook.com/examplecorp", valid: false },
        entry:
          "facebook: https://www.facebook.com/examplecorp (Mention marks this page as not valid)",
      },
      {
        name: "a page whose URL is not a string",
        page: { name: "Example Corp", url: 123 },
        entry: "facebook: Example Corp",
      },
    ])("should list $name in monitored_pages", async ({ page, entry }) => {
      mockApiClient.makeRequest.mockResolvedValue({
        alert: { id: "1", name: "A", query: { type: "basic" }, monitored_facebook_pages: [page] },
      });

      const result = await callTool("get_alert", { alert_id: "1" });

      expect(result).toEqual(
        textResult(
          JSON.stringify({ id: "1", name: "A", query_type: "basic", monitored_pages: [entry] })
        )
      );
    });

    it("should leave out a quota_used beyond the range of a double instead of failing", async () => {
      const body = JSON.stringify({
        alert: { id: "1", name: "A", query: { type: "basic" }, quota_used: "overflow" },
      }).replace('"overflow"', "1e400");
      const realClient = await connectWithFetch(async (url) =>
        String(url).endsWith("/accounts/me")
          ? Response.json({ account: { id: "test-account" } })
          : new Response(body)
      );

      const result = await realClient.callTool({ name: "get_alert", arguments: { alert_id: "1" } });

      expect(result).toEqual(
        textResult(JSON.stringify({ id: "1", name: "A", query_type: "basic" }))
      );
    });

    it("should fail and log when the API returns another alert", async () => {
      mockApiClient.makeRequest.mockResolvedValue({ alert: advancedAlert });

      const result = await callTool("get_alert", { alert_id: basicAlert.id });

      expect(result).toEqual(
        errorResult(
          `The Mention API returned alert ${advancedAlert.id} instead of alert ${basicAlert.id}`
        )
      );
      expect(logError).toHaveBeenCalledWith("Unexpected Mention API response", undefined, {
        what: "alert",
        endpoint: `/accounts/test-account/alerts/${basicAlert.id}`,
        returnedAlertId: advancedAlert.id,
      });
      expect(logInfo).not.toHaveBeenCalled();
    });
  });

  describe("create_alert", () => {
    const monitoredWebsite = { domain: "www.example.com", block_self: true };

    it.each([
      {
        name: "a basic alert with the settings passed, untrimmed",
        args: {
          name: " Example Corp ",
          included_keywords: ["Example Corp", "examplecorp"],
          required_keywords: [" launch"],
          excluded_keywords: ["Example Corpus"],
          monitored_website: monitoredWebsite,
          languages: ["en", "fr"],
          countries: ["GB"],
          sources: ["news", "web "],
        },
        body: {
          name: " Example Corp ",
          languages: ["en", "fr"],
          countries: ["GB"],
          sources: ["news", "web "],
          query: {
            type: "basic",
            included_keywords: ["Example Corp", "examplecorp"],
            required_keywords: [" launch"],
            excluded_keywords: ["Example Corpus"],
            monitored_website: monitoredWebsite,
          },
        },
        alert: basicAlert,
        expected: basicAlertSettings,
      },
      {
        name: "a basic alert with the default block_self",
        args: {
          included_keywords: ["Example Corp"],
          monitored_website: { domain: "www.example.com" },
        },
        body: {
          languages: ["en"],
          sources: defaultSources,
          query: {
            type: "basic",
            included_keywords: ["Example Corp"],
            monitored_website: { domain: "www.example.com", block_self: false },
          },
        },
        alert: basicAlert,
        expected: basicAlertSettings,
      },
      {
        name: "an advanced alert with an untrimmed query_string and the default languages and sources",
        args: { query_string: ` ${advancedQueryString}\n` },
        body: {
          languages: ["en"],
          sources: defaultSources,
          query: { type: "advanced", query_string: ` ${advancedQueryString}\n` },
        },
        alert: advancedAlert,
        expected: advancedAlertSettings,
      },
    ])(
      "should create $name and return it as get_alert does",
      async ({ args, body, alert, expected }) => {
        mockApiClient.makeRequest.mockResolvedValue({ alert });

        const result = await callTool("create_alert", {
          group_id: "group-1",
          name: "Example Corp",
          ...args,
        });

        expect(mockApiClient.makeRequest).toHaveBeenCalledWith("/accounts/test-account/alerts", {
          method: "POST",
          body: JSON.stringify({ group_id: "group-1", name: "Example Corp", ...body }),
          signal: anySignal,
        });
        expect(result).toEqual(textResult(JSON.stringify(expected)));
      }
    );

    it.each([
      { field: "included_keywords", value: ["Example Corp"] },
      { field: "required_keywords", value: ["launch"] },
      { field: "excluded_keywords", value: ["Example Corpus"] },
      { field: "monitored_website", value: monitoredWebsite },
    ])("should reject query_string combined with $field", async ({ field, value }) => {
      const result = await callTool("create_alert", {
        group_id: "group-1",
        name: "Example Corp",
        query_string: advancedQueryString,
        [field]: value,
      });

      expect(result).toEqual(
        errorResult(
          "Input validation error: Invalid arguments for tool create_alert: query_string cannot be combined with included_keywords, required_keywords, excluded_keywords or monitored_website"
        )
      );
      expect(mockApiClient.getAccountId).not.toHaveBeenCalled();
    });

    it.each([
      {
        name: "neither included_keywords nor query_string",
        args: { required_keywords: ["launch"] },
        error: "Pass included_keywords for a basic alert or query_string for an advanced alert",
      },
      {
        name: "an empty query_string",
        args: { query_string: "" },
        error: `query_string: ${blankQueryStringError}`,
      },
      {
        name: "a blank query_string",
        args: { query_string: "   " },
        error: `query_string: ${blankQueryStringError}`,
      },
      {
        name: "a query_string over 1700 characters",
        args: { query_string: "a".repeat(1701) },
        error: `query_string: ${longQueryStringError}`,
      },
      {
        name: "an empty sources",
        args: { included_keywords: ["Example Corp"], sources: [] },
        error: "sources: Too small: expected array to have >=1 items",
      },
      {
        name: "an empty name",
        args: { name: "", included_keywords: ["Example Corp"] },
        error: `name: ${blankNameError}`,
      },
      {
        name: "a blank name",
        args: { name: "   ", included_keywords: ["Example Corp"] },
        error: `name: ${blankNameError}`,
      },
      {
        name: "a blank keyword in each keyword list",
        args: {
          included_keywords: ["Example Corp", " "],
          required_keywords: [""],
          excluded_keywords: ["\t"],
        },
        error: `included_keywords.1: ${blankKeywordError}, required_keywords.0: ${blankKeywordError}, excluded_keywords.0: ${blankKeywordError}`,
      },
      {
        name: "a blank source code",
        args: { included_keywords: ["Example Corp"], sources: ["web", " "] },
        error: `sources.1: ${blankSourceError}`,
      },
    ])("should reject a call with $name and send no request", async ({ args, error }) => {
      const result = await callTool("create_alert", {
        group_id: "group-1",
        name: "Example Corp",
        ...args,
      });

      expect(result).toEqual(
        errorResult(`Input validation error: Invalid arguments for tool create_alert: ${error}`)
      );
      expect(mockApiClient.makeRequest).not.toHaveBeenCalled();
    });

    it.each([
      {
        name: "an alert of unexpected shape",
        body: JSON.stringify({
          alert: { ...basicAlert, query: { ...basicAlert.query, monitored_website: {} } },
        }),
        text: `The Mention API returned an unexpected alert (alert.query.monitored_website.domain)\nThe alert was probably created anyway, with id 2000001. ${retryWarning}`,
      },
      {
        name: "an alert with a numeric id",
        body: JSON.stringify({ alert: { ...basicAlert, id: 2000001 } }),
        text: `The Mention API returned an unexpected alert (alert.id)\nThe alert was probably created anyway. ${retryWarning}`,
      },
      {
        name: "an alert whose id is a word",
        body: JSON.stringify({ alert: { ...basicAlert, id: "stats" } }),
        text: `The Mention API returned an unexpected alert (alert.id)\nThe alert was probably created anyway. ${retryWarning}`,
      },
      {
        name: "an alert whose id lists two ids",
        body: JSON.stringify({ alert: { ...basicAlert, id: "4, alert 6" } }),
        text: `The Mention API returned an unexpected alert (alert.id)\nThe alert was probably created anyway. ${retryWarning}`,
      },
      {
        name: "an alert whose id has a leading zero",
        body: JSON.stringify({ alert: { ...basicAlert, id: `0${basicAlert.id}` } }),
        text: `The Mention API returned an unexpected alert (alert.id)\nThe alert was probably created anyway. ${retryWarning}`,
      },
      {
        name: "an empty body",
        body: "",
        text: `The Mention API returned an unexpected alert\nThe alert was probably created anyway. ${retryWarning}`,
      },
      {
        name: "a body that is not JSON",
        body: "<html>Created</html>",
        text: `The Mention API returned an unexpected response: the body is not JSON\nThe alert was probably created anyway. ${retryWarning}`,
      },
      {
        name: "a body over 16 MiB",
        body: () => new Uint8Array(16 * 1024 * 1024 + 1),
        text: `The Mention API returned an unexpected response: the body is over 16777216 bytes\nThe alert was probably created anyway. ${retryWarning}`,
      },
      {
        name: "a body that times out",
        body: () => failingBody(timeout),
        text: `Request timeout\nThe alert was probably created anyway. ${retryWarning}`,
      },
      {
        name: "a body cut by a connection reset",
        body: () => failingBody(new TypeError("terminated")),
        text: `Network request failed: terminated\nThe alert was probably created anyway. ${retryWarning}`,
      },
    ])(
      "should warn against creating the alert again when the API accepts it and returns $name",
      async ({ body, text }) => {
        const realClient = await connectWithFetch(async (url) =>
          String(url).endsWith("/accounts/me")
            ? Response.json({ account: { id: "test-account" } })
            : new Response(typeof body === "function" ? body() : body)
        );

        const result = await realClient.callTool({
          name: "create_alert",
          arguments: { group_id: "group-1", name: "Example Corp", included_keywords: ["A"] },
        });

        expect(result).toEqual(textResult(text));
      }
    );
  });

  describe("update_alert", () => {
    it.each([
      { field: "included_keywords", value: ["nasa"], type: "basic" },
      { field: "required_keywords", value: [], type: "basic" },
      { field: "excluded_keywords", value: ["spam"], type: "basic" },
      { field: "query_string", value: " nasa AND mars\n", type: "advanced" },
    ])("should send a $type query when only $field is passed", async ({ field, value, type }) => {
      mockApiClient.makeRequest.mockResolvedValue({ alert: basicAlert });

      await callTool("update_alert", { alert_id: "2000123", [field]: value });

      expect(mockApiClient.makeRequest).toHaveBeenCalledWith(
        "/accounts/test-account/alerts/2000123",
        {
          method: "PUT",
          body: JSON.stringify({ query: { type, [field]: value } }),
          signal: anySignal,
        }
      );
    });

    it("should send no query when no query field is passed and return the alert as get_alert does", async () => {
      const update = { name: "Renamed", languages: ["de"], countries: ["US", "FR"] };
      mockApiClient.makeRequest.mockResolvedValue({ alert: { ...basicAlert, ...update } });

      const result = await callTool("update_alert", { alert_id: basicAlert.id, ...update });

      expect(mockApiClient.makeRequest).toHaveBeenCalledWith(
        `/accounts/test-account/alerts/${basicAlert.id}`,
        { method: "PUT", body: JSON.stringify(update), signal: anySignal }
      );
      expect(result).toEqual(textResult(JSON.stringify({ ...basicAlertSettings, ...update })));
    });

    it.each([
      {
        name: "an alert of unexpected shape",
        body: JSON.stringify({ alert: { ...basicAlert, description: 1 } }),
        text: `The Mention API returned an unexpected alert (alert.description)\n${updatedButUnreadableNote}`,
      },
      {
        name: "an alert whose id is a word",
        body: JSON.stringify({ alert: { ...basicAlert, id: "stats" } }),
        text: `The Mention API returned an unexpected alert (alert.id)\n${updatedButUnreadableNote}`,
      },
      {
        name: "another alert",
        body: JSON.stringify({ alert: advancedAlert }),
        text: `The Mention API returned alert ${advancedAlert.id} instead of alert ${basicAlert.id}\n${updatedButUnreadableNote}`,
      },
      {
        name: "an error",
        body: JSON.stringify({ error: "Alert is locked" }),
        text: `The Mention API returned a message instead of the alert: Alert is locked\n${updatedButUnreadableNote}`,
      },
      {
        name: "a long message on several lines",
        body: JSON.stringify({ message: `Alert is locked\n${"x".repeat(2000)}` }),
        text: `The Mention API returned a message instead of the alert: Alert is locked ${"x".repeat(1984)}… [truncated]\n${updatedButUnreadableNote}`,
      },
      {
        name: "a message with a run of 8.4 million spaces in two-byte text",
        body: () => JSON.stringify({ message: `\u{6771}${" ".repeat(8_400_000)}x` }),
        text: `The Mention API returned a message instead of the alert: \u{6771} x\n${updatedButUnreadableNote}`,
      },
      {
        name: "an alert of unexpected shape with a message",
        body: JSON.stringify({ alert: { ...basicAlert, description: 1 }, message: "Updated" }),
        text: `The Mention API returned an unexpected alert (alert.description)\n${updatedButUnreadableNote}`,
      },
      {
        name: "an empty body",
        body: "",
        text: `The Mention API returned an unexpected alert\n${updatedButUnreadableNote}`,
      },
      {
        name: "a body that is not JSON",
        body: "<html>OK</html>",
        text: `The Mention API returned an unexpected response: the body is not JSON\n${updatedButUnreadableNote}`,
      },
      {
        name: "a body over 16 MiB",
        body: () => new Uint8Array(16 * 1024 * 1024 + 1),
        text: `The Mention API returned an unexpected response: the body is over 16777216 bytes\n${updatedButUnreadableNote}`,
      },
      {
        name: "a body that times out",
        body: () => failingBody(timeout),
        text: `Request timeout\n${updatedButUnreadableNote}`,
      },
      {
        name: "a body cut by a connection reset",
        body: () => failingBody(new TypeError("terminated")),
        text: `Network request failed: terminated\n${updatedButUnreadableNote}`,
      },
    ])(
      "should say the update was probably saved when the API accepts it and returns $name",
      async ({ body, text }) => {
        const realClient = await connectWithFetch(async (url) =>
          String(url).endsWith("/accounts/me")
            ? Response.json({ account: { id: "test-account" } })
            : new Response(typeof body === "function" ? body() : body)
        );

        const result = await realClient.callTool({
          name: "update_alert",
          arguments: { alert_id: basicAlert.id, name: "B" },
        });

        expect(result).toEqual(textResult(text));
      }
    );

    it("should not send a parameter the tool does not declare", async () => {
      mockApiClient.makeRequest.mockResolvedValue({ alert: basicAlert });

      await callTool("update_alert", { alert_id: basicAlert.id, name: "Renamed", bogus: 1 });

      expect(mockApiClient.makeRequest).toHaveBeenCalledWith(
        `/accounts/test-account/alerts/${basicAlert.id}`,
        {
          method: "PUT",
          body: JSON.stringify({ name: "Renamed" }),
          signal: anySignal,
        }
      );
    });

    it.each(["included_keywords", "required_keywords", "excluded_keywords"])(
      "should reject query_string combined with %s",
      async (field) => {
        const result = await callTool("update_alert", {
          alert_id: "2000123",
          query_string: "nasa AND mars",
          [field]: ["nasa"],
        });

        expect(result).toEqual(
          errorResult(
            "Input validation error: Invalid arguments for tool update_alert: query_string cannot be combined with included_keywords, required_keywords or excluded_keywords"
          )
        );
        expect(mockApiClient.getAccountId).not.toHaveBeenCalled();
      }
    );

    const noChange = "Pass at least one field to change besides alert_id";

    it.each([
      { name: "only alert_id", args: { alert_id: "2000123" }, error: noChange },
      {
        name: "only dry_run besides alert_id",
        args: { alert_id: "2000123", dry_run: true },
        error: noChange,
      },
      {
        name: "only a parameter the tool does not declare",
        args: { alert_id: "2000123", title: "Renamed" },
        error: noChange,
      },
      {
        name: "only an alert_id of the wrong form",
        args: { alert_id: "stats" },
        error: `alert_id: Expected an alert id: 1 to 20 digits without a leading zero, ${noChange}`,
      },
      {
        name: "an empty included_keywords",
        args: { alert_id: "2000123", included_keywords: [] },
        error: "included_keywords: Too small: expected array to have >=1 items",
      },
      {
        name: "an empty sources",
        args: { alert_id: "2000123", sources: [] },
        error: "sources: Too small: expected array to have >=1 items",
      },
      {
        name: "an empty query_string",
        args: { alert_id: "2000123", query_string: "" },
        error: `query_string: ${blankQueryStringError}`,
      },
      {
        name: "a blank query_string",
        args: { alert_id: "2000123", query_string: "   " },
        error: `query_string: ${blankQueryStringError}`,
      },
      {
        name: "a query_string over 1700 characters",
        args: { alert_id: "2000123", query_string: "a".repeat(1701) },
        error: `query_string: ${longQueryStringError}`,
      },
      {
        name: "an empty name",
        args: { alert_id: "2000123", name: "" },
        error: `name: ${blankNameError}`,
      },
      {
        name: "a blank name",
        args: { alert_id: "2000123", name: "   " },
        error: `name: ${blankNameError}`,
      },
      {
        name: "a blank keyword in each keyword list",
        args: {
          alert_id: "2000123",
          included_keywords: [""],
          required_keywords: ["launch", "\t"],
          excluded_keywords: [" "],
        },
        error: `included_keywords.0: ${blankKeywordError}, required_keywords.1: ${blankKeywordError}, excluded_keywords.0: ${blankKeywordError}`,
      },
      {
        name: "a blank source code",
        args: { alert_id: "2000123", sources: [""] },
        error: `sources.0: ${blankSourceError}`,
      },
    ])("should reject a call with $name and send no request", async ({ args, error }) => {
      const result = await callTool("update_alert", args);

      expect(result).toEqual(
        errorResult(`Input validation error: Invalid arguments for tool update_alert: ${error}`)
      );
      expect(mockApiClient.makeRequest).not.toHaveBeenCalled();
    });
  });

  describe("dry_run", () => {
    const { id, ...unsavedBasicAlertSettings } = basicAlertSettings;

    it.each([
      {
        tool: "create_alert",
        args: { group_id: "group-1", name: "Example Corp", included_keywords: ["Example Corp"] },
        method: "POST",
        endpoint: "/accounts/test-account/alerts",
        body: JSON.stringify({
          group_id: "group-1",
          name: "Example Corp",
          languages: ["en"],
          sources: defaultSources,
          query: { type: "basic", included_keywords: ["Example Corp"] },
        }),
        dryRunAlert: { ...basicAlert, id: null },
        dryRunSettings: unsavedBasicAlertSettings,
        note: "Dry run: nothing was created. This is the alert as create_alert would create it.",
        logs: ["Alert creation dry run", "Alert created"],
      },
      {
        tool: "update_alert",
        args: { alert_id: basicAlert.id, name: "Renamed" },
        method: "PUT",
        endpoint: `/accounts/test-account/alerts/${basicAlert.id}`,
        body: JSON.stringify({ name: "Renamed" }),
        dryRunAlert: basicAlert,
        dryRunSettings: basicAlertSettings,
        note: "Dry run: nothing was saved. This is the alert as update_alert would leave it.",
        logs: ["Alert update dry run", "Alert updated"],
      },
    ])(
      "should send validate_only=true with $tool only on a dry run, and say so in its result",
      async ({ tool, args, method, endpoint, body, dryRunAlert, dryRunSettings, note, logs }) => {
        mockApiClient.makeRequest
          .mockResolvedValueOnce({ alert: dryRunAlert })
          .mockResolvedValueOnce({ alert: basicAlert });

        const dryRunResult = await callTool(tool, { ...args, dry_run: true });
        const result = await callTool(tool, { ...args, dry_run: false });

        expect(mockApiClient.makeRequest.mock.calls).toEqual([
          [`${endpoint}?validate_only=true`, { method, body, signal: anySignal }],
          [endpoint, { method, body, signal: anySignal }],
        ]);
        expect(dryRunResult).toEqual(textResult(note, JSON.stringify(dryRunSettings)));
        expect(result).toEqual(textResult(JSON.stringify(basicAlertSettings)));
        expect(vi.mocked(logInfo).mock.calls.map(([message]) => message)).toEqual(logs);
      }
    );
  });

  describe("update_mentions", () => {
    const mentionsPath = "/accounts/test-account/alerts/2000123/mentions";
    const put = (mentionId: string, body: unknown) => [
      `${mentionsPath}/${mentionId}`,
      { method: "PUT", body: JSON.stringify(body), signal: anySignal },
    ];

    it.each([
      { args: { read: true }, body: { read: true } },
      { args: { favorite: false }, body: { favorite: false } },
      { args: { folder: "trash" }, body: { folder: "trash" } },
      { args: { tone: -1 }, body: { tone: -1 } },
      { args: { tags: [] }, body: { tags: [] } },
    ])("should send $args alone to the mention's endpoint", async ({ args, body }) => {
      mockApiClient.makeRequest.mockResolvedValue({ mention: { id: "5001" } });

      const result = await callTool("update_mentions", {
        alert_id: "2000123",
        mention_ids: ["5001"],
        ...args,
      });

      expect(mockApiClient.makeRequest.mock.calls).toEqual([put("5001", body)]);
      expect(result).toEqual(textResult(JSON.stringify({ updated: ["5001"] })));
    });

    it("should look the tag names up once and send the same update to each mention in order", async () => {
      mockApiClient.makeRequest.mockImplementation(async (endpoint) =>
        endpoint.endsWith("/tags")
          ? {
              tags: [
                { id: "11", name: "Press" },
                { id: 12, name: "Spam" },
                { id: "13", name: "Launch" },
                { id: 14, name: "Press" },
              ],
            }
          : { mention: {} }
      );

      const result = await callTool("update_mentions", {
        alert_id: "2000123",
        mention_ids: ["5003", "5001", "5002"],
        read: true,
        folder: "archive",
        tags: ["Launch", "Press", "Press"],
      });

      const body = {
        read: true,
        folder: "archive",
        tags: [{ id: "11" }, { id: "13" }, { id: 14 }],
      };
      expect(mockApiClient.makeRequest.mock.calls).toEqual([
        ["/accounts/test-account/alerts/2000123/tags", { signal: anySignal }],
        put("5003", body),
        put("5001", body),
        put("5002", body),
      ]);
      expect(result).toEqual(textResult(JSON.stringify({ updated: ["5003", "5001", "5002"] })));
    });

    it.each([
      {
        name: "the alert has no tag of a given name",
        lookup: async () => ({ tags: [{ id: "11", name: "Press" }] }),
        error:
          'Alert 2000123 has no tag named "press", "Launch". update_mentions gives mentions only tags the alert already has. No mention was changed.',
      },
      {
        name: "the tag lookup fails",
        lookup: async () => {
          throw new MentionApiError("Mention API Error (HTTP 404): Alert not found", {
            status: 404,
          });
        },
        error: "Mention API Error (HTTP 404): Alert not found",
      },
    ])("should change no mention when $name", async ({ lookup, error }) => {
      mockApiClient.makeRequest.mockImplementation(lookup);

      const result = await callTool("update_mentions", {
        alert_id: "2000123",
        mention_ids: ["5001"],
        tags: ["Press", "press", "Launch"],
      });

      expect(result).toEqual(errorResult(error));
      expect(mockApiClient.makeRequest.mock.calls).toEqual([
        ["/accounts/test-account/alerts/2000123/tags", { signal: anySignal }],
      ]);
    });

    it.each([
      {
        name: "the second mention is not found",
        failure: new MentionApiError("Mention API Error (HTTP 404): Mention not found", {
          status: 404,
        }),
        failing: "5002",
        report: {
          updated: ["5001"],
          failed: { id: "5002", error: "Mention API Error (HTTP 404): Mention not found" },
          not_sent: ["5003"],
        },
      },
      {
        name: "the first mention is redirected",
        failure: new MentionApiError("HTTP 307: Temporary Redirect", { status: 307 }),
        failing: "5001",
        report: {
          updated: [],
          failed: { id: "5001", error: "HTTP 307: Temporary Redirect" },
          not_sent: ["5002", "5003"],
        },
      },
      {
        name: "the first mention gets no response",
        failure: new MentionApiNoResponseError("Request timeout"),
        failing: "5001",
        report: {
          updated: [],
          failed: { id: "5001", error: "Request timeout" },
          not_sent: ["5002", "5003"],
        },
      },
      {
        name: "the last mention fails before its request",
        failure: new Error("Invalid path segment"),
        failing: "5003",
        report: {
          updated: ["5001", "5002"],
          failed: { id: "5003", error: "Invalid path segment" },
          not_sent: [],
        },
      },
    ])(
      "should stop at the failure and report each mention's outcome when $name",
      async ({ failure, failing, report }) => {
        mockApiClient.makeRequest.mockImplementation(async (endpoint) => {
          if (endpoint.endsWith(`/${failing}`)) {
            throw failure;
          }
          return { mention: {} };
        });

        const result = await callTool("update_mentions", {
          alert_id: "2000123",
          mention_ids: ["5001", "5002", "5003"],
          read: true,
        });

        expect(result).toEqual({ ...textResult(JSON.stringify(report)), isError: true });
        expect(mockApiClient.makeRequest).toHaveBeenCalledTimes(report.updated.length + 1);
      }
    );

    it("should count a mention as updated when the API accepts it but its response cannot be read", async () => {
      mockApiClient.makeRequest.mockImplementation(async (endpoint) => {
        if (endpoint.endsWith("/5001")) {
          throw new MentionApiError(
            "The Mention API returned an unexpected response: the body is not JSON",
            { status: 200 }
          );
        }
        return { mention: {} };
      });

      const result = await callTool("update_mentions", {
        alert_id: "2000123",
        mention_ids: ["5001", "5002"],
        favorite: true,
      });

      expect(result).toEqual(textResult(JSON.stringify({ updated: ["5001", "5002"] })));
    });

    const noChange = "Pass at least one of read, favorite, folder, tone or tags";

    it.each([
      { name: "no field to change", args: { mention_ids: ["5001"] }, error: noChange },
      {
        name: "only a parameter the tool does not declare",
        args: { mention_ids: ["5001"], trashed: true },
        error: noChange,
      },
      {
        name: "no mention id",
        args: { mention_ids: [], read: true },
        error: "mention_ids: Too small: expected array to have >=1 items",
      },
      {
        name: "51 mention ids",
        args: { mention_ids: Array.from({ length: 51 }, (_, i) => String(5001 + i)), read: true },
        error: "mention_ids: Too big: expected array to have <=50 items",
      },
      {
        name: "a mention id twice",
        args: { mention_ids: ["5001", "5002", "5001"], read: true },
        error: "mention_ids: Expected each mention id once",
      },
      {
        name: "a route word as a mention id",
        args: { mention_ids: ["markallread"], read: true },
        error: "mention_ids.0: Expected a mention id: 1 to 20 digits without a leading zero",
      },
      {
        name: "a mention id with a leading zero",
        args: { mention_ids: ["5001", "05001"], read: true },
        error: "mention_ids.1: Expected a mention id: 1 to 20 digits without a leading zero",
      },
      {
        name: "a mention id of 21 digits",
        args: { mention_ids: ["9".repeat(21)], read: true },
        error: "mention_ids.0: Expected a mention id: 1 to 20 digits without a leading zero",
      },
      {
        name: "101 tags",
        args: { mention_ids: ["5001"], tags: Array.from({ length: 101 }, (_, i) => `t${i}`) },
        error: "tags: Too big: expected array to have <=100 items",
      },
      {
        name: "an unknown folder",
        args: { mention_ids: ["5001"], folder: "void" },
        error: 'folder: Invalid option: expected one of "inbox"|"archive"|"spam"|"trash"',
      },
      {
        name: "a tone of 2",
        args: { mention_ids: ["5001"], tone: 2 },
        error: "tone: Too big: expected number to be <=1",
      },
    ])("should reject a call with $name and send no request", async ({ args, error }) => {
      const result = await callTool("update_mentions", { alert_id: "2000123", ...args });

      expect(result).toEqual(
        errorResult(`Input validation error: Invalid arguments for tool update_mentions: ${error}`)
      );
      expect(mockApiClient.getAccountId).not.toHaveBeenCalled();
    });
  });

  describe("search_mentions", () => {
    const articleMention = {
      id: "5001",
      alert_id: 101,
      title: "Example Corp opens a new office",
      description: "Example Corp announced on Monday that it opens a new office in Lyon.",
      description_short: "Example Corp opens a new office",
      original_url: "https://news.example.com/example-corp-office",
      clickable_url: "https://news.example.com/example-corp-office",
      published_at: "2026-11-24T09:00:00.0+00:00",
      country: "FR",
      folder: "inbox",
      read: false,
      tone: 1,
      source_type: "news",
      source_name: "Example News",
      language_code: "fr",
      domain_reach: 120000,
      author_influence: { id: "a1", kind: "web", name: "Example Author", score: 60 },
      tags: [{ id: "t1", name: "expansion", mention_count: 3, keywords: [] }],
      children: { children: [], total: 2 },
      offsets: { title: [0, 12] },
    };
    const tweetMention = {
      id: "5002",
      alert_id: 101,
      published_at: "2026-11-24T08:00:00.0+00:00",
      country: "US",
      folder: "inbox",
      read: true,
      tone: 0,
      source_type: "twitter",
      language_code: "en",
      direct_reach: 1500,
      cumulative_reach: 4200,
      tags: [],
      children: { children: [], total: 0 },
      metadata: { twitter: { id_str: "1234567890", user: { id_str: "42" } } },
    };
    const forumMention = {
      id: "5003",
      published_at: "2026-11-24T07:00:00.0+00:00",
      source_type: "forums",
      title: "Example Corp office thread",
      tone: 0,
      domain_reach: 800,
      tags: [],
      children: { children: [], total: 0 },
    };
    const secondTweetMention = {
      ...tweetMention,
      id: "5004",
      published_at: "2026-11-24T06:00:00.0+00:00",
      tone: -1,
      direct_reach: 30,
      metadata: { twitter: { id_str: "1234567891", user: { id_str: "42" } } },
    };
    const facebookPostMention = {
      id: "5005",
      published_at: "2026-11-24T05:00:00.0+00:00",
      source_type: "facebook",
      unique_id: "facebook:100000000000001_200000000000002",
      tone: 0,
      direct_reach: 900,
    };
    const facebookCommentMention = {
      ...facebookPostMention,
      id: "5006",
      unique_id: "facebook:comment/200000000000002_300000000000003",
    };

    const pageOf = (result: Awaited<ReturnType<typeof callTool>>) =>
      JSON.parse((result.content as { text: string }[]).at(-1)?.text ?? "") as {
        mentions: { id: string; url?: string }[];
        next_page?: string;
      };

    async function followPages(first: { alert_id: string; limit: number; sort?: string }) {
      const results = [];
      let args: Record<string, unknown> = first;
      for (let call = 0; call < 20; call++) {
        const result = await callTool("search_mentions", args);
        results.push(result);
        const { next_page } = pageOf(result);
        if (next_page === undefined) {
          return results;
        }
        args = { alert_id: first.alert_id, limit: first.limit, next_page };
      }
      throw new Error("next_page never ran out");
    }

    function fakeMentions(count: number) {
      return Array.from({ length: count }, (_, i) => ({
        id: `m${i}`,
        published_at: `2026-11-${20 - i}T00:00:00.0+00:00`,
        source_type: "web",
        title: `Title ${i}`,
        description: `Text ${i}`,
        direct_reach: (i * 3) % count,
      }));
    }

    function fakeMentionsApi(all: ReturnType<typeof fakeMentions>) {
      return (endpoint: string) => {
        const query = new URL(endpoint, "http://localhost").searchParams;
        const sort = query.get("sort");
        const limit = Number(query.get("limit"));
        const beforeDate = query.get("before_date");
        const sorted =
          sort === null || sort === "published_at"
            ? all
            : [...all].sort((a, b) => b.direct_reach - a.direct_reach);
        const mentions = sorted
          .filter((mention) => beforeDate === null || mention.published_at < beforeDate)
          .slice(0, limit);
        const more = new URLSearchParams({ limit: String(limit) });
        more.set("before_date", mentions.at(-1)?.published_at ?? "");
        if (sort !== null) more.set("sort", sort);
        return {
          mentions,
          _links:
            mentions.length === limit
              ? { more: { href: `/api/accounts/test-account/alerts/2000001/mentions?${more}` } }
              : {},
        };
      };
    }

    it("should return compact mentions and say which have no text", async () => {
      mockApiClient.makeRequest.mockResolvedValue({
        mentions: [articleMention, tweetMention, forumMention, secondTweetMention],
      });

      const result = await callTool("search_mentions", { alert_id: "2000001" });

      expect(result).toEqual({
        content: [
          {
            type: "text",
            text: "The Mention API does not provide the title or text of 2 of these mentions (twitter).",
          },
          {
            type: "text",
            text: JSON.stringify({
              mentions: [
                {
                  id: "5001",
                  published_at: "2026-11-24T09:00:00.0+00:00",
                  source: "news",
                  title: "Example Corp opens a new office",
                  text: "Example Corp announced on Monday that it opens a new office in Lyon.",
                  url: "https://news.example.com/example-corp-office",
                  tone: 1,
                  reach: 120000,
                  author: "Example Author",
                  country: "FR",
                  tags: ["expansion"],
                  children: 2,
                },
                {
                  id: "5002",
                  published_at: "2026-11-24T08:00:00.0+00:00",
                  source: "twitter",
                  url: "https://x.com/i/status/1234567890",
                  tone: 0,
                  reach: 1500,
                  country: "US",
                },
                {
                  id: "5003",
                  published_at: "2026-11-24T07:00:00.0+00:00",
                  source: "forums",
                  title: "Example Corp office thread",
                  tone: 0,
                  reach: 800,
                },
                {
                  id: "5004",
                  published_at: "2026-11-24T06:00:00.0+00:00",
                  source: "twitter",
                  url: "https://x.com/i/status/1234567891",
                  tone: -1,
                  reach: 30,
                  country: "US",
                },
              ],
            }),
          },
        ],
      });
    });

    it.each([
      {
        name: "a Facebook post",
        mention: facebookPostMention,
        url: "https://www.facebook.com/100000000000001_200000000000002",
      },
      {
        name: "a Facebook comment",
        mention: facebookCommentMention,
        url: "https://www.facebook.com/200000000000002?comment_id=300000000000003",
      },
      {
        name: "a Facebook post whose metadata is an empty list",
        mention: { ...facebookPostMention, metadata: [] },
        url: "https://www.facebook.com/100000000000001_200000000000002",
      },
      {
        name: "a tweet that has an original_url",
        mention: { ...tweetMention, original_url: "https://x.example.com/status/1" },
        url: "https://x.example.com/status/1",
      },
      {
        name: "a tweet whose id is not a number",
        mention: { ...tweetMention, metadata: { twitter: { id_str: "abc" } } },
        url: undefined,
      },
    ])("should set the url of $name", async ({ mention, url }) => {
      mockApiClient.makeRequest.mockResolvedValue({ mentions: [mention] });

      const result = await callTool("search_mentions", { alert_id: "2000001" });

      expect(pageOf(result).mentions.map((m) => m.url)).toEqual([url]);
    });

    it("should leave out the numbers beyond the range of a double instead of failing the page", async () => {
      const body = JSON.stringify({
        mentions: [
          { ...forumMention, domain_reach: "overflow", children: { total: "overflow" } },
          { ...tweetMention, tone: "-overflow", direct_reach: "overflow", domain_reach: 800 },
        ],
      })
        .replaceAll('"overflow"', "1e400")
        .replace('"-overflow"', "-1e400");
      const realClient = await connectWithFetch(async (url) =>
        String(url).endsWith("/accounts/me")
          ? Response.json({ account: { id: "test-account" } })
          : new Response(body)
      );

      const result = await realClient.callTool({
        name: "search_mentions",
        arguments: { alert_id: "2000001" },
      });

      expect(pageOf(result).mentions).toEqual([
        {
          id: "5003",
          published_at: "2026-11-24T07:00:00.0+00:00",
          source: "forums",
          title: "Example Corp office thread",
          tone: 0,
        },
        {
          id: "5002",
          published_at: "2026-11-24T08:00:00.0+00:00",
          source: "twitter",
          url: "https://x.com/i/status/1234567890",
          country: "US",
        },
      ]);
    });

    it.each([
      { args: {}, query: [["limit", "20"]] },
      { args: { unread: false, favorite: false }, query: [["limit", "20"]] },
      {
        args: { tone: [-1, 1], countries: ["FR", "DE"] },
        query: [
          ["tone[]", "-1"],
          ["tone[]", "1"],
          ["countries[]", "FR"],
          ["countries[]", "DE"],
          ["limit", "20"],
        ],
      },
      {
        args: {
          from: "2026-11-01T00:30:00+01:00",
          to: "2026-11-30T23:59:59Z",
          source: "news",
          sort: "published_at",
          limit: 50,
        },
        query: [
          ["before_date", "2026-11-30T23:59:59.000Z"],
          ["not_before_date", "2026-10-31T23:30:00.000Z"],
          ["source", "news"],
          ["sort", "published_at"],
          ["limit", "50"],
        ],
      },
      {
        args: { from: "2026-11-01T00:00:00+23:59", to: "2026-11-30T23:59:59-23:59" },
        query: [
          ["before_date", "2026-12-01T23:58:59.000Z"],
          ["not_before_date", "2026-10-31T00:01:00.000Z"],
          ["limit", "20"],
        ],
      },
      {
        args: { from: "2026-11-01T00:00:00.05Z", to: "2026-11-01T00:00:00.1Z" },
        query: [
          ["before_date", "2026-11-01T00:00:00.100Z"],
          ["not_before_date", "2026-11-01T00:00:00.050Z"],
          ["limit", "20"],
        ],
      },
      {
        args: { from: "2026-11-01", to: "2026-11-01" },
        query: [
          ["before_date", "2026-11-02T00:00:00.000Z"],
          ["not_before_date", "2026-11-01T00:00:00.000Z"],
          ["limit", "20"],
        ],
      },
      {
        args: { from: "1000-01-01", to: "2999-12-31" },
        query: [
          ["before_date", "3000-01-01T00:00:00.000Z"],
          ["not_before_date", "1000-01-01T00:00:00.000Z"],
          ["limit", "20"],
        ],
      },
      {
        args: { favorite: true, folder: "archive" },
        query: [
          ["folder", "archive"],
          ["favorite", "true"],
          ["limit", "20"],
        ],
      },
      {
        args: { unread: true, folder: "inbox" },
        query: [
          ["folder", "inbox"],
          ["unread", "true"],
          ["limit", "20"],
        ],
      },
      {
        args: { tag: 'say "hi" \\o/' },
        query: [
          ["q", 'tags:"say \\"hi\\" \\\\o/"'],
          ["limit", "20"],
        ],
      },
      {
        args: { q: "language:en", tag: "launch day" },
        query: [
          ["q", '(language:en) AND tags:"launch day"'],
          ["limit", "20"],
        ],
      },
      {
        args: { q: 'tone:(neutral OR positive) "say \\"hi\\" (beta" \\)', tag: "launch" },
        query: [
          ["q", '(tone:(neutral OR positive) "say \\"hi\\" (beta" \\)) AND tags:"launch"'],
          ["limit", "20"],
        ],
      },
      {
        args: { q: "launch) OR (spam" },
        query: [
          ["q", "launch) OR (spam"],
          ["limit", "20"],
        ],
      },
      {
        args: { q: "launch 🚀" },
        query: [
          ["q", "launch 🚀"],
          ["limit", "20"],
        ],
      },
    ])("should send $args as $query", async ({ args, query }) => {
      mockApiClient.makeRequest.mockResolvedValue({ mentions: [] });

      await callTool("search_mentions", { alert_id: "2000001", ...args });

      expect(mockApiClient.makeRequest).toHaveBeenCalledWith(
        `/accounts/test-account/alerts/2000001/mentions?${new URLSearchParams(query)}`,
        { signal: anySignal }
      );
    });

    const malformedQNote =
      "No mention matched. The Mention API also answers a malformed q with no mentions instead of an error, for example empty parentheses, an AND or OR at either end, an unknown field, or AND and OR in one clause without parentheses; see the q description.";

    it.each([
      { args: { q: "tone:neutral OR ()", tag: "launch" }, mentions: [], note: [malformedQNote] },
      { args: { tag: "launch" }, mentions: [], note: [] },
      { args: { q: "language:fr" }, mentions: [forumMention], note: [] },
    ])(
      "should add the malformed-q note only when a search with q finds no mention: $args",
      async ({ args, mentions, note }) => {
        mockApiClient.makeRequest.mockResolvedValue({ mentions });

        const result = await callTool("search_mentions", { alert_id: "2000001", ...args });

        expect((result.content as { text: string }[]).slice(0, -1).map((c) => c.text)).toEqual(
          note
        );
      }
    );

    it("should end the range at the current time when only from is given", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      vi.setSystemTime(new Date("2026-11-25T12:00:00.000Z"));
      mockApiClient.makeRequest.mockResolvedValue({ mentions: [] });

      await callTool("search_mentions", { alert_id: "2000001", from: "2026-11-01" });

      expect(mockApiClient.makeRequest).toHaveBeenCalledWith(
        `/accounts/test-account/alerts/2000001/mentions?${new URLSearchParams({
          before_date: "2026-11-25T12:00:00.000Z",
          not_before_date: "2026-11-01T00:00:00.000Z",
          limit: "20",
        })}`,
        { signal: anySignal }
      );
    });

    const mentionsDateTimeError =
      "Expected a date (2026-11-01) or a date-time with Z or an offset (2026-11-01T08:00:00+01:00), in the years 1000 to 2999, with a time from 00:00:00 to 23:59:59, optional fractional seconds of up to 3 digits and an offset from -23:59 to +23:59";

    it("should reject a date-time without Z or an offset", async () => {
      const result = await callTool("search_mentions", {
        alert_id: "2000001",
        from: "2026-11-31T08:00:00",
      });

      expect(result).toEqual(
        errorResult(
          `Input validation error: Invalid arguments for tool search_mentions: from: ${mentionsDateTimeError}`
        )
      );
      expect(mockApiClient.makeRequest).not.toHaveBeenCalled();
    });

    const unbalancedQError =
      "q cannot be combined with tag when its parentheses or quotes are unbalanced or it ends with a lone \\";

    it.each([
      [{ unread: true, favorite: true }, "unread cannot be combined with favorite"],
      [{ unread: true, q: "language:en" }, "unread cannot be combined with q"],
      [{ unread: true, tag: "launch" }, "unread cannot be combined with tag"],
      [{ unread: true, tone: [1] }, "unread cannot be combined with tone"],
      [{ favorite: true, tone: [1] }, "favorite cannot be combined with tone"],
      [{ favorite: true, folder: "spam" }, "favorite cannot be combined with folder spam"],
      [{ tone: [-1], folder: "trash" }, "tone cannot be combined with folder trash"],
      [{ tone: [0], q: "language:en" }, "tone cannot be combined with q"],
      [{ tone: [0], tag: "launch" }, "tone cannot be combined with tag"],
      [{ q: "launch) OR (spam", tag: "launch" }, unbalancedQError],
      [{ q: "(launch", tag: "launch" }, unbalancedQError],
      [{ q: '"launch', tag: "launch" }, unbalancedQError],
      [{ q: "launch\\", tag: "launch" }, unbalancedQError],
      [{ q: "" }, "q: Expected a query with a character other than whitespace"],
      [{ q: " \t\n\u3000" }, "q: Expected a query with a character other than whitespace"],
      [{ tag: "" }, "tag: Expected a tag with a character other than whitespace"],
      [{ tag: " \u3000" }, "tag: Expected a tag with a character other than whitespace"],
      [
        { tag: "launch\tday" },
        "tag: Expected a tag without control characters (such as a tab or line break)",
      ],
      [{ next_page: "token", sort: "direct_reach" }, "next_page cannot be combined with sort"],
      [{ from: "2026-11-02", to: "2026-11-01" }, "from must be before to"],
      [{ from: "2026-11-01T07:30:00Z", to: "2026-11-01T08:00:00+01:00" }, "from must be before to"],
      [
        { from: "2026-11-01T00:00:00.100Z", to: "2026-11-01T00:00:00.1Z" },
        "from must be before to",
      ],
      [
        { from: "2026-11-31", to: "2026-11-15" },
        "from: Expected a date that exists in the calendar, with a month from 01 to 12 and a day within that month",
      ],
      [{ to: "2026-11-01T25:61:61Z" }, `to: ${mentionsDateTimeError}`],
      [{ from: "2026-11-01T24:00:00Z", to: "2026-11-01" }, `from: ${mentionsDateTimeError}`],
      [{ to: "2026-11-01T23:59:60Z" }, `to: ${mentionsDateTimeError}`],
      [{ to: "2026-11-01T08:60:00Z" }, `to: ${mentionsDateTimeError}`],
      [{ from: "2026-11-01T08:00:00+25:00" }, `from: ${mentionsDateTimeError}`],
      [{ to: "2026-11-01T08:00:00-99:99" }, `to: ${mentionsDateTimeError}`],
      [{ from: "2026-11-01T08:00:00+24:00" }, `from: ${mentionsDateTimeError}`],
      [{ to: "2026-11-01T08:00:00+05:60" }, `to: ${mentionsDateTimeError}`],
      [{ to: "9999-12-31" }, `to: ${mentionsDateTimeError}`],
      [{ from: "0999-12-31" }, `from: ${mentionsDateTimeError}`],
      [
        { from: "2026-11-01T00:00:00.0001Z", to: "2026-11-01T00:00:00.001Z" },
        `from: ${mentionsDateTimeError}`,
      ],
    ])("should reject %j", async (args, message) => {
      const result = await callTool("search_mentions", { alert_id: "2000001", ...args });

      expect(result).toEqual(
        errorResult(
          `Input validation error: Invalid arguments for tool search_mentions: ${message}`
        )
      );
      expect(mockApiClient.getAccountId).not.toHaveBeenCalled();
    });

    it.each([
      "not-a-token",
      Buffer.from(JSON.stringify({ query: "", offset: -1 })).toString("base64url"),
    ])("should reject the next_page %j it did not return", async (next_page) => {
      const result = await callTool("search_mentions", { alert_id: "2000001", next_page });

      expect(result).toEqual(errorResult("next_page is not a token returned by search_mentions"));
      expect(mockApiClient.makeRequest).not.toHaveBeenCalled();
    });

    it.each([
      { sort: undefined, limits: ["2", "2", "2"] },
      { sort: "published_at", limits: ["2", "2", "2"] },
      { sort: "author_influence.score", limits: ["2", "4", "6"] },
      { sort: "direct_reach", limits: ["2", "4", "6"] },
      { sort: "cumulative_reach", limits: ["2", "4", "6"] },
      { sort: "domain_reach", limits: ["2", "4", "6"] },
    ])(
      "should return each mention once by following next_page with sort $sort",
      async ({ sort, limits }) => {
        const api = fakeMentionsApi(fakeMentions(5));
        const expected = api(`?limit=5${sort ? `&sort=${sort}` : ""}`).mentions.map((m) => m.id);
        mockApiClient.makeRequest.mockImplementation(async (endpoint) => api(endpoint));

        const results = await followPages({ alert_id: "2000001", limit: 2, sort });

        expect(results.flatMap((result) => pageOf(result).mentions.map((m) => m.id))).toEqual(
          expected
        );
        expect(
          mockApiClient.makeRequest.mock.calls.map(([endpoint]) =>
            new URL(endpoint, "http://localhost").searchParams.get("limit")
          )
        ).toEqual(limits);
      }
    );

    it("should not let a mention published after the first page shift a reach order", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      vi.setSystemTime(new Date("2026-11-21T00:00:00.000Z"));
      const mentions = fakeMentions(5);
      const api = fakeMentionsApi(mentions);
      const expected = api("?limit=5&sort=direct_reach").mentions.map((m) => m.id);
      mockApiClient.makeRequest.mockImplementation(async (endpoint) => api(endpoint));
      mockApiClient.makeRequest.mockImplementationOnce(async (endpoint) => {
        const response = api(endpoint);
        mentions.push({
          ...mentions[0],
          id: "late",
          published_at: "2026-11-22T00:00:00.0+00:00",
          direct_reach: 100,
        });
        return response;
      });

      const results = await followPages({ alert_id: "2000001", limit: 2, sort: "direct_reach" });

      expect(results.flatMap((result) => pageOf(result).mentions.map((m) => m.id))).toEqual(
        expected
      );
    });

    it.each([
      {
        name: "advise a later page of a published_at order to lower limit",
        first: { limit: 2 },
        limit: 50,
        text: `${overLimitMessage}\nCall search_mentions again with a limit below 50: fewer mentions per page make a smaller response.`,
      },
      {
        name: "advise a reach-order page with fewer earlier mentions than limit to lower limit",
        first: { limit: 1, sort: "direct_reach" },
        limit: 50,
        text: `${overLimitMessage}\nCall search_mentions again with a limit below 50: fewer mentions per page make a smaller response.`,
      },
      {
        name: "tell a reach-order page with at least limit earlier mentions to narrow the search",
        first: { limit: 2, sort: "direct_reach" },
        limit: 2,
        text: `${overLimitMessage}\nThis page also fetches the mentions of the pages before it, at least as many as limit: start a new search, without next_page, narrowed with from and to.`,
      },
    ])("should $name when the response is over the body limit", async ({ first, limit, text }) => {
      mockApiClient.makeRequest.mockImplementationOnce(async (endpoint) =>
        fakeMentionsApi(fakeMentions(5))(endpoint)
      );
      const { next_page } = pageOf(
        await callTool("search_mentions", { alert_id: "2000001", ...first })
      );
      expect(next_page).toBeDefined();
      mockApiClient.makeRequest.mockRejectedValueOnce(tooLarge);

      const result = await callTool("search_mentions", { alert_id: "2000001", limit, next_page });

      expect(result).toEqual(errorResult(text));
    });

    it("should stop next_page at the first 1000 mentions in a reach order and say so", async () => {
      mockApiClient.makeRequest.mockImplementation(async (endpoint) => {
        const limit = Number(new URL(endpoint, "http://localhost").searchParams.get("limit"));
        return {
          mentions: Array.from({ length: limit }, (_, i) => ({
            id: `m${i}`,
            title: "Title",
            description: "Text",
          })),
        };
      });

      const results = await followPages({ alert_id: "2000001", limit: 100, sort: "direct_reach" });

      expect(
        mockApiClient.makeRequest.mock.calls.map(([endpoint]) =>
          new URL(endpoint, "http://localhost").searchParams.get("limit")
        )
      ).toEqual(["100", "200", "300", "400", "500", "600", "700", "800", "900", "1000"]);
      expect(results.at(-1)?.content).toEqual([
        {
          type: "text",
          text: "This order pages through the first 1000 mentions only; narrow the search with from and to to reach the others.",
        },
        {
          type: "text",
          text: JSON.stringify({
            mentions: Array.from({ length: 100 }, (_, i) => ({
              id: `m${900 + i}`,
              title: "Title",
              text: "Text",
            })),
          }),
        },
      ]);
    });
  });

  const range = {
    from: "2024-01-01T00:00:00.0",
    to: "2024-01-31T23:59:59.0",
    interval: "P1D",
  };
  const rangeQuery = "from=2024-01-01T00%3A00%3A00.0&to=2024-01-31T23%3A59%3A59.0&interval=P1D";
  const oneAlertStats = { stats: { "2000123": {} } };

  describe("get_alert_stats", () => {
    it("should fetch stats for single alert with basic parameters", async () => {
      const mockResponse = {
        stats: {
          "2000123": {
            mentions_per_interval: {
              avg: 250,
              max: 400,
              min: 150,
              total: 1750,
              data: {
                "2024-01-01": 400,
                "2024-01-02": 300,
              },
            },
            alert_id: 2000123,
          },
        },
        from: "2024-01-01T00:00:00.0+00:00",
        to: "2024-01-31T23:59:59.0+00:00",
        partial: true,
      };
      mockApiClient.makeRequest.mockResolvedValue(mockResponse);

      const result = await callTool("get_alert_stats", { alerts: ["2000123"], ...range });

      expect(mockApiClient.makeRequest).toHaveBeenCalledWith(
        `/accounts/test-account/stats?alerts%5B%5D=2000123&${rangeQuery}`,
        { signal: anySignal }
      );
      expect(result).toEqual(textResult(JSON.stringify(mockResponse)));
      expect(logInfo).toHaveBeenCalledWith(
        "Alert statistics fetched successfully",
        expect.objectContaining({ partial: true })
      );
    });

    it.each([
      {
        case: "the stats of an alert not in alerts, with a partial that is not true",
        alerts: ["2000123"],
        response: {
          stats: { "2000123": { alert_id: 2000123 }, "2000456": { alert_id: 2000456 } },
          partial: "true",
        },
        error: "The Mention API returned statistics for alert 2000456, which is not in alerts",
        logged: { returnedAlertId: "2000456", partial: false },
      },
      {
        case: "no stats for an alert in alerts, with partial: true",
        alerts: ["2000123", "2000456", "2000789"],
        response: { stats: { "2000456": { alert_id: 2000456 } }, partial: true },
        error: "The Mention API returned no statistics for alert 2000123, which is in alerts",
        logged: { missingAlertId: "2000123", partial: true },
      },
    ])(
      "should fail and log when the API returns $case",
      async ({ alerts, response, error, logged }) => {
        mockApiClient.makeRequest.mockResolvedValue(response);

        const result = await callTool("get_alert_stats", { alerts, ...range });

        expect(result).toEqual(errorResult(error));
        expect(logError).toHaveBeenCalledExactlyOnceWith(
          "Unexpected Mention API response",
          undefined,
          {
            what: "stats response",
            endpoint: `/accounts/test-account/stats?${alerts.map((id) => `alerts%5B%5D=${id}`).join("&")}&${rangeQuery}`,
            ...logged,
          }
        );
        expect(logInfo).not.toHaveBeenCalled();
      }
    );

    it.each([
      {
        rejected: "a key that is not an alert id, before an alert_id other than its key",
        stats: { "2000123": { alert_id: 1 }, [`"${"x".repeat(150)}`]: {} },
        issue: {
          message: "Expected alert ids as keys: 1 to 20 digits without a leading zero",
          path: ["stats"],
          params: { key: JSON.stringify(`"${"x".repeat(99)}`) },
        },
      },
      {
        rejected: "an alert_id that is not an alert id",
        stats: { "2000123": { alert_id: "y".repeat(150) } },
        issue: {
          message: "Expected alert_id to be its key",
          path: ["stats", "2000123", "alert_id"],
          params: { returnedAlertId: JSON.stringify("y".repeat(100)) },
        },
      },
    ])("should log $rejected cut to 100 characters and JSON-encoded", async ({ stats, issue }) => {
      mockApiClient.makeRequest.mockResolvedValue({ stats });

      await callTool("get_alert_stats", { alerts: ["2000123"], ...range });

      expect(logError).toHaveBeenCalledExactlyOnceWith(
        "Unexpected Mention API response",
        [expect.objectContaining(issue)],
        {
          what: "stats response",
          endpoint: `/accounts/test-account/stats?alerts%5B%5D=2000123&${rangeQuery}`,
          partial: false,
        }
      );
    });

    it("should fetch stats for multiple alerts with complex filters", async () => {
      const mockResponse = {
        stats: {
          "2000456": { alert_id: "2000456" },
          "2000789": { alert_id: "2000789" },
        },
      };
      mockApiClient.makeRequest.mockResolvedValue(mockResponse);

      const result = await callTool("get_alert_stats", {
        alerts: ["2000456", "2000789"],
        ...range,
        timezone: "Europe/Berlin",
        tones: [-1, 0, 1],
        languages: ["en", "fr"],
        sources: ["twitter", "web"],
        countries: ["US", "FR"],
        country_stats: 15,
        influencers: true,
        week_day_stats: true,
      });

      expect(mockApiClient.makeRequest).toHaveBeenCalledWith(
        `/accounts/test-account/stats?alerts%5B%5D=2000456&alerts%5B%5D=2000789&${rangeQuery}&timezone=Europe%2FBerlin&week_day_stats=true&influencers=true&tones%5B%5D=-1&tones%5B%5D=0&tones%5B%5D=1&languages%5B%5D=en&languages%5B%5D=fr&sources%5B%5D=twitter&sources%5B%5D=web&countries%5B%5D=US&countries%5B%5D=FR&country_stats=15`,
        { signal: anySignal }
      );
      expect(result).toEqual(textResult(JSON.stringify(mockResponse)));
    });

    it.each([
      { extra: { country_stats: true }, suffix: "country_stats=10" },
      { extra: { country_stats: false }, suffix: "country_stats=0" },
      { extra: { tones_per_interval_stats: true }, suffix: "tones_per_interval_stats=true" },
      {
        extra: { week_day_stats: false, week_day_by_hour_stats: true },
        suffix: "week_day_stats=false",
      },
      { extra: { "author_influence.score": "50:100" }, suffix: "author_influence.score=50%3A100" },
      { extra: { "author_influence.score": ":90" }, suffix: "author_influence.score=%3A90" },
      { extra: { "author_influence.score": "30:" }, suffix: "author_influence.score=30%3A" },
      { extra: { "author_influence.score": "50:50" }, suffix: "author_influence.score=50%3A50" },
    ])("should send $extra as $suffix", async ({ extra, suffix }) => {
      mockApiClient.makeRequest.mockResolvedValue(oneAlertStats);

      await callTool("get_alert_stats", { alerts: ["2000123"], ...range, ...extra });

      expect(mockApiClient.makeRequest).toHaveBeenCalledWith(
        `/accounts/test-account/stats?alerts%5B%5D=2000123&${rangeQuery}&${suffix}`,
        { signal: anySignal }
      );
    });

    it.each([
      ["2026-11-01", "2026-11-01", "2026-11-01"],
      ["2026-11-01T23:59:59Z", "2026-11-01T00:00:00Z", "2026-11-01"],
      ["2026-11-01T08:30:15.1234567Z", "2026-11-01T08:30:15.1Z", "2026-11-01"],
      ["2024-02-29", "2024-02-29", "2024-02-29"],
      ["2026-11-10T12:00:00", "2026-11-10T08:00:00", "2026-11-10"],
    ])("should send from %j and to %j as the whole day %s", async (from, to, day) => {
      mockApiClient.makeRequest.mockResolvedValue(oneAlertStats);

      await callTool("get_alert_stats", { alerts: ["2000123"], from, to, interval: "P1D" });

      expect(mockApiClient.makeRequest).toHaveBeenCalledWith(
        `/accounts/test-account/stats?alerts%5B%5D=2000123&${new URLSearchParams({
          from: `${day}T00:00:00.0`,
          to: `${day}T23:59:59.0`,
          interval: "P1D",
        })}`,
        { signal: anySignal }
      );
    });

    const statsDateTimeError =
      "Expected a date (2026-11-01) or a date-time (2026-11-01T08:00:00) with optional fractional seconds and an optional trailing Z, in the years 1000 to 2999, with a time from 00:00:00 to 23:59:59";
    const scoreFormatError =
      "Expected min:max in whole numbers, with a minimum, a maximum or both, such as 50:100, 30: or :90";
    const scoreOrderError = "Expected a minimum not above the maximum";
    const timezoneFormatError =
      "Expected UTC or an IANA Area/Location name in its exact letter case, such as Europe/Berlin, not Europe/berlin; abbreviations such as CEST or PST and offsets such as +01:00 are not accepted";
    const timezoneNameError =
      "Expected a name in the current IANA time zone database, in its exact letter case, such as Europe/Berlin, not EUROPE/BERLIN";

    it("should reject a date-time with an offset", async () => {
      const result = await callTool("get_alert_stats", {
        alerts: ["2000123"],
        ...range,
        from: "2026-11-31T00:00:00+01:00",
      });

      expect(result).toEqual(
        errorResult(
          `Input validation error: Invalid arguments for tool get_alert_stats: from: ${statsDateTimeError}`
        )
      );
      expect(mockApiClient.makeRequest).not.toHaveBeenCalled();
    });

    async function expectTimezoneRejected(args: { timezone: string; to?: string }, error: string) {
      const result = await callTool("get_alert_stats", {
        alerts: ["2000123"],
        interval: "P1D",
        ...args,
      });

      expect(result).toEqual(
        errorResult(
          `Input validation error: Invalid arguments for tool get_alert_stats: timezone: ${error}`
        )
      );
      expect(mockApiClient.getAccountId).not.toHaveBeenCalled();
      expect(mockApiClient.makeRequest).not.toHaveBeenCalled();
    }

    it.each([
      { args: { timezone: "CEST" } },
      { args: { timezone: "CEST", to: "2026-11-20" } },
      { args: { timezone: "PST" } },
      { args: { timezone: "EST" } },
      { args: { timezone: "BST" } },
      { args: { timezone: "IST" } },
      { args: { timezone: "+01:00" } },
      { args: { timezone: "europe/berlin" } },
      { args: { timezone: "Europe/berlin" } },
      { args: { timezone: "Asia/kolkata" } },
      { args: { timezone: "Europe/kyiv" } },
      { args: { timezone: "Etc/utc" } },
      { args: { timezone: "America/argentina/Buenos_Aires" } },
      { args: { timezone: "America/Argentina/buenos_aires" } },
    ])("should reject the form of timezone $args.timezone with $args", ({ args }) =>
      expectTimezoneRejected(args, timezoneFormatError)
    );

    it.each([
      { args: { timezone: "Mars/Olympus" } },
      { args: { timezone: "Mars/Olympus", to: "2026-11-20" } },
      { args: { timezone: "EUROPE/BERLIN" } },
      { args: { timezone: "Europe/BERLIN" } },
      { args: { timezone: "SystemV/AST4" } },
      { args: { timezone: "SystemV/EST5EDT" } },
      { args: { timezone: "US/Pacific-New" } },
      { args: { timezone: "Canada/EAST-SASKATCHEWAN" } },
    ])("should reject the name of timezone $args.timezone with $args", ({ args }) =>
      expectTimezoneRejected(args, timezoneNameError)
    );

    it.each([
      [{ from: "2026-11-11T00:00:00", to: "2026-11-10T23:59:59" }, "from cannot be after to"],
      [
        { from: "2026-11-31T08:00:00", to: "2026-11-15" },
        "from: Expected a date that exists in the calendar, with a month from 01 to 12 and a day within that month",
      ],
      [{ to: "2026-11-01T25:61:61Z" }, `to: ${statsDateTimeError}`],
      [{ from: "2026-11-01T24:00:00", to: "2026-11-01" }, `from: ${statsDateTimeError}`],
      [{ to: "2026-11-01T23:59:60" }, `to: ${statsDateTimeError}`],
      [{ to: "2026-11-01T08:60:00" }, `to: ${statsDateTimeError}`],
      [{ from: "2026-11-01T08:00:00+25:00" }, `from: ${statsDateTimeError}`],
      [{ to: "2026-11-01T08:00:00-99:99" }, `to: ${statsDateTimeError}`],
      [{ to: "9999-12-31", interval: "P1W" }, `to: ${statsDateTimeError}`],
      [{ to: "0000-01-03" }, `to: ${statsDateTimeError}`],
      [{ "author_influence.score": ":" }, `author_influence.score: ${scoreFormatError}`],
      [{ "author_influence.score": "abc" }, `author_influence.score: ${scoreFormatError}`],
      [{ "author_influence.score": "-1:5" }, `author_influence.score: ${scoreFormatError}`],
      [{ "author_influence.score": "90:50" }, `author_influence.score: ${scoreOrderError}`],
      [
        { "author_influence.score": "9007199254740993:9007199254740992" },
        `author_influence.score: ${scoreOrderError}`,
      ],
    ])("should reject %j", async (args, message) => {
      const result = await callTool("get_alert_stats", {
        alerts: ["2000123"],
        interval: "P1D",
        ...args,
      });

      expect(result).toEqual(
        errorResult(
          `Input validation error: Invalid arguments for tool get_alert_stats: ${message}`
        )
      );
      expect(mockApiClient.getAccountId).not.toHaveBeenCalled();
    });

    it("should reject a call without interval", async () => {
      const result = await callTool("get_alert_stats", { alerts: ["2000123"] });

      expect(result).toEqual(
        errorResult(/: interval: Invalid option: expected one of "P1D"\|"P1W"\|"P1M"$/)
      );
      expect(mockApiClient.makeRequest).not.toHaveBeenCalled();
    });

    it.each([
      { args: {}, from: "2026-11-19", to: "2026-11-25", extraQuery: [] },
      {
        args: { timezone: "UTC" },
        from: "2026-11-19",
        to: "2026-11-25",
        extraQuery: [["timezone", "UTC"]],
      },
      {
        args: { timezone: "America/Argentina/Buenos_Aires" },
        from: "2026-11-19",
        to: "2026-11-25",
        extraQuery: [["timezone", "America/Argentina/Buenos_Aires"]],
      },
      {
        args: { timezone: "Etc/GMT+1" },
        from: "2026-11-19",
        to: "2026-11-25",
        extraQuery: [["timezone", "Etc/GMT+1"]],
      },
      {
        args: { timezone: "Asia/Kolkata" },
        from: "2026-11-20",
        to: "2026-11-26",
        extraQuery: [["timezone", "Asia/Kolkata"]],
      },
      {
        args: { timezone: "Europe/Kyiv" },
        from: "2026-11-20",
        to: "2026-11-26",
        extraQuery: [["timezone", "Europe/Kyiv"]],
      },
      {
        args: { timezone: "Australia/NSW" },
        from: "2026-11-20",
        to: "2026-11-26",
        extraQuery: [["timezone", "Australia/NSW"]],
      },
      {
        args: { timezone: "US/Pacific" },
        from: "2026-11-19",
        to: "2026-11-25",
        extraQuery: [["timezone", "US/Pacific"]],
      },
      {
        args: { timezone: "Canada/Saskatchewan" },
        from: "2026-11-19",
        to: "2026-11-25",
        extraQuery: [["timezone", "Canada/Saskatchewan"]],
      },
      {
        args: { timezone: "Europe/Berlin" },
        from: "2026-11-20",
        to: "2026-11-26",
        extraQuery: [["timezone", "Europe/Berlin"]],
      },
      { args: { from: "2026-11-25" }, from: "2026-11-25", to: "2026-11-25", extraQuery: [] },
      { args: { to: "2026-11-20" }, from: "2026-11-14", to: "2026-11-20", extraQuery: [] },
      { args: { to: "1000-01-03" }, from: "0999-12-28", to: "1000-01-03", extraQuery: [] },
      { args: { to: "2026-11-25T08:00:00" }, from: "2026-11-19", to: "2026-11-25", extraQuery: [] },
      {
        args: { from: "2026-11-25T08:00:00" },
        from: "2026-11-25",
        to: "2026-11-25",
        extraQuery: [],
      },
      {
        args: { to: "2026-11-26", timezone: "Europe/Berlin" },
        from: "2026-11-20",
        to: "2026-11-26",
        extraQuery: [["timezone", "Europe/Berlin"]],
      },
    ])("should default a missing from or to with $args", async ({ args, from, to, extraQuery }) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      vi.setSystemTime(new Date("2026-11-25T23:30:00.000Z"));
      mockApiClient.makeRequest.mockResolvedValue(oneAlertStats);

      await callTool("get_alert_stats", { alerts: ["2000123"], interval: "P1D", ...args });

      expect(mockApiClient.makeRequest).toHaveBeenCalledWith(
        `/accounts/test-account/stats?alerts%5B%5D=2000123&${new URLSearchParams([
          ["from", `${from}T00:00:00.0`],
          ["to", `${to}T23:59:59.0`],
          ["interval", "P1D"],
          ...extraQuery,
        ])}`,
        { signal: anySignal }
      );
    });

    it.each([
      { args: { to: "2026-11-26" }, error: "to cannot be after today, 2026-11-25 in UTC" },
      {
        args: { to: "2026-11-27T00:00:00", timezone: "Europe/Berlin" },
        error: "to cannot be after today, 2026-11-26 in Europe/Berlin",
      },
      { args: { from: "2026-11-26" }, error: "from cannot be after today, 2026-11-25 in UTC" },
    ])("should reject a from or to after today with $args", async ({ args, error }) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      vi.setSystemTime(new Date("2026-11-25T23:30:00.000Z"));

      const result = await callTool("get_alert_stats", {
        alerts: ["2000123"],
        interval: "P1D",
        ...args,
      });

      expect(result).toEqual(errorResult(error));
      expect(mockApiClient.getAccountId).not.toHaveBeenCalled();
      expect(mockApiClient.makeRequest).not.toHaveBeenCalled();
    });

    const statsResponse = (mentionsPerInterval: unknown, otherSeries = {}) => ({
      stats: {
        "2000123": {
          alert_id: "2000123",
          mentions_per_interval: mentionsPerInterval,
          ...otherSeries,
        },
      },
    });

    const parsedText = (result: Awaited<ReturnType<typeof callTool>>) =>
      JSON.parse((result.content as { text: string }[])[0].text);

    it("should drop the 0 bucket on the last day of a P1W range and recompute avg and min", async () => {
      mockApiClient.makeRequest.mockResolvedValue({
        stats: {
          "2000456": {
            alert_id: "2000456",
            mentions_per_interval: { avg: 0, max: 0, min: 0, total: 0, data: [] },
          },
          "2000123": {
            alert_id: "2000123",
            mentions_per_interval: {
              avg: 30,
              max: 60,
              min: 0,
              total: 120,
              data: { "2026-11-02": 60, "2026-11-09": 0, "2026-11-16": 60, "2026-11-22": 0 },
            },
          },
          "2000789": {
            alert_id: "2000789",
            mentions_per_interval: {
              avg: 15,
              max: 30,
              min: 0,
              total: 60,
              data: { "2026-11-02": 20, "2026-11-09": 10, "2026-11-16": 30, "2026-11-22": 0 },
            },
          },
        },
      });

      const result = await callTool("get_alert_stats", {
        alerts: ["2000456", "2000123", "2000789"],
        from: "2026-11-04",
        to: "2026-11-18",
        interval: "P1W",
      });

      expect(parsedText(result)).toEqual({
        stats: {
          "2000456": {
            alert_id: "2000456",
            mentions_per_interval: { avg: 0, max: 0, min: 0, total: 0, data: [] },
          },
          "2000123": {
            alert_id: "2000123",
            mentions_per_interval: {
              avg: 40,
              max: 60,
              min: 0,
              total: 120,
              data: { "2026-11-02": 60, "2026-11-09": 0, "2026-11-16": 60 },
            },
          },
          "2000789": {
            alert_id: "2000789",
            mentions_per_interval: {
              avg: 20,
              max: 30,
              min: 10,
              total: 60,
              data: { "2026-11-02": 20, "2026-11-09": 10, "2026-11-16": 30 },
            },
          },
        },
      });
    });

    it("should drop the last day's bucket of a P1W range from the tones and reach series", async () => {
      const tones = {
        "2026-11-09": { "-1": 5, "0": 5, "1": 10 },
        "2026-11-16": { "-1": 10, "0": 10, "1": 20 },
      };
      const reach = {
        "2026-11-09": { sum: 900, max: 500, avg: 45 },
        "2026-11-16": { sum: 1200, max: 800, avg: 30 },
      };
      const emptyReach = { "2026-11-22": { sum: 0, max: 0, avg: 0 } };
      const response = statsResponse(
        {
          avg: 20,
          max: 40,
          min: 0,
          total: 60,
          data: { "2026-11-09": 20, "2026-11-16": 40, "2026-11-22": 0 },
        },
        {
          tones_per_interval: {
            total: 60,
            data: { ...tones, "2026-11-22": { "-1": 0, "0": 0, "1": 0 } },
          },
          direct_reach_per_interval: { data: { ...reach, ...emptyReach } },
          cumulative_reach_per_interval: { data: { ...reach, ...emptyReach } },
          domain_reach_per_interval: { data: { ...reach, ...emptyReach } },
        }
      );
      const sent = structuredClone(response);
      mockApiClient.makeRequest.mockResolvedValue(response);

      const result = await callTool("get_alert_stats", {
        alerts: ["2000123"],
        from: "2026-11-09",
        to: "2026-11-18",
        interval: "P1W",
      });

      expect(parsedText(result)).toEqual(
        statsResponse(
          { avg: 30, max: 40, min: 20, total: 60, data: { "2026-11-09": 20, "2026-11-16": 40 } },
          {
            tones_per_interval: { total: 60, data: tones },
            direct_reach_per_interval: { data: reach },
            cumulative_reach_per_interval: { data: reach },
            domain_reach_per_interval: { data: reach },
          }
        )
      );
      expect(response).toEqual(sent);
    });

    it("should stop checking a P1W mentions series at its first bucket that is not a number", async () => {
      const data = { "2026-11-09": "a" };
      let reads = 0;
      Object.defineProperty(data, "2026-11-16", {
        enumerable: true,
        get: () => {
          reads++;
          return "b";
        },
      });
      const sent = statsResponse({ data: { "2026-11-09": "a", "2026-11-16": "b" } });
      mockApiClient.makeRequest.mockResolvedValue(statsResponse({ data }));

      const result = await callTool("get_alert_stats", {
        alerts: ["2000123"],
        from: "2026-11-09",
        to: "2026-11-18",
        interval: "P1W",
      });

      expect(result).toEqual(textResult(JSON.stringify(sent)));
      // The one read is the tool result's JSON.stringify.
      expect(reads).toBe(1);
    });

    it.each([
      {
        case: "a P1W series, and the avg they make out of range when its last day's bucket is dropped",
        args: { from: "2026-11-09", to: "2026-11-18", interval: "P1W" },
        response: statsResponse(
          {
            avg: "overflow",
            max: "overflow",
            min: 0,
            total: "overflow",
            data: { "2026-11-09": "overflow", "2026-11-16": 40, "2026-11-22": 0 },
          },
          {
            direct_reach_per_interval: {
              data: { "2026-11-09": { sum: "overflow", max: 500, avg: 45 } },
            },
          }
        ),
        expected: statsResponse(
          { min: 40, data: { "2026-11-16": 40 } },
          { direct_reach_per_interval: { data: { "2026-11-09": { max: 500, avg: 45 } } } }
        ),
      },
      {
        case: "a P1W series, and the NaN avg and -Infinity min they make",
        args: { from: "2026-11-02", to: "2026-11-18", interval: "P1W" },
        response: statsResponse({
          data: {
            "2026-11-02": "-overflow",
            "2026-11-09": "overflow",
            "2026-11-16": 40,
            "2026-11-22": 0,
          },
        }),
        expected: statsResponse({ data: { "2026-11-16": 40 } }),
      },
      {
        case: "a P1D series",
        args: { from: "2026-11-16", to: "2026-11-17", interval: "P1D" },
        response: statsResponse({
          avg: "overflow",
          min: 0,
          data: { "2026-11-16": "overflow", "2026-11-17": 0 },
        }),
        expected: statsResponse({ min: 0, data: { "2026-11-17": 0 } }),
      },
    ])(
      "should leave out the numbers beyond the range of a double in $case",
      async ({ args, response, expected }) => {
        const body = JSON.stringify(response)
          .replaceAll('"overflow"', "1e400")
          .replace('"-overflow"', "-1e400");
        const realClient = await connectWithFetch(async (url) =>
          String(url).endsWith("/accounts/me")
            ? Response.json({ account: { id: "test-account" } })
            : new Response(body)
        );

        const result = await realClient.callTool({
          name: "get_alert_stats",
          arguments: { alerts: ["2000123"], ...args },
        });

        expect(parsedText(result)).toEqual(expected);
      }
    );

    it.each([
      ["P1W", "2026-11-18", "2026-11-22"],
      ["P1W", "2026-11-22", "2026-11-22"],
      ["P1W", "2025-12-30", "2026-01-04"],
      ["P1M", "2026-11-10", "2026-11-30"],
      ["P1M", "2025-12-10", "2025-12-31"],
      ["P1M", "2024-02-10", "2024-02-29"],
    ])("should drop the 0 bucket of a %s range ending %s on %s", async (interval, to, rangeEnd) => {
      mockApiClient.makeRequest.mockResolvedValue(
        statsResponse({ avg: 0, max: 0, min: 0, total: 0, data: { [rangeEnd]: 0 } })
      );

      const result = await callTool("get_alert_stats", { alerts: ["2000123"], to, interval });

      expect(parsedText(result)).toEqual(
        statsResponse({ avg: 0, max: 0, min: 0, total: 0, data: {} })
      );
    });

    it.each([
      {
        case: "a P1D bucket of 0 on a Sunday that ends a month",
        interval: "P1D",
        from: "2026-05-30",
        to: "2026-05-31",
        response: statsResponse({
          avg: 15,
          max: 30,
          min: 0,
          total: 30,
          data: { "2026-05-30": 30, "2026-05-31": 0 },
        }),
      },
      {
        case: "a P1W bucket of 0 before the last day",
        interval: "P1W",
        from: "2026-11-09",
        to: "2026-11-22",
        response: statsResponse({
          avg: 25,
          max: 50,
          min: 0,
          total: 50,
          data: { "2026-11-09": 50, "2026-11-16": 0 },
        }),
      },
      {
        case: "a P1W bucket on the last day that is not 0",
        interval: "P1W",
        from: "2026-11-09",
        to: "2026-11-22",
        response: statsResponse(
          {
            avg: 30,
            max: 50,
            min: 10,
            total: 60,
            data: { "2026-11-16": 50, "2026-11-22": 10 },
          },
          {
            tones_per_interval: {
              total: 60,
              data: {
                "2026-11-16": { "-1": 10, "0": 10, "1": 30 },
                "2026-11-22": { "-1": 0, "0": 5, "1": 5 },
              },
            },
          }
        ),
      },
      {
        case: "P1W stats without buckets",
        interval: "P1W",
        from: "2026-11-09",
        to: "2026-11-22",
        response: statsResponse({ avg: 0, max: 0, min: 0, total: 0, data: [] }),
      },
      {
        case: "P1W stats without mentions_per_interval",
        interval: "P1W",
        from: "2026-11-09",
        to: "2026-11-22",
        response: { stats: { "2000123": { alert_id: "2000123" } } },
      },
    ])("should return $case as is", async ({ interval, from, to, response }) => {
      const expected = textResult(JSON.stringify(response));
      mockApiClient.makeRequest.mockResolvedValue(response);

      const result = await callTool("get_alert_stats", {
        alerts: ["2000123"],
        from,
        to,
        interval,
      });

      expect(result).toEqual(expected);
    });
  });

  describe("set_alert_paused", () => {
    it.each([
      { paused: true, action: "pause", text: "Alert 2000123 paused." },
      { paused: false, action: "unpause", text: "Alert 2000123 unpaused." },
    ])(
      "should post to /$action and confirm when paused is $paused",
      async ({ paused, action, text }) => {
        mockApiClient.makeRequest.mockResolvedValue(null);

        const result = await callTool("set_alert_paused", { alert_id: "2000123", paused });

        expect(mockApiClient.makeRequest).toHaveBeenCalledWith(
          `/accounts/test-account/alerts/2000123/${action}`,
          { method: "POST", signal: anySignal }
        );
        expect(result).toEqual(textResult(text));
      }
    );

    it.each([
      { args: {}, message: /: paused: Invalid input: expected boolean, received undefined$/ },
      {
        args: { paused: "false" },
        message: /: paused: Invalid input: expected boolean, received string$/,
      },
    ])("should reject $args", async ({ args, message }) => {
      const result = await callTool("set_alert_paused", { alert_id: "2000123", ...args });

      expect(result).toEqual(errorResult(message));
      expect(mockApiClient.makeRequest).not.toHaveBeenCalled();
    });
  });

  describe("redirects", () => {
    it.each([
      {
        tool: "create_alert",
        args: { group_id: "group-1", name: "Example Corp", included_keywords: ["A"] },
        status: 303,
        statusText: "See Other",
        write: "POST /accounts/test-account/alerts",
      },
      {
        tool: "update_alert",
        args: { alert_id: basicAlert.id, name: "B" },
        status: 307,
        statusText: "Temporary Redirect",
        write: `PUT /accounts/test-account/alerts/${basicAlert.id}`,
      },
      {
        tool: "set_alert_paused",
        args: { alert_id: basicAlert.id, paused: true },
        status: 302,
        statusText: "Found",
        write: `POST /accounts/test-account/alerts/${basicAlert.id}/pause`,
      },
    ])(
      "should fail $tool on an HTTP $status instead of following the redirect",
      async ({ tool, args, status, statusText, write }) => {
        const requests: string[] = [];
        const mentionApi = createHttpServer((request, response) => {
          requests.push(`${request.method} ${request.url}`);
          if (request.url === "/accounts/me") {
            response.end(JSON.stringify({ account: { id: "test-account" } }));
          } else if (request.method === "GET") {
            response.end(JSON.stringify({ alert: basicAlert }));
          } else {
            response.writeHead(status, { Location: request.url }).end();
          }
        });
        mentionApi.listen(0, "127.0.0.1");
        await once(mentionApi, "listening");
        onTestFinished(() => {
          mentionApi.close();
        });
        const apiClient = new MentionApiClient(
          {
            apiKey: "test-api-key",
            apiBaseUrl: `http://127.0.0.1:${(mentionApi.address() as AddressInfo).port}`,
            requestTimeout: 5000,
            readOnly: false,
          },
          "1.0.0"
        );
        const realClient = await connect(apiClient);
        onTestFinished(() => realClient.close());

        const result = await realClient.callTool({ name: tool, arguments: args });

        expect(result).toEqual(errorResult(`HTTP ${status}: ${statusText}`));
        expect(requests).toEqual(["GET /accounts/me", write]);
      }
    );
  });

  describe("alert ids", () => {
    const longestId = "9".repeat(20);

    it.each([
      {
        tool: "get_alert",
        args: { alert_id: longestId },
        response: { alert: { ...basicAlert, id: longestId } },
        path: `/accounts/test-account/alerts/${longestId}`,
        text: JSON.stringify({ ...basicAlertSettings, id: longestId }),
      },
      {
        tool: "update_alert",
        args: { alert_id: longestId, name: "B" },
        response: { alert: { ...basicAlert, id: longestId } },
        path: `/accounts/test-account/alerts/${longestId}`,
        text: JSON.stringify({ ...basicAlertSettings, id: longestId }),
      },
      {
        tool: "set_alert_paused",
        args: { alert_id: longestId, paused: true },
        response: null,
        path: `/accounts/test-account/alerts/${longestId}/pause`,
        text: `Alert ${longestId} paused.`,
      },
      {
        tool: "update_mentions",
        args: { alert_id: longestId, mention_ids: ["5001"], read: true },
        response: { mention: {} },
        path: `/accounts/test-account/alerts/${longestId}/mentions/5001`,
        text: JSON.stringify({ updated: ["5001"] }),
      },
      {
        tool: "search_mentions",
        args: { alert_id: longestId },
        response: { mentions: [] },
        path: `/accounts/test-account/alerts/${longestId}/mentions?limit=20`,
        text: JSON.stringify({ mentions: [] }),
      },
      {
        tool: "get_alert_stats",
        args: { alerts: [longestId], ...range },
        response: { stats: { [longestId]: {} } },
        path: `/accounts/test-account/stats?alerts%5B%5D=${longestId}&${rangeQuery}`,
        text: JSON.stringify({ stats: { [longestId]: {} } }),
      },
    ])(
      "$tool should accept an alert id of 20 digits",
      async ({ tool, args, response, path, text }) => {
        mockApiClient.makeRequest.mockResolvedValue(response);

        const result = await callTool(tool, args);

        expect(mockApiClient.makeRequest).toHaveBeenCalledOnce();
        expect(mockApiClient.makeRequest.mock.calls[0][0]).toBe(path);
        expect(result).toEqual(textResult(text));
      }
    );

    const alertIdTools = [
      { tool: "get_alert", param: "alert_id", args: (id: string) => ({ alert_id: id }) },
      {
        tool: "update_alert",
        param: "alert_id",
        args: (id: string) => ({ alert_id: id, name: "B" }),
      },
      {
        tool: "set_alert_paused",
        param: "alert_id",
        args: (id: string) => ({ alert_id: id, paused: true }),
      },
      {
        tool: "update_mentions",
        param: "alert_id",
        args: (id: string) => ({ alert_id: id, mention_ids: ["5001"], read: true }),
      },
      { tool: "search_mentions", param: "alert_id", args: (id: string) => ({ alert_id: id }) },
      {
        tool: "get_alert_stats",
        param: "alerts.0",
        args: (id: string) => ({ alerts: [id], ...range }),
      },
    ];

    it.each(
      alertIdTools.flatMap(({ tool, param, args }) =>
        [
          "stats",
          "12a",
          "-1",
          "\u0661",
          "1/2",
          "1\\2",
          "1%2F2",
          ".",
          "..",
          "1 2",
          "1\n",
          "1\ud800",
          "",
          "9".repeat(21),
          "02000123",
          "00",
        ].map((id) => ({
          tool,
          param,
          args: args(id),
          name: JSON.stringify(id),
        }))
      )
    )("$tool should reject the alert id $name", async ({ tool, param, args }) => {
      const result = await callTool(tool, args);

      expect(result).toEqual(
        errorResult(
          `Input validation error: Invalid arguments for tool ${tool}: ${param}: Expected an alert id: 1 to 20 digits without a leading zero`
        )
      );
      expect(mockApiClient.makeRequest).not.toHaveBeenCalled();
    });
  });

  describe("query string values", () => {
    const halfEmoji = "x\ud83d";
    const otherHalf = "\ude80x";
    const mentionsArgs = { alert_id: "2000001" };
    const statsArgs = { alerts: ["2000001"], ...range };

    it.each([
      { tool: "list_alerts", param: "cursor", args: { cursor: halfEmoji } },
      { tool: "search_mentions", param: "source", args: { ...mentionsArgs, source: halfEmoji } },
      { tool: "search_mentions", param: "q", args: { ...mentionsArgs, q: otherHalf } },
      { tool: "search_mentions", param: "tag", args: { ...mentionsArgs, tag: halfEmoji } },
      {
        tool: "get_alert_stats",
        param: "languages.0",
        args: { ...statsArgs, languages: [halfEmoji] },
      },
      { tool: "get_alert_stats", param: "sources.0", args: { ...statsArgs, sources: [halfEmoji] } },
      { tool: "get_alert_stats", param: "tags.0", args: { ...statsArgs, tags: [halfEmoji] } },
    ])("$tool should reject a lone surrogate in $param", async ({ tool, param, args }) => {
      const result = await callTool(tool, args);

      expect(result).toEqual(
        errorResult(
          `Input validation error: Invalid arguments for tool ${tool}: ${param}: Expected text without a lone surrogate (half of a UTF-16 pair, such as an emoji cut in two)`
        )
      );
      expect(mockApiClient.makeRequest).not.toHaveBeenCalled();
    });
  });

  describe("hidden characters", () => {
    const mentionsArgs = { alert_id: "2000001" };
    const mentionWithText = (description: string) => ({ mentions: [{ id: "5001", description }] });
    const mentionText = (text: string) => JSON.stringify({ mentions: [{ id: "5001", text }] });
    const renamedAlert = { alert: { ...basicAlert, name: "a\u202Eb" } };
    const renamedAlertSettings = JSON.stringify({ ...basicAlertSettings, name: "ab" });

    it.each([
      {
        action: "remove",
        name: "an embedding and an override",
        tool: "get_account",
        args: {},
        response: {
          account: { id: "test-account", groups: [{ id: "1000001", name: "a\u202Ab\u202Ec" }] },
        },
        texts: [
          JSON.stringify({ account_id: "test-account", groups: [{ id: "1000001", name: "abc" }] }),
        ],
      },
      {
        action: "remove",
        name: "isolates",
        tool: "list_alerts",
        args: {},
        response: { alerts: [{ ...basicAlert, name: "a\u2066b\u2069c" }] },
        texts: [
          JSON.stringify({
            alerts: [
              {
                id: "2000001",
                name: "abc",
                group_id: "group-1",
                query:
                  "included: Example Corp, examplecorp; required: launch; excluded: Example Corpus",
                sources: ["news", "web"],
                languages: ["en", "fr"],
                quota_used: 545,
              },
            ],
          }),
        ],
      },
      {
        action: "remove",
        name: "tag characters",
        tool: "search_mentions",
        args: mentionsArgs,
        response: mentionWithText("a\u{E0000}b\u{E0041}c\u{E007F}"),
        texts: [mentionText("abc")],
      },
      {
        action: "remove",
        name: "runs of variation selectors, one split by a tag character and one by a lone surrogate",
        tool: "search_mentions",
        args: mentionsArgs,
        response: mentionWithText(
          "a\u{FE00}\u{FE01}b\u{E0100}\u{E0041}\u{E01EF}c\u{180B}\u{DB40}\u{180D}d"
        ),
        texts: [mentionText("abcd")],
      },
      {
        action: "remove",
        name: "a variation selector after a zero-width space",
        tool: "search_mentions",
        args: mentionsArgs,
        response: mentionWithText("a\u{FE01}\u{200B}\u{FE02}b"),
        texts: [mentionText("a\u{FE01}\u{200B}b")],
      },
      {
        action: "remove",
        name: "a variation selector after a Hangul filler",
        tool: "search_mentions",
        args: mentionsArgs,
        response: mentionWithText("a\u{FE01}\u{3164}\u{FE02}b"),
        texts: [mentionText("a\u{FE01}\u{3164}b")],
      },
      {
        action: "remove",
        name: "a variation selector after a space",
        tool: "search_mentions",
        args: mentionsArgs,
        response: mentionWithText("a\u{FE01} \u{FE02}b"),
        texts: [mentionText("a\u{FE01} b")],
      },
      {
        action: "remove",
        name: "a variation selector after NEL",
        tool: "search_mentions",
        args: mentionsArgs,
        response: mentionWithText("a\u{FE01}\u{85}\u{FE02}b"),
        texts: [mentionText("a\u{FE01}\u{85}b")],
      },
      {
        action: "remove",
        name: "a tag character and an isolate between lone surrogates in keys",
        tool: "get_alert_stats",
        args: { alerts: ["2000123"], ...range },
        response: {
          stats: {
            "2000123": { languages_total: { "en\u{E0041}": 3, "fr\udb40\u2066\udc41": 2 } },
          },
        },
        texts: [JSON.stringify({ stats: { "2000123": { languages_total: { en: 3, fr: 2 } } } })],
      },
      {
        action: "remove",
        name: "an override between lone surrogates in a note",
        tool: "search_mentions",
        args: mentionsArgs,
        response: { mentions: [{ id: "5001", source_type: "web\udb40\u202E\udc41" }] },
        texts: [
          "The Mention API does not provide the title or text of 1 of these mentions (web).",
          JSON.stringify({ mentions: [{ id: "5001", source: "web" }] }),
        ],
      },
      {
        action: "remove",
        name: "an override",
        tool: "get_alert",
        args: { alert_id: "2000001" },
        response: renamedAlert,
        texts: [renamedAlertSettings],
      },
      {
        action: "remove",
        name: "an override",
        tool: "create_alert",
        args: { group_id: "group-1", name: "Example Corp", included_keywords: ["A"] },
        response: renamedAlert,
        texts: [renamedAlertSettings],
      },
      {
        action: "remove",
        name: "an override",
        tool: "update_alert",
        args: { alert_id: "2000001", name: "B" },
        response: renamedAlert,
        texts: [renamedAlertSettings],
      },
      {
        action: "keep",
        name: "a zero-width joiner sequence with variation selectors",
        tool: "search_mentions",
        args: mentionsArgs,
        response: mentionWithText("\u{1F441}\uFE0F\u200D\u{1F5E8}\uFE0F"),
        texts: [mentionText("\u{1F441}\uFE0F\u200D\u{1F5E8}\uFE0F")],
      },
      {
        action: "keep",
        name: "an ideographic variation sequence",
        tool: "search_mentions",
        args: mentionsArgs,
        response: mentionWithText("\u{845B}\u{E0100}"),
        texts: [mentionText("\u{845B}\u{E0100}")],
      },
      {
        action: "keep",
        name: "an emoji, a keycap and a flag written with U+FE0F",
        tool: "search_mentions",
        args: mentionsArgs,
        response: mentionWithText(
          "\u{2764}\u{FE0F} 1\u{FE0F}\u{20E3} \u{1F3F3}\u{FE0F}\u{200D}\u{1F308}"
        ),
        texts: [
          mentionText("\u{2764}\u{FE0F} 1\u{FE0F}\u{20E3} \u{1F3F3}\u{FE0F}\u{200D}\u{1F308}"),
        ],
      },
      {
        action: "keep",
        name: "a Mongolian free variation selector",
        tool: "search_mentions",
        args: mentionsArgs,
        response: mentionWithText("\u{1820}\u{180B}"),
        texts: [mentionText("\u{1820}\u{180B}")],
      },
      {
        action: "keep",
        name: "a zero-width non-joiner",
        tool: "search_mentions",
        args: mentionsArgs,
        response: mentionWithText("\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645"),
        texts: [mentionText("\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645")],
      },
      {
        action: "keep",
        name: "the right-to-left, left-to-right and Arabic letter marks",
        tool: "search_mentions",
        args: mentionsArgs,
        response: mentionWithText("\u05E9\u05DC\u05D5\u05DD\u200F 2026\u200E \u0661\u061C-\u0662"),
        texts: [mentionText("\u05E9\u05DC\u05D5\u05DD\u200F 2026\u200E \u0661\u061C-\u0662")],
      },
      {
        action: "keep",
        name: "a backslash before the text of a lone surrogate escape",
        tool: "search_mentions",
        args: mentionsArgs,
        response: mentionWithText(String.raw`C:\udb40\\udc41`),
        texts: [mentionText(String.raw`C:\udb40\\udc41`)],
      },
      {
        action: "keep",
        name: "a zero-width space and a soft hyphen",
        tool: "search_mentions",
        args: mentionsArgs,
        response: mentionWithText("co\u00ADoperation\u200Bday"),
        texts: [mentionText("co\u00ADoperation\u200Bday")],
      },
    ])("should $action $name in the result of $tool", async ({ tool, args, response, texts }) => {
      mockApiClient.makeRequest.mockResolvedValue(response);

      const result = await callTool(tool, args);

      expect(result).toEqual(textResult(...texts));
    });
  });

  describe("country codes", () => {
    const inQuery = (countries: string[]) => [
      expect.stringContaining(
        new URLSearchParams(countries.map((country) => ["countries[]", country])).toString()
      ),
      { signal: anySignal },
    ];
    const inBody = (countries: string[]) => [
      expect.any(String),
      expect.objectContaining({
        body: expect.stringContaining(JSON.stringify({ countries }).slice(1, -1)),
      }),
    ];
    const countryTools = [
      { tool: "search_mentions", args: { alert_id: "2000001" }, sent: inQuery },
      { tool: "get_alert_stats", args: { alerts: ["2000001"], ...range }, sent: inQuery },
      {
        tool: "create_alert",
        args: { group_id: "group-1", name: "A", included_keywords: ["A"] },
        sent: inBody,
      },
      { tool: "update_alert", args: { alert_id: "2000001" }, sent: inBody },
    ];

    it.each(
      countryTools.flatMap(({ tool, args, sent }) =>
        ["IC", "XX"].map((country) => ({
          tool,
          args: { ...args, countries: ["US", country] },
          call: sent(["US", country]),
          country,
        }))
      )
    )("$tool should send the non-ISO country $country", async ({ tool, args, call }) => {
      mockApiClient.makeRequest.mockResolvedValue({});

      await callTool(tool, args);

      expect(mockApiClient.makeRequest).toHaveBeenCalledWith(...call);
    });

    it.each(
      countryTools.flatMap(({ tool, args }) =>
        ["12", "f!", "F", "USA", "fr", "\ud83d"].map((country) => ({
          tool,
          args: { ...args, countries: ["US", country] },
          name: JSON.stringify(country),
        }))
      )
    )("$tool should reject the country $name", async ({ tool, args }) => {
      const result = await callTool(tool, args);

      expect(result).toEqual(
        errorResult(
          `Input validation error: Invalid arguments for tool ${tool}: countries.1: Expected a country code from get_account's countries: two capital letters, such as US or FR`
        )
      );
      expect(mockApiClient.makeRequest).not.toHaveBeenCalled();
    });
  });

  describe("account id path encoding", () => {
    it.each([
      {
        tool: "list_alerts",
        args: { limit: 2 },
        response: { alerts: [] },
        path: "/accounts/1%2F..%2Fx%3Fy%3D%23z/alerts?limit=2",
        text: JSON.stringify({ alerts: [] }),
      },
      {
        tool: "get_alert_stats",
        args: { alerts: ["2000123"], ...range },
        response: { stats: { "2000123": {} } },
        path: `/accounts/1%2F..%2Fx%3Fy%3D%23z/stats?alerts%5B%5D=2000123&${rangeQuery}`,
        text: JSON.stringify({ stats: { "2000123": {} } }),
      },
      {
        tool: "get_alert",
        args: { alert_id: "2000001" },
        response: { alert: basicAlert },
        path: "/accounts/1%2F..%2Fx%3Fy%3D%23z/alerts/2000001",
        text: JSON.stringify(basicAlertSettings),
      },
      {
        tool: "update_alert",
        args: { alert_id: "2000001", name: "B" },
        response: { alert: basicAlert },
        path: "/accounts/1%2F..%2Fx%3Fy%3D%23z/alerts/2000001",
        text: JSON.stringify(basicAlertSettings),
      },
      {
        tool: "set_alert_paused",
        args: { alert_id: "2000001", paused: true },
        response: null,
        path: "/accounts/1%2F..%2Fx%3Fy%3D%23z/alerts/2000001/pause",
        text: "Alert 2000001 paused.",
      },
      {
        tool: "search_mentions",
        args: { alert_id: "2000001" },
        response: { mentions: [] },
        path: "/accounts/1%2F..%2Fx%3Fy%3D%23z/alerts/2000001/mentions?limit=20",
        text: JSON.stringify({ mentions: [] }),
      },
      {
        tool: "create_alert",
        args: { group_id: "group-1", name: "Example Corp", included_keywords: ["Example Corp"] },
        response: { alert: basicAlert },
        path: "/accounts/1%2F..%2Fx%3Fy%3D%23z/alerts",
        text: JSON.stringify(basicAlertSettings),
      },
    ])(
      "$tool should keep the account id in a single path segment",
      async ({ tool, args, response, path, text }) => {
        mockApiClient.getAccountId.mockResolvedValue("1/../x?y=#z");
        mockApiClient.makeRequest.mockResolvedValue(response);

        const result = await callTool(tool, args);

        expect(mockApiClient.makeRequest).toHaveBeenCalledOnce();
        expect(mockApiClient.makeRequest.mock.calls[0][0]).toBe(path);
        expect(result).toEqual(textResult(text));
      }
    );

    it.each(["", ".", "..", "\ud800"])(
      "should not build a path from an account id of %j",
      async (accountId) => {
        mockApiClient.getAccountId.mockResolvedValue(accountId);

        const result = await callTool("set_alert_paused", { alert_id: "2000001", paused: true });

        expect(result).toEqual(errorResult(`Invalid path segment: ${JSON.stringify(accountId)}`));
        expect(mockApiClient.makeRequest).not.toHaveBeenCalled();
      }
    );
  });

  describe("weekly-brand-report prompt", () => {
    it("should be the only prompt, requiring alerts and an optional period", async () => {
      const { prompts } = await client.listPrompts();

      expect(prompts).toEqual([
        expect.objectContaining({
          name: "weekly-brand-report",
          title: "Weekly Brand Report",
          arguments: [
            expect.objectContaining({ name: "alerts", required: true }),
            expect.objectContaining({ name: "period", required: false }),
          ],
        }),
      ]);
    });

    it.each<{ args: Record<string, string>; line: string }>([
      { args: { period: "2026-11-16 to 2026-11-22" }, line: "Period: 2026-11-16 to 2026-11-22." },
      { args: {}, line: "Period: the 7 days ending today." },
      { args: { period: " " }, line: "Period: the 7 days ending today." },
    ])("should state the period and today's date for $args", async ({ args, line }) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      vi.setSystemTime(new Date("2026-11-29T23:30:00.000Z"));

      const { messages } = await client.getPrompt({
        name: "weekly-brand-report",
        arguments: { alerts: "Example Corp, 123", ...args },
      });

      expect(messages).toEqual([
        {
          role: "user",
          content: {
            type: "text",
            text: expect.stringContaining(
              `Write a brand report for these Mention alerts: Example Corp, 123.\n${line}\nToday is 2026-11-29 (UTC).\n`
            ),
          },
        },
      ]);
    });

    it("should end the get_alert_stats range no later than today", async () => {
      const { messages } = await client.getPrompt({
        name: "weekly-brand-report",
        arguments: { alerts: "123" },
      });

      expect(messages).toEqual([
        {
          role: "user",
          content: {
            type: "text",
            text: expect.stringContaining(
              "leaving timezone out, with from set to the first day of the period and to set to its last day, or to today if the period ends after today."
            ),
          },
        },
      ]);
    });

    it("should name only tools and parameter values the read-only server lists", async () => {
      const readOnlyClient = await connect(mockApiClient as unknown as MentionApiClient, {
        readOnly: true,
      });
      onTestFinished(() => readOnlyClient.close());
      const { tools } = await readOnlyClient.listTools();
      const { messages } = await client.getPrompt({
        name: "weekly-brand-report",
        arguments: { alerts: "123" },
      });
      const text = messages.map((m) => (m.content.type === "text" ? m.content.text : "")).join("");

      for (const name of ["list_alerts", "get_alert_stats", "search_mentions"]) {
        expect(text).toContain(name);
        expect(tools.map((tool) => tool.name)).toContain(name);
      }
      for (const [name, param, value] of [
        ["get_alert_stats", "interval", "P1D"],
        ["search_mentions", "sort", "direct_reach"],
        ["search_mentions", "sort", "domain_reach"],
      ]) {
        expect(text).toContain(`${param} ${value}`);
        expect(tools.find((tool) => tool.name === name)?.inputSchema.properties?.[param]).toEqual(
          expect.objectContaining({ enum: expect.arrayContaining([value]) })
        );
      }
    });

    it.each<{ name: string; args: Record<string, string>; message: string }>([
      { name: "unknown-prompt", args: {}, message: "Prompt unknown-prompt not found" },
      {
        name: "weekly-brand-report",
        args: {},
        message:
          "Invalid arguments for prompt weekly-brand-report: alerts: Invalid input: expected string, received undefined",
      },
      {
        name: "weekly-brand-report",
        args: { alerts: " " },
        message:
          "Invalid arguments for prompt weekly-brand-report: alerts: Too small: expected string to have >=1 characters",
      },
    ])("should reject $name with $args as invalid params", async ({ name, args, message }) => {
      await expect(client.getPrompt({ name, arguments: args })).rejects.toMatchObject({
        code: ProtocolErrorCode.InvalidParams,
        message,
      });
    });
  });
});
