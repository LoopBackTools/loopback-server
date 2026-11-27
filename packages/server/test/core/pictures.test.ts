import { listDurableObjectIds } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { fileKey, Files } from "../../src/core/files.ts";
import { isPictureId, pictureKey, picturesOf, WORKSPACE_PICTURE } from "../../src/core/index.ts";
import { keep, put } from "../../src/core/pictures.ts";
import { personName, personRef } from "../../src/core/space/rpc.ts";
import { rpcOf } from "../../src/edge/index.ts";
import { StoreUnreachable } from "../../src/rpc.ts";
import type { FileAnswer, PictureHolder, Refusal } from "../../src/rpc.ts";
import { core, unboundCore } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { personStores, spaceClientFor } from "./stores.ts";

/**
 * Each holder's picture, the workspace's or a person's, in the core's own bucket under the ref of
 * the store that holds it, read and removed by the host through the binding as an edge reaches the
 * core. Until the core takes pictures itself, each is put straight into the bucket where it would
 * have stored one.
 */

/** The ref of a workspace's store, or of a person's store in it, as its files are kept under. */
const refOf = (space: string, person?: string) =>
	person === undefined
		? exports.Space.idFromName(space).toString()
		: personRef(exports.Person.idFromName(personName(space, person)).toString());

/** The ref a holder's pictures are kept under: the workspace's, or the person's. */
const holderRef = (space: string, holder: PictureHolder) =>
	holder === WORKSPACE_PICTURE ? refOf(space) : refOf(space, holder);

/** A picture's id as the platform picks one: 128 random bits in base64url, unpadded. */
const newId = () =>
	btoa(String.fromCodePoint(...crypto.getRandomValues(new Uint8Array(16))))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");

/** Puts bytes where a holder's picture of `id` would be stored, and says where. */
const placed = async (space: string, holder: PictureHolder, id: string, bytes = [1, 2, 3]) => {
	const key = pictureKey(holderRef(space, holder), id);
	await env.FILES.put(key, new Uint8Array(bytes), { httpMetadata: { contentType: "image/webp" } });

	return key;
};

/** Every key the bucket holds under a prefix. */
const keysUnder = async (prefix: string) =>
	(await env.FILES.list({ prefix })).objects.map(({ key }) => key);

/** Every key the bucket holds under a holder's pictures. */
const picturesIn = (space: string, holder: PictureHolder) =>
	keysUnder(picturesOf(holderRef(space, holder)));

const read = async (body: ReadableStream<Uint8Array>) => [
	...new Uint8Array(await new Response(body).arrayBuffer()),
];

/** What a read of a picture answers, with its body read as its bytes, which an equality can compare. */
const readOf = async (answer: FileAnswer | Refusal<404>) =>
	answer.status === 200 ? { ...answer, body: await read(answer.body) } : answer;

/** What the core answers a picture that isn't there, whichever way it isn't. */
const NO_PICTURE = { status: 404, body: { code: "not_found", message: "No such picture." } };

/** How many people's stores the core has made. */
const stores = async () => (await listDurableObjectIds(personStores())).length;

/** Who the workspace's registry holds: whose store has taken a call. */
const registered = (space: string) => Effect.runPromise(spaceClientFor(space).people());

/** A person who opens Loopback: their agent asks a question, so their store is made and registered. */
const opened = async (space: string, person: string) => {
	const asked = await core().askQuestion(
		callerFor(person, space),
		{ questions: [{ question: "Here?" }], project: "pictures-test" },
		undefined,
		undefined,
		undefined,
	);

	if (asked.outcome !== "started") {
		throw new Error(asked.outcome);
	}
};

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

/** The core over R2 that fails each call's first read and first delete (`worker.ts`). */
const flakyCore = () => rpcOf(env.FLAKY_FILES_CORE);

describe("where a picture lives", () => {
	it("is under its holder's store's files, by its id, as WebP", () => {
		const ref = refOf("anywhere", "ada");
		const id = newId();

		expect(WORKSPACE_PICTURE).toBe("workspace");
		expect(picturesOf(ref)).toBe(`spaces/${ref}/pictures/`);
		expect(pictureKey(ref, id)).toBe(`spaces/${ref}/pictures/${id}.webp`);
	});

	it("is named by an id of 22 base64url characters, and nothing else is one", () => {
		expect(isPictureId(newId())).toBe(true);
		expect(isPictureId("AAAAAAAAAAAAAAAAAAAAAA")).toBe(true);
		expect(isPictureId("az09AZ_-az09AZ_-az09AZ")).toBe(true);

		for (const id of [
			"",
			"../x",
			"A".repeat(21),
			"A".repeat(23),
			`${"A".repeat(21)}+`,
			`${"A".repeat(21)}/`,
			`${"A".repeat(21)}=`,
			`${"A".repeat(21)}.`,
			`${"A".repeat(21)}é`,
			`${"A".repeat(21)}\n`,
		]) {
			expect(isPictureId(id), JSON.stringify(id)).toBe(false);
		}
	});
});

