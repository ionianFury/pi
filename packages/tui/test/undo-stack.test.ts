import assert from "node:assert";
import { describe, it } from "node:test";
import { UNDO_STACK_LIMIT, UndoStack } from "../src/undo-stack.ts";

describe("UndoStack", () => {
	it("returns the pushed snapshots themselves, most recent first", () => {
		const stack = new UndoStack<{ lines: string[] }>();
		const first = { lines: ["a"] };
		const second = { lines: ["a", "b"] };
		stack.push(first);
		stack.push(second);

		assert.strictEqual(stack.pop(), second);
		assert.strictEqual(stack.pop(), first);
		assert.strictEqual(stack.pop(), undefined);
	});

	it("keeps at most the limit, dropping the oldest snapshots", () => {
		const stack = new UndoStack<number>();
		for (let step = 0; step < UNDO_STACK_LIMIT + 5; step++) stack.push(step);

		assert.strictEqual(stack.length, UNDO_STACK_LIMIT);
		assert.strictEqual(stack.pop(), UNDO_STACK_LIMIT + 4);
		let oldest: number | undefined;
		for (let snapshot = stack.pop(); snapshot !== undefined; snapshot = stack.pop()) oldest = snapshot;
		assert.strictEqual(oldest, 5);
	});
});
