import { listDurableObjectIds } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { fileKey, Files } from "../../src/core/files.ts";
import { isPictureId, pictureKey, picturesOf } from "../../src/core/index.ts";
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
	holder.kind === "workspace" ? refOf(space) : refOf(space, holder.person);

/** The workspace's own picture's holder. */
const WORKSPACE: PictureHolder = { kind: "workspace" };

/** A person's picture's holder, by their id. */
const personHolder = (person: string): PictureHolder => ({ kind: "person", person });

const ADA = personHolder("ada");
const BO = personHolder("bo");
const DEE = personHolder("dee");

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
		await placed(space, WORKSPACE, id, [7, 8, 9]);

		expect(await readOf(await core().readPicture(space, WORKSPACE, id))).toEqual({
			status: 200,
			contentType: "image/webp",
			body: [7, 8, 9],
		});
	});

	it("streams a person's picture from under their own store's ref, making no store and registering no one", async () => {
		const space = crypto.randomUUID();
		const id = newId();
		await placed(space, ADA, id, [4, 5, 6]);
		const before = await stores();

		expect(await readOf(await core().readPicture(space, ADA, id))).toEqual({
			status: 200,
			contentType: "image/webp",
			body: [4, 5, 6],
		});
		expect(await stores()).toBe(before);
		expect(await registered(space)).toEqual([]);
	});

	it("answers 404 for an id its holder has no picture at", async () => {
		const space = crypto.randomUUID();
		await placed(space, WORKSPACE, newId());
		await placed(space, ADA, newId());

		expect(await core().readPicture(space, WORKSPACE, newId())).toEqual(NO_PICTURE);
		expect(await core().readPicture(space, ADA, newId())).toEqual(NO_PICTURE);
	});

	it("answers 404 for an id not shaped like one, even with a file at the key it would name", async () => {
		const space = crypto.randomUUID();

		for (const id of ["../x", "A".repeat(21), "A".repeat(23), `${"A".repeat(21)}.`, ""]) {
			// oxlint-disable-next-line no-await-in-loop -- each file is put once the one before it is, as files put together under one prefix race on the folders they share
			await placed(space, WORKSPACE, id);
			// oxlint-disable-next-line no-await-in-loop -- read once its file is there
			expect(await core().readPicture(space, WORKSPACE, id), JSON.stringify(id)).toEqual(
				NO_PICTURE,
			);
		}
	});

	it("answers 404 for another holder's id: a person's read as the workspace's or as another person's, and the workspace's read as a person's", async () => {
		const space = crypto.randomUUID();
		const adas = newId();
		const workspaces = newId();
		await placed(space, ADA, adas, [1]);
		await placed(space, WORKSPACE, workspaces, [2]);

		expect(await core().readPicture(space, WORKSPACE, adas)).toEqual(NO_PICTURE);
		expect(await core().readPicture(space, BO, adas)).toEqual(NO_PICTURE);
		expect(await core().readPicture(space, ADA, workspaces)).toEqual(NO_PICTURE);
		// Each is there, read as its own holder's.
		expect(await readOf(await core().readPicture(space, ADA, adas))).toMatchObject({
			status: 200,
			body: [1],
		});
		expect(await readOf(await core().readPicture(space, WORKSPACE, workspaces))).toMatchObject({
			status: 200,
			body: [2],
		});
	});

	it('reads a person whose id is "workspace" as that person, never as the workspace', async () => {
		const space = crypto.randomUUID();
		const named = personHolder("workspace");
		const theirs = newId();
		const workspaces = newId();
		await placed(space, named, theirs, [1]);
		await placed(space, WORKSPACE, workspaces, [2]);

		expect(await core().readPicture(space, WORKSPACE, theirs)).toEqual(NO_PICTURE);
		expect(await core().readPicture(space, named, workspaces)).toEqual(NO_PICTURE);
		expect(await readOf(await core().readPicture(space, named, theirs))).toMatchObject({
			status: 200,
			body: [1],
		});
		expect(await readOf(await core().readPicture(space, WORKSPACE, workspaces))).toMatchObject({
			status: 200,
			body: [2],
		});

		await core().removePicture(space, named);

		expect(await picturesIn(space, named)).toEqual([]);
		expect(await picturesIn(space, WORKSPACE)).toEqual([pictureKey(refOf(space), workspaces)]);
	});

	it("answers 404 for another workspace's picture, its own or a person's of the same name", async () => {
		const space = crypto.randomUUID();
		const other = crypto.randomUUID();
		const theirs = newId();
		const adas = newId();
		await placed(other, WORKSPACE, theirs);
		await placed(other, ADA, adas);

		expect(await core().readPicture(space, WORKSPACE, theirs)).toEqual(NO_PICTURE);
		expect(await core().readPicture(space, ADA, adas)).toEqual(NO_PICTURE);
	});

	it("serves a picture whose first R2 read failed", async () => {
		const space = crypto.randomUUID();
		const id = newId();
		await placed(space, ADA, id, [3, 2, 1]);

		expect(await readOf(await flakyCore().readPicture(space, ADA, id))).toEqual({
			status: 200,
			contentType: "image/webp",
			body: [3, 2, 1],
		});
	});

	it("serves the workspace's picture on a core made moments ago, and fails as StoreUnreachable for a person's, making no store", async () => {
		const space = crypto.randomUUID();
		const workspaces = newId();
		const adas = newId();
		await placed(space, WORKSPACE, workspaces);
		await placed(space, ADA, adas);
		const before = await stores();

		expect((await unboundCore().readPicture(space, WORKSPACE, workspaces)).status).toBe(200);
		expect(await failureOf(unboundCore().readPicture(space, ADA, adas))).toMatchObject({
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
		await placed(space, ADA, newId());
		await placed(space, ADA, newId());
		const upload = fileKey(refOf(space, "ada"), "an-upload");
		await env.FILES.put(upload, new Uint8Array([1]));
		const workspaces = await placed(space, WORKSPACE, newId());
		const bos = await placed(space, BO, newId());
		expect(await picturesIn(space, ADA)).toHaveLength(2);

		await expect(core().removePicture(space, ADA)).resolves.toBeUndefined();

		expect(await picturesIn(space, ADA)).toEqual([]);
		expect(await keysUnder(upload)).toEqual([upload]);
		expect(await picturesIn(space, WORKSPACE)).toEqual([workspaces]);
		expect(await picturesIn(space, BO)).toEqual([bos]);
	});

	it("deletes the workspace's pictures and no person's", async () => {
		const space = crypto.randomUUID();
		await placed(space, WORKSPACE, newId());
		const adas = await placed(space, ADA, newId());

		await core().removePicture(space, WORKSPACE);

		expect(await picturesIn(space, WORKSPACE)).toEqual([]);
		expect(await picturesIn(space, ADA)).toEqual([adas]);
	});

	it("does nothing for a holder with no picture, however often, making no store and registering no one", async () => {
		const space = crypto.randomUUID();
		const before = await stores();

		await core().removePicture(space, ADA);
		await core().removePicture(space, ADA);
		await core().removePicture(space, WORKSPACE);

		expect(await stores()).toBe(before);
		expect(await registered(space)).toEqual([]);
	});

	it("deletes a picture whose first R2 delete failed", async () => {
		const space = crypto.randomUUID();
		await placed(space, ADA, newId());

		await flakyCore().removePicture(space, ADA);

		expect(await picturesIn(space, ADA)).toEqual([]);
	});
});