describe("a holder's picture, read by the host", () => {
	it("streams the workspace's picture from under the workspace's ref, as WebP", async () => {
		const space = crypto.randomUUID();
		const id = newId();
		await placed(space, WORKSPACE_PICTURE, id, [7, 8, 9]);

		expect(await readOf(await core().readPicture(space, WORKSPACE_PICTURE, id))).toEqual({
			status: 200,
			contentType: "image/webp",
			body: [7, 8, 9],
		});
	});

	it("streams a person's picture from under their own store's ref, making no store and registering no one", async () => {
		const space = crypto.randomUUID();
		const id = newId();
		await placed(space, "ada", id, [4, 5, 6]);
		const before = await stores();

		expect(await readOf(await core().readPicture(space, "ada", id))).toEqual({
			status: 200,
			contentType: "image/webp",
			body: [4, 5, 6],
		});
		expect(await stores()).toBe(before);
		expect(await registered(space)).toEqual([]);
	});

	it("answers 404 for an id its holder has no picture at", async () => {
		const space = crypto.randomUUID();
		await placed(space, WORKSPACE_PICTURE, newId());
		await placed(space, "ada", newId());

		expect(await core().readPicture(space, WORKSPACE_PICTURE, newId())).toEqual(NO_PICTURE);
		expect(await core().readPicture(space, "ada", newId())).toEqual(NO_PICTURE);
	});

	it("answers 404 for an id not shaped like one, even with a file at the key it would name", async () => {
		const space = crypto.randomUUID();

		for (const id of ["../x", "A".repeat(21), "A".repeat(23), `${"A".repeat(21)}.`, ""]) {
			// oxlint-disable-next-line no-await-in-loop -- each file is put once the one before it is, as files put together under one prefix race on the folders they share
			await placed(space, WORKSPACE_PICTURE, id);
			// oxlint-disable-next-line no-await-in-loop -- read once its file is there
			expect(await core().readPicture(space, WORKSPACE_PICTURE, id), JSON.stringify(id)).toEqual(
				NO_PICTURE,
			);
		}
	});

	it("answers 404 for another holder's id: a person's read as the workspace's or as another person's, and the workspace's read as a person's", async () => {
		const space = crypto.randomUUID();
		const adas = newId();
		const workspaces = newId();
		await placed(space, "ada", adas, [1]);
		await placed(space, WORKSPACE_PICTURE, workspaces, [2]);

		expect(await core().readPicture(space, WORKSPACE_PICTURE, adas)).toEqual(NO_PICTURE);
		expect(await core().readPicture(space, "bo", adas)).toEqual(NO_PICTURE);
		expect(await core().readPicture(space, "ada", workspaces)).toEqual(NO_PICTURE);
		// Each is there, read as its own holder's.
		expect(await readOf(await core().readPicture(space, "ada", adas))).toMatchObject({
			status: 200,
			body: [1],
		});
		expect(
			await readOf(await core().readPicture(space, WORKSPACE_PICTURE, workspaces)),
		).toMatchObject({ status: 200, body: [2] });
	});

	it("answers 404 for another workspace's picture, its own or a person's of the same name", async () => {
		const space = crypto.randomUUID();
		const other = crypto.randomUUID();
		const theirs = newId();
		const adas = newId();
		await placed(other, WORKSPACE_PICTURE, theirs);
		await placed(other, "ada", adas);

		expect(await core().readPicture(space, WORKSPACE_PICTURE, theirs)).toEqual(NO_PICTURE);
		expect(await core().readPicture(space, "ada", adas)).toEqual(NO_PICTURE);
	});

	it("serves a picture whose first R2 read failed", async () => {
		const space = crypto.randomUUID();
		const id = newId();
		await placed(space, "ada", id, [3, 2, 1]);

		expect(await readOf(await flakyCore().readPicture(space, "ada", id))).toEqual({
			status: 200,
			contentType: "image/webp",
			body: [3, 2, 1],
		});
	});

	it("serves the workspace's picture on a core made moments ago, and fails as StoreUnreachable for a person's, making no store", async () => {
		const space = crypto.randomUUID();
		const workspaces = newId();
		const adas = newId();
		await placed(space, WORKSPACE_PICTURE, workspaces);
		await placed(space, "ada", adas);
		const before = await stores();

		expect((await unboundCore().readPicture(space, WORKSPACE_PICTURE, workspaces)).status).toBe(
			200,
		);
		expect(await failureOf(unboundCore().readPicture(space, "ada", adas))).toMatchObject({
			name: new StoreUnreachable().name,
			remote: true,
		});
		expect(await stores()).toBe(before);
	});
});

