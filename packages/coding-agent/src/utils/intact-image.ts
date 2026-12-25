import { crc32, createInflate } from "node:zlib";
import { getExifOrientation } from "./exif-orientation.ts";

/** Size of a PNG or JPEG file whose structure was checked from the first byte to the last. */
export interface IntactImage {
	/** Displayed size in pixels, after EXIF rotation. */
	width: number;
	height: number;
	/** PNG only: the compressed pixels, still to be checked with `hasAllPixels`. */
	pixels?: PngPixels;
}

interface PngPixels {
	idatChunks: Uint8Array[];
	/** Bytes per row once inflated: the filter type byte, then the packed pixels. */
	rowBytes: number;
	height: number;
}

interface JpegFrame {
	width: number;
	height: number;
	components: { id: number; quantizationTable: number }[];
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Allowed bit depths and samples per pixel for each PNG color type. */
const PNG_COLOR_TYPES: Record<number, { bitDepths: number[]; samples: number }> = {
	0: { bitDepths: [1, 2, 4, 8, 16], samples: 1 },
	2: { bitDepths: [8, 16], samples: 3 },
	3: { bitDepths: [1, 2, 4, 8], samples: 1 },
	4: { bitDepths: [8, 16], samples: 2 },
	6: { bitDepths: [8, 16], samples: 4 },
};

/**
 * Ancillary PNG chunks that never change whether the image decodes, with their size where it is fixed: decoders reject
 * some malformed ones. Chunks not listed, such as APNG's, are not accepted.
 */
const PNG_METADATA_CHUNKS = new Map<string, number | undefined>([
	["bKGD", undefined],
	["cHRM", 32],
	["eXIf", undefined],
	["gAMA", 4],
	["iCCP", undefined],
	// macOS screenshots.
	["iDOT", undefined],
	["iTXt", undefined],
	["pHYs", 9],
	["sBIT", undefined],
	["sRGB", 1],
	["tEXt", undefined],
	["tIME", 7],
	["zTXt", undefined],
]);
const REPEATABLE_PNG_CHUNKS = new Set(["IDAT", "iTXt", "tEXt", "zTXt"]);

/**
 * Read the size of a complete, ordinary PNG or JPEG without decoding it. Returns undefined for everything else:
 * damaged files, trailing data, other formats and unusual variants. Those need a real decoder, because an image a
 * provider cannot read makes it reject the whole conversation.
 */
export function parseIntactImage(bytes: Uint8Array, mimeType: string): IntactImage | undefined {
	const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (mimeType === "image/png") return parsePng(buffer);
	if (mimeType === "image/jpeg") return parseJpeg(buffer);
	return undefined;
}

/**
 * Inflate the pixels in small pieces, keeping none, and check that every row is there. Chunk checksums cannot show
 * this: an encoder that writes the wrong size or too few rows still writes valid checksums.
 */
export async function hasAllPixels({ idatChunks, rowBytes, height }: PngPixels): Promise<boolean> {
	const expectedBytes = rowBytes * height;
	const inflate = createInflate({ chunkSize: 256 * 1024 });
	let inflatedBytes = 0;
	let nextRow = 0;
	try {
		for (const chunk of idatChunks) inflate.write(chunk);
		inflate.end();
		for await (const piece of inflate as AsyncIterable<Buffer>) {
			for (; nextRow < inflatedBytes + piece.length; nextRow += rowBytes) {
				// A row starts with its filter type, 0 to 4.
				if (piece[nextRow - inflatedBytes] > 4) return false;
			}
			inflatedBytes += piece.length;
			if (inflatedBytes > expectedBytes) return false;
		}
	} catch {
		return false;
	}
	return inflatedBytes === expectedBytes;
}

function parsePng(buffer: Buffer): IntactImage | undefined {
	if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return undefined;
	let header: { width: number; height: number; rowBytes: number; colorType: number } | undefined;
	let paletteSize = 0;
	const seenTypes = new Set<string>();
	let previousType = "";
	const idatChunks: Uint8Array[] = [];

	let offset = 8;
	while (offset + 12 <= buffer.length) {
		const dataStart = offset + 8;
		const dataEnd = dataStart + buffer.readUInt32BE(offset);
		if (dataEnd + 4 > buffer.length) return undefined;
		if (crc32(buffer.subarray(offset + 4, dataEnd)) !== buffer.readUInt32BE(dataEnd)) return undefined;
		const type = buffer.toString("latin1", offset + 4, dataStart);
		const data = buffer.subarray(dataStart, dataEnd);

		if (!header) {
			if (type !== "IHDR" || data.length !== 13) return undefined;
			const width = data.readUInt32BE(0);
			const height = data.readUInt32BE(4);
			const colorType = data[9];
			const format = PNG_COLOR_TYPES[colorType];
			// The last three bytes are compression, filter and interlace method: only 0 is ordinary.
			if (width === 0 || height === 0 || !format?.bitDepths.includes(data[8]) || data.readUIntBE(10, 3) !== 0) {
				return undefined;
			}
			header = { width, height, rowBytes: 1 + Math.ceil((width * format.samples * data[8]) / 8), colorType };
		} else if (seenTypes.has(type) && !REPEATABLE_PNG_CHUNKS.has(type)) {
			return undefined;
		} else if (type === "PLTE") {
			if (idatChunks.length > 0 || data.length === 0 || data.length > 768 || data.length % 3 !== 0) return undefined;
			paletteSize = data.length / 3;
		} else if (type === "tRNS") {
			// Transparency of a palette: at most one byte per color.
			if (header.colorType !== 3 || idatChunks.length > 0 || data.length > paletteSize) return undefined;
		} else if (type === "IDAT") {
			if (idatChunks.length > 0 && previousType !== "IDAT") return undefined;
			idatChunks.push(data);
		} else if (type === "IEND") {
			if (data.length !== 0 || dataEnd + 4 !== buffer.length || idatChunks.length === 0) return undefined;
			if (header.colorType === 3 && paletteSize === 0) return undefined;
			const { width, height, rowBytes } = header;
			return { width, height, pixels: { idatChunks, rowBytes, height } };
		} else {
			if (!PNG_METADATA_CHUNKS.has(type)) return undefined;
			const size = PNG_METADATA_CHUNKS.get(type);
			if (size !== undefined && data.length !== size) return undefined;
			// The unit of pHYs and the rendering intent of sRGB, both in the last byte.
			if ((type === "pHYs" && data[8] > 1) || (type === "sRGB" && data[0] > 3)) return undefined;
		}
		seenTypes.add(type);
		previousType = type;
		offset = dataEnd + 4;
	}
	return undefined;
}

/** A JPEG with one baseline scan and no restart markers, the plain layout most encoders write. */
function parseJpeg(buffer: Buffer): IntactImage | undefined {
	if (buffer.length < 4 || buffer.readUInt16BE(0) !== 0xffd8) return undefined;
	let frame: JpegFrame | undefined;
	const quantizationTables = new Set<number>();
	const huffmanTables = new Set<number>();

	let offset = 2;
	while (offset + 4 <= buffer.length) {
		if (buffer[offset] !== 0xff) return undefined;
		const marker = buffer[offset + 1];
		const segmentEnd = offset + 2 + buffer.readUInt16BE(offset + 2);
		if (segmentEnd < offset + 4 || segmentEnd > buffer.length) return undefined;
		const data = buffer.subarray(offset + 4, segmentEnd);
		offset = segmentEnd;

		if (marker === 0xc0) {
			if (frame) return undefined;
			frame = parseJpegFrame(data);
			if (!frame) return undefined;
		} else if (marker === 0xdb) {
			if (!readQuantizationTables(data, quantizationTables)) return undefined;
		} else if (marker === 0xc4) {
			if (!readHuffmanTables(data, huffmanTables)) return undefined;
		} else if (marker === 0xda) {
			if (!frame || !isWholeScanHeader(data, frame, quantizationTables, huffmanTables)) return undefined;
			if (!scanEndsFile(buffer, offset)) return undefined;
			const { width, height } = frame;
			// Orientations 5 to 8 turn the image by 90 degrees.
			return getExifOrientation(buffer) >= 5 ? { width: height, height: width } : { width, height };
		} else if (marker !== 0xfe && (marker & 0xf0) !== 0xe0) {
			// Neither a comment nor an application segment.
			return undefined;
		}
	}
	return undefined;
}

/** 8 bits per sample, grayscale or three components (not CMYK). */
function parseJpegFrame(data: Buffer): JpegFrame | undefined {
	const count = data[5];
	if ((count !== 1 && count !== 3) || data.length !== 6 + 3 * count || data[0] !== 8) return undefined;
	const height = data.readUInt16BE(1);
	const width = data.readUInt16BE(3);
	if (width === 0 || height === 0) return undefined;
	const components: JpegFrame["components"] = [];
	const largest = { h: data[7] >> 4, v: data[7] & 15 };
	for (let position = 6; position < data.length; position += 3) {
		const [id, sampling, quantizationTable] = data.subarray(position, position + 3);
		const h = sampling >> 4;
		const v = sampling & 15;
		// Sampling factors are 1 to 4, and the first component's are multiples of the others'.
		if (h === 0 || h > 4 || v === 0 || v > 4 || largest.h % h !== 0 || largest.v % v !== 0) return undefined;
		if (components.some((component) => component.id === id)) return undefined;
		components.push({ id, quantizationTable });
	}
	return { width, height, components };
}

function readQuantizationTables(data: Buffer, tables: Set<number>): boolean {
	for (let position = 0; position < data.length; position += 65) {
		// Ids 0 to 3 with 8-bit values, none of them zero.
		if (data[position] > 3 || position + 65 > data.length) return false;
		if (data.subarray(position + 1, position + 65).includes(0)) return false;
		tables.add(data[position]);
	}
	return true;
}

/** Records each table by its class and id byte: 0x00 and 0x01 for DC, 0x10 and 0x11 for AC coefficients. */
function readHuffmanTables(data: Buffer, tables: Set<number>): boolean {
	let position = 0;
	while (position < data.length) {
		const classAndId = data[position];
		if ((classAndId & 0xee) !== 0 || position + 17 > data.length) return false;
		let symbols = 0;
		let freeCodes = 1;
		for (const count of data.subarray(position + 1, position + 17)) {
			symbols += count;
			freeCodes = freeCodes * 2 - count;
			if (freeCodes < 0) return false;
		}
		position += 17 + symbols;
		if (symbols === 0 || symbols > 256 || position > data.length) return false;
		// DC symbols are bit counts, at most 11 for 8-bit samples.
		if (classAndId < 0x10 && data.subarray(position - symbols, position).some((symbol) => symbol > 11)) return false;
		tables.add(classAndId);
	}
	return true;
}

/** Whether the scan holds every component of the frame, in order, and all tables it uses are defined. */
function isWholeScanHeader(
	data: Buffer,
	{ components }: JpegFrame,
	quantizationTables: Set<number>,
	huffmanTables: Set<number>,
): boolean {
	const count = components.length;
	if (data.length !== 4 + 2 * count || data[0] !== count) return false;
	// Baseline scans hold all 64 coefficients at full precision.
	if (data.readUIntBE(1 + 2 * count, 3) !== 0x003f00) return false;
	return components.every(({ id, quantizationTable }, index) => {
		const tables = data[2 + 2 * index];
		return (
			data[1 + 2 * index] === id &&
			quantizationTables.has(quantizationTable) &&
			huffmanTables.has(tables >> 4) &&
			huffmanTables.has(0x10 | (tables & 15))
		);
	});
}

/** Whether the first marker after the compressed data at `offset` is the end marker, as the last bytes of the file. */
function scanEndsFile(buffer: Buffer, offset: number): boolean {
	let position = buffer.indexOf(0xff, offset);
	// 0xff 0x00 is an escaped data byte, not a marker.
	while (position !== -1 && buffer[position + 1] === 0x00) position = buffer.indexOf(0xff, position + 2);
	return position > offset && position === buffer.length - 2 && buffer[position + 1] === 0xd9;
}
