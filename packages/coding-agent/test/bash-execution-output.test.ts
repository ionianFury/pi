/**
 * BashExecutionComponent shows the same rows as truncateTail over the whole output, without scanning the whole output:
 * chunks that arrive between two frames cost one rebuild, and a rebuild reads only the end of the output.
 */
import type { TUI } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { truncateTail } from "../src/core/tools/truncate.ts";
import { BashExecutionComponent } from "../src/modes/interactive/components/bash-execution.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const ui = { requestRender: () => {} } as unknown as TUI;
const WIDTH = 100;

function createComponent(expanded = false): BashExecutionComponent {
	const component = new BashExecutionComponent("build", ui);
	component.setExpanded(expanded);
	return component;
}

function appendInChunks(component: BashExecutionComponent, output: string, chunkLength: number): void {
	for (let index = 0; index < output.length; index += chunkLength) {
		component.appendOutput(output.slice(index, index + chunkLength));
	}
}

/** Rows without the spinner, whose frame depends on time. */
function rows(component: BashExecutionComponent): string[] {
	return component.render(WIDTH).filter((row) => !row.includes("Running..."));
}

/** Characters whose bytes are counted while `run` executes: what truncateTail scans. */
function countScannedCharacters(run: () => void): number {
	const byteLength = vi.spyOn(Buffer, "byteLength");
	try {
		run();
		return byteLength.mock.calls.reduce(
			(total, [value]) => total + (typeof value === "string" ? value.length : 0),
			0,
		);
	} finally {
		byteLength.mockRestore();
	}
}

describe("BashExecutionComponent output", () => {
	beforeAll(() => {
		initTheme("dark", false);
	});

	it("does not scan output as chunks arrive, only when a frame is rendered", () => {
		const component = createComponent();
		expect(countScannedCharacters(() => appendInChunks(component, "row\n".repeat(100_000), 1000))).toBe(0);
		expect(countScannedCharacters(() => component.render(WIDTH))).toBeGreaterThan(0);
		// Nothing new arrived, so the next frame reuses the rows.
		expect(countScannedCharacters(() => component.render(WIDTH))).toBe(0);
		component.setComplete(0, false);
	});

	it.each([
		["lines", "a line of build output\n"],
		["one endless line", "no newline "],
	])("scans a bounded amount per chunk and frame, however long the output is: %s", (_name, text) => {
		const component = createComponent();
		appendInChunks(component, text.repeat(Math.ceil(4_000_000 / text.length)), 100_000);
		for (let frame = 0; frame < 20; frame++) {
			const scanned = countScannedCharacters(() => {
				component.appendOutput(text.repeat(1000));
				component.render(WIDTH);
			});
			// The end of the output is counted as a whole, by line, and once more after it is cut to 50 KB.
			expect(scanned).toBeLessThan(1_000_000);
		}
		component.setComplete(0, false);
	});

	const spaces = " ".repeat(250_000);
	it.each<[string, string]>([
		["empty", ""],
		["short", "a\nb\n"],
		["exactly the line limit", "q\n".repeat(2000)],
		["one line over the limit", "q\n".repeat(2001)],
		["exactly the byte limit", "z".repeat(50 * 1024)],
		["one byte over the limit", "z".repeat(50 * 1024 + 1)],
		["many long lines", `${"w".repeat(300)}\n`.repeat(3000)],
		["multi-byte lines", "é漢字🙂 text\n".repeat(30_000)],
		["one long multi-byte line", `a${"🙂漢".repeat(120_000)}`],
		["one long line, then blank lines", `${"z".repeat(500_000)}\n\n\n`],
		// One chunk of this many lines used to exceed the argument limit of push(...lines).
		["blank lines", "\n".repeat(500_000)],
		["text, then more spaces than are kept, then blank lines", `text${spaces}${spaces}\n\n`],
		["only spaces, then blank lines", `text\n${spaces}${spaces}\n\n`],
	])("shows the rows of the whole output truncated at once: %s", (_name, output) => {
		const truncated = truncateTail(output);
		for (const chunkLength of [4099, Number.MAX_SAFE_INTEGER]) {
			for (const expanded of [false, true]) {
				const component = createComponent(expanded);
				appendInChunks(component, output, chunkLength);
				const expected = createComponent(expanded);
				expected.appendOutput(truncated.content);

				expect(rows(component)).toEqual(rows(expected));
				component.setComplete(0, false);
				expected.setComplete(0, false, truncated.truncated ? truncated : undefined);
				expect(rows(component)).toEqual(rows(expected));
				expect(component.getOutput()).toBe(output);
			}
		}
	});

	it("shows a chunk in the next frame, and the last chunk of a command that ends before one", () => {
		const component = createComponent();
		const text = () => stripAnsi(component.render(WIDTH).join("\n"));
		component.appendOutput("first ");
		expect(text()).toContain("first");
		component.appendOutput("line\r\nsecond");
		expect(text()).toMatch(/first line *\n *second/);
		component.appendOutput(" line\nlast line");
		component.setComplete(3, false);
		expect(text()).toMatch(/first line *\n *second line *\n *last line *\n *\n *\(exit 3\)/);
	});
});
