#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { serveStdio } from "@modelcontextprotocol/server/stdio";

import { MentionAPIClient } from "./api-client.js";
import { loadConfig } from "./config.js";
import { logError, logInfo } from "./logger.js";
import { createServer } from "./server.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function getPackageVersion(): string {
  const packageJsonPath = join(__dirname, "..", "package.json");
  const { version }: { version?: unknown } = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  if (typeof version !== "string" || version === "") {
    throw new Error(`${packageJsonPath} has no version string`);
  }
  return version;
}

function main() {
  try {
    logInfo("Starting MCP server");

    const version = getPackageVersion();
    const config = loadConfig();
    const apiClient = new MentionAPIClient(config, version);

    serveStdio(() => createServer(apiClient, version, { readOnly: config.readOnly }), {
      onerror: (error) => logError("MCP server error", error),
    });
    // The shared account lookup, and connection attempts that fetch keeps after an abort, would hold the process.
    process.stdin.once("close", () => {
      process.stdout.write("", () => process.exit(0));
    });
  } catch (error) {
    logError("Failed to start MCP server", error);
    process.exit(1);
  }
}

process.stderr.on("error", () => {});

process.on("SIGINT", () => {
  logInfo("Received SIGINT, shutting down gracefully");
  process.exit(0);
});

process.on("SIGTERM", () => {
  logInfo("Received SIGTERM, shutting down gracefully");
  process.exit(0);
});

main();
