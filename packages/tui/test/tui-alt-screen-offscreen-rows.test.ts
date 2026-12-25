import assert from "node:assert";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { MouseRegion } from "../src/components/mouse-region.ts";
import { ScrollView } from "../src/components/scroll-view.ts";
import { Text } from "../src/components/text.ts";
import type { LayoutFrame } from "../src/layout.ts";
import { encodeKitty, registerKittyImageMetadata } from "../src/terminal-image.ts";
import { type Component, Container } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { stripTerminalSequences } from "../src/utils.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const WORDS = "one two three four five six seven eight";
const ROWS = 6;

/** The clock the renderer reads. Building a message moves it past a slice's time, so one slice renders one message. */
let now = 0;
/** Stands for the theme: read when a message is built. */
let marker = "*";
/** Every message build, in order. */
let builds: string[] = [];

/** A tool row or answer: builds its lines on the first render after a change, and wraps them to the width. */
class Message implements Component {
	readonly name: string;
	expanded = false;
	details = 9;
	/** Details shown while collapsed: the last ones, like a bash result. */
	preview = 0;
	/** Whether every other detail is blank, and a blank row ends the message, like the padding of a tool row. */
	blankRows = false;
	private cache?: { width: number; lines: readonly string[] };

	constructor(name: string) {
		this.name = name;
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		this.cache = undefined;
	}

	/** What the message shows, computed without touching its cache or the build record. */
	linesAt(width: number): readonly string[] {
		const all = Array.from({ length: this.details }, (_, i) =>
			this.blankRows && i % 2 ? "" : `${this.name} detail ${i}`,
		);
		const details = this.expanded ? all : all.slice(all.length - this.preview);
		const end = this.blankRows ? [""] : [];
		return new Text([`${marker}${this.name} ${WORDS}`, ...details, ...end].join("\n"), 0, 0).render(width);
	}

	render(width: number): readonly string[] {
		if (this.cache?.width !== width) {
			now += 20;
			builds.push(this.name);
			this.cache = { width, lines: this.linesAt(width) };
		}
		return this.cache.lines;
	}

	invalidate(): void {
		this.cache = undefined;
	}
}

/** A fullscreen chat of messages, with a header above it. */
class Transcript {
	readonly terminal: VirtualTerminal;
	readonly copied: string[] = [];
	readonly tui: TuiAltScreen;
	readonly chat = new Container();
	readonly header = new Container();
	readonly messages: Message[] = [];
	readonly view: ScrollView;

	constructor(count = 60, rows = ROWS) {
		this.terminal = new VirtualTerminal(40, rows);
		this.tui = new TuiAltScreen(this.terminal, undefined, undefined, {
			copySelection: async (text) => {
				this.copied.push(text);
				return true;
			},
		});
		this.header.addChild(new Text("header", 0, 0));
		for (let index = 0; index < count; index++) this.add(`m${index}`);
		const document = new Container();
		document.addChild(this.header);
		document.addChild(this.chat);
		this.view = new ScrollView(document, { follow: "end", primary: true });
		this.tui.setLayoutRoot(this.view);
	}

	add(name: string): Message {
		const message = new Message(name);
		this.messages.push(message);
		this.chat.addChild(message);
		return message;
	}

	/** Start with every message rendered, and forget the builds of that. */
	async start(): Promise<void> {
		this.tui.start();
		this.tui.renderNow();
		await this.settle();
		builds = [];
	}

	expandAll(expanded: boolean): void {
		for (const message of this.messages) message.setExpanded(expanded);
		this.chat.markChildrenChanged();
	}

	get layout(): LayoutFrame {
		return (this.tui as unknown as { currentLayout: LayoutFrame }).currentLayout;
	}

	get isComplete(): boolean {
		return this.layout.deferred.length === 0;
	}

