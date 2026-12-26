import { env, exports } from "cloudflare:workers";
import { Effect, Predicate } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import { Files, filesOf } from "../../src/core/files.ts";
import { loggerLayer } from "../../src/log/index.ts";
import { CORE } from "../../src/log/server.ts";
import { personName, personRef } from "../../src/core/space/rpc.ts";
import { rpcOf } from "../../src/edge/index.ts";
import { coreCalls } from "../../src/rpc/calls.ts";
import type { Caller } from "../../src/rpc/index.ts";
import { core, TEST_CALLER } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { issuedUpload } from "./answered.ts";
import { flaky, R2_UNDER_LOAD, R2_UNDER_LOAD_CODE, unfinished } from "./r2.ts";
import type { JsonObject } from "../json.ts";

/**
 * The core's files over R2 as it is now and then under load, through the binding as an edge reaches
 * the core: R2 failing a call's first read, delete or store, which the core tries again, and R2
 * failing every try the core makes, which still dies.
 */

/** The core over R2 that fails each call's first read, delete and store (`worker.ts`). */
const flakyCore = () => coreCalls(rpcOf(env.FLAKY_FILES_CORE), TEST_CALLER);

/** The core over R2 that fails each call's first three reads, deletes and stores (`worker.ts`). */
const failingCore = () => coreCalls(rpcOf(env.FAILING_FILES_CORE), TEST_CALLER);

const bytes = (...values: Array<number>): ReadableStream<Uint8Array> =>
	new ReadableStream({
		type: "bytes",
		start(controller) {
			controller.enqueue(new Uint8Array(values));
			controller.close();
		},
	});

/** The most the core holds of a file at once, as it stores one: R2's smallest part. */
const PART = 5 * 1024 * 1024;

/** A file of `size` bytes, no two of its parts alike, so one stored twice or out of order shows. */
const patterned = (size: number) =>
	Uint8Array.from(
		{ length: size },
		(_, index) => (index * 31 + Math.floor(index / PART) * 7) % 251,
	);

/** What a file holds, short enough to compare. */
const digestOf = async (file: Uint8Array | ReadableStream<Uint8Array>) => {
	const held = await new Response(file).arrayBuffer();
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", held));

	return { size: held.byteLength, digest: digest.join(" ") };
};

const read = async (body: ReadableStream<Uint8Array>) => [
	...new Uint8Array(await new Response(body).arrayBuffer()),
];

/** The files R2 holds under a person's store, by the ref the core keeps them under. */
const filesIn = async (space: string, person: string) => {
	const ref = personRef(exports.Person.idFromName(personName(space, person)).toString());

	return (await env.FILES.list({ prefix: filesOf(ref) })).objects;
};

/** An image of three bytes the caller's agent uploads through the core as R2 is, and its id. */
const uploaded = async (caller: Caller) => {
	const issued = issuedUpload(await core().createUpload(caller, "image/png"));

	const stored = await core().Uploads_store(caller, {
		storeRef: issued.storeRef,
		token: issued.token,
		"Content-Type": "image/png",
		length: 3,
		body: bytes(1, 2, 3),
	});

	expect(stored.status).toBe(201);

	return issued.uploadId;
};

/** A video the caller's agent uploads through `through`, as `body`, said to be `length` bytes. */
const sends = async (
	through: ReturnType<typeof core>,
	caller: Caller,
	length: number,
	body: ReadableStream<Uint8Array>,
) => {
	const { uploadId, storeRef, token } = issuedUpload(
		await core().createUpload(caller, "video/mp4"),
	);

	const call = through.Uploads_store(caller, {
		storeRef,
		token,
		"Content-Type": "video/mp4",
		length,
		body,
	});

	return { uploadId, call };
};

/** Stores a file of two parts straight through `Files` over `bucket`, with the core's logger. */
const putOver = (bucket: R2Bucket, key: string) => {
	const size = PART + 10;

	return Effect.runPromise(
		Effect.gen(function* () {
			yield* (yield* Files).put(key, new Response(patterned(size)).body!, size, {
				contentType: "video/mp4",
			});
		}).pipe(Effect.provide([Files.layer(bucket), loggerLayer(CORE)])),
	);
};

/** The lines among those a spy on a console method caught: the core runs in the Worker the tests run in. */
const linesIn = (logged: MockInstance<typeof console.error>) =>
	logged.mock.calls.map(([line]) => {
		const written: JsonObject | undefined = line;

		return Predicate.isObjectOrArray(written) ? written : {};
	});

/** The lines the core wrote of calls that died, among those a spy on `console.error` caught. */
const diedIn = (logged: MockInstance<typeof console.error>) =>
	linesIn(logged).filter((line) => line["event"] === "core.call_died");

