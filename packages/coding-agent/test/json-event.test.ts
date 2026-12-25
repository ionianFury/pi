import { describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import { OutputAccumulator } from "../src/core/tools/output-accumulator.ts";
import { createJsonEventConverter, type JsonAgentSessionEvent } from "../src/modes/json-event.ts";

type ToolUpdate = Extract<AgentSessionEvent, { type: "tool_execution_update" }>;

function toolUpdate(partialResult: unknown, toolCallId = "call_1"): ToolUpdate {
	return { type: "tool_execution_update", toolCallId, toolName: "bash", args: { command: "make" }, partialResult };
}

/** The updates the bash tool emits when it reports after every chunk. */
function bashUpdates(chunks: readonly string[], toolCallId?: string): ToolUpdate[] {
	const output = new OutputAccumulator();
	return chunks.map((chunk) => {
		output.append(Buffer.from(chunk));
		const { content, truncation } = output.snapshot();
		return toolUpdate(
			{
				content: [{ type: "text", text: content }],
				details: { truncation: truncation.truncated ? truncation : undefined },
			},
			toolCallId,
		);
	});
}

/** Follows docs/json.md: rebuilds the latest partial result of every call. */
class Reader {
	readonly partialResults = new Map<string, any>();

	read(line: string): void {
		const event = JSON.parse(line) as JsonAgentSessionEvent;
		if (event.type === "tool_execution_update") {
			this.partialResults.set(event.toolCallId, event.partialResult);
		} else if (event.type === "tool_execution_delta") {
			const previous = this.partialResults.get(event.toolCallId);
			if (!previous) return;
			const text = previous.content[0].text.slice(event.drop) + event.append;
			this.partialResults.set(event.toolCallId, { content: [{ type: "text", text }], details: event.details });
		}
	}

	text(toolCallId = "call_1"): string {
		return this.partialResults.get(toolCallId).content[0].text;
	}
}

/** Sends the updates through one stream, checks that a reader has the exact text after each, and returns the lines. */
function streamAndCheck(updates: readonly ToolUpdate[]): string[] {
	const convert = createJsonEventConverter();
	const reader = new Reader();
	return updates.map((update) => {
		const line = JSON.stringify(convert(update));
		reader.read(line);
		// Compared as booleans: a mismatch would print two 50 KB texts.
		expect(reader.text(update.toolCallId) === update.partialResult.content[0].text).toBe(true);
		return line;
	});
}

function countTypes(lines: readonly string[]): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const line of lines) {
		const { type } = JSON.parse(line) as JsonAgentSessionEvent;
		counts[type] = (counts[type] ?? 0) + 1;
	}
	return counts;
}

function numberedLines(first: number, count: number, text = "ok some/test/file.test.ts"): string {
	return Array.from({ length: count }, (_, index) => `${first + index} ${text}\n`).join("");
}