	/** Let the renderer do its background work until no message is left. */
	async settle(): Promise<void> {
		for (let turn = 0; turn < 2000 && !this.isComplete; turn++) await slice();
		this.tui.renderNow();
		assert.ok(this.isComplete);
	}

	documentLines(): string[] {
		return ["header", ...this.messages.flatMap((message) => message.linesAt(this.terminal.columns))].map(clean);
	}

	screen(): string[] {
		return this.tui.getScreenLines().map(clean);
	}

	/** The screen shows real rows: those of the full document around the message at its top. */
	assertScreenIsReal(): void {
		const screen = this.screen();
		const all = this.documentLines().join("\n");
		assert.ok(`\n${all}\n`.includes(`\n${screen.join("\n")}\n`), `not in the document:\n${screen.join("\n")}`);
	}

	/** Everything is as if the document had been rendered in full. */
	assertComplete(): void {
		assert.ok(this.isComplete);
		const lines = this.documentLines();
		assert.deepStrictEqual(this.contentLines(), lines);
		const top = this.view.scrollTop;
		assert.deepStrictEqual(this.screen(), lines.slice(top, top + ROWS));
	}

	contentLines(): string[] {
		return (this.layout.root.scrollContentLines ?? []).map(clean);
	}
}

function clean(line: string): string {
	return stripTerminalSequences(line).trimEnd();
}

