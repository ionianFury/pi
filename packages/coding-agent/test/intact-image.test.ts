import { crc32, deflateSync } from "node:zlib";
import { beforeAll, describe, expect, it } from "vitest";
import { hasAllPixels, parseIntactImage } from "../src/utils/intact-image.ts";
import { loadPhoton } from "../src/utils/photon.ts";

function pngChunk(type: string, data: Uint8Array = Buffer.alloc(0)): Buffer {
	const chunk = Buffer.alloc(12 + data.length);
	chunk.writeUInt32BE(data.length, 0);
	chunk.write(type, 4, "latin1");
	chunk.set(data, 8);
	chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
	return chunk;
}

function png(...chunks: Buffer[]): Buffer {
	return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), ...chunks]);
}

/** IHDR of an 8x4 image unless told otherwise; `methods` are compression, filter and interlace. */
function ihdr(bitDepth: number, colorType: number, width = 8, height = 4, methods = [0, 0, 0]): Buffer {
	const data = Buffer.alloc(13);
	data.writeUInt32BE(width, 0);
	data.writeUInt32BE(height, 4);
	data.set([bitDepth, colorType, ...methods], 8);
	return pngChunk("IHDR", data);
}

/** Four rows of `rowBytes` zero bytes, each after its filter type. */
function idat(rowBytes: number): Buffer {
	return pngChunk("IDAT", deflateSync(Buffer.alloc((rowBytes + 1) * 4)));
}

const IEND = pngChunk("IEND");
const PLTE = pngChunk("PLTE", Buffer.from([1, 2, 3, 4, 5, 6]));
const RGB = ihdr(8, 2);

async function isIntact(bytes: Uint8Array, mimeType: string): Promise<boolean> {
	const image = parseIntactImage(bytes, mimeType);
	return image !== undefined && (image.pixels === undefined || (await hasAllPixels(image.pixels)));
}

describe("intact PNG", () => {
	it.each([
		["1-bit gray", png(ihdr(1, 0), idat(1), IEND)],
		["16-bit gray", png(ihdr(16, 0), idat(16), IEND)],
		["RGB", png(RGB, idat(24), IEND)],
		["16-bit RGBA", png(ihdr(16, 6), idat(64), IEND)],
		["4-bit palette with transparency", png(ihdr(4, 3), PLTE, pngChunk("tRNS", Buffer.from([0])), idat(4), IEND)],
		["metadata", png(RGB, pngChunk("pHYs", Buffer.alloc(9)), idat(24), pngChunk("tEXt", Buffer.from("a\0b")), IEND)],
	])("accepts %s", async (_name, bytes) => {
		expect(parseIntactImage(bytes, "image/png")).toMatchObject({ width: 8, height: 4 });
		expect(await isIntact(bytes, "image/png")).toBe(true);
	});

	const deflated = deflateSync(Buffer.alloc(25 * 4));
	const badFilter = Buffer.alloc(25 * 4);
	badFilter[25] = 5;
	it.each([
		["another format's MIME type", png(RGB, idat(24), IEND), "image/jpeg"],
		["trailing data", Buffer.concat([png(RGB, idat(24), IEND), Buffer.from("x")])],
		["no IEND", png(RGB, idat(24))],
		["no IDAT", png(RGB, IEND)],
		["zero width", png(ihdr(8, 2, 0), idat(24), IEND)],
		["zero height", png(ihdr(8, 2, 8, 0), idat(24), IEND)],
		["an invalid bit depth", png(ihdr(4, 2), idat(24), IEND)],
		["interlacing", png(ihdr(8, 2, 8, 4, [0, 0, 1]), idat(24), IEND)],
		["animation", png(RGB, pngChunk("acTL", Buffer.alloc(8)), idat(24), IEND)],
		["a palette image without palette", png(ihdr(8, 3), idat(8), IEND)],
		["an unknown chunk", png(RGB, pngChunk("ABCD"), idat(24), IEND)],
		["a malformed metadata chunk", png(RGB, pngChunk("pHYs", Buffer.alloc(4)), idat(24), IEND)],
		[
			"a repeated metadata chunk",
			png(RGB, pngChunk("gAMA", Buffer.alloc(4)), pngChunk("gAMA", Buffer.alloc(4)), IEND),
		],
		["interrupted pixel data", png(RGB, idat(24), pngChunk("tEXt"), idat(24), IEND)],
		// Checksums are valid in all of these: only the inflated pixels show the damage.
		["too few rows", png(ihdr(8, 2, 8, 5), idat(24), IEND)],
		["too many rows", png(ihdr(8, 2, 8, 3), idat(24), IEND)],
		["rows too short for the color type", png(ihdr(8, 6), idat(24), IEND)],
		["an unknown filter type", png(RGB, pngChunk("IDAT", deflateSync(badFilter)), IEND)],
		["a cut zlib stream", png(RGB, pngChunk("IDAT", deflated.subarray(0, -5)), IEND)],
		["pixels that are not zlib data", png(RGB, pngChunk("IDAT", Buffer.alloc(40, 7)), IEND)],
	])("rejects %s", async (_name, bytes, mimeType = "image/png") => {
		expect(await isIntact(bytes, mimeType)).toBe(false);
	});

	it("rejects every cut and every changed byte", async () => {
		const bytes = png(RGB, idat(24), IEND);
		for (let offset = 0; offset < bytes.length; offset++) {
			const changed = Buffer.from(bytes);
			changed[offset] ^= 0x10;
			expect(await isIntact(changed, "image/png"), `changed byte ${offset}`).toBe(false);
			expect(await isIntact(bytes.subarray(0, offset), "image/png"), `cut at ${offset}`).toBe(false);
		}
	});
});

