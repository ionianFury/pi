/**
 * Session switches (/new, /resume, /fork) build a new resource loader. With a shared PackageWorkMemory they must
 * not repeat the package work of startup; /reload must.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { DefaultPackageManager, PackageWorkMemory, type ProgressEvent } from "../src/core/package-manager.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { allowNetwork } from "./test-network-env.ts";

/**
 * Stands in for npm and pnpm. It logs its arguments, and serves the packages of `registry.json` (name to version).
 * `global/` is the global root.
 */
const FAKE_NPM = `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const base = __dirname;
// Reading the settings ("config list") is not package work.
if (args[0] !== "config") fs.appendFileSync(path.join(base, "calls.log"), args.join(" ") + "\\n");
const registry = JSON.parse(fs.readFileSync(path.join(base, "registry.json"), "utf8"));
const globalRoot = path.join(base, "global");
const parse = (spec) => /^(.+?)(?:@(.+))?$/.exec(spec);
if (args[0] === "root") console.log(globalRoot);
else if (args[0] === "list") {
	const names = fs.existsSync(globalRoot) ? fs.readdirSync(globalRoot) : [];
	const dependencies = Object.fromEntries(names.map((name) => [name, { path: path.join(globalRoot, name) }]));
	console.log(JSON.stringify([{ dependencies }]));
} else {
	const name = parse(args[1])[1];
	const version = registry[name];
	if (!version) {
		console.error("404 " + name);
		process.exit(1);
	}
	if (args[0] === "view") console.log(JSON.stringify(version));
	else {
		const dir = path.join(args[args.indexOf("--prefix") + 1], "node_modules", name);
		fs.mkdirSync(path.join(dir, "extensions"), { recursive: true });
		fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version }));
		fs.writeFileSync(path.join(dir, "extensions", "index.ts"), "export default function() {}");
	}
}
`;

let tempDir: string;
let agentDir: string;
let projectDir: string;
let npmCommand: string[];

function setRegistry(packages: Record<string, string>): void {
	writeFileSync(join(tempDir, "registry.json"), JSON.stringify(packages));
}

function writeUserSettings(settings: { packages?: string[]; npmCommand?: string[] }): void {
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ npmCommand, ...settings }));
}

function writePackage(nodeModules: string, name: string, version: string): void {
	mkdirSync(join(nodeModules, name, "extensions"), { recursive: true });
	writeFileSync(join(nodeModules, name, "package.json"), JSON.stringify({ name, version }));
	writeFileSync(join(nodeModules, name, "extensions", "index.ts"), "export default function() {}");
}

/** Package manager calls since the last take, each as its first two arguments. */
function takeCalls(): string[] {
	const log = join(tempDir, "calls.log");
	if (!existsSync(log)) return [];
	const lines = readFileSync(log, "utf-8").trim().split("\n");
	rmSync(log);
	return lines.map((line) => line.split(" ").slice(0, 2).join(" "));
}

beforeEach(() => {
	allowNetwork();
	tempDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-session-switch-packages-")));
	agentDir = join(tempDir, "agent");
	projectDir = join(tempDir, "project");
	mkdirSync(agentDir);
	mkdirSync(projectDir);
	// Pi recognizes the package manager by the script's name.
	for (const name of ["npm", "pnpm"]) writeFileSync(join(tempDir, name), FAKE_NPM);
	npmCommand = [process.execPath, join(tempDir, "npm")];
	setRegistry({});
	writeUserSettings({});
});

afterEach(() => {
	rmSync(tempDir, { recursive: true, force: true });
});

