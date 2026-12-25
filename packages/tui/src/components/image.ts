import {
	allocateImageId,
	type DeferredKittyImage,
	getCapabilities,
	getCellDimensions,
	getImageDimensions,
	getPngDimensions,
	type ImageDimensions,
	imageFallback,
	renderDeferredKittyImage,
	renderImage,
} from "../terminal-image.ts";
import type { Component } from "../tui.ts";
import { truncateToWidth } from "../utils.ts";

/**
 * Converts base64 image data to base64 PNG data, or returns null if it cannot.
 * Called synchronously during rendering.
 */
export type ImageTranscoder = (base64Data: string, mimeType: string) => string | null;

let imageTranscoder: ImageTranscoder | undefined;
// Backstop for callers that recreate Image instances. Keyed by source data, least recently used first.
const pngCache = new Map<string, string | null>();
/** PNG data of images converted once on screen, keyed by source data, oldest first. */
const deferredPngCache = new Map<string, string>();
/** Base64 characters kept in `deferredPngCache`, about ten screenshots. */
const MAX_DEFERRED_PNG_CACHE_LENGTH = 24 * 1024 * 1024;

/**
 * Where an Image with `deferredPngSize` takes its data for Kitty from:
 * - `now`: put it in the line, converting the image if needed. For renderers that write every line.
 * - `when-drawn`: leave it out of the line. TuiAltScreen fills it in for lines on screen.
 * - `if-ready`: put it in the line if that needs no conversion, else show the text fallback. For printing a transcript
 *   that was rendered with `when-drawn`, whose unseen images would all have to be converted.
 */
export type ImageDataMode = "now" | "when-drawn" | "if-ready";

let imageDataMode: ImageDataMode = "now";

/** Run `render` with images that have `deferredPngSize` rendered in `mode`. */
export function withImageDataMode<T>(mode: ImageDataMode, render: () => T): T {
	const previous = imageDataMode;
	imageDataMode = mode;
	try {
		return render();
	} finally {
		imageDataMode = previous;
	}
}

/**
 * Register the converter used for non-PNG images on Kitty-protocol terminals, which only accept PNG.
 * Without one, such images render as text fallbacks.
 */
export function setImageTranscoder(transcoder: ImageTranscoder | undefined): void {
	imageTranscoder = transcoder;
	pngCache.clear();
	deferredPngCache.clear();
}

function toPng(base64Data: string, mimeType: string): string | null {
	if (!imageTranscoder) return null;
	const cached = pngCache.get(base64Data);
	const png = cached === undefined ? imageTranscoder(base64Data, mimeType) : cached;
	pngCache.delete(base64Data);
	pngCache.set(base64Data, png);
	if (pngCache.size > 32) pngCache.delete(pngCache.keys().next().value!);
	return png;
}

export interface ImageTheme {
	fallbackColor: (str: string) => string;
}

export interface ImageOptions {
	maxWidthCells?: number;
	maxHeightCells?: number;
	filename?: string;
	/** Kitty image ID. If provided, reuses this ID (for animations/updates). */
	imageId?: number;
	/**
	 * Size of the PNG this image is sent as. With it, TuiAltScreen converts and sends the image on Kitty terminals only
	 * once it is on screen. The rendered lines then hold no data, so set it only for an Image that stays in the component
	 * tree for as long as its lines are shown. Has no effect together with `imageId`.
	 */
	deferredPngSize?: ImageDimensions;
}

export class Image implements Component, DeferredKittyImage {
	private base64Data: string;
	private mimeType: string;
	private dimensions: ImageDimensions;
	private theme: ImageTheme;
	private options: ImageOptions;
	private imageId?: number;
	/**
	 * Converted PNG data for Kitty. Null after convertToPng() failed, so that is not tried again. Failures while
	 * rendering are not stored so a later transcoder can retry.
	 */
	private pngData?: string | null;

	private cachedLines?: string[];
	private cachedWidth?: number;
	private cachedDataMode?: ImageDataMode;

	constructor(
		base64Data: string,
		mimeType: string,
		theme: ImageTheme,
		options: ImageOptions = {},
		dimensions?: ImageDimensions,
	) {
		this.base64Data = base64Data;
		this.mimeType = mimeType;
		this.theme = theme;
		this.options = options;
		this.dimensions = dimensions || getImageDimensions(base64Data, mimeType) || { widthPx: 800, heightPx: 600 };
		this.imageId = options.imageId;
	}

	/** Get the Kitty image ID used by this image (if any). */
	getImageId(): number | undefined {
		return this.imageId;
	}

