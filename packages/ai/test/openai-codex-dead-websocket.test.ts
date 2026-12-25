import { getEventListeners } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	closeOpenAICodexWebSocketSessions,
	getOpenAICodexWebSocketDebugStats,
	resetOpenAICodexWebSocketDebugStats,
	stream as streamOpenAICodexResponses,
} from "../src/api/openai-codex-responses.ts";
import type { AssistantMessage, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const SESSION_ID = "dead-websocket-session";
const IDLE_TIMEOUT_MS = 300_000;

const model: Model<"openai-codex-responses"> = {
	id: "gpt-5.1-codex",
	name: "GPT-5.1 Codex",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://chatgpt.com/backend-api",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 400000,
	maxTokens: 128000,
};

const token = `aaa.${Buffer.from(
	JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
).toString("base64")}.bbb`;

/** A server that answers requests at once and pings after `pongDelayMs`; undefined leaves them unanswered. */
class FakeWebSocket extends EventTarget {
	static instances: FakeWebSocket[] = [];
	static pongDelayMs: number | undefined = 0;
	static nextAnswersRequests = true;

	readyState = 1;
	answersRequests = FakeWebSocket.nextAnswersRequests;
	received: Array<"ping" | { previous_response_id?: string; input: unknown[] }> = [];
	private readonly id = FakeWebSocket.instances.push(this);

	constructor() {
		super();
		queueMicrotask(() => this.dispatchEvent(new Event("open")));
	}

	send(data: string): void {
		this.received.push(JSON.parse(data));
		if (this.answersRequests) queueMicrotask(() => this.respond());
	}

	respond(): void {
		const item = { type: "message", id: `msg_${this.id}`, role: "assistant" };
		this.emit({ type: "response.output_item.added", item: { ...item, content: [] } });
		this.emit({
			type: "response.output_item.done",
			item: { ...item, content: [{ type: "output_text", text: `Reply from socket ${this.id}` }] },
		});
		this.emit({
			type: "response.completed",
			response: {
				id: `resp_${this.id}_${this.received.length}`,
				status: "completed",
				usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
			},
		});
	}

	emit(event: object): void {
		this.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(event) }));
	}

	close(): void {
		this.readyState = 3;
	}
}

class FakePingableWebSocket extends FakeWebSocket {
	ping(): void {
		this.received.push("ping");
		if (FakeWebSocket.pongDelayMs !== undefined) {
			setTimeout(() => this.dispatchEvent(new Event("pong")), FakeWebSocket.pongDelayMs);
		}
	}
}

