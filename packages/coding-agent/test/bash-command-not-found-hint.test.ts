import { mkdtemp, mkdir, writeFile, chmod, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBashToolDefinition, type BashOperations } from "../src/core/tools/bash.ts";
import type { ExtensionContext } from "../src/core/extensions/types.ts";

const dirs: string[] = [];
const ctx = {} as ExtensionContext;
function tool(root: string, output: string, exitCode: number) {
  const operations: BashOperations = { exec: async (_command, _cwd, options) => { options.onData(Buffer.from(output)); return { exitCode }; } };
  return createBashToolDefinition(root, { operations, exposeSessionEnvironment: false });
}
async function run(root: string, output: string, code: number) {
  return tool(root, output, code).execute("test", { command: "ignored" }, undefined, undefined, ctx);
}
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

describe("bash command-not-found repair hint", () => {
  it("names an executable venv candidate after exit 127", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-bash-hint-")); dirs.push(root);
    const bin = path.join(root, "venv", "bin"); await mkdir(bin, { recursive: true });
    const candidate = path.join(bin, "python3"); await writeFile(candidate, "#!/bin/sh\n"); await chmod(candidate, 0o755);
    await expect(run(root, "python: command not found\n", 127)).rejects.toThrow(`'${candidate}' exists`);
  });
  it("does not add a hint for exit 0 or an unrecognized command", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-bash-hint-")); dirs.push(root);
    const success = await run(root, "python: command not found\n", 0);
    expect(success.content.map((part) => part.type === "text" ? part.text : "").join("\n")).not.toContain("hint:");
    await expect(run(root, "mystery: command not found\n", 127)).rejects.not.toThrow("hint:");
  });
});
