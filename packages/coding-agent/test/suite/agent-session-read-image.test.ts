import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./harness.ts";

// A GIF always goes to the resize worker; an intact PNG within the limits does not.
const TINY_GIF_BASE64 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

describe("AgentSession image reads", () => {
	let harness: Harness | undefined;

	afterEach(() => {
		vi.restoreAllMocks();
		harness?.cleanup();
		harness = undefined;
	});

	it.each([
		["image.png", TINY_PNG_BASE64, 0],
		["image.gif", TINY_GIF_BASE64, 1],
	])("processes %s once at most between the tool and the session", async (name, base64, workers) => {
		harness = await createHarness({ models: [{ id: "vision", input: ["text", "image"] }] });
		const path = join(harness.tempDir, name);
		writeFileSync(path, Buffer.from(base64, "base64"));
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("read", { path })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		// Every resize worker is terminated, so the calls count the workers.
		const terminate = vi.spyOn(Worker.prototype, "terminate");

		await harness.session.prompt("look at the image");

		const result = harness.session.messages.find((message) => message.role === "toolResult");
		expect(result?.content).toContainEqual(expect.objectContaining({ type: "image", data: base64 }));
		expect(terminate).toHaveBeenCalledTimes(workers);
	});
});
