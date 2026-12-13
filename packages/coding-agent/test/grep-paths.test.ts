import { mkdtemp, mkdir, writeFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createGrepToolDefinition } from "../src/core/tools/grep.ts";
import { createFindToolDefinition } from "../src/core/tools/find.ts";
import type { ExtensionContext } from "../src/core/extensions/types.ts";

const roots: string[] = [];
const ctx = {} as ExtensionContext;
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-path-list-"));
  roots.push(root);
  await mkdir(path.join(root, "src"));
  await writeFile(path.join(root, "one.txt"), "needle one\n");
  await writeFile(path.join(root, "src", "two.txt"), "needle two\n");
  return root;
}
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

const text = (result: { content: Array<{ type: string; text?: string }> }) => result.content.map((part) => part.text ?? "").join("\n");

describe("grep path lists", () => {
  it("searches two paths and reports resolved targets", async () => {
    const root = await fixture();
    const tool = createGrepToolDefinition(root);
    const result = await tool.execute("test", { pattern: "needle", paths: ["one.txt", "src/two.txt"] }, undefined, undefined, ctx);
    expect(text(result)).toContain("one.txt:1");
    expect(text(result)).toContain("two.txt:1");
    expect(text(result)).toContain("Resolved targets:");
  });
  it("splits whitespace path lists", async () => {
    const root = await fixture();
    const tool = createGrepToolDefinition(root);
    expect(text(await tool.execute("test", { pattern: "needle", path: "one.txt src" }, undefined, undefined, ctx))).toContain("two.txt:1");
  });
  it("expands glob paths", async () => {
    const root = await fixture();
    const tool = createGrepToolDefinition(root);
    expect(text(await tool.execute("test", { pattern: "needle", path: "src/*.txt" }, undefined, undefined, ctx))).toContain("two.txt:1");
  });
  it("reports unresolved paths when a sibling resolves", async () => {
    const root = await fixture();
    const tool = createGrepToolDefinition(root);
    const result = await tool.execute("test", { pattern: "needle", paths: ["one.txt", "srcc"] }, undefined, undefined, ctx);
    expect(text(result)).toContain("not found: srcc");
    expect(text(result)).toContain("1 of 2 requested");
  });
  it("reports a glob with no matches when a sibling resolves", async () => {
    const root = await fixture();
    const tool = createGrepToolDefinition(root);
    const result = await tool.execute("test", { pattern: "needle", paths: ["one.txt", "build/**"] }, undefined, undefined, ctx);
    expect(text(result)).toContain("not found: build/**");
  });
  it("errors with attempted paths when none resolve", async () => {
    const root = await fixture();
    const tool = createGrepToolDefinition(root);
    await expect(tool.execute("test", { pattern: "needle", paths: ["missing.txt"] }, undefined, undefined, ctx)).rejects.toThrow("tried:");
  });
});

describe("find path lists", () => {
  const createTool = (root: string, calls: string[]) => createFindToolDefinition(root, { operations: {
    exists: async (target) => { try { await stat(target); return true; } catch { return false; } },
    glob: (pattern, cwd) => { calls.push(`${cwd}:${pattern}`); return [path.join(cwd, "one.txt")]; },
  } });
  it("searches two paths", async () => {
    const root = await fixture(); const calls: string[] = [];
    const result = await createTool(root, calls).execute("test", { pattern: "*.txt", paths: ["one.txt", "src"] }, undefined, undefined, ctx);
    expect(text(result)).toContain("one.txt");
    expect(calls).toHaveLength(2);
  });
  it("splits whitespace path lists", async () => {
    const root = await fixture(); const calls: string[] = [];
    const result = await createTool(root, calls).execute("test", { pattern: "*.txt", path: "one.txt src" }, undefined, undefined, ctx);
    expect(text(result)).toContain("one.txt");
    expect(calls).toHaveLength(2);
  });
  it("expands glob paths", async () => {
    const root = await fixture(); const calls: string[] = [];
    const result = await createTool(root, calls).execute("test", { pattern: "*.txt", path: "src/*.txt" }, undefined, undefined, ctx);
    expect(text(result)).toContain("one.txt");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("two.txt");
  });
  it("reports unresolved paths when a sibling resolves", async () => {
    const root = await fixture(); const calls: string[] = [];
    const result = await createTool(root, calls).execute("test", { pattern: "*.txt", paths: ["one.txt", "srcc"] }, undefined, undefined, ctx);
    expect(text(result)).toContain("not found: srcc");
    expect(text(result)).toContain("1 of 2 requested");
  });
  it("reports a glob with no matches when a sibling resolves", async () => {
    const root = await fixture(); const calls: string[] = [];
    const result = await createTool(root, calls).execute("test", { pattern: "*.txt", paths: ["one.txt", "build/**"] }, undefined, undefined, ctx);
    expect(text(result)).toContain("not found: build/**");
  });
});
