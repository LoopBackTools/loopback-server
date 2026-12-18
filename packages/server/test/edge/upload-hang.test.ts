// An upload as production's cores serve it: a client PUTs an image to the edge, which hands its
// body to the core's `Uploads_store` over the core's binding, with the length the request declares
// beside it. The core stores it and answers 201. How the core's call then ends is read from the edge
// test Worker's tail (vitest.config.ts, `core-tail`), as Workers Logs records it in production.
//
// The edge runs in the test's own request (`fetchEdge`), which lives on past its answer, as a
// deployment's request does while its meter's `waitUntil` runs.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { uploadPath } from "../../src/edge/index.ts";
import { issuedUpload } from "../core/answered.ts";
import { api, core, deploy, fetchEdge, ORIGIN, OWNER, ownerRef } from "./helpers.ts";

/** How one of the core's calls ended, as its tail tells it. */
interface Ended {
	readonly method: string;
	readonly outcome: string;
	readonly exceptions: ReadonlyArray<string>;
}

/** The Worker that keeps how each of the core's calls ended, which only this file's project binds. */
const coreTail = () => {
	const tail = env.CORE_TAIL;

	if (tail === undefined) {
		throw new Error("Only the upload-workers project binds CORE_TAIL (vitest.config.ts).");
	}

	return tail;
};

/**
 * The calls to `method` the core ended since the tail was last cleared, once at least one has: a
 * call's tail is handed over only once it has ended, so it is polled for, for 5 s at most. The tail
 * is cleared after.
 */
const endedOnce = async (method: string): Promise<ReadonlyArray<Ended>> => {
	let ended: Array<Ended> = [];

	for (let tries = 0; tries < 100 && !ended.some((call) => call.method === method); tries++) {
		// oxlint-disable-next-line no-await-in-loop -- polled one read after another until the tail has arrived
		await scheduler.wait(tries === 0 ? 0 : 50);
		// oxlint-disable-next-line no-await-in-loop -- as above
		ended = await (await coreTail().fetch("http://core-tail/")).json();
	}

	await coreTail().fetch("http://core-tail/?clear");
	const calls = ended.filter((call) => call.method === method);

	if (calls.length === 0) {
		throw new Error(`No call to ${method} ended within 5 s.`);
	}

	return calls;
};

/**
 * The SHA-256 of some bytes, in hex: what a stored file is compared by, since a deep comparison of
 * its 200 KB would keep the isolate busy for longer than the body takes to end, which is the very
 * moment the test reads.
 */
const digestOf = async (bytes: ArrayBuffer | Uint8Array) =>
	[...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");

/** An image's worth of bytes, a PNG's signature first. */
const image = (size: number) => {
	const bytes = new Uint8Array(size);
	bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

	return bytes;
};

/**
 * A body of the length it declares that sends every byte at once and ends `endsAfterMs` later, as a
 * client's body can end a moment after its last byte: a `FixedLengthStream`, as the runtime hands
 * the edge a request with a Content-Length.
 */
const endingAfter = (bytes: Uint8Array, endsAfterMs: number) => {
	const { readable, writable } = new FixedLengthStream(bytes.byteLength);
	const writer = writable.getWriter();
	void writer.write(bytes);
	setTimeout(() => {
		void writer.close().catch(() => undefined);
	}, endsAfterMs);

	return readable;
};

/** PUTs `body`, declaring `size` bytes, to a new ticket's address through the edge. */
const upload = async (body: ReadableStream<Uint8Array>, size: number) => {
	await coreTail().fetch("http://core-tail/?clear");
	const issued = issuedUpload(await core().createUpload(OWNER, "image/png"));
	const address = `${ORIGIN}${uploadPath({ workspace: "default", storeRef: ownerRef, token: issued.token })}`;

	const response = await fetchEdge(
		address,
		{
			method: "PUT",
			body,
			headers: { "Content-Type": "image/png", "Content-Length": String(size) },
		},
		deploy({}),
	);

	return { issued, response };
};

describe("an upload whose body ends after its last byte", () => {
	it("is stored whole, answered 201, and the core's call ends as answered, not cancelled as hung", async () => {
		const bytes = image(200_000);
		const { issued, response } = await upload(endingAfter(bytes, 250), bytes.byteLength);

		expect(response.status).toBe(201);
		expect(await response.json()).toEqual({
			uploadId: issued.uploadId,
			contentType: "image/png",
			size: bytes.byteLength,
		});

		// Read before anything else, as the moment the core's call ends is the one this is about.
		const ended = await endedOnce("Uploads_store");

		const file = await api(`/files/${issued.uploadId}?owner=owner`);
		expect(file.status).toBe(200);
		expect(await digestOf(await file.arrayBuffer())).toBe(await digestOf(bytes));

		expect(ended).toEqual([{ method: "Uploads_store", outcome: "ok", exceptions: [] }]);
	});
});

describe("an upload whose body ends with its last byte", () => {
	it("is stored whole, answered 201, and the core's call ends as answered", async () => {
		const bytes = image(200_000);
		const { issued, response } = await upload(endingAfter(bytes, 0), bytes.byteLength);

		expect(response.status).toBe(201);
		expect(await response.json()).toEqual({
			uploadId: issued.uploadId,
			contentType: "image/png",
			size: bytes.byteLength,
		});

		// Read before anything else, as the moment the core's call ends is the one this is about.
		const ended = await endedOnce("Uploads_store");

		const file = await api(`/files/${issued.uploadId}?owner=owner`);
		expect(file.status).toBe(200);
		expect(await digestOf(await file.arrayBuffer())).toBe(await digestOf(bytes));

		expect(ended).toEqual([{ method: "Uploads_store", outcome: "ok", exceptions: [] }]);
	});
});

// The edge hands the core the body without its length, so it is the core that holds the body to the
// length the request declares.
describe("an upload whose body isn't the length it declares", () => {
	it.each([
		{ body: "stops short of", sent: 199_999 },
		{ body: "runs past", sent: 200_001 },
	])(
		"is refused when its body $body it, stores nothing, and the core's call ends as answered",
		async ({ sent }) => {
			const { issued, response } = await upload(endingAfter(image(sent), 0), 200_000);

			expect(response.status).toBe(422);
			expect(await response.json()).toMatchObject({ code: "upload.incomplete" });

			const ended = await endedOnce("Uploads_store");

			expect((await api(`/files/${issued.uploadId}?owner=owner`)).status).toBe(404);
			expect(ended).toEqual([{ method: "Uploads_store", outcome: "ok", exceptions: [] }]);
		},
	);
});

// A browser that leaves a page while its images load drops each one's response mid-body: the edge's
// request is aborted, and nothing reads or cancels the body it was answering with any more. The core
// streams the file over RPC, so its call stays open until the edge cancels what it was handed.
describe("a file read whose client leaves before reading its body", () => {
	it("ends the core's call as answered once the request aborts, not left open to be cancelled as hung", async () => {
		const bytes = image(2_000_000);
		const { issued, response: stored } = await upload(endingAfter(bytes, 0), bytes.byteLength);
		expect(stored.status).toBe(201);
		await endedOnce("Uploads_store");

		const leaving = new AbortController();

		const response = await api(`/files/${issued.uploadId}?owner=owner`, {
			edge: deploy({}),
			signal: leaving.signal,
		});

		expect(response.status).toBe(200);
		leaving.abort();

		expect(await endedOnce("Files_read")).toEqual([
			{ method: "Files_read", outcome: "ok", exceptions: [] },
		]);
	}, 10_000);
});
