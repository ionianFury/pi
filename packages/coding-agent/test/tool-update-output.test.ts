import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { runPrintMode } from "../src/modes/print-mode.ts";
import { runRpcMode } from "../src/modes/rpc/rpc-mode.ts";

const stdout = vi.hoisted(() => ({ lines: [] as string[] }));

// A reader that never reads: written lines stay queued.
vi.mock("../src/core/output-guard.js", () => ({
	flushRawStdout: vi.fn(async () => {}),
	takeOverStdout: vi.fn(),
	waitForRawStdoutBackpressure: () => new Promise<void>(() => {}),
	writeRawStdout: (line: string) => {
		stdout.lines.push(line);
	},
}));

type Listener = (event: AgentSessionEvent) => Promise<void> | void;

/** Subscribes `mode` to a fake session and returns the listeners it added. */
async function startMode(mode: "json" | "rpc"): Promise<{ session: Listener; agent: Listener }> {
	const listeners: { session?: Listener; agent?: Listener } = {};
	const runtimeHost = {
		session: {
			sessionManager: { getHeader: () => undefined },
			state: { messages: [] },
			subscribe: (listener: Listener) => {
				listeners.session = listener;
				return () => {};
			},
			agent: {
				subscribe: (listener: Listener) => {
					listeners.agent = listener;
					return () => {};
				},
			},
			// RPC mode only gets as far as subscribing, before it listens to stdin and signals.
			bindExtensions: () => (mode === "rpc" ? new Promise<void>(() => {}) : Promise.resolve()),
		},
		setRebindSession: () => {},
		dispose: async () => {},
	} as unknown as AgentSessionRuntime;
	if (mode === "json") await runPrintMode(runtimeHost, { mode });
	else void runRpcMode(runtimeHost);
	const { session, agent } = listeners;
	if (!session || !agent) throw new Error("The mode did not subscribe");
	return { session, agent };
}

function toolUpdate(text: string): AgentSessionEvent {
	return {
		type: "tool_execution_update",
		toolCallId: "call_1",
		toolName: "bash",
		args: {},
		partialResult: { content: [{ type: "text", text }], details: undefined },
	};
}

describe.each(["json", "rpc"] as const)("tool updates on stdout in %s mode", (mode) => {
	afterEach(() => {
		stdout.lines = [];
	});

	it("extends the previous update instead of repeating it", async () => {
		const { session } = await startMode(mode);
		session(toolUpdate("one\n"));
		session(toolUpdate("one\ntwo\n"));

		expect(stdout.lines.map((line) => JSON.parse(line))).toEqual([
			toolUpdate("one\n"),
			{ type: "tool_execution_delta", toolCallId: "call_1", toolName: "bash", drop: 0, append: "two\n" },
		]);
	});

	it("does not hold updates while the reader is stalled, but holds the end of the tool", async () => {
		const { agent } = await startMode(mode);
		const settled: string[] = [];
		const end: AgentSessionEvent = {
			type: "tool_execution_end",
			toolCallId: "call_1",
			toolName: "bash",
			result: {},
			isError: false,
		};
		for (const event of [end, toolUpdate("one\n")]) {
			void Promise.resolve(agent(event)).then(() => settled.push(event.type));
		}
		await new Promise((resolve) => setImmediate(resolve));

		expect(settled).toEqual(["tool_execution_update"]);
	});
});
