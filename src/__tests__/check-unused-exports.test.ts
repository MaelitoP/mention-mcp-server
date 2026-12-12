import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";

const script = fileURLToPath(new URL("../../scripts/check-unused-exports.mjs", import.meta.url));

describe("check-unused-exports script", () => {
  it("should exit with status 1 and name each export that no file outside src/__tests__ imports", async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), "check-unused-exports-"));
    onTestFinished(() => rm(projectRoot, { recursive: true, force: true }));
    await mkdir(join(projectRoot, "src", "__tests__"), { recursive: true });
    const files = {
      "package.json": { type: "module" },
      "tsconfig.build.json": {
        compilerOptions: { module: "nodenext" },
        include: ["src"],
        exclude: ["src/__tests__"],
      },
      "src/a.ts": [
        "const listed = 1;",
        "export { listed };",
        "export type Used = number;",
        "export const unused = 2;",
        "export const onlyTested = 3;",
        "export const original = 4;",
        "export { original as renamed };",
      ],
      "src/b.ts": [
        'import { listed, renamed } from "./a.js";',
        'import type { Used } from "./a.js";',
        'import byDefault from "./c.js";',
        'import * as namespace from "./d.js";',
      ],
      "src/c.ts": ["export function named() {}", "export default named;"],
      "src/d.ts": ["export const viaNamespace = 5;"],
      "src/__tests__/a.test.ts": ['import { onlyTested } from "../a.js";'],
    };
    for (const [path, content] of Object.entries(files)) {
      const text = Array.isArray(content) ? content.join("\n") : JSON.stringify(content);
      await writeFile(join(projectRoot, path), text);
    }
    const scriptProcess = spawn(process.execPath, [script], {
      cwd: projectRoot,
      stdio: ["ignore", "ignore", "pipe"],
    });
    onTestFinished(() => {
      scriptProcess.kill();
    });
    const closed = once(scriptProcess, "close");
    let stderr = "";
    scriptProcess.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });

    expect(await closed).toEqual([1, null]);
    expect(stderr).toBe(
      [
        "src/a.ts: unused is exported, but no file outside src/__tests__ imports it",
        "src/a.ts: onlyTested is exported, but no file outside src/__tests__ imports it",
        "src/a.ts: original is exported, but no file outside src/__tests__ imports it",
        "src/c.ts: named is exported, but no file outside src/__tests__ imports it",
        "",
      ].join("\n")
    );
  });
});