/**
 * A holder the core must refuse, typed as a host never could send it.
 *
 * SAFETY: what is handed in is what the core must refuse, which a holder typed as the host's is
 * never is.
 */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion, typescript/no-unnecessary-type-parameters -- the test hands the core what its type refuses, to see it refused: typed as what the core takes, it would be nothing to refuse; and conflict: no-unknown-parameters refuses unknown for what the test hands the core, which is of any kind, as a refusal's test needs, and no declared type takes every one
const unchecked = <A>(holder: A) => holder as never;

/** Holders no host should send: the old text form among them, which once named the workspace. */
const NOT_HOLDERS = [
	"workspace",
	"ada",
	null,
	{},
	{ kind: "team" },
	{ kind: "person" },
	{ kind: "person", person: "" },
	{ kind: "person", person: 7 },
];

/** What the core throws for a holder that isn't one, as it arrives across RPC. */
const NOT_A_HOLDER = {
	name: "TypeError",
	message: "A picture's holder is the workspace or a person named by their id.",
};

describe("a holder that isn't one", () => {
	it("is thrown as the host's bug by a read and a removal, which read and remove nothing", async () => {
		const space = crypto.randomUUID();
		const id = newId();
		const workspaces = await placed(space, WORKSPACE, id);
		const adas = await placed(space, ADA, id);

		const failures = await Promise.all(
			NOT_HOLDERS.flatMap((holder) => [
				failureOf(core().readPicture(space, unchecked(holder), id)),
				failureOf(core().removePicture(space, unchecked(holder))),
			]),
		);

		expect(failures).toHaveLength(NOT_HOLDERS.length * 2);

		for (const failure of failures) {
			expect(failure).toMatchObject(NOT_A_HOLDER);
		}

		expect(await picturesIn(space, WORKSPACE)).toEqual([workspaces]);
		expect(await picturesIn(space, ADA)).toEqual([adas]);
	});
});