describe("package work across session switches", () => {
	let memory: PackageWorkMemory;
	let events: ProgressEvent[];

	beforeEach(() => {
		memory = new PackageWorkMemory();
		events = [];
	});

	/** Do what startup and each session switch do: load resources with a new loader. */
	async function openSession(options: { sources?: string[]; cwd?: string } = {}): Promise<DefaultResourceLoader> {
		const cwd = options.cwd ?? projectDir;
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted: true }),
			additionalExtensionPaths: options.sources,
			packageCommandOutput: "capture",
			onPackageProgress: (event) => events.push(event),
			packageWorkMemory: memory,
		});
		await loader.reload();
		return loader;
	}

	const extensionPaths = (loader: DefaultResourceLoader) =>
		loader.getExtensions().extensions.map((extension) => extension.path);
	const warnings = (loader: DefaultResourceLoader) => loader.getExtensions().warnings ?? [];

	it("checks an unpinned temporary npm package at startup and /reload only", async () => {
		setRegistry({ ext: "1.0.0" });
		const sources = ["npm:ext"];
		await openSession({ sources });
		expect(takeCalls()).toEqual(["install ext"]);

		// A later process finds the package installed and looks for a newer version once.
		memory = new PackageWorkMemory();
		await openSession({ sources });
		expect(takeCalls()).toEqual(["view ext"]);
		setRegistry({ ext: "1.1.0" });
		await openSession({ sources });
		const loader = await openSession({ sources });
		expect(extensionPaths(loader)).toHaveLength(1);
		expect(takeCalls()).toEqual([]);

		await loader.reload();
		expect(takeCalls()).toEqual(["view ext", "install ext@latest"]);
		await openSession({ sources });
		expect(takeCalls()).toEqual([]);
	});

	it("does not repeat a temporary package check that failed", async () => {
		setRegistry({ ext: "1.0.0" });
		await openSession({ sources: ["npm:ext"] });
		setRegistry({});
		memory = new PackageWorkMemory();
		await openSession({ sources: ["npm:ext"] });
		takeCalls();

		const loader = await openSession({ sources: ["npm:ext"] });

		expect(takeCalls()).toEqual([]);
		expect(extensionPaths(loader)).toHaveLength(1);
	});

	it("tries a failed install again on /reload only, and keeps reporting it", async () => {
		writeUserSettings({ packages: ["npm:gone"] });
		const first = await openSession();
		expect(takeCalls()).toEqual(["root -g", "install gone"]);
		expect(warnings(first)).toHaveLength(1);

		setRegistry({ gone: "1.0.0" });
		const second = await openSession();
		expect(takeCalls()).toEqual([]);
		expect(warnings(second)).toEqual(warnings(first));

		await second.reload();
		expect(takeCalls()).toEqual(["root -g", "install gone"]);
		expect(warnings(second)).toEqual([]);
		expect(extensionPaths(second)).toHaveLength(1);
	});

	it.each([
		["the managed folder", () => join(agentDir, "npm", "node_modules")],
		["the global folder", () => join(tempDir, "global")],
	])("finds a package whose install failed when another process put it in %s", async (_name, nodeModules) => {
		writeUserSettings({ packages: ["npm:gone"] });
		await openSession();
		takeCalls();
		writePackage(nodeModules(), "gone", "1.0.0");

		const loader = await openSession();

		expect(extensionPaths(loader)).toEqual([join(nodeModules(), "gone", "extensions", "index.ts")]);
		expect(warnings(loader)).toEqual([]);
		expect(takeCalls()).toEqual([]);
	});

	it("installs what a changed settings file asks for", async () => {
		writeUserSettings({ packages: ["npm:gone"] });
		await openSession();
		takeCalls();
		setRegistry({ gone: "1.0.0", added: "1.0.0" });

		// Another source, another version of the failed one, and another npm command are all new work.
		writeUserSettings({ packages: ["npm:gone", "npm:added"] });
		expect(extensionPaths(await openSession())).toHaveLength(1);
		expect(takeCalls()).toEqual(["install added"]);
		writeUserSettings({ packages: ["npm:gone@1.0.0"] });
		expect(extensionPaths(await openSession())).toHaveLength(1);
		expect(takeCalls()).toEqual(["install gone@1.0.0"]);
		rmSync(join(agentDir, "npm"), { recursive: true });
		writeUserSettings({
			packages: ["npm:gone"],
			npmCommand: [process.execPath, "--no-warnings", join(tempDir, "npm")],
		});
		expect(extensionPaths(await openSession())).toHaveLength(1);
		expect(takeCalls()).toEqual(["root -g", "install gone"]);
	});

	it("installs the same project package in each project", async () => {
		const other = join(tempDir, "other");
		for (const dir of [projectDir, other]) {
			mkdirSync(join(dir, ".pi"), { recursive: true });
			writeFileSync(join(dir, ".pi", "settings.json"), JSON.stringify({ packages: ["npm:ext"] }));
		}
		expect(extensionPaths(await openSession())).toEqual([]);
		setRegistry({ ext: "1.0.0" });

		const loader = await openSession({ cwd: other });

		expect(extensionPaths(loader)).toEqual([
			join(other, ".pi", "npm", "node_modules", "ext", "extensions", "index.ts"),
		]);
	});

	it("does not install or look up the global root again with pnpm, and finds a new global package", async () => {
		npmCommand = [process.execPath, join(tempDir, "pnpm")];
		writeUserSettings({ packages: ["npm:gone"] });
		await openSession();
		expect(takeCalls()).toEqual(["list -g", "root -g", "install gone"]);

		await openSession();
		// pnpm's global folders are only known from its list, which is what finds a package added meanwhile.
		expect(takeCalls()).toEqual(["list -g"]);

		writePackage(join(tempDir, "global"), "gone", "1.0.0");
		expect(extensionPaths(await openSession())).toHaveLength(1);
	});

	it("fetches a temporary git package at startup and /reload only", async () => {
		const git = (cwd: string, ...args: string[]) => {
			const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
				cwd,
				encoding: "utf-8",
			});
			if (result.status !== 0) throw new Error(result.stderr);
		};
		const work = join(tempDir, "work");
		const bare = join(tempDir, "bare.git");
		const commit = (name: string) => {
			writeFileSync(join(work, "extensions", `${name}.ts`), "export default function() {}");
			git(work, "add", ".");
			git(work, "commit", "-m", name);
			git(work, "push", bare, "main");
		};
		mkdirSync(join(work, "extensions"), { recursive: true });
		git(tempDir, "init", "--bare", "--initial-branch=main", bare);
		git(work, "init", "--initial-branch=main");
		vi.stubEnv("GIT_CONFIG_COUNT", "1");
		vi.stubEnv("GIT_CONFIG_KEY_0", `url.${pathToFileURL(bare).href}.insteadOf`);
		vi.stubEnv("GIT_CONFIG_VALUE_0", "https://example.com/test/extension");
		const sources = ["git:example.com/test/extension"];
		const gitActions = () =>
			events
				.splice(0)
				.filter((event) => event.type === "start")
				.map((event) => event.action);
		commit("one");
		expect(extensionPaths(await openSession({ sources }))).toHaveLength(1);
		expect(gitActions()).toEqual(["install"]);
		commit("two");

		const loader = await openSession({ sources });
		expect(extensionPaths(loader)).toHaveLength(1);
		expect(gitActions()).toEqual([]);

		await loader.reload();
		expect(extensionPaths(loader)).toHaveLength(2);
		expect(gitActions()).toEqual(["pull"]);
	});

	it("shares nothing between loaders that were not given a memory", async () => {
		writeUserSettings({ packages: ["npm:gone"] });
		const load = async () => {
			const loader = new DefaultResourceLoader({ cwd: projectDir, agentDir, packageCommandOutput: "capture" });
			await loader.reload();
			return loader;
		};
		expect(extensionPaths(await load())).toEqual([]);
		setRegistry({ gone: "1.0.0" });

		expect(extensionPaths(await load())).toHaveLength(1);
	});

	it("does not affect install(), update() and remove()", async () => {
		writeUserSettings({ packages: ["npm:gone"] });
		await openSession();
		setRegistry({ gone: "1.0.0" });
		takeCalls();
		const manager = new DefaultPackageManager({
			cwd: projectDir,
			agentDir,
			settingsManager: SettingsManager.create(projectDir, agentDir),
			commandOutput: "capture",
			workMemory: memory,
		});

		await manager.install("npm:gone");
		await manager.update();
		await manager.remove("npm:gone");

		expect(takeCalls()).toEqual(["install gone", "view gone", "uninstall gone"]);
	});
});

