// Slug-only regression filename: no issue number exists for this watchdog fix.
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

describe("agent_settled settle watchdog", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("watchdog un-wedges a session whose agent_settled handler never resolves", async () => {
		let wakeSent = false;
		const harness = await createHarness({
			settleWatchdogMs: 150,
			extensionFactories: [
				(pi) => {
					pi.on("agent_settled", () => {
						if (!wakeSent) {
							wakeSent = true;
							setTimeout(() => {
								void pi.sendMessage(
									{
										customType: "wake",
										content: [{ type: "text", text: "queued during settle" }],
										display: true,
									},
									{ triggerTurn: true },
								);
							}, 20);
						}
						return new Promise<void>(() => {});
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("done"), fauxAssistantMessage("after wake")]);

		await harness.session.prompt("run");

		const deadline = Date.now() + 3000;
		while (harness.eventsOfType("agent_end").length < 2 && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(harness.eventsOfType("agent_end")).toHaveLength(2);

		const branchMessages = harness.sessionManager.getBranch().filter((entry) => entry.type === "message");
		expect(
			branchMessages.some(
				(entry) => entry.message.role === "assistant" && getMessageText(entry.message) === "after wake",
			),
		).toBe(true);
		// Custom follow-ups persist as custom_message entries, not message entries.
		const customMessages = harness.sessionManager.getBranch().filter((entry) => entry.type === "custom_message");
		expect(customMessages.some((entry) => entry.customType === "wake")).toBe(true);
		// pi.session_diagnostic entries are custom entries (appendCustomEntry), not messages.
		const diagnostics = harness.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "custom" && entry.customType === "pi.session_diagnostic");
		expect(
			diagnostics.some((entry) => {
				if (entry.type !== "custom") return false;
				const data = entry.data as Record<string, unknown> | undefined;
				const hungHandler = data?.hungHandler as Record<string, unknown> | undefined;
				return (
					data?.kind === "agent_settle_watchdog" &&
					data.waitedMs === 150 &&
					hungHandler !== undefined &&
					typeof hungHandler.extensionPath === "string" &&
					hungHandler.extensionPath.length > 0 &&
					hungHandler.handlerIndex === 0
				);
			}),
		).toBe(true);
		expect(
			diagnostics.some((entry) => {
				if (entry.type !== "custom") return false;
				const data = entry.data as Record<string, unknown> | undefined;
				const counts = data?.counts as Record<string, unknown> | undefined;
				return data?.kind === "wake_delivery" && typeof counts?.settling === "number" && counts.settling >= 1;
			}),
		).toBe(true);
	}, 10000);

	it("a clean settle records no watchdog diagnostic", async () => {
		const harness = await createHarness({
			settleWatchdogMs: 1000,
			extensionFactories: [
				(pi) => {
					pi.on("agent_settled", async () => {
						await new Promise((resolve) => setTimeout(resolve, 20));
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("clean result")]);

		await harness.session.prompt("run clean settle");

		const branchMessages = harness.sessionManager.getBranch().filter((entry) => entry.type === "message");
		expect(
			branchMessages.some(
				(entry) => entry.message.role === "assistant" && getMessageText(entry.message) === "clean result",
			),
		).toBe(true);
		// Diagnostics are custom entries, not messages: check the real storage site.
		const diagnostics = harness.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "custom" && entry.customType === "pi.session_diagnostic");
		expect(
			diagnostics.some((entry) => {
				if (entry.type !== "custom") return false;
				const data = entry.data as Record<string, unknown> | undefined;
				return data?.kind === "agent_settle_watchdog";
			}),
		).toBe(false);
	});

	it("settleWatchdogMs: 0 disables the watchdog", async () => {
		const harness = await createHarness({
			settleWatchdogMs: 0,
			extensionFactories: [
				(pi) => {
					pi.on("agent_settled", () => new Promise<void>(() => {}));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("unused")]);

		const pending = harness.session.prompt("x");
		void pending.catch(() => {});
		const winner = await Promise.race([
			pending.then(() => "prompt" as const),
			new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 300)),
		]);
		expect(winner).toBe("timeout");
	});
});
