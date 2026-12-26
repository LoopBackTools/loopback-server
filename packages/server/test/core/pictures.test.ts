import { listDurableObjectIds } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import {
	IMAGE_MAX_BYTES,
	PICTURE_LIMIT_WORDS,
	PICTURE_TYPE_NAMES,
	PICTURE_TYPES,
} from "@loopbacktools/contract";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { fileKey, Files } from "../../src/core/files.ts";
import { isPictureId, pictureKey, picturesOf } from "../../src/core/index.ts";
import { personName, personRef } from "../../src/core/space/rpc.ts";
import { rpcOf } from "../../src/edge/index.ts";
import { coreCalls } from "../../src/rpc/calls.ts";
import type { CoreCalls, FileAnswer, PictureHolder, Refusal } from "../../src/rpc/index.ts";
import { core, TEST_CALLER, unboundCore } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { ascii, AVIF, fixtureOf, images, JPEG, png, STAND_IN_WEBP } from "./images.ts";
import { staging, unstaged } from "./r2.ts";
import { personStores, spaceClientFor } from "./stores.ts";
import { ALPHA, EXIF, EXIF_CHUNK, VP8, vp8x, webp, XMP, XMP_CHUNK } from "./webp.ts";

/**
 * Each holder's picture, the workspace's or a person's, in the core's own bucket under the ref of
 * the store that holds it, stored, kept, read and removed by the host through the binding as an
 * edge reaches the core. A picture is stored by the core with Cloudflare Images stood in
 * (`images.ts`); one for a keep, a read or a removal alone is put straight into the bucket where it
 * would have been stored, as is what the core would never store, such as a file at an id not shaped
 * like one.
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

/** A picture's id as a host picks one: 128 random bits in base64url, unpadded. */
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

/**
 * Waits until a file put now is stored later than the one at `key`, by R2's time, which counts in
 * milliseconds: a keep deletes only what was stored before what it keeps.
 */
const pastUploadOf = async (key: string) => {
	const uploaded = (await env.FILES.head(key))?.uploaded.getTime() ?? 0;

	await vi.waitFor(() => {
		expect(Date.now()).toBeGreaterThan(uploaded);
	});
};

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
const flakyCore = () => coreCalls(rpcOf(env.FLAKY_FILES_CORE), TEST_CALLER);

/** That core over R2 that answers as a test stages it (`worker.ts`, `staging`), so keeps race. */
const heldKeepsCore = () => coreCalls(rpcOf(env.HELD_KEEPS_CORE), TEST_CALLER);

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
			error: { code: "StoreUnreachable" },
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

/** What the core answers an id not shaped like one with, as its adapter raises it. */
const NOT_AN_ID = {
	error: {
		code: "CallInvalid",
		message: "A picture's id is 22 base64url characters, which the host picks.",
	},
};

/** Ids no host should send. */
const NOT_IDS = ["../x", "A".repeat(21), "A".repeat(23), ""];

