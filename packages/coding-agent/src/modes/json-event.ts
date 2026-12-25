import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "../core/agent-session.ts";
import type { TruncationResult } from "../core/tools/truncate.ts";

type WithoutPartial<T> = T extends { partial: unknown } ? Omit<T, "partial"> : T;

type ToJsonAssistantMessageEvent<T> = T extends { type: "toolcall_start"; partial: unknown }
	? WithoutPartial<T> & { id: string; toolName: string }
	: WithoutPartial<T>;

type MessageUpdateEvent = Extract<AgentSessionEvent, { type: "message_update" }>;
type JsonMessageUpdateEvent = {
	type: "message_update";
	usage: Usage;
	assistantMessageEvent: ToJsonAssistantMessageEvent<MessageUpdateEvent["assistantMessageEvent"]>;
};

type ToolExecutionUpdateEvent = Extract<AgentSessionEvent, { type: "tool_execution_update" }>;
/** Changes the text of the call's previous partial result to `text.slice(drop) + append` and replaces its `details`. */
type JsonToolExecutionDeltaEvent = {
	type: "tool_execution_delta";
	toolCallId: string;
	toolName: string;
	parentToolCallId?: string;
	/** UTF-16 code units to remove from the start of the previous text. */
	drop: number;
	/** Text to add at the end. */
	append: string;
	details?: unknown;
};

/** Session event shape emitted by the JSON and RPC stdout protocols. */
export type JsonAgentSessionEvent =
	| Exclude<AgentSessionEvent, { type: "message_update" }>
	| JsonMessageUpdateEvent
	| JsonToolExecutionDeltaEvent;

function toJsonAssistantMessageEvent(
	event: MessageUpdateEvent["assistantMessageEvent"],
): JsonMessageUpdateEvent["assistantMessageEvent"] {
	if (event.type === "toolcall_start") {
		const toolCall = event.partial.content[event.contentIndex];
		if (toolCall?.type !== "toolCall") {
			throw new Error(`toolcall_start content at index ${event.contentIndex} is not a tool call`);
		}
		const { partial: _partial, ...deltaEvent } = event;
		return { ...deltaEvent, id: toolCall.id, toolName: toolCall.name };
	}

	if (!("partial" in event)) {
		return event;
	}

	const { partial: _partial, ...deltaEvent } = event;
	return deltaEvent;
}

/**
 * Remove cumulative assistant snapshots from streaming wire events.
 * `message_start` provides the initial message, deltas build it, and
 * `message_end` provides the final authoritative message. Cumulative usage,
 * tool-call ids, and tool names remain available because their size is constant.
 */
export function toJsonEvent(event: MessageUpdateEvent): JsonMessageUpdateEvent;
export function toJsonEvent(event: AgentSessionEvent): JsonAgentSessionEvent;
export function toJsonEvent(event: AgentSessionEvent): JsonAgentSessionEvent {
	if (event.type !== "message_update") {
		return event;
	}
	if (event.message.role !== "assistant") {
		throw new Error("message_update message is not an assistant message");
	}

	return {
		type: "message_update",
		usage: event.message.usage,
		assistantMessageEvent: toJsonAssistantMessageEvent(event.assistantMessageEvent),
	};
}

/** Every this many updates of a call one is a snapshot, so that a reader that joined late catches up. */
const TOOL_SNAPSHOT_INTERVAL = 100;

interface SentToolText {
	text: string;
	deltasSinceSnapshot: number;
}

/**
 * Create the converter for one output stream. Beyond `toJsonEvent()`, it sends a tool's partial
 * result as the change to the one it converted before for the same call: running output is resent up
 * to 10 times a second, 50 KB each. Partial results that are not a single text, or share no text
 * with the previous one, stay `tool_execution_update` snapshots.
 */
export function createJsonEventConverter(): (event: AgentSessionEvent) => JsonAgentSessionEvent {
	const sentTexts = new Map<string, SentToolText>();
	return (event) => {
		if (event.type === "tool_execution_update") {
			return toJsonToolExecutionUpdate(event, sentTexts);
		}
		if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
			sentTexts.delete(event.toolCallId);
		}
		return toJsonEvent(event);
	};
}

function toJsonToolExecutionUpdate(
	event: ToolExecutionUpdateEvent,
	sentTexts: Map<string, SentToolText>,
): ToolExecutionUpdateEvent | JsonToolExecutionDeltaEvent {
	const { args: _args, partialResult, ...call } = event;
	const text = getOnlyText(partialResult);
	if (text === undefined) {
		sentTexts.delete(event.toolCallId);
		return event;
	}

	const details = withoutRepeatedText(partialResult.details, text);
	const sent = sentTexts.get(event.toolCallId);
	const drop =
		sent && sent.deltasSinceSnapshot < TOOL_SNAPSHOT_INTERVAL - 1 ? findDroppedLength(sent.text, text) : undefined;
	if (!sent || drop === undefined) {
		sentTexts.set(event.toolCallId, { text, deltasSinceSnapshot: 0 });
		return { ...event, partialResult: { ...partialResult, details } };
	}

	const append = text.slice(sent.text.length - drop);
	sent.text = text;
	sent.deltasSinceSnapshot++;
	return { ...call, type: "tool_execution_delta", drop, append, details };
}

/** The text of a partial result that a delta can fully describe: one plain text block and details. Tools are untyped input here. */
function getOnlyText(partialResult: Partial<AgentToolResult<unknown>> | undefined): string | undefined {
	const { content, details: _details, ...rest } = partialResult ?? {};
	if (content?.length !== 1 || Object.keys(rest).length > 0) return undefined;
	const [block] = content;
	return block.type === "text" && Object.keys(block).length === 2 ? block.text : undefined;
}

/** Shell tools repeat the whole text in `details.truncation.content`. */
function withoutRepeatedText(
	details: { truncation?: Partial<TruncationResult> } | undefined,
	text: string,
): { truncation?: Partial<TruncationResult> } | undefined {
	if (details?.truncation?.content !== text) return details;
	const { content: _content, ...truncation } = details.truncation;
	return { ...details, truncation };
}

/**
 * How much of the start of `previous` is gone in `next`, when `next` continues the rest of it.
 * Undefined when no overlap is found. Repetitive output has many places where the overlap could
 * start, and each try can compare 50 KB, so only the first few are tried.
 */
function findDroppedLength(previous: string, next: string): number | undefined {
	if (next.startsWith(previous)) return 0;
	const nextStart = next.slice(0, 256);
	let drop = previous.indexOf(nextStart);
	for (let tries = 0; drop !== -1 && tries < 10; tries++) {
		if (next.startsWith(previous.slice(drop))) return drop;
		drop = previous.indexOf(nextStart, drop + 1);
	}
	return undefined;
}
