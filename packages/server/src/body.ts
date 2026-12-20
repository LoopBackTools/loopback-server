/**
 * How a request's body is read: whole, never past the most it may be, nor for longer than it may
 * take, and answered by value, however it ends, so nothing a client does with a body is thrown. The
 * server's edge reads every body it takes whole by it, and a Worker beside it can: it imports nothing.
 */

/** What a request's body may be, and take. */
export interface BodyLimits {
	/** The most bytes it may have. */
	readonly most: number;
	/** How long it may take to arrive, in milliseconds, from when it is first read. */
	readonly withinMs: number;
}

/**
 * Why a body wasn't read whole: it is longer than it may be, it took longer than it may, or it ended
 * before all of it was sent, as when its client left.
 */
export type BodyUnread = "too large" | "too slow" | "broken off";

/** A request's body, or why there is none. */
export type BodyRead =
	| { readonly bytes: Uint8Array<ArrayBuffer> }
	| { readonly unread: BodyUnread };

/**
 * `taken`, with room for `length` bytes at least, and never for more than `most`. It doubles each
 * time it is full, so a body in many small pieces is copied only a few times over, and one that hardly
 * sends anything holds hardly any memory.
 */
const roomFor = (
	taken: Uint8Array<ArrayBuffer>,
	length: number,
	most: number,
): Uint8Array<ArrayBuffer> =>
	length <= taken.length
		? taken
		: new Uint8Array(taken.buffer.transfer(Math.min(most, Math.max(length, taken.length * 2))));

/** Reads `reader` to its end, or until there is more than `most`. It never rejects. */
const readWhole = async (
	reader: ReadableStreamDefaultReader<Uint8Array>,
	most: number,
): Promise<BodyRead> => {
	let all = new Uint8Array(0);
	let length = 0;

	try {
		for (;;) {
			// oxlint-disable-next-line no-await-in-loop -- a stream is read a chunk at a time, each read after the last
			const { done, value } = await reader.read();

			if (done) {
				return { bytes: all.subarray(0, length) };
			}

			const longer = length + value.byteLength;

			if (longer > most) {
				return { unread: "too large" };
			}

			all = roomFor(all, longer, most);
			all.set(value, length);
			length = longer;
		}
	} catch {
		return { unread: "broken off" };
	}
};

/** What `reading` gives, or that it was too slow once `withinMs` have passed. */
const inTime = async (reading: Promise<BodyRead>, withinMs: number): Promise<BodyRead> => {
	const late = Promise.withResolvers<BodyRead>();

	const timer = setTimeout(() => {
		late.resolve({ unread: "too slow" });
	}, withinMs);

	const read = await Promise.race([reading, late.promise]);
	clearTimeout(timer);

	return read;
};

/**
 * A request as it goes on. A GET or a HEAD goes without the body it may have come with, which means
 * nothing there (RFC 9110, sections 9.3.1 and 9.3.2), so it is never read and nothing after relies on
 * it; and without the headers that frame one, by which the runtime would give it a body again at the
 * next Worker. Every other request goes on as it came.
 */
export const withoutStrayBody = (request: Request): Request => {
	if (request.body === null || (request.method !== "GET" && request.method !== "HEAD")) {
		return request;
	}

	const headers = new Headers(request.headers);
	headers.delete("Content-Length");
	headers.delete("Transfer-Encoding");

	return new Request(request, { headers, body: null, signal: request.signal });
};

/**
 * Reads a request's body. One that says it is longer than it may be is refused unread, and one that
 * says nothing of its length, or less than it sends, as soon as more than it may be has come. The time
 * it may take ends whatever still comes: bytes that keep coming buy it no more. What is left of a body
 * that isn't read whole is let go.
 */
export const readBody = async (
	request: Pick<Request, "body" | "headers">,
	{ most, withinMs }: BodyLimits,
): Promise<BodyRead> => {
	if (request.body === null) {
		return { bytes: new Uint8Array(0) };
	}

	// SAFETY: a request's body is a byte stream, whose every chunk is a Uint8Array; the platform's
	// types give it as `ReadableStream<any>`.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the platform's type is of any, and naming its chunks is what takes the any away
	const reader = (request.body as ReadableStream<Uint8Array>).getReader();

	const read: BodyRead =
		Number(request.headers.get("Content-Length")) > most
			? { unread: "too large" }
			: await inTime(readWhole(reader, most), withinMs);

	if ("unread" in read) {
		// Not waited for: a source's cancel may be slow, and the answer is ready.
		reader.cancel().catch(() => undefined);
	}

	return read;
};