describe("intact JPEG", () => {
	let jpeg: Buffer;
	let frame: number;
	let scan: number;

	beforeAll(async () => {
		const photon = await loadPhoton();
		if (!photon) throw new Error("Photon not available");
		const image = new photon.PhotonImage(
			new Uint8Array(24 * 16 * 4).map((_, index) => (index * 31) % 251),
			24,
			16,
		);
		jpeg = Buffer.from(image.get_bytes_jpeg(80));
		image.free();
		frame = jpeg.indexOf(Buffer.from([0xff, 0xc0]));
		scan = jpeg.indexOf(Buffer.from([0xff, 0xda]));
	});

	function withByte(offset: number, value: number): Buffer {
		const changed = Buffer.from(jpeg);
		changed[offset] = value;
		return changed;
	}

	function withSegment(marker: number, data: Buffer): Buffer {
		const head = Buffer.from([0xff, marker, 0, data.length + 2]);
		return Buffer.concat([jpeg.subarray(0, 2), head, data, jpeg.subarray(2)]);
	}

	it("reads the size", () => {
		expect(parseIntactImage(jpeg, "image/jpeg")).toEqual({ width: 24, height: 16 });
	});

	it("swaps width and height for an EXIF rotation by 90 degrees", () => {
		const exif = Buffer.from("45786966000049492a0008000000010012010300010000000600000000000000", "hex");
		expect(parseIntactImage(withSegment(0xe1, exif), "image/jpeg")).toEqual({ width: 16, height: 24 });
	});

	it("rejects damaged and unusual files", () => {
		const cases: Record<string, Buffer> = {
			"no end marker": jpeg.subarray(0, -2),
			"trailing data": Buffer.concat([jpeg, Buffer.from("x")]),
			"cut in the header": Buffer.concat([jpeg.subarray(0, scan), Buffer.from([0xff, 0xd9])]),
			progressive: withByte(frame + 1, 0xc2),
			"12-bit samples": withByte(frame + 4, 12),
			"zero height": withByte(frame + 6, 0),
			"four components": withByte(frame + 9, 4),
			"zero sampling factor": withByte(frame + 11, 0),
			"undefined quantization table": withByte(frame + 12, 3),
			"undefined Huffman table": withByte(scan + 6, 0x22),
			"restart interval": withSegment(0xdd, Buffer.from([0, 1])),
			"marker inside the pixel data": withByte(jpeg.indexOf(Buffer.from([0xff, 0x00]), scan) + 1, 0xc4),
		};
		for (const [name, bytes] of Object.entries(cases)) {
			expect(parseIntactImage(bytes, "image/jpeg"), name).toBeUndefined();
		}
	});
});

it("leaves other formats to the decoder", () => {
	expect(parseIntactImage(Buffer.from("GIF89a"), "image/gif")).toBeUndefined();
	expect(parseIntactImage(Buffer.from("RIFF0000WEBP"), "image/webp")).toBeUndefined();
});