/** The lines the core wrote of R2 failing every try, among those a spy on `console.warn` caught. */
const r2FailedIn = (logged: MockInstance<typeof console.warn>) =>
	linesIn(logged).filter((line) => line["event"] === "core.r2_failed");

/**
 * What a call failed with. An RPC promise is settled into a plain one before anything inspects it:
 * reading a property of an RPC promise pipelines another call, which fails too, unhandled.
 */
// oxlint-disable-next-line anti-slop/no-unknown-returns, quality/no-unknown-returns -- conflict: what a call rejects with is unknown, as use-unknown-in-catch-callback-variable has its callback take it, and naming it anything else is an assertion no-unsafe-type-assertion refuses
const failureOf = (call: Promise<unknown>): Promise<unknown> =>
	call.then(
		() => {
			throw new Error("The call succeeded.");
		},
		// oxlint-disable-next-line anti-slop/no-unknown-parameters -- conflict: use-unknown-in-catch-callback-variable has a rejection's callback take unknown, and catch-error-name names it error, where this rule takes unknown only of a parameter named cause
		(error: unknown) => error,
	);

afterEach(() => {
	unfinished.clear();
	vi.restoreAllMocks();
});

describe("files on R2 that fails now and then", () => {
	it("serves a file whose first R2 read failed", async () => {
		const caller = callerFor("ada");
		const uploadId = await uploaded(caller);
		const logged = vi.spyOn(console, "error");

		const file = await flakyCore().Files_read(caller, { uploadId, owner: "ada" });

		expect(file.status).toBe(200);

		if (file.status !== 200) {
			return;
		}

		expect(file.contentType).toBe("image/png");
		expect(await read(file.body)).toEqual([1, 2, 3]);
		expect(diedIn(logged)).toEqual([]);
	});

	it("deletes a file whose first R2 delete failed", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const issued = issuedUpload(await core().createUpload(ada, "image/png"));
		const logged = vi.spyOn(console, "error");
		// The bytes come only once the workspace, and ada's store with it, is erased: the ticket was
		// claimed before, and the file is put after, so her store refuses to record it, and the core
		// deletes it from R2.
		let erased = false;

		const body: ReadableStream<Uint8Array> = new ReadableStream({
			type: "bytes",
			async pull(controller) {
				if (!erased) {
					erased = true;
					await core().erase(space);
				}

				controller.enqueue(new Uint8Array([1, 2, 3]));
				controller.close();
			},
		});

		const stored = await flakyCore().Uploads_store(ada, {
			storeRef: issued.storeRef,
			token: issued.token,
			"Content-Type": "image/png",
			length: 3,
			body,
		});

		expect(erased).toBe(true);
		expect(stored.status).toBe(404);
		expect(await filesIn(space, "ada")).toEqual([]);
		expect(diedIn(logged)).toEqual([]);
	});

	it("erases a workspace's files when R2 failed its first delete", async () => {
		const space = crypto.randomUUID();
		await uploaded(callerFor("ada", space));
		expect(await filesIn(space, "ada")).toHaveLength(1);
		const logged = vi.spyOn(console, "error");

		await flakyCore().erase(space);

		expect(await filesIn(space, "ada")).toEqual([]);
		expect(diedIn(logged)).toEqual([]);
	});

	it("still dies when R2 keeps failing, logged once as core.call_died, answered with its incident", async () => {
		const caller = callerFor("ada");
		const uploadId = await uploaded(caller);
		const logged = vi.spyOn(console, "error");

		const failure = await failureOf(failingCore().Files_read(caller, { uploadId, owner: "ada" }));
		const died = diedIn(logged);

		// Answered, never thrown: the adapter raises it here, in the caller, as `CallFailed`.
		expect(failure).toMatchObject({
			call: "Files_read",
			error: { code: "CallDied", message: "The call died. The callee logged why." },
		});
		expect(died).toEqual([
			expect.objectContaining({
				"loopback.call": "Files_read",
				"loopback.incident.id": expect.any(String),
				"exception.type": "FilesUnavailable",
				"exception.message": "R2 failed to store, read or delete files.",
			}),
		]);
		// The core's line and its answer name one incident, so the caller's line leads to it.
		expect(failure).toHaveProperty(["error", "incident"], died[0]?.["loopback.incident.id"]);
		expect(JSON.stringify(died)).not.toContain(R2_UNDER_LOAD);
	});

	it.each([
		["a small image", 3],
		["a file of one part exactly", PART],
		["a file of two parts exactly", 2 * PART],
		["a video of three", 2 * PART + 1234],
	])("stores %s, though R2 failed the first try at each step", async (_, size) => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const file = patterned(size);
		const logged = vi.spyOn(console, "error");
		const warned = vi.spyOn(console, "warn");
		const { uploadId, call } = await sends(flakyCore(), ada, size, new Response(file).body!);

		expect(await call).toMatchObject({ status: 201, body: { uploadId, size } });

		const stored = await core().Files_read(ada, { uploadId, owner: "ada" });

		if (stored.status !== 200) {
			throw new Error(String(stored.status));
		}

		expect(stored.contentType).toBe("video/mp4");
		expect(await digestOf(stored.body)).toEqual(await digestOf(file));
		expect(unfinished).toEqual(new Set());
		expect(diedIn(logged)).toEqual([]);
		expect(r2FailedIn(warned)).toEqual([]);
	});

	it.each([
		["a byte short of", -1],
		["a byte past", 1],
	])("keeps nothing of a file of several parts that ends %s its length", async (_, by) => {
		const space = crypto.randomUUID();
		const size = PART + 10;
		const body = new Response(patterned(size + by)).body!;
		const { call } = await sends(flakyCore(), callerFor("ada", space), size, body);

		expect(await call).toMatchObject({ status: 422, body: { code: "upload.incomplete" } });
		expect(await filesIn(space, "ada")).toEqual([]);
		expect(unfinished).toEqual(new Set());
	});

	it.each([
		["a small file", 3],
		["one of several parts", PART + 10],
	])("dies where R2 fails every try at %s, keeping none of it, with R2's code", async (_, size) => {
		const space = crypto.randomUUID();
		const logged = vi.spyOn(console, "error");
		const warned = vi.spyOn(console, "warn");
		const body = new Response(patterned(size)).body!;
		const { call } = await sends(failingCore(), callerFor("ada", space), size, body);

		expect(await failureOf(call)).toMatchObject({
			call: "Uploads_store",
			error: { code: "CallDied" },
		});
		expect(await filesIn(space, "ada")).toEqual([]);
		expect(unfinished).toEqual(new Set());
		expect(diedIn(logged)).toEqual([
			expect.objectContaining({
				"loopback.call": "Uploads_store",
				"exception.type": "FilesUnavailable",
			}),
		]);
		expect(r2FailedIn(warned)).toEqual([
			expect.objectContaining({ "loopback.r2.code": R2_UNDER_LOAD_CODE }),
		]);
		expect(JSON.stringify([...logged.mock.calls, ...warned.mock.calls])).not.toContain(
			R2_UNDER_LOAD,
		);
	});

	it("stores a file that comes in chunks that fit no part, some of them empty", async () => {
		const size = PART + 100_000;
		const file = patterned(size);
		let at = 0;

		const body = new ReadableStream<Uint8Array>({
			pull: (controller) => {
				if (at === size) {
					controller.close();

					return;
				}

				const chunk = file.slice(at, at + 77_777);
				at += chunk.byteLength;
				controller.enqueue(new Uint8Array());
				controller.enqueue(chunk);
			},
		});

		const key = `spaces/chunks-${crypto.randomUUID()}/one`;

		await Effect.runPromise(
			Effect.gen(function* () {
				yield* (yield* Files).put(key, body, size, { contentType: "video/mp4" });
			}).pipe(Effect.provide(Files.layer(env.FILES))),
		);

		const kept = await env.FILES.get(key);
		expect(kept === null ? null : await digestOf(kept.body)).toEqual(await digestOf(file));
	});

	it.each(["part", "complete"] as const)(
		"aborts an upload R2 has begun where it fails every try at a %s, keeping none of it",
		async (only) => {
			const warned = vi.spyOn(console, "warn");
			const key = `spaces/aborted-${crypto.randomUUID()}/one`;

			await failureOf(putOver(flaky(env.FILES, 3, { only }), key));

			expect(unfinished).toEqual(new Set());
			expect(await env.FILES.head(key)).toBeNull();
			expect(r2FailedIn(warned)).toEqual([
				expect.objectContaining({ "loopback.r2.code": R2_UNDER_LOAD_CODE }),
			]);
		},
	);

	it("says no code for a failure R2 gives none for, and none of its words", async () => {
		const warned = vi.spyOn(console, "warn");
		const words = "Network connection lost (attempt 2)";

		await failureOf(putOver(flaky(env.FILES, 3, { words }), `spaces/${crypto.randomUUID()}/one`));

		const [line, ...others] = r2FailedIn(warned);
		expect(others).toEqual([]);
		expect(line).toMatchObject({ event: "core.r2_failed" });
		expect(line).not.toHaveProperty(["loopback.r2.code"]);
		expect(JSON.stringify(warned.mock.calls)).not.toContain("Network connection lost");
	});

	it("refuses a file whose sender is cut off partway, keeping none of it, as no fault of the core's", async () => {
		const logged = vi.spyOn(console, "error");
		const warned = vi.spyOn(console, "warn");
		const space = crypto.randomUUID();
		const size = 2 * PART;
		let sent = false;

		const body: ReadableStream<Uint8Array> = new ReadableStream({
			type: "bytes",
			pull: (controller) => {
				if (sent) {
					controller.error(new Error("The connection was lost."));

					return;
				}

				sent = true;
				controller.enqueue(patterned(PART + 10));
			},
		});

		const { call } = await sends(flakyCore(), callerFor("ada", space), size, body);

		expect(await call).toMatchObject({ status: 422, body: { code: "upload.incomplete" } });
		expect(await filesIn(space, "ada")).toEqual([]);
		expect(unfinished).toEqual(new Set());
		expect(diedIn(logged)).toEqual([]);
		expect(r2FailedIn(warned)).toEqual([]);
	});

	describe("where each part may take a second", () => {
		const WITHIN_MS = 1000;

		/** Stores `body` as a file of `size` bytes, and answers how it ended and whether it was let go. */
		const putInTime = async (size: number, chunks: ReadonlyArray<Uint8Array>, everyMs?: number) => {
			const key = `spaces/in-time-${crypto.randomUUID()}/one`;
			const coming = [...chunks];
			let letGo = false;

			// Sends each chunk, `everyMs` apart where given, and then neither another nor its end.
			const body = new ReadableStream<Uint8Array>({
				pull: async (controller) => {
					const chunk = coming.shift();

					if (chunk === undefined) {
						return Promise.withResolvers<void>().promise;
					}

					if (everyMs !== undefined) {
						await new Promise((resolve) => {
							setTimeout(resolve, everyMs);
						});
					}

					if (letGo) {
						return;
					}

					controller.enqueue(chunk);

					if (coming.length === 0 && everyMs !== undefined) {
						controller.close();
					}
				},
				cancel: () => {
					letGo = true;
				},
			});

			const ended = await Effect.runPromise(
				Effect.gen(function* () {
					return yield* (yield* Files).put(key, body, size, { contentType: "video/mp4" }).pipe(
						Effect.as("stored"),
						Effect.catchTag("UploadTooSlow", () => Effect.succeed("too slow")),
					);
				}).pipe(Effect.provide(Files.layer(flaky(env.FILES, 0), WITHIN_MS))),
			);

			return { ended, letGo, kept: (await env.FILES.head(key))?.size };
		};

		it.each([
			{ stops: "in its only part", size: 10, sent: 1 },
			{ stops: "in its second part", size: 2 * PART, sent: PART + 1 },
			{ stops: "after its last byte, before its end", size: 10, sent: 10 },
			{ stops: "after its last part, before its end", size: PART + 10, sent: PART + 10 },
		])("lets go of a file that stops $stops, keeping none of it", async ({ size, sent }) => {
			expect(await putInTime(size, [patterned(sent)])).toEqual({
				ended: "too slow",
				letGo: true,
				kept: undefined,
			});
			expect(unfinished).toEqual(new Set());
		});

		it("makes room for a part only as its bytes come", async () => {
			const room = vi.spyOn(ArrayBuffer.prototype, "transfer");

			expect(await putInTime(PART, [new Uint8Array(1)])).toMatchObject({ ended: "too slow" });
			expect(room.mock.calls).toEqual([[1]]);
		});

		it("lets go of a part whose bytes keep coming past its time", async () => {
			const drips = Array.from({ length: 40 }, () => new Uint8Array(1));

			expect(await putInTime(drips.length, drips, 100)).toEqual({
				ended: "too slow",
				letGo: true,
				kept: undefined,
			});
		});

		it("stores a file that takes longer than one part may, each of its parts in time", async () => {
			const file = patterned(4 * PART);
			const parts = Array.from({ length: 4 }, (_, at) => file.slice(at * PART, (at + 1) * PART));

			expect(await putInTime(file.byteLength, parts, 400)).toEqual({
				ended: "stored",
				letGo: false,
				kept: file.byteLength,
			});
		});
	});

	it("stores a picture whose first try failed, and leaves one already there as it was", async () => {
		const key = `spaces/pictures-${crypto.randomUUID()}/one.webp`;

		const putOnce = (values: ReadonlyArray<number>) =>
			Effect.runPromise(
				Effect.gen(function* () {
					yield* (yield* Files).putOnce(key, Uint8Array.from(values), {
						contentType: "image/webp",
					});
				}).pipe(Effect.provide(Files.layer(flaky(env.FILES, 1)))),
			);

		await putOnce([1, 2, 3]);
		await putOnce([4, 5, 6]);

		const kept = await env.FILES.get(key);
		expect(kept === null ? null : await read(kept.body)).toEqual([1, 2, 3]);
	});
});
