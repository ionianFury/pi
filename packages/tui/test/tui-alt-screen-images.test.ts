import assert from "node:assert";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { Image, setImageTranscoder } from "../src/components/image.ts";
import { ScrollView } from "../src/components/scroll-view.ts";
import { Text } from "../src/components/text.ts";
import { resetCapabilitiesCache, setCapabilities, setCellDimensions } from "../src/terminal-image.ts";
import { type Component, Container } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const ROWS = 8;
/** An image of 60x30 pixels, 6 cells of 10x10 pixels wide. */
const IMAGE_ROWS = 3;
const FALLBACK = /\[Image: \[image\/jpeg\] 60x30\]/;

const SIZE = { widthPx: 60, heightPx: 30 };

const theme = { fallbackColor: (text: string) => text };

/** The PNG a source converts to: a header for 60x30 pixels, and the source to tell PNGs apart. */
function pngOf(source: string, padding = 0): string {
	const header = Buffer.from("89504e470d0a1a0a0000000d494844520000003c0000001e", "hex");
	return Buffer.concat([header, Buffer.from(source), Buffer.alloc(padding)]).toString("base64");
}

class RecordingTerminal extends VirtualTerminal {
	output = "";

	override write(data: string): void {
		this.output += data;
		super.write(data);
	}

	/** What was written since the last call. */
	take(): string {
		const { output } = this;
		this.output = "";
		return output;
	}
}

