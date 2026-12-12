import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { cp, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { assert, describe, expect, it, onTestFinished } from "vitest";
import packageJson from "../../package.json" with { type: "json" };

const packageRoot = fileURLToPath(new URL("../..", import.meta.url));
const binEntry = packageJson.bin["mention-mcp-server"];
const distMissingOutsideCi = !existsSync(join(packageRoot, "dist")) && !process.env.CI;

const listAlertsSession = [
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
  { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_alerts", arguments: {} } },
];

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
      expect(client.getServerVersion()?.version).toBe(packageJson.version);
      expect(tools.map((t) => t.name)).toEqual([
        "get_account",
        "list_alerts",
        "get_alert",
        "search_mentions",
        "get_alert_stats",
      ]);
    }
  );

  it("should exit with status 0 without waiting for a pending Mention API request or answering its tool call when stdin closes", async () => {
    let reportRequest: () => void = () => {};
    const requestReceived = new Promise<void>((resolve) => {
      reportRequest = resolve;
    });
    const mentionApi = createServer(() => reportRequest());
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
        MCP_REQUEST_TIMEOUT: "600000",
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

    for (const message of listAlertsSession) {
      serverProcess.stdin.write(`${JSON.stringify(message)}\n`);
    }
    await requestReceived;
    serverProcess.stdin.end();

    expect(await closed).toEqual([0, null]);
    const answeredIds = stdout
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line).id);
    expect(answeredIds).toEqual([1]);
  });

  it("should answer a tool call and exit with status 0 when stdin closes after the client closed the server's stderr", async () => {
    const serverProcess = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
      cwd: packageRoot,
      env: {
        ...getDefaultEnvironment(),
        MENTION_API_KEY: "test-api-key",
        MENTION_API_BASE_URL: "http://127.0.0.1:1",
        MENTION_READ_ONLY: "true",
        MCP_LOG_LEVEL: "info",
      },
    });
    onTestFinished(() => {
      serverProcess.kill();
    });
    serverProcess.stderr.destroy();
    const closed = once(serverProcess, "close");
    const answeredIds: unknown[] = [];
    const toolCallAnswered = new Promise<void>((resolve) => {
      createInterface({ input: serverProcess.stdout }).on("line", (line) => {
        answeredIds.push(JSON.parse(line).id);
        if (answeredIds.includes(2)) {
          resolve();
        }
      });
    });

    for (const message of listAlertsSession) {
      serverProcess.stdin.write(`${JSON.stringify(message)}\n`);
    }
    await Promise.race([toolCallAnswered, closed]);
    serverProcess.stdin.end();

    expect(await closed).toEqual([0, null]);
    expect(answeredIds).toEqual([1, 2]);
  });
});

describe.skipIf(distMissingOutsideCi)("built entry point", () => {
  const serverEnv = {
    MENTION_API_KEY: "test-api-key",
    MENTION_API_BASE_URL: "http://127.0.0.1:1",
    MCP_LOG_LEVEL: "error",
  };

  it("should report the package.json version when spawned from the bin entry", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [binEntry],
      cwd: packageRoot,
      env: serverEnv,
    });
    onTestFinished(() => transport.close());
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await client.connect(transport);

    expect(client.getServerVersion()?.version).toBe(packageJson.version);
  });

  it("should exit with status 1 when the package.json above the bin entry has no version string", async () => {
    const copyRoot = await mkdtemp(join(tmpdir(), "mention-mcp-server-"));
    onTestFinished(() => rm(copyRoot, { recursive: true, force: true }));
    const nodeModulesDir = createRequire(import.meta.url)
      .resolve.paths("@modelcontextprotocol/server")
      ?.find((dir) => existsSync(join(dir, "@modelcontextprotocol", "server")));
    assert(nodeModulesDir, "@modelcontextprotocol/server is not on the resolution path");
    await cp(join(packageRoot, "dist"), join(copyRoot, "dist"), { recursive: true });
    await symlink(nodeModulesDir, join(copyRoot, "node_modules"));
    await writeFile(join(copyRoot, "package.json"), JSON.stringify({ type: "module" }));
    const serverProcess = spawn(process.execPath, [join(copyRoot, binEntry)], {
      env: { ...getDefaultEnvironment(), ...serverEnv },
      stdio: ["ignore", "ignore", "pipe"],
    });
    onTestFinished(() => {
      serverProcess.kill();
    });
    const closed = once(serverProcess, "close");
    let stderr = "";
    serverProcess.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });

    expect(await closed).toEqual([1, null]);
    expect(stderr).toContain("has no version string");
  });
});
