import { env, exports } from "cloudflare:workers";
import { Predicate } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import { filesOf } from "../../src/core/files.ts";
import { personName, personRef } from "../../src/core/space/rpc.ts";
import { rpcOf } from "../../src/edge/index.ts";
import { coreCalls } from "../../src/rpc/calls.ts";
import type { Caller } from "../../src/rpc/index.ts";
import { core, TEST_CALLER } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { issuedUpload } from "./answered.ts";
import { R2_UNDER_LOAD } from "./r2.ts";
import type { JsonObject } from "../json.ts";

/**
 * The core's files over R2 as it is now and then under load, through the binding as an edge reaches
 * the core: R2 failing a call's first read or delete, which the core tries again, and R2 failing
 * every try the core makes, which still dies.
 */

/** The core over R2 that fails each call's first read and first delete (`worker.ts`). */
const flakyCore = () => coreCalls(rpcOf(env.FLAKY_FILES_CORE), TEST_CALLER);

/** The core over R2 that fails each call's first three reads and deletes (`worker.ts`). */
const failingCore = () => coreCalls(rpcOf(env.FAILING_FILES_CORE), TEST_CALLER);

const bytes = (...values: Array<number>): ReadableStream<Uint8Array> =>
	new ReadableStream({
		type: "bytes",
		start(controller) {
			controller.enqueue(new Uint8Array(values));
			controller.close();
		},
	});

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

/** The lines among those a spy on a console method caught: the core runs in the Worker the tests run in. */
const linesIn = (logged: MockInstance<typeof console.error>) =>
	logged.mock.calls.map(([line]) => {
		const written: JsonObject | undefined = line;

		return Predicate.isObjectOrArray(written) ? written : {};
	});

/** The lines the core wrote of calls that died, among those a spy on `console.error` caught. */
const diedIn = (logged: MockInstance<typeof console.error>) =>
	linesIn(logged).filter((line) => line["event"] === "core.call_died");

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
				"exception.message": "R2 failed to read or delete files.",
			}),
		]);
		// The core's line and its answer name one incident, so the caller's line leads to it.
		expect(failure).toHaveProperty(["error", "incident"], died[0]?.["loopback.incident.id"]);
		expect(JSON.stringify(died)).not.toContain(R2_UNDER_LOAD);
	});
});
