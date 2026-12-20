import { describe, expect, it } from "vitest";
import { readBody } from "../../src/body.ts";

/**
 * A request's body is read whole, or answered why not, however its client sends it: never more of it
 * than it may be, never for longer than it may take, and never thrown.
 */

const LIMITS = { most: 64 * 1024, withinMs: 60_000 };

/** Once what was begun and not waited for, such as a stream's cancel, has been done. */
const settled = () =>
	new Promise((resolve) => {
		setTimeout(resolve, 0);
	});

/** A request whose body comes in `pieces`, and then ends, unless told what else to do. */
const sending = (
	pieces: Iterable<Uint8Array>,
	{
		after = (body) => body.close(),
		headers = {},
		cancelled,
	}: {
		readonly after?: (body: ReadableStreamDefaultController<Uint8Array>) => void;
		readonly headers?: Record<string, string>;
		readonly cancelled?: () => void;
	} = {},
) => {
	const from = pieces[Symbol.iterator]();

	const body = new ReadableStream<Uint8Array>({
		pull: (controller) => {
			const next = from.next();

			if (next.done === true) {
				after(controller);
			} else {
				controller.enqueue(next.value);
			}
		},
		cancel: () => cancelled?.(),
	});

	return { body, headers: new Headers(headers) };
};

/** What a client does that sends no more, and doesn't end its body either. */
const staysOpen = () => undefined;

describe("a request's body", () => {
	it("is whole, however small the pieces it comes in", async () => {
		const sent = Uint8Array.from({ length: LIMITS.most }, (_, at) => at % 251);
		const single = Array.from(sent, (byte) => Uint8Array.of(byte));
		const uneven = [sent.slice(0, 1), sent.slice(1, 40_000), sent.slice(40_000)];

		expect(await readBody(sending(single), LIMITS)).toEqual({ bytes: sent });
		expect(await readBody(sending(uneven), LIMITS)).toEqual({ bytes: sent });
		// Three bytes, and room made for four.
		expect(
			await readBody(sending([[1], [2], [3]].map((one) => Uint8Array.from(one))), LIMITS),
		).toEqual({
			bytes: Uint8Array.of(1, 2, 3),
		});
	});

	it("is empty when there is none, or nothing in it", async () => {
		const empty = { bytes: new Uint8Array(0) };

		expect(await readBody({ body: null, headers: new Headers() }, LIMITS)).toEqual(empty);
		expect(await readBody(sending([]), LIMITS)).toEqual(empty);
	});

	it("may be as long as the limit and no byte longer, and what is left of it is let go", async () => {
		let cancels = 0;
		const most = new Uint8Array(LIMITS.most);

		const longer = sending([most, new Uint8Array(1)], {
			after: staysOpen,
			cancelled: () => {
				cancels += 1;
			},
		});

		expect(await readBody(sending([most]), LIMITS)).toEqual({ bytes: most });
		expect(await readBody(longer, LIMITS)).toEqual({ unread: "too large" });
		await settled();
		expect(cancels).toBe(1);
	});

	it("is refused unread when it says it is longer than it may be", async () => {
		let pieces = 0;

		const counting = function* () {
			for (;;) {
				pieces += 1;
				yield new Uint8Array(1);
			}
		};

		const said = sending(counting(), { headers: { "Content-Length": String(LIMITS.most + 1) } });
		// A stream takes its first piece as it is made, before anybody reads it.
		await settled();
		const before = pieces;

		expect(await readBody(said, LIMITS)).toEqual({ unread: "too large" });
		expect(pieces).toBe(before);
	});

	it.each(["1", "nonsense", "-1"])(
		"isn't believed when it says it is shorter: %s",
		async (said) => {
			const longer = sending([new Uint8Array(LIMITS.most + 1)], {
				headers: { "Content-Length": said },
			});

			expect(await readBody(longer, LIMITS)).toEqual({ unread: "too large" });
		},
	);

	it("is given up once its time is over, though its bytes keep coming", async () => {
		let cancels = 0;
		let stopped = false;

		const trickle = new ReadableStream<Uint8Array>({
			pull: async (controller) => {
				await new Promise((resolve) => {
					setTimeout(resolve, 5);
				});

				if (!stopped) {
					controller.enqueue(new Uint8Array(1));
				}
			},
			cancel: () => {
				stopped = true;
				cancels += 1;
			},
		});

		const read = await readBody(
			{ body: trickle, headers: new Headers() },
			{ ...LIMITS, withinMs: 100 },
		);

		expect(read).toEqual({ unread: "too slow" });
		await settled();
		expect(cancels).toBe(1);
	});

	it("is broken off when its client leaves before its end", async () => {
		const left = sending([new Uint8Array(10)], {
			after: (body) => {
				body.error(new Error("The client left."));
			},
		});

		expect(await readBody(left, LIMITS)).toEqual({ unread: "broken off" });
	});

	it("takes memory for what has come, and not for the most it may be", async () => {
		// More than any buffer can hold, so making room for all of it throws.
		const most = Number.MAX_SAFE_INTEGER;
		const sent = new Uint8Array(10);

		expect(await readBody(sending([sent]), { ...LIMITS, most })).toEqual({ bytes: sent });
	});
});