describe("createJsonEventConverter tool updates", () => {
	it("sends only the new output of a full window", () => {
		const chunks = [numberedLines(0, 3_000), ...Array.from({ length: 90 }, (_, i) => numberedLines(3_000 + i, 1))];
		const updates = bashUpdates(chunks);
		const lines = streamAndCheck(updates);

		expect(countTypes(lines)).toEqual({ tool_execution_update: 1, tool_execution_delta: 90 });
		const deltaLengths = lines.slice(1).map((line) => line.length);
		expect(Math.max(...deltaLengths)).toBeLessThan(1_000);
		expect(lines[0].length).toBeLessThan(updates[0].partialResult.content[0].text.length * 1.2);
	});

	it("leaves the event of in-process consumers complete", () => {
		const updates = bashUpdates([numberedLines(0, 3_000), numberedLines(3_000, 1)]);
		const before = structuredClone(updates);
		streamAndCheck(updates);

		expect(updates).toEqual(before);
		expect(updates[1].partialResult.details.truncation.content).toBe(updates[1].partialResult.content[0].text);
	});

	it("omits the repeated text from the truncation details and keeps the rest", () => {
		const convert = createJsonEventConverter();
		const updates = bashUpdates([numberedLines(0, 3_000), numberedLines(3_000, 1)]);
		const [snapshot, delta] = updates.map((update) => JSON.parse(JSON.stringify(convert(update))));
		const { content: _first, ...firstTruncation } = updates[0].partialResult.details.truncation;
		const { content: _second, ...secondTruncation } = updates[1].partialResult.details.truncation;

		expect(snapshot.partialResult.details).toEqual({ truncation: firstTruncation });
		expect(delta).toEqual({
			type: "tool_execution_delta",
			toolCallId: "call_1",
			toolName: "bash",
			drop: expect.any(Number),
			append: expect.any(String),
			details: { truncation: secondTruncation },
		});
	});

	it("sends a snapshot when the whole window was replaced", () => {
		const lines = streamAndCheck(bashUpdates([0, 5_000, 10_000].map((first) => numberedLines(first, 5_000))));
		expect(countTypes(lines)).toEqual({ tool_execution_update: 3 });
	});

	it.each([
		["non-Latin-1 text", (i: number) => `✓ テスト ${i} 😀 ünïcode ${"é".repeat(i % 7)}\n`, 0],
		[
			"carriage-return progress bars",
			(i: number) => `\r[${"=".repeat(i % 40)}>${" ".repeat(40 - (i % 40))}] ${i}`,
			0,
		],
		["the same line over and over", () => "waiting for the server\n", 0],
		["single characters on one line", (i: number) => (i % 500 === 0 ? "F" : "."), 0],
		// Every line occurs in many places of the window, so most candidate positions are wrong.
		["a few repeated lines between rare others", (i: number) => (i % 700 === 0 ? `--- ${i}\n` : "retrying\n"), 0],
	])("rebuilds %s", (_name, line) => {
		const chunk = (from: number, count: number) => Array.from({ length: count }, (_, i) => line(from + i)).join("");
		const lines = streamAndCheck(
			bashUpdates([chunk(0, 60_000), ...Array.from({ length: 80 }, (_, i) => chunk(60_000 + i * 3, 3))]),
		);
		expect(countTypes(lines)).toEqual({ tool_execution_update: 1, tool_execution_delta: 80 });
	});

	it("gives up on repetitive output after a few comparisons", () => {
		// The start of `next` matches at 25,000 places of `previous`, and each comparison fails only halfway.
		const previous = `${"a".repeat(25_000)}b${"a".repeat(25_000)}`;
		const next = "a".repeat(50_000);
		const convert = createJsonEventConverter();
		convert(toolUpdate({ content: [{ type: "text", text: previous }] }));
		const startsWith = vi.spyOn(String.prototype, "startsWith");
		const event = convert(toolUpdate({ content: [{ type: "text", text: next }] }));
		const comparisons = startsWith.mock.calls.length;
		startsWith.mockRestore();

		expect(event.type).toBe("tool_execution_update");
		expect(comparisons).toBeLessThanOrEqual(11);
	});

	it("keeps parallel calls apart", () => {
		const first = bashUpdates([numberedLines(0, 3_000), numberedLines(3_000, 1), numberedLines(3_001, 1)], "call_1");
		const second = bashUpdates(
			[numberedLines(0, 9, "b"), numberedLines(9, 1, "b"), numberedLines(10, 1, "b")],
			"call_2",
		);
		const lines = streamAndCheck(first.flatMap((update, index) => [update, second[index]]));
		expect(countTypes(lines)).toEqual({ tool_execution_update: 2, tool_execution_delta: 4 });
	});

	it("lets a reader that joined late catch up at the next snapshot", () => {
		const updates = bashUpdates([
			numberedLines(0, 3_000),
			...Array.from({ length: 250 }, (_, i) => numberedLines(3_000 + i, 1)),
		]);
		const lines = streamAndCheck(updates);
		expect(lines.flatMap((line, index) => (line.includes('"tool_execution_update"') ? [index] : []))).toEqual([
			0, 100, 200,
		]);

		const lateReader = new Reader();
		for (const line of lines.slice(1, 100)) lateReader.read(line);
		expect(lateReader.partialResults.size).toBe(0);
		for (const line of lines.slice(100)) lateReader.read(line);
		expect(lateReader.text() === updates[250].partialResult.content[0].text).toBe(true);
	});

	it.each([
		["no content", { content: [], details: undefined }],
		["an image", { content: [{ type: "image", data: "abc", mimeType: "image/png" }], details: {} }],
		["several blocks", { content: ["a", "b"].map((text) => ({ type: "text", text })), details: {} }],
		["more than text and details", { content: [{ type: "text", text: "a" }], details: {}, usage: { input: 1 } }],
		["a text block with metadata", { content: [{ type: "text", text: "a", textSignature: "s" }], details: {} }],
		["a shape of its own", { progress: 0.5 }],
	])("passes partial results with %s through unchanged", (_name, partialResult) => {
		const convert = createJsonEventConverter();
		const text = toolUpdate({ content: [{ type: "text", text: "a" }], details: {} });
		const other = toolUpdate(partialResult);

		expect(convert(text)).toEqual(text);
		expect(convert(other)).toBe(other);
		// Nothing to extend after it, so the next text is a snapshot again.
		expect(convert(text)).toEqual(text);
		expect(convert(text)).toMatchObject({ type: "tool_execution_delta", drop: 0, append: "", details: {} });
	});

	it("starts a reused call id with a snapshot and keeps the parent of a nested call", () => {
		const convert = createJsonEventConverter();
		const nested = (text: string): ToolUpdate => ({
			...toolUpdate({ content: [{ type: "text", text }], details: undefined }),
			parentToolCallId: "parent",
		});
		expect(convert(nested("a"))).toEqual(nested("a"));
		expect(convert(nested("ab"))).toEqual({
			type: "tool_execution_delta",
			toolCallId: "call_1",
			toolName: "bash",
			parentToolCallId: "parent",
			drop: 0,
			append: "b",
			details: undefined,
		});
		const end: AgentSessionEvent = {
			type: "tool_execution_end",
			toolCallId: "call_1",
			toolName: "bash",
			result: {},
			isError: false,
		};
		expect(convert(end)).toBe(end);
		expect(convert(nested("abc"))).toEqual(nested("abc"));
	});
});