describe("package work across session switches of the CLI", () => {
	const cliPath = resolve(__dirname, "../src/cli.ts");
	// --import takes a module specifier, not a filesystem path.
	const sourceResolverUrl = pathToFileURL(resolve(__dirname, "../src/experimental/source-resolver.ts")).href;

	it("installs nothing on new_session, and tries again on reload", async () => {
		writeUserSettings({ packages: ["npm:gone"] });
		const extension = join(tempDir, "reload.ts");
		writeFileSync(
			extension,
			`export default function (pi) {
				pi.registerCommand("reload-now", { description: "", handler: async (_args, ctx) => ctx.reload() });
			}`,
		);
		const args = ["--import", sourceResolverUrl, cliPath, "--mode", "rpc", "--no-session", "-e", extension];
		const child = spawn(process.execPath, args, {
			cwd: projectDir,
			env: { ...process.env, HOME: tempDir, [ENV_AGENT_DIR]: agentDir, PI_SKIP_VERSION_CHECK: "1" },
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stderr = "";
		child.stderr.on("data", (chunk) => {
			stderr += chunk.toString();
		});
		const exited = new Promise<void>((resolvePromise) => child.once("close", () => resolvePromise()));
		const responses = new Map<string, () => void>();
		createInterface({ input: child.stdout }).on("line", (line) => {
			const message = JSON.parse(line) as { type: string; id?: string };
			if (message.type === "response" && message.id) responses.get(message.id)?.();
		});
		const request = (id: string, command: { type: string; message?: string }) =>
			new Promise<void>((resolvePromise, reject) => {
				responses.set(id, resolvePromise);
				void exited.then(() => reject(new Error(`RPC process exited early. stderr:\n${stderr}`)));
				child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
			});
		try {
			await request("start", { type: "get_state" });
			expect(takeCalls()).toEqual(["root -g", "install gone"]);
			// The second one is sent while the first is still switching.
			await Promise.all([request("new1", { type: "new_session" }), request("new2", { type: "new_session" })]);
			expect(takeCalls()).toEqual([]);
			await request("reload", { type: "prompt", message: "/reload-now" });
			expect(takeCalls()).toEqual(["root -g", "install gone"]);
		} finally {
			child.stdin.end();
			await exited;
		}
	}, 60_000);
});
