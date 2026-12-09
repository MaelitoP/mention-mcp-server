import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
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

  it("should finish a tool call still running when stdin closes, then exit without answering it", async () => {
    const requestedPaths: string[] = [];
    let holdAccountResponse: (response: ServerResponse) => void = () => {};
    const heldAccountResponse = new Promise<ServerResponse>((resolve) => {
      holdAccountResponse = resolve;
    });
    const mentionApi = createServer((request, response) => {
      requestedPaths.push(request.url ?? "");
      if (request.url === "/accounts/me") {
        holdAccountResponse(response);
      } else {
        response.end(JSON.stringify({ alerts: [] }));
      }
    });
    mentionApi.listen(0, "127.0.0.1");
    await once(mentionApi, "listening");
    onTestFinished(() => {
      mentionApi.close();
    });
    const serverProcess = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
      cwd: packageRoot,
      env: {
        ...getDefaultEnvironment(),
        MENTION_API_KEY: "test-api-key",
        MENTION_API_BASE_URL: `http://127.0.0.1:${(mentionApi.address() as AddressInfo).port}`,
        MENTION_READ_ONLY: "true",
        MCP_LOG_LEVEL: "error",
      },
      stdio: ["pipe", "pipe", "inherit"],
    });
    onTestFinished(() => {
      serverProcess.kill();
    });
    const closed = once(serverProcess, "close");
    let stdout = "";
    serverProcess.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });

    for (const message of [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "list_alerts", arguments: {} },
      },
    ]) {
      serverProcess.stdin.write(`${JSON.stringify(message)}\n`);
    }
    const accountResponse = await heldAccountResponse;
    serverProcess.stdin.end();
    await once(serverProcess.stdin, "finish");
    accountResponse.end(JSON.stringify({ account: { id: "acc-1" } }));

    expect(await closed).toEqual([0, null]);
    expect(requestedPaths).toEqual(["/accounts/me", "/accounts/acc-1/alerts"]);
    const answeredIds = stdout
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line).id);
    expect(answeredIds).toEqual([1]);
  });
});