describe("a picture, when its holder goes", () => {
	it("goes with a person who opened Loopback, when they're removed", async () => {
		const space = crypto.randomUUID();
		await opened(space, "ada");
		await placed(space, ADA, newId());
		const workspaces = await placed(space, WORKSPACE, newId());
		expect(await registered(space)).toEqual(["ada"]);

		await core().removePerson(space, "ada");

		expect(await picturesIn(space, ADA)).toEqual([]);
		expect(await picturesIn(space, WORKSPACE)).toEqual([workspaces]);
	});

	it("goes with a person who never opened Loopback, when they're removed, and no store is made for them", async () => {
		const space = crypto.randomUUID();
		await opened(space, "bo");
		await placed(space, DEE, newId());
		const bos = await placed(space, BO, newId());
		expect(await registered(space)).toEqual(["bo"]);
		const before = await stores();

		await core().removePerson(space, "dee");

		expect(await picturesIn(space, DEE)).toEqual([]);
		expect(await picturesIn(space, BO)).toEqual([bos]);
		expect(await stores()).toBe(before);
		expect(await registered(space)).toEqual(["bo"]);
	});

	it("goes with the workspace, its own and each of its people's, when it's erased, and no other workspace's", async () => {
		const space = crypto.randomUUID();
		const other = crypto.randomUUID();
		await opened(space, "ada");
		await opened(space, "bo");
		await placed(space, WORKSPACE, newId());
		await placed(space, ADA, newId());
		await placed(space, BO, newId());
		const theirs = await placed(other, WORKSPACE, newId());
		const otherAdas = await placed(other, ADA, newId());

		await core().erase(space);

		expect(await picturesIn(space, WORKSPACE)).toEqual([]);
		expect(await picturesIn(space, ADA)).toEqual([]);
		expect(await picturesIn(space, BO)).toEqual([]);
		expect(await picturesIn(other, WORKSPACE)).toEqual([theirs]);
		expect(await picturesIn(other, ADA)).toEqual([otherAdas]);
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
		const workspaces = await placed(space, WORKSPACE, newId());

		await run(put(ref, first, new Uint8Array([1, 2])));
		await run(put(ref, second, new Uint8Array([3, 4, 5])));
		const stored = await env.FILES.get(pictureKey(ref, second));
		expect(stored?.httpMetadata?.contentType).toBe("image/webp");
		expect(stored === null ? null : await read(stored.body)).toEqual([3, 4, 5]);
		expect(await picturesIn(space, ADA)).toHaveLength(2);

		await run(keep(ref, second));

		expect(await picturesIn(space, ADA)).toEqual([pictureKey(ref, second)]);
		expect(await keysUnder(upload)).toEqual([upload]);
		expect(await picturesIn(space, WORKSPACE)).toEqual([workspaces]);
	});
});