describe("TuiAltScreen images", () => {
	/** Sources converted, in order. */
	let conversions: string[];
	let pngPadding: number;
	let terminal: RecordingTerminal;
	let tui: TuiAltScreen;
	let view: ScrollView;
	let chat: Container;
	let images: Image[];

	/** An image that is converted once it is on screen. */
	const jpeg = (name: string) =>
		new Image(name, "image/jpeg", theme, { maxWidthCells: 6, deferredPngSize: SIZE }, SIZE);

	/** An image without `deferredPngSize`, as extensions make them. */
	const plainJpeg = (name: string, imageId?: number) =>
		new Image(name, "image/jpeg", theme, { maxWidthCells: 6, imageId }, SIZE);
	const plainPng = (name: string, imageId?: number) =>
		new Image(pngOf(name, pngPadding), "image/png", theme, { maxWidthCells: 6, imageId });

	/** `image0`, its image, and so on: each takes 4 rows, so one screen shows two images. */
	const addImages = (count: number) => {
		for (let index = 0; index < count; index++) {
			const image = jpeg(`jpeg${index}`);
			images.push(image);
			chat.addChild(new Text(`image${index}`, 0, 0));
			chat.addChild(image);
		}
	};

	/** Let every image on screen be converted and drawn. */
	const settle = () => {
		for (let pause = 0; pause < 10; pause++) {
			tui.renderNow();
			mock.timers.tick(50);
		}
		tui.renderNow();
	};

	const start = () => {
		tui.start();
		settle();
	};

	const scrollToImage = (index: number) => {
		view.scrollTo(index * (IMAGE_ROWS + 1));
		tui.renderNow();
	};

	beforeEach(() => {
		mock.timers.enable({ apis: ["setTimeout"] });
		conversions = [];
		pngPadding = 0;
		images = [];
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		setImageTranscoder((data) => {
			conversions.push(data);
			return data.startsWith("corrupt") ? null : pngOf(data, pngPadding);
		});
		terminal = new RecordingTerminal(40, ROWS);
		tui = new TuiAltScreen(terminal);
		chat = new Container();
		const document = new Container();
		document.addChild(chat);
		view = new ScrollView(document, { follow: "end", primary: true });
		tui.setLayoutRoot(view);
	});

	afterEach(() => {
		tui.stop({ preserveScreen: true });
		setImageTranscoder(undefined);
		resetCapabilitiesCache();
		setCellDimensions({ widthPx: 9, heightPx: 18 });
		mock.timers.reset();
	});

	/** The document as laid out by the last frame. */
	const documentLines = () =>
		(tui as unknown as { currentLayout: { root: { scrollContentLines: readonly string[] } } }).currentLayout.root
			.scrollContentLines;

	const transmissions = (output: string) => output.split("\x1b_Ga=T").length - 1;
	const placements = (output: string) => output.split("\x1b_Ga=p").length - 1;

	/** Let requested frames, their timers and pending collections run. */
	const runFrames = async () => {
		for (let frame = 0; frame < 20; frame++) {
			await new Promise((resolve) => setImmediate(resolve));
			mock.timers.tick(50);
		}
	};

	const collectGarbage = async () => {
		setFlagsFromString("--expose-gc");
		(runInNewContext("gc") as () => void)();
		await runFrames();
	};

	/** A component that keeps the lines of an image and drops the image. */
	const keepLines = (makeImage: () => Image): Component => {
		let lines: readonly string[] | undefined;
		return {
			render: (width) => {
				lines ??= makeImage().render(width);
				return lines;
			},
			invalidate: () => {},
		};
	};

	it("converts the images on screen only, and keeps no data in the lines of any image", async () => {
		pngPadding = 10_000;
		addImages(50);
		tui.start();
		tui.renderNow();
		// The rest of the document is rendered in the background.
		for (let turn = 0; turn < 200; turn++) await new Promise((resolve) => setImmediate(resolve));
		settle();
		assert.deepStrictEqual(conversions, ["jpeg48", "jpeg49"]);
		assert.strictEqual(documentLines().length, 50 * (IMAGE_ROWS + 1));
		const longest = Math.max(...documentLines().map((line) => line.length));
		assert.ok(longest < 100, `a line of ${longest} characters`);
	});

	it("draws an image scrolled to like an image that holds its data", () => {
		addImages(50);
		start();
		conversions = [];
		terminal.take();
		scrollToImage(10);
		// The frame does not wait for the conversion.
		assert.deepStrictEqual(conversions, []);
		assert.match(terminal.take(), FALLBACK);

		settle();
		assert.deepStrictEqual(conversions, ["jpeg10", "jpeg11"]);
		const expected = jpeg("jpeg10").render(40);
		assert.strictEqual(expected.length, IMAGE_ROWS);
		assert.ok(terminal.take().includes(expected[0]!.replace(/i=\d+/, `i=${images[10]!.getImageId()}`)));

		// And back: the terminal still has the data.
		scrollToImage(20);
		settle();
		terminal.take();
		scrollToImage(10);
		const output = terminal.take();
		assert.strictEqual(placements(output), 2);
		assert.strictEqual(transmissions(output), 0);
		assert.deepStrictEqual(conversions, ["jpeg10", "jpeg11", "jpeg20", "jpeg21"]);
	});

	it("converts nothing while scrolling past images", () => {
		addImages(50);
		start();
		conversions = [];
		for (let row = 0; row < 190; row++) {
			tui.scrollBy(-1);
			tui.renderNow();
			mock.timers.tick(16);
		}
		assert.deepStrictEqual(conversions, []);
		settle();
		assert.strictEqual(conversions.length, 3);
	});

	it("does not convert an image that left the screen before its turn", () => {
		addImages(20);
		for (let row = 0; row < ROWS; row++) chat.addChild(new Text(`end${row}`, 0, 0));
		start();
		assert.deepStrictEqual(conversions, []);
		scrollToImage(5);
		// Not a scroll of the user, which would start the pause over.
		view.scrollToEnd();
		tui.renderNow();
		settle();
		assert.deepStrictEqual(conversions, []);
	});

	it("crops an image at both edges of the screen", () => {
		addImages(50);
		start();
		// The first row of image10 is above the screen, and the last two of image12 are below it.
		view.scrollTo(10 * (IMAGE_ROWS + 1) + 2);
		settle();
		const output = terminal.take();
		const crop = (index: number, controls: string) =>
			`C=1,c=6,i=${images[index]!.getImageId()},${controls};${pngOf(`jpeg${index}`)}\x1b\\`;
		assert.ok(output.includes(crop(10, "y=10,h=20,r=2")));
		assert.ok(output.includes(crop(12, "y=0,h=10,r=1")));
	});

	it("resizes and redraws images without converting or sending them again", () => {
		addImages(50);
		start();
		terminal.take();
		conversions = [];
		for (const columns of [30, 7, 6, 50]) {
			terminal.resize(columns, ROWS);
			settle();
		}
		tui.invalidate();
		settle();
		const output = terminal.take();
		assert.deepStrictEqual(conversions, []);
		assert.strictEqual(transmissions(output), 0);
		assert.ok(placements(output) > 0);
	});

	it("shows the text fallback in the rows of an image that cannot be converted, and tries once", () => {
		const image = jpeg("corrupt");
		chat.addChild(image);
		chat.addChild(new Text("after", 0, 0));
		start();
		for (let change = 0; change < 5; change++) {
			chat.addChild(new Text(`more${change}`, 0, 0));
			tui.renderNow();
		}
		settle();
		assert.deepStrictEqual(conversions, ["corrupt"]);
		assert.strictEqual(transmissions(terminal.output), 0);
		tui.requestRender(true);
		terminal.take();
		tui.renderNow(true);
		assert.match(terminal.take(), FALLBACK);
		assert.ok(documentLines()[IMAGE_ROWS]!.startsWith("after"));
	});

	it("sends a PNG with the frame that shows it", () => {
		const png = pngOf("png");
		chat.addChild(new Image(png, "image/png", theme, { maxWidthCells: 6, deferredPngSize: SIZE }));
		tui.start();
		tui.renderNow();
		assert.ok(terminal.take().includes(`;${png}\x1b\\`));
		assert.ok(!documentLines()[0]!.includes(png));
	});

	it("keeps a bounded amount of converted data", () => {
		pngPadding = 6 * 1024 * 1024; // 8 MB as base64, and room for 24
		addImages(20);
		start();
		for (const index of [0, 2, 4]) {
			scrollToImage(index);
			settle();
		}
		const ready = images.filter((image) => image.getPng() !== undefined);
		assert.ok(ready.length <= 3, `${ready.length} images kept`);
		assert.strictEqual(images[5]!.getPng(), pngOf("jpeg5", pngPadding));
	});

	it("prints converted images and the text of the others when it stops, without converting any", () => {
		addImages(10);
		start();
		conversions = [];
		terminal.take();
		tui.stop();
		const output = terminal.take();
		assert.deepStrictEqual(conversions, []);
		assert.strictEqual(transmissions(output), 2);
		assert.ok(output.includes(pngOf("jpeg8")) && output.includes(pngOf("jpeg9")));
		assert.strictEqual(output.match(new RegExp(FALLBACK, "g"))?.length, 8);
	});

	it("converts no image after it stops", () => {
		addImages(10);
		tui.start();
		tui.renderNow();
		tui.stop({ preserveScreen: true });
		mock.timers.tick(1000);
		assert.deepStrictEqual(conversions, []);
	});

	it("does not convert an image that an overlay hides", () => {
		addImages(2);
		tui.start();
		const overlay = tui.showOverlay(new Text(Array(ROWS).fill("overlay").join("\n"), 0, 0), { width: 40 });
		settle();
		assert.deepStrictEqual(conversions, []);
		overlay.hide();
		settle();
		assert.deepStrictEqual(conversions, ["jpeg0", "jpeg1"]);
	});

	it("puts the data in the lines when images are turned on after the start", () => {
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		addImages(1);
		tui.start();
		tui.renderNow();
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		tui.invalidate();
		terminal.take();
		tui.renderNow();
		assert.ok(terminal.take().includes(`;${pngOf("jpeg0")}\x1b\\`));
	});

	it("draws the first of more images than the registry holds without data", () => {
		addImages(1100);
		tui.start();
		for (const image of images) image.invalidate();
		tui.renderNow();
		tui.scrollToTop();
		settle();
		assert.ok(terminal.take().includes(`i=${images[0]!.getImageId()};${pngOf("jpeg0")}\x1b\\`));
	});

	it("tries each of many images that cannot be converted once", () => {
		terminal.resize(40, 45);
		for (let index = 0; index < 40; index++) {
			const options = { maxWidthCells: 6, maxHeightCells: 1, deferredPngSize: SIZE };
			chat.addChild(new Image(`corrupt${index}`, "image/jpeg", theme, options, SIZE));
		}
		tui.start();
		for (let pass = 0; pass < 10; pass++) settle();
		assert.strictEqual(conversions.length, 40);
	});

	it("converts images on screen that exceed the kept data together once each", () => {
		pngPadding = 12 * 1024 * 1024; // 16 MB as base64, and room for 24
		addImages(2);
		start();
		terminal.take();
		for (let pass = 0; pass < 5; pass++) settle();
		assert.deepStrictEqual(conversions, ["jpeg0", "jpeg1"]);
		assert.strictEqual(transmissions(terminal.take()), 0);
	});

	it("registers images without a walk over the ones that exist", () => {
		addImages(1500);
		tui.start();
		tui.renderNow();
		const deref = mock.method(WeakRef.prototype, "deref");
		try {
			for (const image of images) {
				image.invalidate();
				image.render(40);
			}
			tui.invalidate();
			tui.renderNow();
			assert.ok(deref.mock.callCount() < 10, `${deref.mock.callCount()} images looked at`);
		} finally {
			deref.mock.restore();
		}
	});

	it("pauses before the first conversion only", () => {
		terminal.resize(40, 40);
		addImages(5);
		tui.start();
		tui.renderNow();
		mock.timers.tick(49);
		assert.deepStrictEqual(conversions, []);
		mock.timers.tick(1);
		for (let frame = 0; frame < 5; frame++) {
			tui.renderNow();
			mock.timers.tick(1);
		}
		assert.strictEqual(conversions.length, 5);
	});

	it("converts an image while wheel events at the end of the document move nothing", () => {
		addImages(5);
		tui.start();
		tui.renderNow();
		for (let event = 0; event < 10; event++) {
			tui.scrollBy(1);
			tui.renderNow();
			mock.timers.tick(16);
		}
		assert.deepStrictEqual(conversions, ["jpeg3", "jpeg4"]);
	});

	it("shows images again after regular mode sent them", () => {
		addImages(2);
		start();
		tui.stop({ preserveScreen: true });
		const regular = new TuiMainScreen(terminal);
		regular.addChild(chat);
		regular.start();
		regular.renderNow();
		regular.stop({ preserveScreen: true });
		terminal.take();
		start();
		const output = terminal.take();
		assert.strictEqual(transmissions(output), 2);
		assert.ok(!output.includes(";\x1b\\"), "a sequence without data");
	});

	// Extensions update images in place, keep lines, join lines and make images anew for each render.
	describe("without deferredPngSize", () => {
		it("converts an image when it is rendered", async () => {
			chat.addChild(plainJpeg("plain"));
			chat.addChild(new Text(Array(20).fill("text").join("\n"), 0, 0));
			tui.start();
			tui.renderNow();
			for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve));
			assert.deepStrictEqual(conversions, ["plain"]);
		});

		for (const [type, makeImage] of [
			["PNG", plainPng],
			["JPEG", plainJpeg],
		] as const) {
			it(`shows a ${type} that replaces another one with the same imageId`, () => {
				let image = makeImage("before", 77);
				chat.addChild({ render: (width) => image.render(width), invalidate: () => {} });
				start();
				image = makeImage("after", 77);
				terminal.take();
				tui.requestRender();
				tui.renderNow();
				assert.ok(terminal.take().includes(`;${pngOf("after")}\x1b\\`));
			});

			it(`shows a ${type} whose lines were kept after it was collected`, async () => {
				chat.addChild(keepLines(() => makeImage("kept")));
				chat.addChild(new Text(Array(20).fill("text").join("\n"), 0, 0));
				start();
				await runFrames();
				await collectGarbage();
				terminal.take();
				tui.scrollToTop();
				await runFrames();
				assert.ok(terminal.take().includes(`;${pngOf("kept")}\x1b\\`), "scrolled into view");

				tui.stop({ preserveScreen: true });
				start();
				tui.scrollToTop();
				await runFrames();
				assert.ok(terminal.take().includes(`;${pngOf("kept")}\x1b\\`), "stopped and started");

				tui.stop();
				assert.ok(terminal.take().includes(`;${pngOf("kept")}\x1b\\`), "printed");
			});
		}

		it("does no work while images made anew for each render exceed 24 MB together", async () => {
			pngPadding = 12 * 1024 * 1024;
			for (const name of ["a", "b"]) {
				chat.addChild({ render: (width) => plainJpeg(name).render(width), invalidate: () => {} });
			}
			start();
			await runFrames();
			conversions = [];
			terminal.take();
			await runFrames();
			assert.deepStrictEqual(conversions, []);
			assert.strictEqual(transmissions(terminal.take()), 0);
		});
	});

	for (const [name, makeJpeg] of [
		["deferred", jpeg],
		["plain", plainJpeg],
	] as const) {
		for (const order of ["JPEG first", "PNG first"]) {
			it(`draws a ${name} JPEG and a PNG joined in one row, ${order}`, () => {
				const joined = [makeJpeg("joined"), plainPng("joined too")];
				if (order === "PNG first") joined.reverse();
				chat.addChild({
					render: (width) => {
						const [left, right] = joined.map((image) => image.render(width));
						return left!.map((line, row) => `${line}\x1b[20G${right![row]}`);
					},
					invalidate: () => {},
				});
				start();
				const output = terminal.take();
				assert.ok(output.includes(`;${pngOf("joined")}\x1b\\`));
				assert.ok(output.includes(`;${pngOf("joined too")}\x1b\\`));
				const sent = new Set(Array.from(output.matchAll(/a=T[^;]*i=(\d+)/g), (match) => match[1]));
				for (const [, imageId] of output.matchAll(/a=p[^\x1b]*i=(\d+)/g)) assert.ok(sent.has(imageId));
			});
		}
	}

	it("leaves regular mode converting every image in the first frame", () => {
		const regular = new TuiMainScreen(terminal);
		addImages(20);
		regular.addChild(chat);
		regular.start();
		regular.renderNow();
		assert.strictEqual(conversions.length, 20);
		assert.strictEqual(transmissions(terminal.take()), 20);
		regular.stop();
	});
});