/** One turn of the event loop: runs one background slice. */
function slice(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

describe("TuiAltScreen offscreen rows", () => {
	let transcript: Transcript;

	beforeEach(async () => {
		now = 0;
		marker = "*";
		mock.method(performance, "now", () => now);
		transcript = new Transcript();
		await transcript.start();
	});

	afterEach(() => {
		transcript.tui.stop();
		mock.restoreAll();
	});

	it("renders the screen first and the rest later, each message once", async () => {
		transcript.expandAll(true);
		transcript.tui.renderNow();

		// Two screens of 10-row messages, not all 60.
		assert.deepStrictEqual(builds, ["m59", "m58"]);
		assert.deepStrictEqual(transcript.screen(), transcript.documentLines().slice(-ROWS));
		assert.strictEqual(transcript.isComplete, false);

		await transcript.settle();
		transcript.assertComplete();
		assert.strictEqual(builds.length, 60);
		assert.strictEqual(new Set(builds).size, 60);
	});

	it("renders one message per slice when a message takes longer than a slice", async () => {
		transcript.expandAll(true);
		transcript.tui.renderNow();
		await slice();
		assert.strictEqual(builds.length, 3);
		await slice();
		assert.strictEqual(builds.length, 4);
	});

	it("renders the first screen of a new transcript first", () => {
		const first = new Transcript();
		builds = [];
		first.tui.start();
		first.tui.renderNow();
		assert.ok(builds.length < 20, `${builds.length} messages rendered`);
		assert.deepStrictEqual(first.screen(), first.documentLines().slice(-ROWS));
		first.tui.stop();
	});

	it("renders a short transcript in one frame", () => {
		const short = new Transcript(4);
		short.tui.start();
		short.tui.renderNow();
		short.assertComplete();
		short.tui.stop();
	});

	it("keeps ordinary changes in the frame that shows them", () => {
		transcript.messages[3]!.setExpanded(true);
		transcript.add("new");
		transcript.tui.renderNow();
		transcript.assertComplete();
		assert.deepStrictEqual(builds, ["m3", "new"]);
	});

	it("keeps the row at the top in place while the rows above it get their real height", async () => {
		transcript.tui.scrollBy(-40);
		transcript.tui.renderNow();
		const before = transcript.screen();
		const top = transcript.view.scrollTop;

		transcript.expandAll(true);
		transcript.tui.renderNow();
		assert.ok(builds.length < 10, `${builds.length} messages rendered`);
		const expanded = transcript.screen();
		assert.strictEqual(expanded[0], before[0]);
		while (!transcript.isComplete) {
			await slice();
			transcript.tui.renderNow();
			assert.deepStrictEqual(transcript.screen(), expanded);
		}
		transcript.assertComplete();
		assert.ok(transcript.view.scrollTop > top);

		// Collapsing again returns to the row the reader started from.
		transcript.expandAll(false);
		transcript.tui.renderNow();
		assert.deepStrictEqual(transcript.screen(), before);
		await transcript.settle();
		transcript.assertComplete();
		assert.deepStrictEqual(transcript.screen(), before);
		assert.strictEqual(transcript.view.scrollTop, top);
	});

	it("keeps a row in place that a collapsed message shows from the end of its output", async () => {
		const message = transcript.messages[30]!;
		message.preview = 3;
		message.setExpanded(false);
		transcript.tui.renderNow();
		transcript.view.scrollTo(transcript.contentLines().indexOf("m30 detail 7"));
		transcript.tui.renderNow();
		for (const expanded of [true, false]) {
			transcript.expandAll(expanded);
			transcript.tui.renderNow();
			assert.strictEqual(transcript.screen()[0], "m30 detail 7");
			await transcript.settle();
			transcript.assertComplete();
			assert.strictEqual(transcript.screen()[0], "m30 detail 7");
		}
	});

	it("keeps the blank row at the end of a message in place when blank rows appear above it", async () => {
		const message = transcript.messages[30]!;
		message.blankRows = true;
		message.setExpanded(false);
		transcript.tui.renderNow();
		transcript.view.scrollTo(transcript.contentLines().indexOf("*m31 one two three four five six seven") - 1);
		transcript.tui.renderNow();
		const before = transcript.screen().slice(0, 3);
		assert.strictEqual(before[0], "");
		for (const expanded of [true, false]) {
			transcript.expandAll(expanded);
			transcript.tui.renderNow();
			assert.deepStrictEqual(transcript.screen().slice(0, 3), before);
			await transcript.settle();
			transcript.assertComplete();
			assert.deepStrictEqual(transcript.screen().slice(0, 3), before);
		}
	});

	it("keeps the place in a message whose content was replaced", async () => {
		const nested = new Container();
		nested.addChild(new Text("old 1\nold 2\nold 3", 0, 0));
		transcript.chat.children.splice(30, 0, nested);
		transcript.tui.renderNow();
		const row = transcript.contentLines().indexOf("old 2");
		transcript.view.scrollTo(row);
		transcript.tui.renderNow();
		assert.strictEqual(transcript.screen()[0], "old 2");

		nested.clear();
		nested.addChild(new Text("new 1\nnew 2\nnew 3", 0, 0));
		transcript.expandAll(true);
		transcript.tui.renderNow();
		assert.strictEqual(transcript.isComplete, false);
		assert.strictEqual(transcript.screen()[0], "new 2");
		await transcript.settle();
		assert.strictEqual(transcript.screen()[0], "new 2");
	});

	it("scrolls through real rows while messages are put off", async () => {
		transcript.expandAll(true);
		transcript.tui.renderNow();
		// From the end up: every step shows the rows right above the ones before.
		for (let scrolled = 4; scrolled <= 60; scrolled += 4) {
			transcript.tui.scrollBy(-4);
			transcript.tui.renderNow();
			const lines = transcript.documentLines();
			assert.deepStrictEqual(
				transcript.screen(),
				lines.slice(lines.length - ROWS - scrolled, lines.length - scrolled),
			);
		}
		assert.strictEqual(transcript.isComplete, false);
		await transcript.settle();
		transcript.assertComplete();
	});

	it("scrolls past rows put off by their real number", () => {
		transcript.expandAll(true);
		transcript.tui.renderNow();
		transcript.tui.scrollBy(-300);
		transcript.tui.renderNow();
		const lines = transcript.documentLines();
		assert.deepStrictEqual(transcript.screen(), lines.slice(lines.length - ROWS - 300, lines.length - 300));
	});

	it("jumps to the start and back to the end while messages are put off", async () => {
		transcript.expandAll(true);
		transcript.tui.renderNow();
		transcript.tui.scrollToTop();
		transcript.tui.renderNow();
		assert.deepStrictEqual(transcript.screen(), transcript.documentLines().slice(0, ROWS));

		transcript.expandAll(false);
		transcript.tui.renderNow();
		transcript.tui.scrollToBottom();
		transcript.tui.renderNow();
		assert.deepStrictEqual(transcript.screen(), transcript.documentLines().slice(-ROWS));
		await transcript.settle();
		transcript.assertComplete();
		assert.strictEqual(transcript.tui.isFollowingOutput, true);
	});

	it("searches the whole document", () => {
		transcript.expandAll(true);
		transcript.tui.renderNow();
		transcript.terminal.sendInput("\x1b[102;6u");
		transcript.terminal.sendInput("m7 detail 4");
		transcript.tui.renderNow();
		assert.ok(transcript.isComplete);
		const screen = transcript.screen();
		assert.ok(screen.some((line) => line.includes("1/1")));
		assert.strictEqual(screen[0], "m7 detail 2");

		// A change while the search is open is rendered in full, so its matches stay complete.
		transcript.expandAll(false);
		transcript.tui.renderNow();
		assert.ok(transcript.isComplete);
	});

	it("jumps to a prompt above rows put off", () => {
		transcript.chat.children.splice(5, 0, new Text(`${OSC133_ZONE_START}prompt`, 0, 0));
		transcript.expandAll(true);
		transcript.tui.renderNow();
		assert.strictEqual(transcript.isComplete, false);
		transcript.terminal.sendInput("\x1b[1;6A");
		transcript.tui.renderNow();
		assert.strictEqual(transcript.screen()[0], "prompt");
	});

	it("selects and copies the text under the pointer", async () => {
		transcript.expandAll(true);
		transcript.tui.renderNow();
		transcript.tui.scrollBy(-3);
		transcript.tui.renderNow();
		const screen = transcript.screen();
		transcript.terminal.sendInput("\x1b[<0;1;2M");
		transcript.terminal.sendInput("\x1b[<32;40;4M");
		transcript.terminal.sendInput("\x1b[<0;40;4m");
		assert.deepStrictEqual(transcript.copied, [screen.slice(1, 4).join("\n")]);

		// The selection stays, and holds rows of the document: the next change is rendered in full.
		transcript.expandAll(false);
		transcript.tui.renderNow();
		assert.ok(transcript.isComplete);
	});

	it("drags the scrollbar over the real document", () => {
		transcript.view.setScrollbar("auto");
		transcript.tui.scrollBy(-3);
		transcript.tui.renderNow();
		transcript.expandAll(true);
		transcript.tui.renderNow();
		assert.strictEqual(transcript.isComplete, false);
		transcript.terminal.sendInput("\x1b[<0;40;1M");
		transcript.terminal.sendInput("\x1b[<32;40;3M");
		transcript.tui.renderNow();
		assert.ok(transcript.isComplete);
		const lines = transcript.documentLines();
		// The third of five rows the two-row thumb can take.
		assert.strictEqual(transcript.view.scrollTop, Math.round((1 / 4) * (lines.length - ROWS)));
		transcript.terminal.sendInput("\x1b[<0;40;3m");
	});

	it("grabs a thumb that shrinks to its real size without a jump", async () => {
		const rows = 40;
		transcript.tui.stop();
		transcript = new Transcript(160, rows);
		transcript.view.setScrollbar("always");
		await transcript.start();
		transcript.expandAll(true);
		transcript.tui.renderNow();
		assert.strictEqual(transcript.isComplete, false);
		// The bottom row of the thumb, then one row up.
		transcript.terminal.sendInput(`\x1b[<0;40;${rows}M`);
		const maxScrollTop = transcript.documentLines().length - rows;
		assert.strictEqual(transcript.view.scrollTop, maxScrollTop);
		transcript.terminal.sendInput(`\x1b[<32;40;${rows - 1}M`);
		const thumbRows = rows - 2;
		assert.strictEqual(transcript.view.scrollTop, Math.round(((thumbRows - 1) / thumbRows) * maxScrollTop));
		transcript.terminal.sendInput(`\x1b[<0;40;${rows - 1}m`);
	});

	it("clicks a message while others are put off", async () => {
		const clicked = transcript.messages[59]!;
		transcript.chat.children[59] = new MouseRegion(clicked, (event) => {
			if (event.type !== "click") return undefined;
			clicked.setExpanded(!clicked.expanded);
			return { handled: true };
		});
		transcript.expandAll(true);
		transcript.tui.renderNow();
		assert.strictEqual(transcript.isComplete, false);
		transcript.terminal.sendInput("\x1b[<0;2;6M");
		transcript.terminal.sendInput("\x1b[<0;2;6m");
		transcript.tui.renderNow();
		assert.strictEqual(clicked.expanded, false);
		await transcript.settle();
		assert.deepStrictEqual(transcript.contentLines(), transcript.documentLines());
	});

	it("shows new and growing messages while others are put off", async () => {
		transcript.expandAll(true);
		transcript.tui.renderNow();
		await slice();
		const streaming = transcript.add("streaming");
		transcript.tui.renderNow();
		assert.deepStrictEqual(transcript.screen(), transcript.documentLines().slice(-ROWS));
		streaming.setExpanded(true);
		transcript.tui.renderNow();
		assert.deepStrictEqual(transcript.screen(), transcript.documentLines().slice(-ROWS));
		assert.strictEqual(transcript.isComplete, false);
		await transcript.settle();
		transcript.assertComplete();
		assert.strictEqual(builds.filter((name) => name !== "streaming").length, 60);
	});

	it("starts over for a second change", async () => {
		transcript.expandAll(true);
		transcript.tui.renderNow();
		for (let turn = 0; turn < 5; turn++) await slice();
		transcript.expandAll(false);
		transcript.tui.renderNow();
		assert.deepStrictEqual(transcript.screen(), transcript.documentLines().slice(-ROWS));
		await transcript.settle();
		transcript.assertComplete();
	});

	it("takes the new theme into messages put off and into those rendered before it", async () => {
		transcript.expandAll(true);
		transcript.tui.renderNow();
		for (let turn = 0; turn < 5; turn++) await slice();
		marker = "#";
		transcript.tui.invalidate();
		transcript.tui.renderNow();
		assert.strictEqual(transcript.isComplete, false);
		await transcript.settle();
		transcript.assertComplete();
		assert.ok(transcript.contentLines().includes("#m0 one two three four five six seven"));
	});

	it("keeps the place through a drag over many widths", async () => {
		transcript.tui.scrollBy(-40);
		transcript.tui.renderNow();
		const top = transcript.screen()[0]!;
		builds = [];
		for (let columns = 39; columns >= 12; columns--) {
			transcript.terminal.resize(columns, ROWS);
			transcript.tui.renderNow();
			transcript.assertScreenIsReal();
			await slice();
		}
		assert.ok(builds.length < 28 * 20, `${builds.length} messages rendered for 28 widths`);
		assert.ok(transcript.screen()[0]!.startsWith(top.split(" ")[0]!));
		transcript.terminal.resize(40, ROWS);
		await transcript.settle();
		transcript.assertComplete();
		assert.strictEqual(transcript.screen()[0], top);
	});

	it("crops a Kitty image whose first row is above the screen", async () => {
		const imageId = 9549;
		const image = encodeKitty("AAAA", { columns: 2, rows: 5, imageId, moveCursor: false });
		registerKittyImageMetadata({ imageId, columns: 2, rows: 5, widthPx: 100, heightPx: 100 });
		transcript.chat.addChild({ render: () => [image, "", "", "", ""], invalidate: () => {} });
		transcript.chat.addChild(new Text("after 1\nafter 2\nafter 3", 0, 0));
		transcript.expandAll(true);
		transcript.tui.renderNow();
		const cropped = transcript.tui.getScreenLines()[0]!;
		assert.ok(cropped.includes(`i=${imageId}`) && cropped.includes("y=40,h=60,r=3"));
		await transcript.settle();
		assert.strictEqual(transcript.tui.getScreenLines()[0], cropped);
	});

	it("stops with the messages put off: removed ones, and all of them after stop()", async () => {
		transcript.expandAll(true);
		transcript.tui.renderNow();
		builds = [];
		transcript.chat.clear();
		for (let turn = 0; turn < 70; turn++) await slice();
		assert.deepStrictEqual(builds, []);

		for (const message of transcript.messages) transcript.chat.addChild(message);
		transcript.chat.markChildrenChanged();
		transcript.tui.renderNow();
		assert.strictEqual(transcript.isComplete, false);
		transcript.tui.stop({ preserveScreen: true });
		builds = [];
		for (let turn = 0; turn < 5; turn++) await slice();
		assert.deepStrictEqual(builds, []);
	});

	it("prints the full document when it stops", async () => {
		transcript.expandAll(true);
		transcript.tui.renderNow();
		transcript.tui.stop();
		await transcript.terminal.flush();
		const printed = transcript.terminal.getScrollBuffer().map((line) => line.trimEnd());
		assert.deepStrictEqual(printed.slice(0, transcript.documentLines().length), transcript.documentLines());
	});

	it("ends every mix of changes and scrolling with the full document", async () => {
		let seed = 1;
		const random = (count: number) => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return (seed >> 8) % count;
		};
		for (let step = 0; step < 400; step++) {
			switch (random(9)) {
				case 0:
				case 1:
					transcript.expandAll(random(2) === 0);
					break;
				case 2:
					transcript.terminal.resize(15 + random(30), ROWS);
					break;
				case 3:
					transcript.tui.scrollBy(random(40) - 20);
					break;
				case 4:
					transcript.tui.scrollBy(random(1000) - 500);
					break;
				case 5:
					transcript.tui.invalidate();
					break;
				case 6:
					transcript.messages[random(transcript.messages.length)]!.setExpanded(random(2) === 0);
					break;
				case 7:
					transcript.add(`added${step}`).details = random(12);
					break;
				case 8:
					transcript.tui.scrollToBottom();
					break;
			}
			transcript.tui.renderNow();
			transcript.assertScreenIsReal();
			if (random(4) === 0) {
				const before = transcript.screen();
				await transcript.settle();
				transcript.assertComplete();
				assert.deepStrictEqual(transcript.screen(), before);
			}
			for (let turn = random(6); turn > 0; turn--) await slice();
		}
	});
});

describe("TuiMainScreen after a change to every message", () => {
	it("renders the whole document in one frame", async () => {
		const terminal = new VirtualTerminal(40, ROWS);
		const tui = new TuiMainScreen(terminal);
		const chat = new Container();
		const messages = Array.from({ length: 60 }, (_, index) => new Message(`m${index}`));
		for (const message of messages) chat.addChild(message);
		tui.addChild(chat);
		tui.start();
		tui.renderNow();
		builds = [];
		for (const message of messages) message.setExpanded(true);
		chat.markChildrenChanged();
		tui.renderNow();
		assert.strictEqual(builds.length, 60);
		await terminal.flush();
		const lines = messages.flatMap((message) => message.linesAt(40)).map(clean);
		const written = terminal.getScrollBuffer().map((line) => line.trimEnd());
		assert.deepStrictEqual(written.slice(-lines.length), lines);
		tui.stop();
	});
});
