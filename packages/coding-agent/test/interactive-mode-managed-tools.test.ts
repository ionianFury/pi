import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseStep, fauxAssistantMessage, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../src/core/agent-session-runtime.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { CustomEditor, type ExtensionFactory } from "../src/index.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import type { ToolStatus } from "../src/utils/tools-manager.ts";

type Tool = "fd" | "rg";
interface Download {
	onStatus: (status: ToolStatus) => void;
	/** Ends the download: with the tool's path, or undefined after a failure. */
	finish: (toolPath: string | undefined) => void;
}

const mocks = vi.hoisted(() => ({ downloads: new Map<Tool, Download>() }));

// fd and rg are missing, and each download runs until the test ends it.
vi.mock("../src/utils/tools-manager.ts", () => ({
	getToolPath: () => null,
	ensureTool: (tool: Tool, onStatus: Download["onStatus"]) => {
		onStatus({ type: "info", message: `${tool} not found. Downloading...` });
		return new Promise<string | undefined>((finish) => mocks.downloads.set(tool, { onStatus, finish }));
	},
}));

function download(tool: Tool): Download {
	const running = mocks.downloads.get(tool);
	if (!running) throw new Error(`No ${tool} download was started`);
	return running;
}

describe("InteractiveMode while fd and rg download", () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	beforeEach(() => mocks.downloads.clear());
	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	async function startMode(responses: FauxResponseStep[], extension: ExtensionFactory = () => {}) {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-managed-tools-"));
		vi.stubEnv("PI_CODING_AGENT_DIR", tempDir);
		const cwd = join(tempDir, "project");
		mkdirSync(cwd);
		const faux = registerFauxProvider();
		faux.setResponses(responses);
		const model = faux.getModel();
		const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
			const services = await createAgentSessionServices({
				cwd,
				agentDir: tempDir,
				resourceLoaderOptions: {
					extensionFactories: [
						(pi) => {
							pi.registerProvider(model.provider, {
								baseUrl: model.baseUrl,
								apiKey: "faux-key",
								api: faux.api,
								models: [model],
							});
						},
						extension,
					],
				},
			});
			return {
				...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model })),
				services,
				diagnostics: services.diagnostics,
			};
		};
		const runtime = await createAgentSessionRuntime(createRuntime, {
			cwd,
			agentDir: tempDir,
			sessionManager: SessionManager.inMemory(cwd),
		});
		const terminal = new VirtualTerminal(100, 50);
		const mode = new InteractiveMode(runtime, { terminal, tuiMode: "regular" });
		cleanups.push(async () => {
			mode.stop();
			await runtime.dispose();
			faux.unregister();
			rmSync(tempDir, { recursive: true, force: true });
		});
		void mode.run();

		const screen = async () => {
			await terminal.waitForRender();
			return terminal.getScrollBuffer().join("\n");
		};
		const waitForText = (text: string) =>
			vi.waitFor(async () => expect(await screen()).toContain(text), { timeout: 10_000 });
		await vi.waitFor(() => expect(mocks.downloads.size).toBe(2), { timeout: 10_000 });
		return { terminal, runtime, tempDir, screen, waitForText };
	}

	it("answers a prompt before the downloads end", async () => {
		const { terminal, waitForText } = await startMode([fauxAssistantMessage("the answer")]);

		terminal.sendInput("early prompt");
		terminal.sendInput("\r");

		await waitForText("the answer");
		await waitForText("rg not found. Downloading...");
	});

	it("keeps status lines below a running answer and above the next prompt", async () => {
		const { terminal, screen, waitForText } = await startMode([
			async () => {
				download("fd").onStatus({ type: "info", message: "fd installed" });
				download("fd").finish("/unused/fd");
				download("rg").onStatus({ type: "warning", message: "rg failed" });
				download("rg").finish(undefined);
				return fauxAssistantMessage("first answer");
			},
			fauxAssistantMessage("second answer"),
		]);
		const expectInOrder = (text: string, parts: string[]) => {
			const positions = parts.map((part) => text.indexOf(part));
			expect(positions).not.toContain(-1);
			expect(positions).toEqual([...positions].sort((a, b) => a - b));
		};

		terminal.sendInput("first prompt");
		terminal.sendInput("\r");
		await waitForText("first answer");
		expectInOrder(await screen(), ["first prompt", "first answer", "fd installed", "Warning: rg failed"]);
		expect(await screen()).not.toContain("Downloading...");

		terminal.sendInput("second prompt");
		terminal.sendInput("\r");
		await waitForText("second answer");
		expectInOrder(await screen(), ["first answer", "Warning: rg failed", "second prompt", "second answer"]);
	});

	// The fd stand-in is a shell script.
	it.skipIf(process.platform === "win32")("completes @ files in an extension's editor once fd arrives", async () => {
		const { terminal, tempDir, screen, waitForText } = await startMode([], (pi) => {
			pi.on("session_start", (_event, ctx) => {
				ctx.ui.setEditorComponent((tui, theme, keybindings) => new CustomEditor(tui, theme, keybindings));
				ctx.ui.setStatus("test", "editor replaced");
			});
		});
		await waitForText("editor replaced");
		terminal.sendInput("@");
		terminal.sendInput("n");
		expect(await screen()).not.toContain("notes-found-by-fd.txt");

		const fdPath = join(tempDir, "fd");
		writeFileSync(fdPath, "#!/bin/sh\necho notes-found-by-fd.txt\n", { mode: 0o755 });
		download("fd").finish(fdPath);
		await vi.waitFor(async () => {
			terminal.sendInput("\x7f");
			terminal.sendInput("n");
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(await screen()).toContain("notes-found-by-fd.txt");
		}, 10_000);
	});

	it("survives a session switch during the downloads", async () => {
		const { terminal, runtime, waitForText } = await startMode([fauxAssistantMessage("answer in the new session")]);
		await runtime.newSession();
		download("fd").finish("/unused/fd");
		download("rg").finish("/unused/rg");

		terminal.sendInput("prompt");
		terminal.sendInput("\r");
		await waitForText("answer in the new session");
	});
});
