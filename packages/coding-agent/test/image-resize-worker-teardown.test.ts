import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resizeImage } from "../src/utils/image-resize.ts";

// A GIF always goes to the worker; an intact PNG or JPEG within the limits does not.
const TINY_GIF_BASE64 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

describe("image resize worker teardown", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	// Issue #10695: the resize wrapper did not await terminate(), so serial image reads
	// could start a new worker while the previous one was still shutting down, which
	// aborted the process on macOS with Node 24. resizeImage must not resolve while a
	// worker it started is still terminating.
	it("does not resolve until the resize worker has finished terminating", async () => {
		const originalTerminate = Worker.prototype.terminate;
		let pendingTerminations = 0;
		const terminate = vi.spyOn(Worker.prototype, "terminate").mockImplementation(function (this: Worker) {
			pendingTerminations++;
			return originalTerminate.apply(this).finally(() => {
				pendingTerminations--;
			});
		});

		const bytes = new Uint8Array(Buffer.from(TINY_GIF_BASE64, "base64"));

		for (let i = 0; i < 2; i++) {
			const result = await resizeImage(bytes, "image/gif");
			expect(result).not.toBeNull();
			expect(pendingTerminations).toBe(0);
		}
		expect(terminate).toHaveBeenCalledTimes(2);
	});

	// resizeImage terminates every worker it starts, so the calls count the workers.
	it("starts a worker only when the image needs one", async () => {
		const terminate = vi.spyOn(Worker.prototype, "terminate");
		const png = Buffer.from(TINY_PNG_BASE64, "base64");

		expect(await resizeImage(png, "image/png")).toMatchObject({
			data: TINY_PNG_BASE64,
			mimeType: "image/png",
			originalWidth: 1,
			originalHeight: 1,
			wasResized: false,
		});
		// Exactly at the size limit, and with the base64 one byte below the byte limit.
		const limits = { maxWidth: 1, maxHeight: 1, maxBytes: TINY_PNG_BASE64.length + 1 };
		expect(await resizeImage(png, "image/png", limits)).toMatchObject({ data: TINY_PNG_BASE64 });
		expect(terminate).not.toHaveBeenCalled();

		await resizeImage(png, "image/png", { ...limits, maxBytes: TINY_PNG_BASE64.length });
		expect(terminate).toHaveBeenCalledTimes(1);
		await resizeImage(png.subarray(0, -1), "image/png");
		expect(terminate).toHaveBeenCalledTimes(2);
	});
});