describe("OpenAI Codex reused websocket that died between turns", () => {
	const messages: Parameters<typeof normalizeContext>[0]["messages"] = [];
	const fetchMock = vi.fn();

	function send(content: string, signal?: AbortSignal): Promise<AssistantMessage> {
		messages.push({ role: "user", content, timestamp: messages.length });
		return streamOpenAICodexResponses(model, normalizeContext({ messages: [...messages] }), {
			apiKey: token,
			sessionId: SESSION_ID,
			transport: "auto",
			timeoutMs: IDLE_TIMEOUT_MS,
			signal,
		}).result();
	}

	/** Completes one turn, so that its socket is cached, and gives the pong time to arrive. */
	async function finishFirstTurn(): Promise<FakeWebSocket> {
		messages.push(await send("first"));
		await vi.advanceTimersByTimeAsync(10_000);
		expect(FakeWebSocket.instances).toHaveLength(1);
		return FakeWebSocket.instances[0];
	}

	function requestsOf(socket: FakeWebSocket) {
		return socket.received.filter((frame) => frame !== "ping");
	}

	beforeEach(() => {
		vi.useFakeTimers();
		FakeWebSocket.instances = [];
		FakeWebSocket.pongDelayMs = 0;
		FakeWebSocket.nextAnswersRequests = true;
		messages.length = 0;
		fetchMock.mockReset();
		fetchMock.mockImplementation(async () => new Response("no SSE in this test", { status: 400 }));
		vi.stubGlobal("fetch", fetchMock);
		vi.stubGlobal("WebSocket", FakePingableWebSocket);
	});

	afterEach(() => {
		closeOpenAICodexWebSocketSessions();
		resetOpenAICodexWebSocketDebugStats();
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it("reconnects after five seconds and keeps the session on websockets", async () => {
		const dead = await finishFirstTurn();
		dead.answersRequests = false;
		FakeWebSocket.pongDelayMs = undefined;

		const second = send("second");
		await vi.advanceTimersByTimeAsync(4_900);
		expect(FakeWebSocket.instances).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(100);
		const reply = await second;
		messages.push(reply);

		expect(reply.stopReason).toBe("stop");
		expect(reply.content).toMatchObject([{ type: "text", text: "Reply from socket 2" }]);
		expect(reply.diagnostics).toBeUndefined();
		expect(dead.readyState).toBe(3);
		const replacement = FakeWebSocket.instances[1];
		expect(requestsOf(replacement)).toHaveLength(1);
		expect(requestsOf(replacement)[0].previous_response_id).toBeUndefined();
		expect(requestsOf(replacement)[0].input).toHaveLength(3);

		FakeWebSocket.pongDelayMs = 0;
		await send("third");
		expect(FakeWebSocket.instances).toHaveLength(2);
		expect(requestsOf(replacement)[1].previous_response_id).toBe("resp_2_1");
		expect(requestsOf(replacement)[1].input).toHaveLength(1);
		expect(fetchMock).not.toHaveBeenCalled();
		expect(getOpenAICodexWebSocketDebugStats(SESSION_ID)).toMatchObject({ websocketFailures: 0, sseFallbacks: 0 });
	});

	it("sends the ping ahead of the request on a reused socket and none before a first request", async () => {
		const socket = await finishFirstTurn();
		expect(socket.received).toEqual([expect.objectContaining({ type: "response.create" }), "ping"]);

		await send("second");
		expect(socket.received.slice(2)).toEqual(["ping", expect.objectContaining({ type: "response.create" })]);
		expect(requestsOf(socket)[1].previous_response_id).toBe("resp_1_1");
	});

	it("waits for a silent model once the pong has arrived", async () => {
		const socket = await finishFirstTurn();
		socket.answersRequests = false;

		const second = send("second");
		await vi.advanceTimersByTimeAsync(30_000);
		socket.respond();

		expect((await second).stopReason).toBe("stop");
		expect(FakeWebSocket.instances).toHaveLength(1);
		expect(requestsOf(socket)).toHaveLength(2);
	});

	it("does not retry once an event has arrived, even without a pong", async () => {
		const socket = await finishFirstTurn();
		socket.answersRequests = false;
		FakeWebSocket.pongDelayMs = undefined;

		const second = send("second");
		await vi.advanceTimersByTimeAsync(1_000);
		socket.emit({ type: "response.created", response: { id: "resp_slow" } });
		await vi.advanceTimersByTimeAsync(30_000);
		socket.respond();

		expect((await second).stopReason).toBe("stop");
		expect(FakeWebSocket.instances).toHaveLength(1);
	});

	it("gives a slow link twice its last round trip", async () => {
		FakeWebSocket.pongDelayMs = 4_000;
		const socket = await finishFirstTurn();
		socket.answersRequests = false;
		FakeWebSocket.pongDelayMs = 7_000;

		const second = send("second");
		await vi.advanceTimersByTimeAsync(20_000);
		socket.respond();

		expect((await second).stopReason).toBe("stop");
		expect(FakeWebSocket.instances).toHaveLength(1);
	});

	it.each([
		{ name: "the server has never answered a ping", socketClass: FakePingableWebSocket },
		{ name: "the runtime cannot send pings", socketClass: FakeWebSocket },
	])("keeps the idle timeout when $name", async ({ socketClass }) => {
		vi.stubGlobal("WebSocket", socketClass);
		FakeWebSocket.pongDelayMs = undefined;
		const socket = await finishFirstTurn();
		socket.answersRequests = false;

		const second = send("second");
		await vi.advanceTimersByTimeAsync(IDLE_TIMEOUT_MS - 1);
		expect(FakeWebSocket.instances).toHaveLength(1);
		expect(fetchMock).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await second;
		expect(FakeWebSocket.instances).toHaveLength(1);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("keeps the idle timeout when the replacement connection is silent too", async () => {
		const dead = await finishFirstTurn();
		dead.answersRequests = false;
		FakeWebSocket.nextAnswersRequests = false;
		FakeWebSocket.pongDelayMs = undefined;

		const second = send("second");
		await vi.advanceTimersByTimeAsync(5_000 + IDLE_TIMEOUT_MS - 1);
		expect(FakeWebSocket.instances).toHaveLength(2);
		expect(FakeWebSocket.instances[1].received).toHaveLength(1);
		expect(fetchMock).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await second;
		expect(FakeWebSocket.instances).toHaveLength(2);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("retries once even when the retry gets another reused socket that is dead", async () => {
		const firstDead = await finishFirstTurn();
		firstDead.answersRequests = false;
		FakeWebSocket.pongDelayMs = undefined;
		const waiting = send("second");
		await vi.advanceTimersByTimeAsync(1_000);

		// Another request of the session caches a new socket meanwhile, which then dies as well.
		closeOpenAICodexWebSocketSessions(SESSION_ID);
		FakeWebSocket.pongDelayMs = 0;
		await send("other");
		await vi.advanceTimersByTimeAsync(1_000);
		const secondDead = FakeWebSocket.instances[1];
		secondDead.answersRequests = false;
		FakeWebSocket.pongDelayMs = undefined;

		await vi.advanceTimersByTimeAsync(3_000);
		expect(requestsOf(secondDead)).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(IDLE_TIMEOUT_MS - 1);
		expect(FakeWebSocket.instances).toHaveLength(2);
		expect(fetchMock).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await waiting;
		expect(FakeWebSocket.instances).toHaveLength(2);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("settles an abort during the wait at once and leaves no timer or listener behind", async () => {
		const socket = await finishFirstTurn();
		socket.answersRequests = false;
		FakeWebSocket.pongDelayMs = undefined;
		const controller = new AbortController();

		const second = send("second", controller.signal);
		await vi.advanceTimersByTimeAsync(3_000);
		controller.abort();

		expect((await second).stopReason).toBe("aborted");
		expect(vi.getTimerCount()).toBe(0);
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
		expect(getEventListeners(socket, "message")).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(FakeWebSocket.instances).toHaveLength(1);
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
