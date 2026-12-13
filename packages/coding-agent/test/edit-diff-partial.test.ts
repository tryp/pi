import { describe, expect, it } from "vitest";
import { createEditToolDefinition, type EditOperations } from "../src/core/tools/edit.ts";
import type { ExtensionContext } from "../src/core/extensions/types.ts";
import { applyEditsToNormalizedContent } from "../src/core/tools/edit-diff.ts";

function createMemoryOperations(initialContent: string) {
	let content = initialContent;
	let writes = 0;
	const operations: EditOperations = {
		async access() {},
		async readFile() {
			return Buffer.from(content);
		},
		async writeFile(_path, nextContent) {
			writes++;
			content = nextContent;
		},
	};
	return {
		operations,
		getContent: () => content,
		getWrites: () => writes,
	};
}

const threeEdits = [
	{ oldText: "first", newText: "FIRST" },
	{ oldText: "missing", newText: "MISSING" },
	{ oldText: "third", newText: "THIRD" },
];

describe("partial edit application", () => {
	it("applies matching hunks and reports the unmatched index", () => {
		const result = applyEditsToNormalizedContent("first\nsecond\nthird\n", threeEdits, "test.txt");
		expect(result.newContent).toBe("FIRST\nsecond\nTHIRD\n");
		expect(result.appliedIndices).toEqual([0, 2]);
		expect(result.failures.map(({ index }) => index)).toEqual([1]);
		expect(result.failures[0].anchor).toMatch(/Recovery anchor: file line/u);
	});

	it("keeps a single unmatched edit as the existing hard error", () => {
		expect(() =>
			applyEditsToNormalizedContent("first\n", [{ oldText: "missing", newText: "MISSING" }], "test.txt"),
		).toThrow(
			"Could not find the exact text in test.txt.\nMatch the surrounding newline and target indentation; unique tab/space indentation differences are normalized automatically.",
		);
	});

	it("keeps duplicate-match and overlap errors hard", () => {
		expect(() =>
			applyEditsToNormalizedContent("same same", [{ oldText: "same", newText: "new" }, { oldText: "absent" }], "test.txt"),
		).toThrow(/Found 2 occurrences of edits\[0\]/u);
		expect(() =>
			applyEditsToNormalizedContent("abc", [{ oldText: "ab", newText: "x" }, { oldText: "bc", newText: "y" }], "test.txt"),
		).toThrow(/edits\[0\] and edits\[1\] overlap/u);
	});

	it("provides a file-derived anchor for short drifted oldText", () => {
		const result = applyEditsToNormalizedContent(
			"other\nalpha current\n",
			[{ oldText: "alpha drifted", newText: "new" }, { oldText: "other", newText: "OTHER" }],
			"test.txt",
		);
		expect(result.failures[0].anchor).toContain("line 2");
	});

	it("writes the combined matching hunks once and returns an error without a diff", async () => {
		const memory = createMemoryOperations("first\nsecond\nthird\n");
		const tool = createEditToolDefinition("/virtual", { operations: memory.operations });
		const result = await tool.execute("call-1", { path: "test.txt", edits: threeEdits }, undefined, undefined, {} as ExtensionContext);
		const text = result.content.map((block) => block.type === "text" ? block.text : "").join("\n");

		expect(memory.getContent()).toBe("FIRST\nsecond\nTHIRD\n");
		expect(memory.getWrites()).toBe(1);
		expect((result as typeof result & { isError?: boolean }).isError).toBe(true);
		expect(text).toContain("Applied 2 of 3 edits.");
		expect(text).toContain("edits[1]");
		expect(text).toContain("Recovery anchor:");
		expect(text).toContain("The file now contains the applied hunks only");
		expect(text).not.toContain("@@");
	});

	it("empty-file no-match reports a degenerate anchor and does not write", async () => {
		const memory = createMemoryOperations("");
		const tool = createEditToolDefinition("/virtual", { operations: memory.operations });

		await expect(
			tool.execute(
				"call-empty",
				{ path: "test.txt", edits: [{ oldText: "missing", newText: "new" }, { oldText: "also missing", newText: "newer" }] },
				undefined,
				undefined,
				{} as ExtensionContext,
			),
		).rejects.toThrow("Recovery anchor: file is empty — oldText must match from byte 0.");
		expect(memory.getContent()).toBe("");
		expect(memory.getWrites()).toBe(0);
	});

	it("partially applies against all-whitespace content and anchors the failed hunk", async () => {
		const memory = createMemoryOperations("\n \n");
		const tool = createEditToolDefinition("/virtual", { operations: memory.operations });
		const result = await tool.execute(
			"call-whitespace",
			{ path: "test.txt", edits: [{ oldText: "\n ", newText: "END" }, { oldText: "missing", newText: "new" }] },
			undefined,
			undefined,
			{} as ExtensionContext,
		);
		const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");

		expect(memory.getContent()).toBe("END\n");
		expect(memory.getWrites()).toBe(1);
		expect((result as typeof result & { isError?: boolean }).isError).toBe(true);
		expect(text).toContain("Applied 1 of 2 edits.");
		expect(text).toContain("edits[1]");
		expect(text).toContain("file contains only whitespace");
	});

	it("does not write when no hunk matches", async () => {
		const memory = createMemoryOperations("first\nsecond\n");
		const tool = createEditToolDefinition("/virtual", { operations: memory.operations });

		await expect(
			tool.execute("call-2", {
				path: "test.txt",
				edits: [{ oldText: "missing one" }, { oldText: "missing two" }],
			}, undefined, undefined, {} as ExtensionContext),
		).rejects.toThrow("Could not find edits[0] in test.txt.");
		expect(memory.getContent()).toBe("first\nsecond\n");
		expect(memory.getWrites()).toBe(0);
	});
});