describe("keeping a holder's picture", () => {
	it("deletes the holder's pictures stored before the one kept, and leaves it, one stored after it, their other files and everyone else's pictures", async () => {
		const space = crypto.randomUUID();
		const workspaces = await placed(space, WORKSPACE, newId());
		const bos = await placed(space, BO, newId());
		const upload = fileKey(refOf(space, "ada"), "an-upload");
		await env.FILES.put(upload, new Uint8Array([1]));
		const older = await placed(space, ADA, newId());
		await pastUploadOf(older);
		const id = newId();
		const kept = await placed(space, ADA, id);
		await pastUploadOf(kept);
		const later = await placed(space, ADA, newId());

		await expect(core().keepPicture(space, ADA, id)).resolves.toBeUndefined();

		expect(await picturesIn(space, ADA)).toEqual([kept, later].toSorted());
		expect(await keysUnder(upload)).toEqual([upload]);
		expect(await picturesIn(space, WORKSPACE)).toEqual([workspaces]);
		expect(await picturesIn(space, BO)).toEqual([bos]);
	});

	it("deletes nothing for an id the holder has no picture at, however often, making no store and registering no one", async () => {
		const space = crypto.randomUUID();
		const adas = await placed(space, ADA, newId());
		await pastUploadOf(adas);
		const before = await stores();

		await core().keepPicture(space, ADA, newId());
		await core().keepPicture(space, ADA, newId());
		await core().keepPicture(space, WORKSPACE, newId());

		expect(await picturesIn(space, ADA)).toEqual([adas]);
		expect(await stores()).toBe(before);
		expect(await registered(space)).toEqual([]);
	});

	it("keeps a picture whose first R2 delete failed", async () => {
		const space = crypto.randomUUID();
		const older = await placed(space, ADA, newId());
		await pastUploadOf(older);
		const id = newId();
		const kept = await placed(space, ADA, id);

		await flakyCore().keepPicture(space, ADA, id);

		expect(await picturesIn(space, ADA)).toEqual([kept]);
	});

	it("answers as the host's bug, CallInvalid, an id not shaped like one, deleting nothing", async () => {
		const space = crypto.randomUUID();
		const adas = await placed(space, ADA, newId());

		const failures = await Promise.all(
			NOT_IDS.map(async (id) => failureOf(core().keepPicture(space, ADA, id))),
		);

		expect(failures).toMatchObject(NOT_IDS.map(() => NOT_AN_ID));
		expect(await picturesIn(space, ADA)).toEqual([adas]);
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

/** What the core answers a holder that isn't one with, as its adapter raises it. */
const NOT_A_HOLDER = {
	error: {
		code: "CallInvalid",
		message: "A picture's holder is the workspace or a person named by their id.",
	},
};

describe("a holder that isn't one", () => {
	it("is answered as the host's bug, CallInvalid, by a keep, a read and a removal, which read and remove nothing", async () => {
		const space = crypto.randomUUID();
		const id = newId();
		const workspaces = await placed(space, WORKSPACE, id);
		const adas = await placed(space, ADA, id);

		const failures = await Promise.all(
			NOT_HOLDERS.flatMap((holder) => [
				failureOf(core().keepPicture(space, unchecked(holder), newId())),
				failureOf(core().readPicture(space, unchecked(holder), id)),
				failureOf(core().removePicture(space, unchecked(holder))),
			]),
		);

		expect(failures).toHaveLength(NOT_HOLDERS.length * 3);

		for (const failure of failures) {
			expect(failure).toMatchObject(NOT_A_HOLDER);
		}

		expect(await picturesIn(space, WORKSPACE)).toEqual([workspaces]);
		expect(await picturesIn(space, ADA)).toEqual([adas]);
	});
});

/**
 * What the core answers a keep whose holder's picture changed since the host read it as held, naming
 * the newest they have apart from the one kept.
 */
const changedTo = (newest: string) => ({
	status: 409,
	body: {
		code: "picture.changed",
		message: "The picture changed while this one was on its way, so it wasn't kept.",
		newest,
	},
});

/** When R2 stored the file at `key`, by its time. */
const uploadOf = async (key: string) => {
	const stored = await env.FILES.head(key);

	if (stored === null) {
		throw new Error(`Nothing is stored at ${key}.`);
	}

	return stored.uploaded;
};

/**
 * Puts a holder's picture at `id`, as `placed` does, once R2's time is past the one stored before
 * it, if any, so each is stored after it, and says where.
 */
const placedAfter = async (
	before: string | undefined,
	space: string,
	holder: PictureHolder,
	id: string,
	bytes?: ReadonlyArray<number>,
) => {
	if (before !== undefined) {
		await pastUploadOf(before);
	}

	return placed(space, holder, id, bytes === undefined ? undefined : [...bytes]);
};

/** How a copier's keeps went: what each refusal named, in turn, and whether the last kept. */
interface Copier {
	readonly named: ReadonlyArray<string>;
	readonly kept: boolean;
}

/**
 * Ada's copy kept as `CoreCalls.keepPicture`'s doc has a copier keep it, through `keeper`: holding
 * what it read, and on each refusal naming one of `strays`, copies the host stored for her itself
 * and doesn't name as her picture, vouching for that one too (`own`) and keeping again, the same
 * `held` throughout. It stops once it keeps, or once a refusal names any other picture, hers among
 * them, or one it vouched for already, as a core that doesn't take `own` would name again.
 */
const copierKeeps = async (
	keeper: () => CoreCalls,
	space: string,
	copy: string,
	held: string | null,
	strays: ReadonlyArray<string>,
): Promise<Copier> => {
	const again = async (own: ReadonlyArray<string>): Promise<Copier> => {
		const answer = await keeper().keepPicture(space, ADA, copy, held, own);

		if (answer === undefined) {
			return { named: own, kept: true };
		}

		const { newest } = answer.body;

		return strays.includes(newest) && !own.includes(newest)
			? again([...own, newest])
			: { named: [...own, newest], kept: false };
	};

	return again([]);
};

describe("keeping a holder's picture, naming the one the host read as held", () => {
	afterEach(() => {
		unstaged();
	});

	it.each([
		{
			of: "while their own upload is on its way, stored before the copy",
			taken: async (space: string, after: string, id: string) =>
				placedAfter(after, space, ADA, id, [4, 5, 6]),
			copied: async (space: string, after: string, id: string) =>
				placedAfter(after, space, ADA, id),
			left: (held: string, taken: string, copy: string) => [held, taken, copy],
		},
		{
			of: "once their own upload is kept, stored before the copy",
			taken: async (space: string, after: string, id: string) => {
				const key = await placedAfter(after, space, ADA, id, [4, 5, 6]);
				await core().keepPicture(space, ADA, id);

				return key;
			},
			copied: async (space: string, after: string, id: string) =>
				placedAfter(after, space, ADA, id),
			left: (_held: string, taken: string, copy: string) => [taken, copy],
		},
	])(
		"refuses as 409 picture.changed a copy's keep once the person has taken a newer picture, $of, deleting nothing, so theirs still answers",
		async ({ taken, copied, left }) => {
			const space = crypto.randomUUID();
			const held = newId();
			const heldKey = await placed(space, ADA, held);
			await core().keepPicture(space, ADA, held);
			// The copy reads `held` as hers, and while it is on its way she takes a new one.
			const theirs = newId();
			const takenKey = await taken(space, heldKey, theirs);
			const copy = newId();
			const copyKey = await copied(space, takenKey, copy);

			expect({
				kept: await core().keepPicture(space, ADA, copy, held),
				left: await picturesIn(space, ADA),
			}).toEqual({ kept: changedTo(theirs), left: left(heldKey, takenKey, copyKey).toSorted() });
			expect(await readOf(await core().readPicture(space, ADA, theirs))).toEqual({
				status: 200,
				contentType: "image/webp",
				body: [4, 5, 6],
			});
		},
	);

	it("refuses as 409 picture.changed a copy's keep once the person has taken and kept a newer picture stored after the copy, leaving theirs", async () => {
		const space = crypto.randomUUID();
		const held = newId();
		const heldKey = await placed(space, ADA, held);
		await core().keepPicture(space, ADA, held);
		const copy = newId();
		const copyKey = await placedAfter(heldKey, space, ADA, copy);
		const theirs = newId();
		const takenKey = await placedAfter(copyKey, space, ADA, theirs, [4, 5, 6]);
		await core().keepPicture(space, ADA, theirs);

		expect(await core().keepPicture(space, ADA, copy, held)).toEqual(changedTo(theirs));
		expect(await picturesIn(space, ADA)).toEqual([takenKey]);
		expect(await readOf(await core().readPicture(space, ADA, theirs))).toMatchObject({
			status: 200,
			body: [4, 5, 6],
		});
	});

	it("keeps the copy, deleting the picture held and those before it, when that is still the newest apart from the copy", async () => {
		const space = crypto.randomUUID();
		const older = await placed(space, ADA, newId());
		const held = newId();
		const heldKey = await placedAfter(older, space, ADA, held);
		const copy = newId();
		const copyKey = await placedAfter(heldKey, space, ADA, copy);

		await expect(core().keepPicture(space, ADA, copy, held)).resolves.toBeUndefined();

		expect(await picturesIn(space, ADA)).toEqual([copyKey]);
		expect(await readOf(await core().readPicture(space, ADA, copy))).toMatchObject({
			status: 200,
		});
		expect(await core().readPicture(space, ADA, held)).toEqual(NO_PICTURE);
	});

	it("keeps the copy for a held of null when the holder has no other picture, and refuses when they have one", async () => {
		const space = crypto.randomUUID();
		const first = newId();
		const firstKey = await placed(space, ADA, first);

		await expect(core().keepPicture(space, ADA, first, null)).resolves.toBeUndefined();
		expect(await picturesIn(space, ADA)).toEqual([firstKey]);

		const copy = newId();
		const copyKey = await placedAfter(firstKey, space, ADA, copy);

		expect(await core().keepPicture(space, ADA, copy, null)).toEqual(changedTo(first));
		expect(await picturesIn(space, ADA)).toEqual([firstKey, copyKey].toSorted());
	});

	it("counts a held picture that isn't there, or that is the copy itself, as none held", async () => {
		const space = crypto.randomUUID();
		const theirs = newId();
		const theirsKey = await placed(space, ADA, theirs);
		const copy = newId();
		const copyKey = await placedAfter(theirsKey, space, ADA, copy);

		expect(await core().keepPicture(space, ADA, copy, newId())).toEqual(changedTo(theirs));
		expect(await core().keepPicture(space, ADA, copy, copy)).toEqual(changedTo(theirs));
		expect(await picturesIn(space, ADA)).toEqual([theirsKey, copyKey].toSorted());
	});

	it("never deletes a picture named as held that is the one kept, which keeps, as none held, beside nothing else", async () => {
		const space = crypto.randomUUID();
		const copy = newId();
		const copyKey = await placed(space, ADA, copy);

		await expect(core().keepPicture(space, ADA, copy, copy)).resolves.toBeUndefined();

		expect(await picturesIn(space, ADA)).toEqual([copyKey]);
		expect(await readOf(await core().readPicture(space, ADA, copy))).toMatchObject({
			status: 200,
		});
	});

	it.each([
		{ of: "before the copy", heldFirst: true },
		{ of: "after the copy", heldFirst: false },
	])(
		"deletes nothing when the compare fails, the picture held, stored $of, included",
		async ({ heldFirst }) => {
			const space = crypto.randomUUID();
			const held = newId();
			const copy = newId();
			const [first, second] = heldFirst ? [held, copy] : [copy, held];
			const firstKey = await placed(space, ADA, first);
			const secondKey = await placedAfter(firstKey, space, ADA, second);
			const theirs = newId();
			const takenKey = await placedAfter(secondKey, space, ADA, theirs);

			expect(await core().keepPicture(space, ADA, copy, held)).toEqual(changedTo(theirs));

			expect(await picturesIn(space, ADA)).toEqual([firstKey, secondKey, takenKey].toSorted());
			expect(await readOf(await core().readPicture(space, ADA, held))).toMatchObject({
				status: 200,
			});
		},
	);

	it("refuses again as it did, naming the same newest and deleting nothing, made again", async () => {
		const space = crypto.randomUUID();
		const held = newId();
		const heldKey = await placed(space, ADA, held);
		const theirs = newId();
		const takenKey = await placedAfter(heldKey, space, ADA, theirs);
		const copy = newId();
		const copyKey = await placedAfter(takenKey, space, ADA, copy);

		const refused = [
			await core().keepPicture(space, ADA, copy, held),
			await core().keepPicture(space, ADA, copy, held),
		];

		expect(refused).toEqual([changedTo(theirs), changedTo(theirs)]);
		expect(await picturesIn(space, ADA)).toEqual([heldKey, takenKey, copyKey].toSorted());
	});

	it("refuses a picture stored the same millisecond as the one held, as R2 can't say which came first, naming it", async () => {
		const space = crypto.randomUUID();
		const held = newId();
		const heldKey = await placed(space, ADA, held);
		const theirs = newId();
		const takenKey = await placedAfter(heldKey, space, ADA, theirs);
		const copy = newId();
		const copyKey = await placedAfter(takenKey, space, ADA, copy);
		// R2 lists hers at the very time it stored the one held.
		staging.stamps.set(takenKey, await uploadOf(heldKey));

		expect(await heldKeepsCore().keepPicture(space, ADA, copy, held)).toEqual(changedTo(theirs));
		expect(await picturesIn(space, ADA)).toEqual([heldKey, takenKey, copyKey].toSorted());
	});

	it("deletes only what the listing that decided showed, so a picture of hers whose put R2 received before the copy's, and committed after that listing, stays", async () => {
		const space = crypto.randomUUID();
		const held = newId();
		const heldKey = await placed(space, ADA, held);
		await core().keepPicture(space, ADA, held);
		const theirs = newId();
		const takenKey = await placedAfter(heldKey, space, ADA, theirs, [4, 5, 6]);
		const copy = newId();
		const copyKey = await placedAfter(takenKey, space, ADA, copy);
		// Hers is stored before the copy, but not yet committed when the keep lists.
		staging.inFlight = takenKey;

		await expect(heldKeepsCore().keepPicture(space, ADA, copy, held)).resolves.toBeUndefined();

		expect(await picturesIn(space, ADA)).toEqual([takenKey, copyKey].toSorted());
		expect(await readOf(await core().readPicture(space, ADA, theirs))).toMatchObject({
			status: 200,
			body: [4, 5, 6],
		});
	});

	it("deletes the picture held last, so a delete R2 applied in part is finished by the next try, which still keeps", async () => {
		const space = crypto.randomUUID();
		const older = await placed(space, ADA, newId());
		const held = newId();
		const heldKey = await placedAfter(older, space, ADA, held);
		const copy = newId();
		const copyKey = await placedAfter(heldKey, space, ADA, copy);
		// The delete naming the one held takes it alone, and fails.
		staging.partial = heldKey;

		await expect(heldKeepsCore().keepPicture(space, ADA, copy, held)).resolves.toBeUndefined();

		expect(staging.partial).toBeUndefined();
		expect(await picturesIn(space, ADA)).toEqual([copyKey]);
	});

	it("refuses each of two copies racing into one workspace, both stored before either compares, naming the other, with neither deleted; the newer's copier, vouching for the other as its own, keeps it", async () => {
		const space = crypto.randomUUID();
		const held = newId();
		const heldKey = await placed(space, ADA, held);
		await core().keepPicture(space, ADA, held);
		const first = newId();
		const firstKey = await placedAfter(heldKey, space, ADA, first);
		const second = newId();
		const secondKey = await placedAfter(firstKey, space, ADA, second);

		expect(
			await Promise.all(
				[first, second].map(async (copy) => core().keepPicture(space, ADA, copy, held)),
			),
		).toEqual([changedTo(second), changedTo(first)]);
		expect(await picturesIn(space, ADA)).toEqual([heldKey, firstKey, secondKey].toSorted());

		expect(await copierKeeps(core, space, second, held, [first])).toEqual({
			named: [first],
			kept: true,
		});
		expect(await picturesIn(space, ADA)).toEqual([secondKey]);
	});

	it("keeps the one of two racing copies that compares before the other commits, and refuses the other naming it, deleting neither", async () => {
		const space = crypto.randomUUID();
		const held = newId();
		const heldKey = await placed(space, ADA, held);
		await core().keepPicture(space, ADA, held);
		const first = newId();
		const firstKey = await placedAfter(heldKey, space, ADA, first);
		const second = newId();
		const secondKey = await placedAfter(firstKey, space, ADA, second);
		// The second copy is stored, but not yet committed when the first's keep lists.
		staging.inFlight = secondKey;

		await expect(heldKeepsCore().keepPicture(space, ADA, first, held)).resolves.toBeUndefined();
		expect(await core().keepPicture(space, ADA, second, held)).toEqual(changedTo(first));

		expect(await picturesIn(space, ADA)).toEqual([firstKey, secondKey].toSorted());
	});

	it("never deletes a picture she took after the one held, beside two copies on their way: each copier, vouching for the other copy as its own, stops at hers", async () => {
		const space = crypto.randomUUID();
		const held = newId();
		const heldKey = await placed(space, ADA, held);
		await core().keepPicture(space, ADA, held);
		const theirs = newId();
		const takenKey = await placedAfter(heldKey, space, ADA, theirs, [4, 5, 6]);
		const first = newId();
		const firstKey = await placedAfter(takenKey, space, ADA, first);
		const second = newId();
		const secondKey = await placedAfter(firstKey, space, ADA, second);

		expect(await copierKeeps(core, space, second, held, [first])).toEqual({
			named: [first, theirs],
			kept: false,
		});
		expect(await copierKeeps(core, space, first, held, [second])).toEqual({
			named: [second, theirs],
			kept: false,
		});

		expect(await picturesIn(space, ADA)).toEqual(
			[heldKey, takenKey, firstKey, secondKey].toSorted(),
		);
		expect(await readOf(await core().readPicture(space, ADA, theirs))).toMatchObject({
			status: 200,
			body: [4, 5, 6],
		});
	});

	it("ends a copier's keeping again when two of its own strays share the newest millisecond, vouching for each in turn, and then deletes them", async () => {
		const space = crypto.randomUUID();
		const held = newId();
		const heldKey = await placed(space, ADA, held);
		await core().keepPicture(space, ADA, held);
		const one = newId();
		const oneKey = await placedAfter(heldKey, space, ADA, one);
		const other = newId();
		const otherKey = await placedAfter(oneKey, space, ADA, other);
		const strays = [one, other];
		const copy = newId();
		const copyKey = await placedAfter(otherKey, space, ADA, copy);
		// R2 lists the two strays at one millisecond.
		staging.stamps.set(otherKey, await uploadOf(oneKey));

		const ended = await copierKeeps(heldKeepsCore, space, copy, held, strays);

		expect({ ...ended, named: ended.named.toSorted() }).toEqual({
			named: strays.toSorted(),
			kept: true,
		});
		expect(await picturesIn(space, ADA)).toEqual([copyKey]);
	});

	it("keeps again as it did, made again with the strays it vouched for, once they are gone with what it held", async () => {
		const space = crypto.randomUUID();
		const held = newId();
		const heldKey = await placed(space, ADA, held);
		const stray = newId();
		const strayKey = await placedAfter(heldKey, space, ADA, stray);
		const copy = newId();
		const copyKey = await placedAfter(strayKey, space, ADA, copy);

		await expect(core().keepPicture(space, ADA, copy, held, [stray])).resolves.toBeUndefined();
		await expect(core().keepPicture(space, ADA, copy, held, [stray])).resolves.toBeUndefined();

		expect(await picturesIn(space, ADA)).toEqual([copyKey]);
	});

	it.each([
		{ of: "the picture held, stored before the copy", holds: true },
		{ of: "none, as the host read no picture there", holds: false },
	])(
		"deletes a stray vouched for that was stored after the copy, wherever it was stored, holding $of, and keeps the copy",
		async ({ holds }) => {
			const space = crypto.randomUUID();
			const held = holds ? newId() : null;
			const heldKey = held === null ? undefined : await placed(space, ADA, held);
			const copy = newId();
			const copyKey = await placedAfter(heldKey, space, ADA, copy);
			const stray = newId();
			await placedAfter(copyKey, space, ADA, stray);

			await expect(core().keepPicture(space, ADA, copy, held, [stray])).resolves.toBeUndefined();

			expect(await picturesIn(space, ADA)).toEqual([copyKey]);
			expect(await core().readPicture(space, ADA, stray)).toEqual(NO_PICTURE);
		},
	);

	it("answers again as it did, deleting nothing more, once the copy is kept and what it held is gone", async () => {
		const space = crypto.randomUUID();
		const held = newId();
		const heldKey = await placed(space, ADA, held);
		const copy = newId();
		const copyKey = await placedAfter(heldKey, space, ADA, copy);

		await expect(core().keepPicture(space, ADA, copy, held)).resolves.toBeUndefined();
		await expect(core().keepPicture(space, ADA, copy, held)).resolves.toBeUndefined();

		expect(await picturesIn(space, ADA)).toEqual([copyKey]);
	});

	it("refuses a keep made again, once it kept and its held is gone, naming a picture stored between the one kept and the one held, which neither run deletes", async () => {
		const space = crypto.randomUUID();
		// The copy kept was stored first, as a picture stored again keeps its first stamp.
		const copy = newId();
		const copyKey = await placed(space, ADA, copy);
		const between = newId();
		const betweenKey = await placedAfter(copyKey, space, ADA, between);
		const held = newId();
		await placedAfter(betweenKey, space, ADA, held);

		await expect(core().keepPicture(space, ADA, copy, held)).resolves.toBeUndefined();
		expect(await picturesIn(space, ADA)).toEqual([copyKey, betweenKey].toSorted());

		expect(await core().keepPicture(space, ADA, copy, held)).toEqual(changedTo(between));
		expect(await picturesIn(space, ADA)).toEqual([copyKey, betweenKey].toSorted());
	});

	it("keeps a copy whose first R2 delete failed, naming the picture held", async () => {
		const space = crypto.randomUUID();
		const held = newId();
		const heldKey = await placed(space, ADA, held);
		const copy = newId();
		const copyKey = await placedAfter(heldKey, space, ADA, copy);

		await expect(flakyCore().keepPicture(space, ADA, copy, held)).resolves.toBeUndefined();

		expect(await picturesIn(space, ADA)).toEqual([copyKey]);
	});

	it("answers as the host's bug, CallInvalid, a held picture that is neither null nor shaped like an id, deleting nothing", async () => {
		const space = crypto.randomUUID();
		const adas = await placed(space, ADA, newId());
		const copy = newId();
		const copyKey = await placedAfter(adas, space, ADA, copy);
		const notHeld = [...NOT_IDS, 7, {}, false];

		const failures = await Promise.all(
			notHeld.map(async (held) => failureOf(core().keepPicture(space, ADA, copy, unchecked(held)))),
		);

		expect(failures).toMatchObject(
			notHeld.map(() => ({
				error: {
					code: "CallInvalid",
					message: "The picture a keep names as held is null or an id of 22 base64url characters.",
				},
			})),
		);
		expect(await picturesIn(space, ADA)).toEqual([adas, copyKey].toSorted());
	});

	it("answers as the host's bug, CallInvalid, its own strays named other than as ids in an array, or beside no held picture, deleting nothing", async () => {
		const space = crypto.randomUUID();
		const held = newId();
		const heldKey = await placed(space, ADA, held);
		const copy = newId();
		const copyKey = await placedAfter(heldKey, space, ADA, copy);
		const notOwn = [newId(), [...NOT_IDS], [newId(), 7], {}, null];

		const failures = await Promise.all([
			...notOwn.map(async (own) =>
				failureOf(core().keepPicture(space, ADA, copy, held, unchecked(own))),
			),
			failureOf(core().keepPicture(space, ADA, copy, undefined, [newId()])),
		]);

		expect(failures).toMatchObject([
			...notOwn.map(() => ({
				error: {
					code: "CallInvalid",
					message:
						"The pictures a keep names as its own are ids of 22 base64url characters, in an array.",
				},
			})),
			{
				error: {
					code: "CallInvalid",
					message: "A keep names pictures as its own only beside the one it holds.",
				},
			},
		]);
		expect(await picturesIn(space, ADA)).toEqual([heldKey, copyKey].toSorted());
	});

	it.each([
		{ of: "the picture it keeps", own: (copy: string) => [copy] },
		{ of: "the one it holds", own: (_copy: string, held: string) => [held] },
	])(
		"answers as the host's bug, CallInvalid, its own strays naming $of, deleting nothing",
		async ({ own }) => {
			const space = crypto.randomUUID();
			const older = await placed(space, ADA, newId());
			const held = newId();
			const heldKey = await placedAfter(older, space, ADA, held);
			const copy = newId();
			const copyKey = await placedAfter(heldKey, space, ADA, copy);

			expect(
				await failureOf(core().keepPicture(space, ADA, copy, held, own(copy, held))),
			).toMatchObject({
				error: {
					code: "CallInvalid",
					message: "A keep names as its own neither the picture it keeps nor the one it holds.",
				},
			});
			expect(await picturesIn(space, ADA)).toEqual([older, heldKey, copyKey].toSorted());
		},
	);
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

/** The core with Cloudflare Images stood in, the one here that takes pictures (`worker.ts`). */
const imagesCore = () => coreCalls(rpcOf(env.IMAGES_CORE), TEST_CALLER);

/** The most a picture may be, by its length: 10 MB. */

/**
 * A body as a host streams one to the core, of a copy of the bytes: a byte stream takes the buffer
 * of what it is handed.
 */
const bodyOf = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
	new ReadableStream({
		type: "bytes",
		start(controller) {
			controller.enqueue(bytes.slice());
			controller.close();
		},
	});

/**
 * A body that gives 16 bytes whenever it is read, with no end, so a core that read it would never
 * get the length a test gives it, and would answer 422 or never answer, not what the test expects.
 * It gives bytes all the same, as one that gave none would hold the stream waiting on it. It waits
 * on no timer, as a promise pending when the request ends is what workerd reports as hung code. Not
 * whether the core lets it go is checked: the binding ends a stream left unread once the call
 * answers, with or without the core's own cancel, so nothing here could tell the two apart.
 */
const unsent = () =>
	new ReadableStream({
		type: "bytes",
		pull: (controller) => {
			controller.enqueue(new Uint8Array(16));
		},
	});

const TIFF = new Uint8Array([0x49, 0x49, 0x2a, 0, 8, 0, 0, 0]);

const SVG = new Uint8Array(
	ascii('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
);

/** Stores `bytes` as a holder's picture through the core with Images, and says the id and answer. */
const stored = async (
	space: string,
	holder: PictureHolder,
	bytes: Uint8Array,
	length = bytes.byteLength,
) => {
	const id = newId();
	const answer = await imagesCore().setPicture(space, holder, id, bodyOf(bytes), length);

	return { id, answer };
};

/** A store the core took, and its id. */
const took = async (space: string, holder: PictureHolder, bytes = png()) => {
	const { id, answer } = await stored(space, holder, bytes);
	expect(answer).toEqual({ status: 201, body: { id } });

	return id;
};

/** What the file at `key` noted beside its type. */
const notedAt = async (key: string) => (await env.FILES.head(key))?.customMetadata;

/** The bytes and type of the file at `key`, or null. */
const fileAt = async (key: string) => {
	const file = await env.FILES.get(key);

	return file === null
		? null
		: { contentType: file.httpMetadata?.contentType, bytes: await read(file.body) };
};

/** The one picture the core makes of every image, as the stand-in makes it. */
const MADE = { contentType: "image/webp", bytes: [...STAND_IN_WEBP] };

/** The transform every picture is made with, but its gravity. */
const square = (gravity: "auto" | "face") => ({
	transforms: [{ width: 256, height: 256, fit: "cover", gravity }],
	output: { format: "image/webp", anim: false },
});

describe("storing a holder's picture, through Images", () => {
	beforeEach(() => {
		images.reset();
	});

	it("makes the workspace's one 256px WebP of its image, cropped where the image draws the eye, stores it at the workspace's key, and serves it", async () => {
		const space = crypto.randomUUID();
		const id = newId();
		const image = png();

		expect(await imagesCore().setPicture(space, WORKSPACE, id, bodyOf(image), 64)).toEqual({
			status: 201,
			body: { id },
		});

		const key = pictureKey(refOf(space), id);
		expect(await picturesIn(space, WORKSPACE)).toEqual([key]);
		expect(await fileAt(key)).toEqual(MADE);
		expect(images.read).toEqual([[...image]]);
		expect(images.made).toEqual([{ from: [...image], ...square("auto") }]);
		expect(await readOf(await core().readPicture(space, WORKSPACE, id))).toEqual({
			status: 200,
			contentType: "image/webp",
			body: [...STAND_IN_WEBP],
		});
	});

	it('crops a person\'s around their face and stores it under their own ref, for a person whose id is "workspace" too, making no store and registering no one', async () => {
		const space = crypto.randomUUID();
		const named = personHolder("workspace");
		const before = await stores();

		const adas = await took(space, ADA);
		const theirs = await took(space, named);

		expect(await picturesIn(space, ADA)).toEqual([pictureKey(refOf(space, "ada"), adas)]);
		expect(await picturesIn(space, named)).toEqual([pictureKey(refOf(space, "workspace"), theirs)]);
		expect(await picturesIn(space, WORKSPACE)).toEqual([]);
		expect(images.made).toEqual([
			{ from: [...png()], ...square("face") },
			{ from: [...png()], ...square("face") },
		]);
		expect(await stores()).toBe(before);
		expect(await registered(space)).toEqual([]);
	});

	it("keeps only the picture of a second store once it is kept, and leaves their other files and everyone else's pictures", async () => {
		const space = crypto.randomUUID();
		const upload = fileKey(refOf(space, "ada"), "an-upload");
		await env.FILES.put(upload, new Uint8Array([1]));
		const workspaces = await placed(space, WORKSPACE, newId());
		const bos = await placed(space, BO, newId());

		const first = await took(space, ADA, JPEG);
		await core().keepPicture(space, ADA, first);
		const second = await took(space, ADA, png());
		await core().keepPicture(space, ADA, second);

		expect(await picturesIn(space, ADA)).toEqual([pictureKey(refOf(space, "ada"), second)]);
		expect(await keysUnder(upload)).toEqual([upload]);
		expect(await picturesIn(space, WORKSPACE)).toEqual([workspaces]);
		expect(await picturesIn(space, BO)).toEqual([bos]);
	});

	it("leaves the picture the host named, and serves it, beside a store it never kept, as when it fails to record the new id; a later keep deletes both", async () => {
		const space = crypto.randomUUID();
		const named = await took(space, ADA);
		await core().keepPicture(space, ADA, named);

		const stray = await took(space, ADA, JPEG);

		expect(await picturesIn(space, ADA)).toEqual(
			[named, stray].map((id) => pictureKey(refOf(space, "ada"), id)).toSorted(),
		);
		expect(await readOf(await core().readPicture(space, ADA, named))).toEqual({
			status: 200,
			contentType: "image/webp",
			body: [...STAND_IN_WEBP],
		});

		const next = await took(space, ADA);
		await core().keepPicture(space, ADA, next);

		expect(await picturesIn(space, ADA)).toEqual([pictureKey(refOf(space, "ada"), next)]);
		expect(await core().readPicture(space, ADA, named)).toEqual(NO_PICTURE);
		expect(await core().readPicture(space, ADA, stray)).toEqual(NO_PICTURE);
	});

	it("ends two keeps for one holder that race, each reading when its picture was stored before either deletes, with the later picture, and the next keep with its own alone", async () => {
		const space = crypto.randomUUID();
		const ids = await Promise.all([took(space, ADA), took(space, ADA)]);
		const keys = new Set(ids.map((id) => pictureKey(refOf(space, "ada"), id)));

		const uploaded = await Promise.all(
			[...keys].map(async (key) => ({ key, at: (await env.FILES.head(key))?.uploaded.getTime() })),
		);

		staging.held = true;

		await (async () => {
			try {
				const racing = Promise.all(
					ids.map(async (id) => heldKeepsCore().keepPicture(space, ADA, id)),
				);

				// Each keep lists only once it has read when its own picture was stored.
				await vi.waitFor(
					() => {
						expect(staging.waiting).toBe(2);
					},
					{ timeout: 10_000 },
				);
				staging.held = false;

				await racing;
			} finally {
				staging.held = false;
			}
		})();

		const left = await picturesIn(space, ADA);
		const last = Math.max(...uploaded.map(({ at }) => at ?? 0));
		// The later of the two is never deleted, though the earlier may be, or may stay beside it.
		expect(left).toEqual(
			expect.arrayContaining(uploaded.filter(({ at }) => at === last).map(({ key }) => key)),
		);
		expect(left.filter((key) => !keys.has(key))).toEqual([]);

		const third = await took(space, ADA);
		await core().keepPicture(space, ADA, third);

		expect(await picturesIn(space, ADA)).toEqual([pictureKey(refOf(space, "ada"), third)]);
	});

	it("stores a picture of a body Images reads as AVIF, as it may read a HEIF photo, an iPhone's", async () => {
		const space = crypto.randomUUID();
		const id = await took(space, ADA, AVIF);

		expect(await picturesIn(space, ADA)).toEqual([pictureKey(refOf(space, "ada"), id)]);
		expect(await fileAt(pictureKey(refOf(space, "ada"), id))).toEqual(MADE);
		expect(images.made).toEqual([{ from: [...AVIF], ...square("face") }]);
	});

	it("stores the WebP Images made without its EXIF and XMP, and VP8X's flags for them cleared, whatever Images kept of the image's", async () => {
		const space = crypto.randomUUID();
		images.making = webp(vp8x(ALPHA | EXIF | XMP), VP8, EXIF_CHUNK, XMP_CHUNK);
		const stripped = [...webp(vp8x(ALPHA), VP8)];

		const id = await took(space, ADA, JPEG);

		expect(await fileAt(pictureKey(refOf(space, "ada"), id))).toEqual({
			contentType: "image/webp",
			bytes: stripped,
		});
		expect(await readOf(await core().readPicture(space, ADA, id))).toEqual({
			status: 200,
			contentType: "image/webp",
			body: stripped,
		});
	});

	it("notes the number of a person's last removal with their picture, though they have no store, so only a later one takes it, and nothing with the workspace's", async () => {
		const space = crypto.randomUUID();
		const keyOf = (id: string) => pictureKey(refOf(space, "dee"), id);
		const before = await took(space, DEE);
		expect(await notedAt(keyOf(before))).toEqual({ removal: "0" });

		await core().removePerson(space, "dee", { removal: 4 });
		expect(await picturesIn(space, DEE)).toEqual([]);

		const since = await took(space, DEE);
		expect(await notedAt(keyOf(since))).toEqual({ removal: "4" });
		expect(await notedAt(pictureKey(refOf(space), await took(space, WORKSPACE)))).toEqual({});

		const files = Files.layer(env.FILES);

		const taking = (removal: number) =>
			Effect.runPromise(
				Effect.gen(function* () {
					yield* (yield* Files).erase(refOf(space, "dee"), removal);
				}).pipe(Effect.provide(files)),
			);

		await taking(4);
		expect(await picturesIn(space, DEE)).toEqual([keyOf(since)]);
		await taking(5);
		expect(await picturesIn(space, DEE)).toEqual([]);
	});

	it("stores a picture id once: a store of it again leaves the first, however much is stored between, so a keep naming it as held still sees what was stored after it", async () => {
		const space = crypto.randomUUID();
		const held = newId();
		const heldKey = pictureKey(refOf(space, "ada"), held);
		await imagesCore().setPicture(space, ADA, held, bodyOf(png()), 64);
		const first = await uploadOf(heldKey);
		await pastUploadOf(heldKey);
		const theirs = newId();
		const theirsKey = pictureKey(refOf(space, "ada"), theirs);
		await imagesCore().setPicture(space, ADA, theirs, bodyOf(png()), 64);
		await pastUploadOf(theirsKey);

		// A retry after a lost answer, or a copy that shares its source's id, stores `held` again.
		expect(await imagesCore().setPicture(space, ADA, held, bodyOf(png()), 64)).toEqual({
			status: 201,
			body: { id: held },
		});
		await pastUploadOf(heldKey);
		const copy = newId();
		const copyKey = pictureKey(refOf(space, "ada"), copy);
		await imagesCore().setPicture(space, ADA, copy, bodyOf(png()), 64);

		expect((await uploadOf(heldKey)).getTime()).toBe(first.getTime());
		expect(await core().keepPicture(space, ADA, copy, held)).toEqual(changedTo(theirs));
		expect(await picturesIn(space, ADA)).toEqual([heldKey, theirsKey, copyKey].toSorted());
		expect(await readOf(await core().readPicture(space, ADA, theirs))).toMatchObject({
			status: 200,
		});
	});

	it("keeps a picture stored again after the one held, which keeps its first stamp, deleting those stored before it and the one held, stored after it", async () => {
		const space = crypto.randomUUID();
		const keyOf = (id: string) => pictureKey(refOf(space, "ada"), id);
		const older = await took(space, ADA);
		await pastUploadOf(keyOf(older));
		const theirs = await took(space, ADA);
		await pastUploadOf(keyOf(theirs));
		const held = await took(space, ADA);
		await pastUploadOf(keyOf(held));

		// A host converging stores their picture again, last, and keeps it, holding what it read there.
		expect(await imagesCore().setPicture(space, ADA, theirs, bodyOf(png()), 64)).toEqual({
			status: 201,
			body: { id: theirs },
		});
		expect((await uploadOf(keyOf(theirs))).getTime()).toBeLessThan(
			(await uploadOf(keyOf(held))).getTime(),
		);

		await expect(core().keepPicture(space, ADA, theirs, held)).resolves.toBeUndefined();

		expect(await picturesIn(space, ADA)).toEqual([keyOf(theirs)]);
		expect(await core().readPicture(space, ADA, older)).toEqual(NO_PICTURE);
		expect(await core().readPicture(space, ADA, held)).toEqual(NO_PICTURE);
		expect(await readOf(await core().readPicture(space, ADA, theirs))).toMatchObject({
			status: 200,
		});
	});

	it("leaves the picture stored at an id when another body is stored at it, and answers 201 with that id", async () => {
		const space = crypto.randomUUID();
		const id = newId();
		const key = pictureKey(refOf(space, "ada"), id);
		const firstBody = webp(VP8);
		const secondBody = webp(vp8x(ALPHA), VP8);
		expect([...firstBody]).not.toEqual([...secondBody]);

		images.making = firstBody;
		expect(await imagesCore().setPicture(space, ADA, id, bodyOf(png()), 64)).toEqual({
			status: 201,
			body: { id },
		});

		images.making = secondBody;
		expect(await imagesCore().setPicture(space, ADA, id, bodyOf(JPEG), JPEG.byteLength)).toEqual({
			status: 201,
			body: { id },
		});

		expect(await fileAt(key)).toEqual({ contentType: "image/webp", bytes: [...firstBody] });
		expect(await picturesIn(space, ADA)).toEqual([key]);
	});

	it("answers 201 at once to a store of an id the holder has a picture at, before a byte is read, asking Images nothing", async () => {
		const space = crypto.randomUUID();
		const id = await took(space, ADA);
		const key = pictureKey(refOf(space, "ada"), id);
		const first = await uploadOf(key);

		// A copy delivered again, or a convergence's store, of an id the core already holds.
		expect(await imagesCore().setPicture(space, ADA, id, bodyOf(png()), 64)).toEqual({
			status: 201,
			body: { id },
		});
		expect(images.read).toHaveLength(1);
		expect(images.made).toHaveLength(1);

		// Not a byte of it is read: a core that read this body would never get its length.
		expect(await imagesCore().setPicture(space, ADA, id, unsent(), 64)).toEqual({
			status: 201,
			body: { id },
		});

		expect(await uploadOf(key)).toEqual(first);
		expect(await picturesIn(space, ADA)).toEqual([key]);
	});

	it("refuses as 422 picture.unreadable a WebP Images made that isn't one whole, storing nothing and keeping the picture before", async () => {
		const space = crypto.randomUUID();
		const before = await took(space, ADA);
		images.making = webp(VP8).subarray(0, 20);

		expect((await stored(space, ADA, JPEG)).answer).toEqual({
			status: 422,
			body: { code: "picture.unreadable", message: "This image can't be read. Try another one." },
		});
		expect(images.made).toHaveLength(2);
		expect(await picturesIn(space, ADA)).toEqual([pictureKey(refOf(space, "ada"), before)]);
	});

	it("takes each type the contract lists as one a picture may be", async () => {
		const space = crypto.randomUUID();
		const each = PICTURE_TYPES.map(({ type }) => fixtureOf(type));

		const answers = await Promise.all(
			each.map(
				async (bytes, index) => (await stored(space, personHolder(`p${index}`), bytes)).answer,
			),
		);

		expect(answers.map(({ status }) => status)).toEqual(each.map(() => 201));
		expect(images.made).toHaveLength(each.length);
	});

	it("refuses a type Images reads that is not in the contract's list, whatever the list holds, with the list's words", async () => {
		const space = crypto.randomUUID();
		const listed = PICTURE_TYPES.map(({ type }) => type);

		for (const [type, bytes] of [
			["image/svg+xml", SVG],
			["image/tiff", TIFF],
		] as const) {
			expect(listed).not.toContain(type);
			// oxlint-disable-next-line no-await-in-loop -- each refusal is read on its own
			expect((await stored(space, WORKSPACE, bytes)).answer).toEqual({
				status: 415,
				body: { code: "picture.type", message: `A picture must be a ${PICTURE_TYPE_NAMES} image.` },
			});
		}
	});

	it("refuses SVG, and any type Images reads that isn't one of those, as 415 picture.type, from the bytes alone, storing nothing", async () => {
		const space = crypto.randomUUID();

		for (const bytes of [SVG, TIFF]) {
			// oxlint-disable-next-line no-await-in-loop -- each refusal is read on its own
			expect((await stored(space, WORKSPACE, bytes)).answer).toEqual({
				status: 415,
				body: {
					code: "picture.type",
					message: `A picture must be a ${PICTURE_TYPE_NAMES} image.`,
				},
			});
		}

		expect(await picturesIn(space, WORKSPACE)).toEqual([]);
		expect(images.made).toEqual([]);
		// The call takes no type, so no type a sender declared, image/png or any, can say otherwise.
		expectTypeOf<Parameters<CoreCalls["setPicture"]>>().toEqualTypeOf<
			[string, PictureHolder, string, ReadableStream<Uint8Array>, number]
		>();
	});

	it("refuses a length over 10 MB as 413 picture.too_large without reading a byte, and takes 10 MB", async () => {
		const space = crypto.randomUUID();

		expect(IMAGE_MAX_BYTES).toBe(10 * 1024 * 1024);

		expect(
			await imagesCore().setPicture(space, WORKSPACE, newId(), unsent(), IMAGE_MAX_BYTES + 1),
		).toMatchObject({
			status: 413,
			body: {
				code: "picture.too_large",
				message: `A picture may be up to ${PICTURE_LIMIT_WORDS}.`,
			},
		});
		expect(images.read).toEqual([]);
		expect(await picturesIn(space, WORKSPACE)).toEqual([]);

		expect((await stored(space, WORKSPACE, png(800, 600, IMAGE_MAX_BYTES))).answer.status).toBe(
			201,
		);
	});

	it("refuses a body shorter or longer than its length as 422 picture.unreadable, before Images reads it, keeping the picture before", async () => {
		const space = crypto.randomUUID();
		const before = await took(space, ADA);
		images.reset();

		for (const [bytes, length] of [
			[png(800, 600, 100), 200],
			[png(800, 600, 300), 200],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- each refusal is read on its own
			expect((await stored(space, ADA, bytes, length)).answer).toMatchObject({
				status: 422,
				body: { code: "picture.unreadable" },
			});
		}

		expect(images.read).toEqual([]);
		expect(await picturesIn(space, ADA)).toEqual([pictureKey(refOf(space, "ada"), before)]);
	});

	it("refuses more than 12,000 px a side, or 100,000,000 pixels, as 422 picture.dimensions, and takes up to each", async () => {
		const space = crypto.randomUUID();

		const sizes = [
			[12_001, 10],
			[10, 12_001],
			[10_001, 10_001],
			[12_000, 8333],
			[10_000, 10_000],
		] as const;

		const answers = await Promise.all(
			sizes.map(
				async ([width, height], index) =>
					(await stored(space, personHolder(`p${index}`), png(width, height))).answer,
			),
		);

		expect(answers).toMatchObject([
			{ status: 422, body: { code: "picture.dimensions" } },
			{ status: 422, body: { code: "picture.dimensions" } },
			{ status: 422, body: { code: "picture.dimensions" } },
			{ status: 201 },
			{ status: 201 },
		]);
		expect(images.made).toHaveLength(2);
	});

	it("refuses bytes Images can't read as an image as 422 picture.unreadable", async () => {
		const space = crypto.randomUUID();

		expect((await stored(space, WORKSPACE, new Uint8Array([1, 2, 3, 4]))).answer).toMatchObject({
			status: 422,
			body: { code: "picture.unreadable" },
		});
		expect(images.made).toEqual([]);
		expect(await picturesIn(space, WORKSPACE)).toEqual([]);
	});

	it("answers 501 picture.unavailable on a core with no Images binding, without reading a byte, and still reads and removes pictures there", async () => {
		const space = crypto.randomUUID();
		const id = await took(space, WORKSPACE);
		expect("IMAGES" in env).toBe(false);

		expect(await core().setPicture(space, WORKSPACE, newId(), unsent(), 64)).toEqual({
			status: 501,
			body: {
				code: "picture.unavailable",
				message: "This Loopback has no Images binding, so it can't take pictures.",
			},
		});

		expect(await readOf(await core().readPicture(space, WORKSPACE, id))).toMatchObject({
			status: 200,
			body: [...STAND_IN_WEBP],
		});
		await core().removePicture(space, WORKSPACE);
		expect(await picturesIn(space, WORKSPACE)).toEqual([]);
	});

	it("refuses as 503 picture.limit a transform Images refuses as the month's spent (9422), storing nothing and keeping the picture before", async () => {
		const space = crypto.randomUUID();
		const before = await took(space, ADA);
		images.failing = { on: "output", code: 9422 };

		expect((await stored(space, ADA, JPEG)).answer).toEqual({
			status: 503,
			body: { code: "picture.limit", message: "This month's picture limit is reached." },
		});
		expect(await picturesIn(space, ADA)).toEqual([pictureKey(refOf(space, "ada"), before)]);
		expect(await fileAt(pictureKey(refOf(space, "ada"), before))).toEqual(MADE);
	});

	it("refuses as 422 picture.unreadable a transform Images refuses otherwise, once its info passed, storing nothing and keeping the picture before", async () => {
		const space = crypto.randomUUID();
		const before = await took(space, ADA);
		images.failing = { on: "output", code: 9523 };

		expect((await stored(space, ADA, JPEG)).answer).toMatchObject({
			status: 422,
			body: { code: "picture.unreadable" },
		});
		expect(images.read).toHaveLength(2);
		expect(await picturesIn(space, ADA)).toEqual([pictureKey(refOf(space, "ada"), before)]);
	});

	it("refuses Images' refusals of reading an image alike: 9422 as 503 picture.limit, any other as 422 picture.unreadable, with no transform", async () => {
		const space = crypto.randomUUID();
		images.failing = { on: "info", code: 9422 };
		const spent = (await stored(space, WORKSPACE, png())).answer;
		images.failing = { on: "info", code: 5400 };
		const refused = (await stored(space, WORKSPACE, png())).answer;

		expect([spent, refused]).toMatchObject([
			{ status: 503, body: { code: "picture.limit" } },
			{ status: 422, body: { code: "picture.unreadable" } },
		]);
		expect(images.made).toEqual([]);
		expect(await picturesIn(space, WORKSPACE)).toEqual([]);
	});

	it("dies, storing nothing and keeping the picture before, when the binding throws what isn't an Images error", async () => {
		const space = crypto.randomUUID();
		const before = await took(space, ADA);
		images.failing = { on: "output" };

		expect(
			await failureOf(imagesCore().setPicture(space, ADA, newId(), bodyOf(JPEG), JPEG.byteLength)),
		).toMatchObject({ error: { code: "CallDied" } });
		expect(await picturesIn(space, ADA)).toEqual([pictureKey(refOf(space, "ada"), before)]);
	});

	it("answers as the host's bug, CallInvalid, an id not shaped like one, a holder that isn't one and a length that isn't a whole number of bytes, letting the body go and reading nothing", async () => {
		const space = crypto.randomUUID();

		const bugs: ReadonlyArray<readonly [PictureHolder, string, number, object]> = [
			...NOT_IDS.map((id) => [WORKSPACE, id, 64, NOT_AN_ID] as const),
			...NOT_HOLDERS.map((holder) => [unchecked(holder), newId(), 64, NOT_A_HOLDER] as const),
			...[-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY].map(
				(length) =>
					[
						WORKSPACE,
						newId(),
						length,
						{
							error: {
								code: "CallInvalid",
								message: "A picture's length is a whole number of bytes.",
							},
						},
					] as const,
			),
		];

		const failures = await Promise.all(
			bugs.map(async ([holder, id, length]) =>
				failureOf(imagesCore().setPicture(space, holder, id, unsent(), length)),
			),
		);

		expect(failures).toMatchObject(bugs.map(([, , , thrown]) => thrown));
		expect(images.read).toEqual([]);
		expect(await picturesIn(space, WORKSPACE)).toEqual([]);
	});
});
