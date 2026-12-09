import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { describe, expect, it, onTestFinished } from "vitest";

const packageRoot = fileURLToPath(new URL("../..", import.meta.url));

describe("stdio entry point", () => {
  it.each([
    { mode: "legacy" as const, version: "2025-11-25" },
    { mode: { pin: "2026-07-28" }, version: "2026-07-28" },
  ])(
    "should serve a $version client in read-only mode when spawned from src/index.ts",
    async ({ mode, version }) => {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ["--import", "tsx", "src/index.ts"],
        cwd: packageRoot,
        env: {
          MENTION_API_KEY: "test-api-key",
          MENTION_API_BASE_URL: "http://127.0.0.1:1",
          MENTION_READ_ONLY: "true",
          MCP_LOG_LEVEL: "error",
        },
      });
      onTestFinished(() => transport.close());
      const client = new Client(
        { name: "test-client", version: "1.0.0" },
        { versionNegotiation: { mode } }
      );
      await client.connect(transport);

      const { tools } = await client.listTools();

      expect(client.getNegotiatedProtocolVersion()).toBe(version);
      expect(tools.map((t) => t.name)).toEqual([
        "get_account",
        "list_alerts",
        "get_alert",
        "search_mentions",
        "get_alert_stats",
      ]);
    }
  );
});