describe("removing a holder's picture", () => {
	it("deletes every picture of the person's, and leaves their other files, the workspace's pictures and everyone else's", async () => {
		const space = crypto.randomUUID();
		// Two of hers, as a store whose deleting of the one before failed would leave.
		await placed(space, "ada", newId());
		await placed(space, "ada", newId());
		const upload = fileKey(refOf(space, "ada"), "an-upload");
		await env.FILES.put(upload, new Uint8Array([1]));
		const workspaces = await placed(space, WORKSPACE_PICTURE, newId());
		const bos = await placed(space, "bo", newId());
		expect(await picturesIn(space, "ada")).toHaveLength(2);

		await expect(core().removePicture(space, "ada")).resolves.toBeUndefined();

		expect(await picturesIn(space, "ada")).toEqual([]);
		expect(await keysUnder(upload)).toEqual([upload]);
		expect(await picturesIn(space, WORKSPACE_PICTURE)).toEqual([workspaces]);
		expect(await picturesIn(space, "bo")).toEqual([bos]);
	});

	it("deletes the workspace's pictures and no person's", async () => {
		const space = crypto.randomUUID();
		await placed(space, WORKSPACE_PICTURE, newId());
		const adas = await placed(space, "ada", newId());

		await core().removePicture(space, WORKSPACE_PICTURE);

		expect(await picturesIn(space, WORKSPACE_PICTURE)).toEqual([]);
		expect(await picturesIn(space, "ada")).toEqual([adas]);
	});

	it("does nothing for a holder with no picture, however often, making no store and registering no one", async () => {
		const space = crypto.randomUUID();
		const before = await stores();

		await core().removePicture(space, "ada");
		await core().removePicture(space, "ada");
		await core().removePicture(space, WORKSPACE_PICTURE);

		expect(await stores()).toBe(before);
		expect(await registered(space)).toEqual([]);
	});

	it("deletes a picture whose first R2 delete failed", async () => {
		const space = crypto.randomUUID();
		await placed(space, "ada", newId());

		await flakyCore().removePicture(space, "ada");

		expect(await picturesIn(space, "ada")).toEqual([]);
	});
});

describe("a picture, when its holder goes", () => {
	it("goes with a person who opened Loopback, when they're removed", async () => {
		const space = crypto.randomUUID();
		await opened(space, "ada");
		await placed(space, "ada", newId());
		const workspaces = await placed(space, WORKSPACE_PICTURE, newId());
		expect(await registered(space)).toEqual(["ada"]);

		await core().removePerson(space, "ada");

		expect(await picturesIn(space, "ada")).toEqual([]);
		expect(await picturesIn(space, WORKSPACE_PICTURE)).toEqual([workspaces]);
	});

	it("goes with a person who never opened Loopback, when they're removed, and no store is made for them", async () => {
		const space = crypto.randomUUID();
		await opened(space, "bo");
		await placed(space, "dee", newId());
		const bos = await placed(space, "bo", newId());
		expect(await registered(space)).toEqual(["bo"]);
		const before = await stores();

		await core().removePerson(space, "dee");

		expect(await picturesIn(space, "dee")).toEqual([]);
		expect(await picturesIn(space, "bo")).toEqual([bos]);
		expect(await stores()).toBe(before);
		expect(await registered(space)).toEqual(["bo"]);
	});

	it("goes with the workspace, its own and each of its people's, when it's erased, and no other workspace's", async () => {
		const space = crypto.randomUUID();
		const other = crypto.randomUUID();
		await opened(space, "ada");
		await opened(space, "bo");
		await placed(space, WORKSPACE_PICTURE, newId());
		await placed(space, "ada", newId());
		await placed(space, "bo", newId());
		const theirs = await placed(other, WORKSPACE_PICTURE, newId());
		const otherAdas = await placed(other, "ada", newId());

		await core().erase(space);

		expect(await picturesIn(space, WORKSPACE_PICTURE)).toEqual([]);
		expect(await picturesIn(space, "ada")).toEqual([]);
		expect(await picturesIn(space, "bo")).toEqual([]);
		expect(await picturesIn(other, WORKSPACE_PICTURE)).toEqual([theirs]);
		expect(await picturesIn(other, "ada")).toEqual([otherAdas]);
	});
});

/** Runs one of the pictures' own steps over the core's bucket, as the core runs them. */
const run = <A>(effect: Effect.Effect<A, never, Files>) =>
	Effect.runPromise(Effect.provide(effect, Files.layer(env.FILES)));

describe("storing and keeping a holder's picture", () => {
	it("puts WebP bytes at the holder's key, and keeps only the one named, leaving their other files and everyone else's pictures", async () => {
		const space = crypto.randomUUID();
		const ref = refOf(space, "ada");
		const first = newId();
		const second = newId();
		const upload = fileKey(ref, "an-upload");
		await env.FILES.put(upload, new Uint8Array([1]));
		const workspaces = await placed(space, WORKSPACE_PICTURE, newId());

		await run(put(ref, first, new Uint8Array([1, 2])));
		await run(put(ref, second, new Uint8Array([3, 4, 5])));
		const stored = await env.FILES.get(pictureKey(ref, second));
		expect(stored?.httpMetadata?.contentType).toBe("image/webp");
		expect(stored === null ? null : await read(stored.body)).toEqual([3, 4, 5]);
		expect(await picturesIn(space, "ada")).toHaveLength(2);

		await run(keep(ref, second));

		expect(await picturesIn(space, "ada")).toEqual([pictureKey(ref, second)]);
		expect(await keysUnder(upload)).toEqual([upload]);
		expect(await picturesIn(space, WORKSPACE_PICTURE)).toEqual([workspaces]);
	});
});
