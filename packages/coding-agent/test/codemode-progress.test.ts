import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionToolContext } from "../src/core/extensions/types.ts";
import { executeCodemode } from "../src/extensions/codemode/execute.ts";
import type { CodemodeNestedCall, CodemodeToolDetails } from "../src/extensions/codemode/tool.ts";

const stepTool: AgentTool = {
	name: "step",
	label: "Step",
	description: "Does one step",
	parameters: Type.Object({}),
	execute: async () => ({ content: [], details: {} }),
};

/** Run `code` with a `step` tool that does `onStep`. Collects the calls of every progress update. */
function start(code: string, onStep: (call: number) => void | Promise<void> = () => {}, signal?: AbortSignal) {
	let started = 0;
	const updates: CodemodeNestedCall[][] = [];
	const ctx: Pick<ExtensionToolContext, "tools" | "executeTool"> & {
		sessionManager: Pick<ExtensionToolContext["sessionManager"], "getBranch">;
	} = {
		tools: [stepTool],
		sessionManager: { getBranch: () => [] },
		executeTool: async (name) => {
			const call = ++started;
			const toolCall = { type: "toolCall" as const, id: `script/${call}`, name, arguments: {} };
			try {
				await onStep(call);
				return { toolCall, result: { content: [], details: {} }, isError: false };
			} catch (error) {
				const text = error instanceof Error ? error.message : String(error);
				return { toolCall, result: { content: [{ type: "text", text }], details: {} }, isError: true };
			}
		},
	};
	const result = executeCodemode(
		"script",
		{ code },
		signal,
		(update: AgentToolResult<CodemodeToolDetails>) => updates.push(update.details.calls),
		ctx as ExtensionToolContext,
	);
	return { result, updates };
}

const statuses = (calls: CodemodeNestedCall[] | undefined) => calls?.map((call) => call.status);

// #10723: every update copies all calls so far, so one update per call start and end is quadratic.
describe("codemode progress updates", () => {
	// The script runs in a real worker; only the time that spaces the updates is simulated.
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it.each([
		["sequential", "for (let i = 0; i < 300; i++) await tools.step({});"],
		["parallel", "await Promise.all(Array.from({ length: 300 }, () => tools.step({})));"],
	])("coalesces %s calls that run faster than the throttle", async (_order, code) => {
		const { result, updates } = start(code);
		const { details } = await result;

		// The script, its first call at once, and the final state.
		expect(updates.map((calls) => calls.length)).toEqual([0, 1, 300]);
		expect(statuses(updates[1])).toEqual(["running"]);
		expect(updates[2]).toEqual(details.calls);
		expect(details.calls.every((call) => call.status === "ok")).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("shows finished, failed and running calls within the throttle while a call is still running", async () => {
		const thirdStarted = Promise.withResolvers<void>();
		const third = Promise.withResolvers<void>();
		const { result, updates } = start(
			"await tools.step({}); try { await tools.step({}); } catch {} await tools.step({});",
			(call) => {
				if (call === 2) throw new Error("step failed");
				if (call < 3) return;
				thirdStarted.resolve();
				return third.promise;
			},
		);
		await thirdStarted.promise;
		vi.advanceTimersByTime(99);
		expect(updates).toHaveLength(2);
		vi.advanceTimersByTime(1);
		expect(statuses(updates[2])).toEqual(["ok", "error", "running"]);
		expect(updates[2][1].error).toBe("step failed");

		third.resolve();
		await result;
		expect(updates.map(statuses).slice(3)).toEqual([["ok", "error", "ok"]]);
	});

	it.each(["abort", "timeout"] as const)("sends no update after the result of a script ended by %s", async (how) => {
		const controller = new AbortController();
		const secondStarted = Promise.withResolvers<void>();
		const second = Promise.withResolvers<void>();
		// The second call ignores its signal and fails long after the script ended.
		const { result, updates } = start(
			'// @options: {"timeout_ms": 5000}\nawait tools.step({}); await tools.step({});',
			(call) => {
				if (call < 2) return;
				secondStarted.resolve();
				return second.promise;
			},
			controller.signal,
		);
		await secondStarted.promise;
		if (how === "abort") controller.abort();
		else vi.advanceTimersByTime(5000);
		const { details, isError } = await result;
		expect(isError).toBe(true);
		expect(statuses(details.calls)).toEqual(["ok", "cancelled"]);

		const sent = updates.length;
		second.reject(new Error("too late"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(updates).toHaveLength(sent);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("sends a number of call records that grows linearly with a long script", async () => {
		const recordsSent = async (calls: number) => {
			const { result, updates } = start(`for (let i = 0; i < ${calls}; i++) await tools.step({});`, () => {
				vi.advanceTimersByTime(50);
			});
			expect((await result).details.calls).toHaveLength(calls);
			return updates.reduce((sum, update) => sum + update.length, 0);
		};
		// Four times the calls: 4 times the records when linear, 16 times with a fixed interval.
		expect((await recordsSent(1600)) / (await recordsSent(400))).toBeLessThan(6);
	});
});