	invalidate(): void {
		this.cachedLines = undefined;
		this.cachedWidth = undefined;
	}

	getPng(): string | null | undefined {
		if (this.mimeType === "image/png") return this.base64Data;
		return this.pngData === undefined ? deferredPngCache.get(this.base64Data) : this.pngData;
	}

	convertToPng(): void {
		const png = imageTranscoder?.(this.base64Data, this.mimeType);
		if (!png) {
			this.pngData = null;
			return;
		}
		deferredPngCache.set(this.base64Data, png);
		let length = 0;
		for (const kept of deferredPngCache.values()) length += kept.length;
		for (const [source, kept] of deferredPngCache) {
			if (length <= MAX_DEFERRED_PNG_CACHE_LENGTH || source === this.base64Data) break;
			deferredPngCache.delete(source);
			length -= kept.length;
		}
	}

	private renderFallback(width: number): string {
		const fallback = imageFallback(this.mimeType, this.dimensions, this.options.filename);
		return truncateToWidth(this.theme.fallbackColor(fallback), width);
	}

	render(width: number): readonly string[] {
		const { deferredPngSize } = this.options;
		// Any other image has its data in its lines in every mode, so they can be kept, joined or sent again.
		const dataMode = deferredPngSize && this.options.imageId === undefined ? imageDataMode : "now";
		if (this.cachedLines && this.cachedWidth === width && this.cachedDataMode === dataMode) {
			return this.cachedLines;
		}

		const maxWidth = Math.max(1, Math.min(width - 2, this.options.maxWidthCells ?? 60));
		const cellDimensions = getCellDimensions();
		const defaultMaxHeight = Math.max(1, Math.ceil((maxWidth * cellDimensions.widthPx) / cellDimensions.heightPx));
		const maxHeight = this.options.maxHeightCells ?? defaultMaxHeight;

		const caps = getCapabilities();
		let data: string | null = this.base64Data;
		let dimensions = this.dimensions;
		if (caps.images === "kitty" && this.mimeType !== "image/png") {
			if (dataMode === "now") this.pngData ??= this.getPng() ?? toPng(this.base64Data, this.mimeType) ?? undefined;
			data = this.getPng() ?? null;
			// Conversion may apply EXIF rotation, so prefer the PNG's own dimensions.
			if (data) dimensions = getPngDimensions(data) ?? dimensions;
		}
		let lines: string[];

		if (
			deferredPngSize &&
			dataMode === "when-drawn" &&
			caps.images === "kitty" &&
			(this.mimeType === "image/png" || imageTranscoder)
		) {
			this.imageId ??= allocateImageId();
			const { sequence, rows } = renderDeferredKittyImage(this, this.renderFallback(width), deferredPngSize, {
				maxWidthCells: maxWidth,
				maxHeightCells: maxHeight,
				imageId: this.imageId,
			});
			lines = [sequence, ...Array<string>(rows - 1).fill("")];
		} else if (caps.images && data) {
			if (caps.images === "kitty" && this.imageId === undefined) {
				this.imageId = allocateImageId();
			}
			const result = renderImage(data, dimensions, {
				maxWidthCells: maxWidth,
				maxHeightCells: maxHeight,
				imageId: this.imageId,
				moveCursor: false,
			});

			if (result) {
				// Store the image ID for later cleanup
				if (result.imageId) {
					this.imageId = result.imageId;
				}

				if (caps.images === "kitty") {
					// For Kitty: C=1 prevents cursor movement.
					// Don't need the cursor movement.
					lines = [result.sequence];

					// Return `rows` lines so TUI accounts for image height.
					for (let i = 0; i < result.rows - 1; i++) {
						lines.push("");
					}
				} else {
					// Return `rows` lines so TUI accounts for image height.
					// First (rows-1) lines are empty and cleared before the image is drawn.
					// Last line: move cursor back up, draw the image, then move back down
					// so TUI cursor accounting stays inside the scroll area.
					lines = [];
					for (let i = 0; i < result.rows - 1; i++) {
						lines.push("");
					}
					const rowOffset = result.rows - 1;
					const moveUp = rowOffset > 0 ? `\x1b[${rowOffset}A` : "";
					lines.push(moveUp + result.sequence);
				}
			} else {
				lines = [this.renderFallback(width)];
			}
		} else {
			lines = [this.renderFallback(width)];
		}

		this.cachedLines = lines;
		this.cachedWidth = width;
		this.cachedDataMode = dataMode;

		return lines;
	}
}
