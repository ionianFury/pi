import type { ImageContent, ModelImageResizeOptions, TextContent } from "@earendil-works/pi-ai";
import { processImage } from "./image-process.ts";

export type ToolResultContent = TextContent | ImageContent;

export interface NormalizeToolResultImagesOptions {
	/** Whether oversized images are resized to inline provider limits. Default: true */
	autoResizeImages?: boolean;
	/** Model-specific resize profile. Uses the conservative built-in defaults when omitted. */
	resizeOptions?: ModelImageResizeOptions;
}

interface ProcessedImage {
	data: string;
	mimeType: string;
	autoResizeImages: boolean;
	resizeOptions: ModelImageResizeOptions | undefined;
}

/** What a tool's own `processImage` call produced and with which settings, by image block. */
const processedImages = new WeakMap<ImageContent, ProcessedImage>();

/**
 * Record that `block` holds the result of `processImage` with these settings, so that `normalizeToolResultImages` does
 * not process it again. A block that is replaced or changed afterwards, or that meets other settings, still is.
 */
export function markImageProcessed(
	block: ImageContent,
	autoResizeImages: boolean,
	resizeOptions: ModelImageResizeOptions | undefined,
): void {
	processedImages.set(block, { data: block.data, mimeType: block.mimeType, autoResizeImages, resizeOptions });
}

/**
 * Normalize image blocks returned by tool results.
 *
 * The `read` tool and `@file` CLI attachments run their images through `processImage`, but tools
 * that produce images themselves (extensions, MCP bridges, screenshot tools) hand back arbitrary
 * base64 payloads that go straight into session history and every subsequent provider request.
 * Oversized images make the provider reject the whole conversation, not just the offending turn,
 * so normalize them once as they enter history.
 *
 * Returns the original array when nothing changed so callers can skip rewriting the result.
 */
export async function normalizeToolResultImages(
	content: ToolResultContent[],
	options?: NormalizeToolResultImagesOptions,
): Promise<ToolResultContent[]> {
	if (!content.some((block) => block.type === "image")) {
		return content;
	}

	const autoResizeImages = options?.autoResizeImages ?? true;
	const normalized: ToolResultContent[] = [];
	let changed = false;

	for (const block of content) {
		if (block.type !== "image") {
			normalized.push(block);
			continue;
		}

		const earlier = processedImages.get(block);
		if (
			earlier?.data === block.data &&
			earlier.mimeType === block.mimeType &&
			earlier.autoResizeImages === autoResizeImages &&
			earlier.resizeOptions === options?.resizeOptions
		) {
			normalized.push(block);
			continue;
		}

		const processed = await processImage(Buffer.from(block.data, "base64"), block.mimeType, {
			autoResizeImages,
			resizeOptions: options?.resizeOptions,
		});
		if (!processed.ok) {
			// Unlike `read`, keep the original block. The tool already produced this image and the
			// failure may just be an unavailable image backend, so passing it through preserves the
			// behavior tools have today instead of silently deleting their output.
			normalized.push(block);
			continue;
		}

		if (processed.data === block.data && processed.mimeType === block.mimeType && processed.hints.length === 0) {
			normalized.push(block);
			continue;
		}

		normalized.push({ type: "image", data: processed.data, mimeType: processed.mimeType });
		if (processed.hints.length > 0) {
			normalized.push({ type: "text", text: processed.hints.join("\n") });
		}
		changed = true;
	}

	return changed ? normalized : content;
}
