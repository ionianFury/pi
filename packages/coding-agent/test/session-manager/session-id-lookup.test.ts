import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Args } from "../../src/cli/args.ts";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import { getDefaultSessionDir } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { createSessionManager } from "../../src/main.ts";
import { assistantMsg, userMsg } from "../utilities.ts";

/** Part of every message body, so that a parsed transcript line can be told from a parsed header. */
const BODY = "transcript body of ";

describe("session lookup by ID", () => {
	let tempDir: string;
	let projectA: string;
	let projectB: string;

	beforeEach(() => {
		tempDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-session-id-lookup-")));
		projectA = join(tempDir, "project-a");
		projectB = join(tempDir, "project-b");
		mkdirSync(projectA);
		mkdirSync(projectB);
		vi.stubEnv(ENV_AGENT_DIR, join(tempDir, "agent"));
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(process, "exit").mockImplementation((code) => {
			throw new Error(`exit:${code}`);
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		rmSync(tempDir, { recursive: true, force: true });
	});

	/** Write a session last active at the given minute. The file's own mtime is the same for all of them. */
	function writeSession(
		cwd: string,
		id: string,
		minute: number,
		options: { dir?: string; file?: string; header?: Record<string, unknown> } = {},
	): string {
		const timestamp = Date.UTC(2026, 0, 1, 0, minute);
		const header = { type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd, ...options.header };
		const entry = { id: "entry-1", parentId: null, timestamp: new Date(timestamp).toISOString() };
		const lines = [
			header,
			{ ...entry, type: "message", message: { ...userMsg(`${BODY}${id}`), timestamp } },
			{
				...entry,
				type: "message",
				id: "entry-2",
				parentId: "entry-1",
				message: { ...assistantMsg("ok"), timestamp },
			},
		];
		const path = join(options.dir ?? getDefaultSessionDir(cwd), options.file ?? `${id}.jsonl`);
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
		utimesSync(path, 1_767_225_600, 1_767_225_600);
		return path;
	}

	function args(overrides: Partial<Args>): Args {
		return { messages: [], fileArgs: [], unknownFlags: new Map(), resumeFlags: [], diagnostics: [], ...overrides };
	}

	/** The session file `pi --fork <id>` picks when run in project A. */
	async function forkSource(id: string, sessionDir?: string): Promise<string | undefined> {
		const forked = await createSessionManager(args({ fork: id }), projectA, sessionDir, SettingsManager.inMemory());
		return forked.getHeader()?.parentSession;
	}

	/** The IDs of the sessions whose transcripts were parsed, in no particular order. */
	function recordParsedTranscripts(): () => string[] {
		const parse = vi.spyOn(JSON, "parse");
		return () => {
			const ids = parse.mock.calls.flatMap(([text]) => /transcript body of ([\w-]+)/.exec(text)?.[1] ?? []);
			return [...new Set(ids)].sort();
		};
	}

	it("opens a partial ID without parsing other transcripts", async () => {
		const target = writeSession(projectA, "aaa-target", 1);
		writeSession(projectA, "bbb-local", 2);
		writeSession(projectB, "aaa-foreign", 3);
		const parsedTranscripts = recordParsedTranscripts();

		const opened = await createSessionManager(
			args({ session: "aaa" }),
			projectA,
			undefined,
			SettingsManager.inMemory(),
		);

		expect(opened.getSessionFile()).toBe(target);
		expect(parsedTranscripts()).toEqual(["aaa-target"]);
	});

	it.each(["ccc-target", "ccc"])("finds %s in another project without parsing other transcripts", async (id) => {
		writeSession(projectA, "aaa-local", 1);
		writeSession(projectB, "bbb-foreign", 2);
		const target = writeSession(projectB, "ccc-target", 3);
		const parsedTranscripts = recordParsedTranscripts();

		expect(await forkSource(id)).toBe(target);
		expect(parsedTranscripts()).toEqual(["ccc-target"]);
	});

	it("rejects an unknown ID without parsing any transcript", async () => {
		writeSession(projectA, "aaa-local", 1);
		writeSession(projectB, "bbb-foreign", 2);
		const parsedTranscripts = recordParsedTranscripts();

		await expect(forkSource("unknown")).rejects.toThrow("exit:1");
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining("No session found matching 'unknown'"));
		expect(parsedTranscripts()).toEqual([]);
	});

	it("picks the most recently active match of an ambiguous prefix, parsing only the matches", async () => {
		writeSession(projectB, "aaa-1", 1);
		const latest = writeSession(projectB, "aaa-2", 9);
		writeSession(projectB, "aaa-3", 5);
		writeSession(projectB, "bbb-1", 20);
		const parsedTranscripts = recordParsedTranscripts();

		expect(await forkSource("aaa")).toBe(latest);
		expect(parsedTranscripts()).toEqual(["aaa-1", "aaa-2", "aaa-3"]);
	});

	it("prefers an exact ID in another project over a more recently active prefix match", async () => {
		writeSession(projectB, "aaa-longer", 9);
		writeSession(projectB, "aaa", 1, { file: "older-copy.jsonl" });
		const exact = writeSession(join(tempDir, "project-c"), "aaa", 5);

		expect(await forkSource("aaa")).toBe(exact);
	});

	it("prefers the project's own session in a shared custom session directory", async () => {
		const dir = join(tempDir, "sessions");
		const own = writeSession(projectA, "aaa-own", 1, { dir });
		const foreign = writeSession(projectB, "aaa-foreign", 9, { dir });

		expect(await forkSource("aaa", dir)).toBe(own);
		expect(await forkSource("aaa-f", dir)).toBe(foreign);
	});

	it("finds sessions whose header exceeds the discovery scan limit", async () => {
		const large = { metadata: "x".repeat(1024 * 1024) };
		const local = writeSession(projectA, "aaa-local", 1, { header: large });
		const foreign = writeSession(projectB, "bbb-foreign", 1, { header: large });

		expect(await forkSource("aaa-local")).toBe(local);
		expect(await forkSource("bbb")).toBe(foreign);
	});

	it("skips files that are not sessions", async () => {
		const target = writeSession(projectB, "aaa-target", 1);
		const dir = getDefaultSessionDir(projectB);
		writeFileSync(join(dir, "empty.jsonl"), "");
		writeFileSync(join(dir, "corrupt.jsonl"), "{not json\n");
		writeFileSync(join(dir, "no-header.jsonl"), '{"type":"message","id":"aaa"}\n');
		writeSession(projectB, "no-id", 1, { header: { id: undefined } });
		mkdirSync(join(dir, "directory.jsonl"));

		expect(await forkSource("aaa")).toBe(target);
	});
});
