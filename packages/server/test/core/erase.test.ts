import { describe, expect, it, vi } from "@effect/vitest";
import { runInDurableObject } from "cloudflare:test";
import { env, exports, waitUntil } from "cloudflare:workers";
import { Effect, Exit, Predicate } from "effect";
import { ERASING_MESSAGE } from "../../src/core/domain/errors.ts";
import { fileKey, Files, filesOf } from "../../src/core/files.ts";
import { askQuestion } from "../../src/core/agent.ts";
import { pause, storeUpload } from "../../src/core/inbox.ts";
import type { OpenRequest } from "../../src/core/space/operations.ts";
import { encodeExit, personName, personRef } from "../../src/core/space/rpc.ts";
import type { ExitJson } from "../../src/core/space/rpc.ts";
import type { Person, Space } from "../../src/core/index.ts";
import { Spaces } from "../../src/core/spaces.ts";
import type { StoreNamespaces } from "../../src/core/spaces.ts";
import { core } from "./binding.ts";
import { caller, callerFor } from "./caller.ts";
import { drain, personClientFor, personStub, spaceClientFor, workspaceStub } from "./stores.ts";
import { issuedUpload, ok } from "./answered.ts";
import { settled } from "../settled.ts";
import { Outdated } from "../../src/restart.ts";

/** Stores a file where an upload to the workspace's store would have put it. */
const store = async (space: string, uploadId: string) => {
	const key = fileKey(exports.Space.idFromName(space).toString(), uploadId);
	await env.FILES.put(key, new Uint8Array([1, 2, 3]));

	return key;
};

/** The ref of a person's store, as its files are kept under. */
const refOf = (space: string, person: string) =>
	personRef(exports.Person.idFromName(personName(space, person)).toString());

/** A host removing a tenant, through the binding, as an edge reaches the core. */
const erase = (space: string) => core().erase(space);

/** The names of the groups a workspace's store holds. */
const groupsIn = async (space: string) => {
	const listed = await core().Groups_list(callerFor("owner", space), {});

	return listed.body.groups.map((group) => group.name);
};

/** A group made in the workspace's store, by one of its owners. */
const group = async (space: string, name: string) => {
	const made = await core().Groups_create(callerFor("owner", space), { name });

	if (made.status !== 201) {
		throw new Error(JSON.stringify(made));
	}
};

const bytes = (...values: Array<number>): ReadableStream<Uint8Array> =>
	new ReadableStream({
		type: "bytes",
		start(controller) {
			controller.enqueue(new Uint8Array(values));
			controller.close();
		},
	});

describe("erasing a space", () => {
	it("deletes what it holds and its files, closes its inboxes, and leaves every other space alone", async () => {
		await group("doomed", "Keep this?");
		await group("kept", "Still here?");
		const doomedFiles = [await store("doomed", "one"), await store("doomed", "two")];
		const keptFile = await store("kept", "one");

		const { secret } = await Effect.runPromise(spaceClientFor("doomed").issueTicket("anyone"));

		const upgrade = await workspaceStub("doomed").fetch(
			new Request(`https://loopback.test/?ticket=${encodeURIComponent(secret)}`, {
				headers: { Upgrade: "websocket" },
			}),
		);

		const socket = upgrade.webSocket!;

		const closed = new Promise<string>((resolve) => {
			socket.addEventListener("close", (event) => resolve(event.reason));
		});

		socket.accept();

		await erase("doomed");

		expect(await closed).toBe("The space was erased.");
		expect(await groupsIn("doomed")).toEqual([]);

		for (const key of doomedFiles) {
			// oxlint-disable-next-line no-await-in-loop -- the fixture's files and links are made one after another, each where the one before it left the folders: made together, they would race on the folders they share
			expect(await env.FILES.head(key)).toBeNull();
		}

		expect(await groupsIn("kept")).toEqual(["Still here?"]);
		expect(await env.FILES.head(keptFile)).not.toBeNull();
	});

	it("carries on as an empty space that takes new asks", async () => {
		const owner = callerFor("owner", "reused");

		const before = await core().askQuestion(
			owner,
			{
				questions: [{ question: "Before?" }],
				project: "erase-test",
			},
			undefined,
			undefined,
			undefined,
		);

		await erase("reused");

		const after = await core().askQuestion(
			owner,
			{
				questions: [{ question: "After?" }],
				project: "erase-test",
			},
			undefined,
			undefined,
			undefined,
		);

		const snapshot = ok(await core().Snapshots_read(owner, {}));
		expect(snapshot.body.open.map((item) => item.id)).toEqual([
			after.outcome === "started" && after.askId,
		]);
		expect(before.outcome).toBe("started");
	});

	it("finishes on a second run what a first left, and erases a space that never held anything", async () => {
		await erase("never-used");
		await store("half-done", "left-behind");
		await erase("half-done");

		const listed = await env.FILES.list({
			prefix: filesOf(exports.Space.idFromName("half-done").toString()),
		});

		expect(listed.objects).toEqual([]);
	});

	it("erases every person's store and their files with the workspace", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const upload = issuedUpload(await core().createUpload(ada, "image/png"));

		const stored = await core().Uploads_store(ada, {
			storeRef: upload.storeRef,
			token: upload.token,
			"Content-Type": "image/png",
			length: 3,
			body: bytes(1, 2, 3),
		});

		expect(stored.status).toBe(201);

		const asked = await core().requestReview(
			ada,
			{
				title: "With a picture",
				content: [{ type: "image", uploadId: upload.uploadId }],
				project: "erase-test",
			},
			undefined,
			undefined,
			undefined,
		);

		const theirs = await core().askQuestion(
			bo,
			{
				questions: [{ question: "Bo's?" }],
				project: "erase-test",
			},
			undefined,
			undefined,
			undefined,
		);

		if (asked.outcome !== "started" || theirs.outcome !== "started") {
			throw new Error("setup");
		}

		const files = (person: string) => env.FILES.list({ prefix: filesOf(refOf(space, person)) });
		expect((await files("ada")).objects).toHaveLength(1);
		expect(await Effect.runPromise(spaceClientFor(space).people())).toEqual(["ada", "bo"]);

		await erase(space);

		expect(await Effect.runPromise(spaceClientFor(space).people())).toEqual([]);
		expect((await files("ada")).objects).toEqual([]);
		expect((await files("bo")).objects).toEqual([]);
		expect((await core().Asks_read(ada, { id: asked.askId, owner: "ada" })).status).toBe(404);
		expect((await core().Asks_read(bo, { id: theirs.askId, owner: "bo" })).status).toBe(404);
	});
});

/**
 * Ada's store, reached by its ref as an upload's address names it, which records an upload's
 * bytes and then loses its first answer to that: the call is rejected with `refusal`, as the
 * platform rejects one to a store reset, or overloaded, after it ran.
 */
const losingAnswer = (refusal: () => Error) => {
	let lost = 0;
	const real = bound.person();

	const person = new Proxy(real, {
		get: (target, key) => {
			if (key !== "get") {
				// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers, as an RPC stub answers any; no typed access names them all
				const value: unknown = Reflect.get(target, key);

				const forwarded: unknown = Predicate.isFunction(value) ? value.bind(target) : value;

				return forwarded;
			}

			return (id: DurableObjectId) => {
				// SAFETY: a space's stub serves the store's call, which takes the client's arguments.
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the stub is read for the calls the wrapper forwards, with whatever the client called them with: typing it by the store's own signatures would fix what each forwards
				const stub = target.get(id) as {
					call: (...args: Array<unknown>) => Promise<ExitJson>;
				};

				return {
					call: async (...args: Array<unknown>) => {
						const answered = await stub.call(...args);

						if (args[0] !== "completeUpload" || lost > 0) {
							return answered;
						}

						lost += 1;
						throw refusal();
					},
				};
			};
		},
	});

	return {
		layer: Spaces.layer({ space: bound.space, person: () => person }, caller, undefined, waitUntil),
		lost: () => lost,
	};
};

/** Ada's upload of three bytes, through `storeUpload`, with her store reached through `spaces`. */
const uploadThrough = async (space: string, spaces: ReturnType<typeof losingAnswer>) => {
	const upload = issuedUpload(await core().createUpload(callerFor("ada", space), "image/png"));

	const exit = await Effect.runPromiseExit(
		storeUpload({
			storeRef: upload.storeRef,
			token: upload.token,
			contentType: "image/png",
			length: 3,
			body: new Blob([new Uint8Array([1, 2, 3])]).stream(),
		}).pipe(Effect.provide(spaces.layer), Effect.provide(Files.layer(env.FILES))),
	);

	return { upload, exit };
};

describe("an upload in flight across its person's erasure", () => {
	it("leaves no file once the store it was for is gone", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const upload = issuedUpload(await core().createUpload(ada, "image/png"));
		// The bytes come only once the workspace, and ada's store and files with it, are erased: the
		// ticket was claimed before, and the file is put after.
		let erased = false;

		const body: ReadableStream<Uint8Array> = new ReadableStream({
			type: "bytes",
			async pull(controller) {
				if (!erased) {
					erased = true;
					await erase(space);
				}

				controller.enqueue(new Uint8Array([1, 2, 3]));
				controller.close();
			},
		});

		const stored = await core()
			.Uploads_store(ada, {
				storeRef: upload.storeRef,
				token: upload.token,
				"Content-Type": "image/png",
				length: 3,
				body,
			})
			.then(
				(answer) => answer.status,
				// oxlint-disable-next-line anti-slop/no-unknown-parameters -- conflict: use-unknown-in-catch-callback-variable has a rejection's callback take unknown, and catch-error-name names it error, where this rule takes unknown only of a parameter named cause
				(error: unknown) => error,
			);

		expect(erased).toBe(true);
		expect(stored).not.toBe(201);
		const left = await env.FILES.list({ prefix: filesOf(refOf(space, "ada")) });
		expect(left.objects).toEqual([]);
	});

	it("answers an upload whose last bytes come after its person's removal with 404, no such upload, and leaves no file", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const upload = issuedUpload(await core().createUpload(ada, "image/png"));
		// Her first byte is in as she is removed, and her others come after: her ticket was claimed
		// before, and the file is put once her store and her files are gone.
		let pulls = 0;

		const body: ReadableStream<Uint8Array> = new ReadableStream({
			type: "bytes",
			async pull(controller) {
				pulls += 1;

				if (pulls === 1) {
					controller.enqueue(new Uint8Array([1]));

					return;
				}

				await core().removePerson(space, "ada");
				controller.enqueue(new Uint8Array([2, 3]));
				controller.close();
			},
		});

		const stored = await core().Uploads_store(ada, {
			storeRef: upload.storeRef,
			token: upload.token,
			"Content-Type": "image/png",
			length: 3,
			body,
		});

		expect(pulls).toBe(2);
		expect(stored).toEqual({
			status: 404,
			body: { code: "upload.not_found", message: "No such upload." },
		});
		const left = await env.FILES.list({ prefix: filesOf(refOf(space, "ada")) });
		expect(left.objects).toEqual([]);
	});

	it("answers the bytes of an upload sent once its person's removal erased the store with 404, no such upload, not an incident", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const upload = issuedUpload(await core().createUpload(ada, "image/png"));
		// Her removal erases her store within the ticket's fifteen minutes, before her PUT arrives.
		await core().removePerson(space, "ada");

		const stored = await core().Uploads_store(ada, {
			storeRef: upload.storeRef,
			token: upload.token,
			"Content-Type": "image/png",
			length: 3,
			body: bytes(1, 2, 3),
		});

		expect(stored).toEqual({
			status: 404,
			body: { code: "upload.not_found", message: "No such upload." },
		});
		const left = await env.FILES.list({ prefix: filesOf(refOf(space, "ada")) });
		expect(left.objects).toEqual([]);
	});

	it("keeps the file of an upload its store recorded and was reset before answering, and answers the receipt when tried again", async () => {
		const space = crypto.randomUUID();

		const spaces = losingAnswer(() =>
			Object.assign(new Error("Durable Object reset because its code was updated."), {
				durableObjectReset: true,
			}),
		);

		const { upload, exit } = await uploadThrough(space, spaces);
		expect(spaces.lost()).toBe(1);
		expect(exit).toEqual(
			Exit.succeed({
				status: 201,
				body: { uploadId: upload.uploadId, contentType: "image/png", size: 3 },
			}),
		);
		const kept = await env.FILES.list({ prefix: filesOf(refOf(space, "ada")) });
		expect(kept.objects).toHaveLength(1);
		expect(
			await Effect.runPromise(personClientFor(space, "ada").findUpload(upload.uploadId)),
		).toMatchObject({ contentType: "image/png", size: 3 });
	});

	it("keeps the file of an upload its store recorded and then never answered for", async () => {
		const space = crypto.randomUUID();

		// Overloaded, which is never tried again: the call fails, and the store has the bytes recorded.
		const spaces = losingAnswer(() =>
			Object.assign(new Error("Durable Object is overloaded. Too many requests queued."), {
				overloaded: true,
			}),
		);

		const { upload, exit } = await uploadThrough(space, spaces);
		expect(spaces.lost()).toBe(1);
		expect(Exit.hasDies(exit)).toBe(true);
		const kept = await env.FILES.list({ prefix: filesOf(refOf(space, "ada")) });
		expect(kept.objects).toHaveLength(1);
		expect(
			await Effect.runPromise(personClientFor(space, "ada").findUpload(upload.uploadId)),
		).toMatchObject({ contentType: "image/png", size: 3 });
	});
});

/** The core's own namespaces, as a core Worker binds them, which this test Worker always has. */
const bound = {
	space: () => exports.Space,
	person: () => exports.Person,
} satisfies StoreNamespaces;

/**
 * A namespace whose stubs run `before` ahead of the first call named `method`, and `after` once
 * the first `erase` resolves: a call landing at that moment of an erasure.
 */
const landing = <T extends Space | Person>(
	real: DurableObjectNamespace<T>,
	hooks: {
		readonly method?: string;
		readonly before?: () => Promise<void>;
		readonly after?: (name: string) => Promise<void>;
	},
) => {
	let fired = false;

	const namespace = new Proxy(real, {
		get: (target, key) => {
			if (key !== "getByName") {
				// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers, as an RPC stub answers any; no typed access names them all
				const value: unknown = Reflect.get(target, key);

				const forwarded: unknown = Predicate.isFunction(value) ? value.bind(target) : value;

				return forwarded;
			}

			return (name: string, options?: DurableObjectNamespaceGetDurableObjectOptions) => {
				const realStub = target.getByName(name, options);

				// SAFETY: a person's store's stub serves its call and its erase, each taking what the
				// client hands it, which the wrapper forwards as it came.
				const stub = realStub as {
					call(...args: Array<unknown>): Promise<ExitJson>;
					erase(): Promise<void>;
				};

				return {
					call: async (...args: Array<unknown>) => {
						if (!fired && args[0] === hooks.method && hooks.before !== undefined) {
							fired = true;
							await hooks.before();
						}

						return stub.call(...args);
					},
					fetch: (request: Request) => realStub.fetch(request),
					erase: async () => {
						await stub.erase();

						if (!fired && hooks.after !== undefined) {
							fired = true;
							await hooks.after(name);
						}
					},
				};
			};
		},
	});

	return { namespace: () => namespace, fired: () => fired };
};

/** Whose store a person's store has recorded it is: none once erased and never learned again. */
const identityOf = (space: string, person: string) =>
	runInDurableObject(personStub(space, person), (_object, state) =>
		state.storage.sql.exec("SELECT space, person FROM identity").toArray(),
	);

const question = (text: string): OpenRequest => ({
	actor: { id: "late" },
	kind: "question",
	input: { questions: [{ question: text }], project: "erase-test" },
});

/**
 * A namespace of people's stores whose stubs serve what a store on the release before 0.12.2 serves
 * (`call`, `fetch` and `erase`, no more), each refusing its first `refusals` calls of `finishRooms`
 * as `Outdated`, as that store refuses a call from newer code and restarts onto it; and the calls it
 * was sent, by name.
 */
const restartingOnto = (real: DurableObjectNamespace<Person>, refusals: number) => {
	const sent: Array<string> = [];
	let refusing = refusals;

	const namespace = new Proxy(real, {
		get: (target, key) => {
			if (key !== "getByName") {
				// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers, as an RPC stub answers any; no typed access names them all
				const value: unknown = Reflect.get(target, key);

				const forwarded: unknown = Predicate.isFunction(value) ? value.bind(target) : value;

				return forwarded;
			}

			return (name: string, options?: DurableObjectNamespaceGetDurableObjectOptions) => {
				const realStub = target.getByName(name, options);

				// SAFETY: a person's store's stub serves its call and its erase, each taking what the
				// client hands it, which the wrapper forwards as it came.
				const stub = realStub as {
					call(...args: Array<unknown>): Promise<ExitJson>;
					erase(): Promise<void>;
				};

				return {
					call: async (...args: Array<unknown>) => {
						sent.push(String(args[0]));

						if (args[0] === "finishRooms" && refusing > 0) {
							refusing -= 1;

							return encodeExit(Exit.fail(new Outdated()));
						}

						return stub.call(...args);
					},
					fetch: (request: Request) => realStub.fetch(request),
					erase: async () => {
						sent.push("erase");
						await stub.erase();
					},
				};
			};
		},
	});

	return { namespace: () => namespace, sent };
};

describe("erasing a space across a release", () => {
	it.live(
		"finishes a person's rooms through the store's call, tried again while the store on older code refuses it as Outdated, then erases it",
		() => {
			const space = crypto.randomUUID();
			const restarting = restartingOnto(bound.person(), 2);

			return Effect.gen(function* () {
				yield* Effect.promise(() =>
					core().askQuestion(
						callerFor("ada", space),
						{ questions: [{ question: "Before?" }], project: "erase-test" },
						undefined,
						undefined,
						undefined,
					),
				);

				const spaces = yield* Spaces;
				yield* spaces.erase(space, (yield* Files).erase);

				expect(restarting.sent).toEqual(["finishRooms", "finishRooms", "finishRooms", "erase"]);
				expect(yield* Effect.promise(() => identityOf(space, "ada"))).toEqual([]);
				expect(yield* spaceClientFor(space).people()).toEqual([]);
			}).pipe(
				Effect.provide(
					Spaces.layer({ ...bound, person: restarting.namespace }, caller, undefined, waitUntil),
				),
				Effect.provide(Files.layer(env.FILES)),
			);
		},
	);
});

describe("erasing a space partway", () => {
	it("refuses a sharee once the workspace's erasure has begun, before an owner's store erased with it is reached", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);

		const asked = await core().askQuestion(
			ada,
			{
				questions: [{ question: "Ada's, for everyone?" }],
				project: "erase-test",
			},
			undefined,
			undefined,
			undefined,
		);

		if (asked.outcome !== "started") {
			throw new Error(asked.outcome);
		}

		const id = asked.askId;
		ok(
			await core().Asks_setAudience(ada, {
				id,
				owner: "ada",
				workspace: true,
				groups: [],
				canDecide: false,
			}),
		);
		await drain(personStub(space, "ada"), "relay");
		// Bo's store learns whose it is, and joins the registry, before the erasure begins.
		ok(await core().Snapshots_read(bo, {}));
		expect((await core().Asks_read(bo, { id, owner: "ada" })).status).toBe(200);
		// The erasure stopped after ada's store: the registry still holds her, but the workspace's
		// store refuses every sharee from the erasure's start, so no call naming her reaches her store,
		// which couldn't learn whose it is again. A read is refused as Bo's own calls are, and a mark
		// is no ask.
		await Effect.runPromise(spaceClientFor(space).beginErase());
		await personStub(space, "ada").erase();

		const read = await settled(core().Asks_read(bo, { id, owner: "ada" }));

		expect(read).toMatchObject({ status: 401, body: { code: "auth.unauthorized" } });

		const snoozed = await settled(
			core().Asks_snooze(bo, {
				id,
				owner: "ada",
				until: new Date(Date.now() + 3_600_000).toISOString(),
			}),
		);

		expect(snoozed).toMatchObject({ status: 404 });
		const listed = ok(await core().Asks_list(bo, { open: true }));
		expect(listed.body.items.filter((ask) => ask.owner === "ada")).toEqual([]);
	});

	it("refuses anyone new once the workspace's erasure has begun", async () => {
		const space = crypto.randomUUID();
		await core().askQuestion(
			callerFor("ada", space),
			{
				questions: [{ question: "Ada's?" }],
				project: "erase-test",
			},
			undefined,
			undefined,
			undefined,
		);
		const workspace = spaceClientFor(space);
		// Whoever registered before the mark is listed, and erased.
		expect(await Effect.runPromise(workspace.beginErase())).toEqual(["ada"]);
		const refused = await Effect.runPromiseExit(workspace.register("cy"));
		expect(Exit.isFailure(refused) && JSON.stringify(refused.cause)).toContain("SpaceErasing");
		// A newcomer's store, which would register on its first call, refuses the call instead, as
		// `SpaceErasing`, which every call to a person's store by name declares.
		const first = await Effect.runPromiseExit(personClientFor(space, "cy").page("open", null, 1));
		expect(Exit.hasDies(first)).toBe(false);
		expect(Exit.isFailure(first) && JSON.stringify(first.cause)).toContain("SpaceErasing");
		expect(await identityOf(space, "cy")).toEqual([]);
		expect(await Effect.runPromise(workspace.people())).toEqual(["ada"]);

		await core().erase(space);
		expect(await Effect.runPromise(workspace.people())).toEqual([]);
		// Once the erasure is done, the workspace takes people again.
		await Effect.runPromise(personClientFor(space, "cy").page("open", null, 1));
		expect(await Effect.runPromise(workspace.people())).toEqual(["cy"]);
	});

	it.live("erases a person who registered just before the erasure began", () => {
		const space = crypto.randomUUID();
		let asked = "";

		const hooked = landing(bound.space(), {
			method: "beginErase",
			before: async () => {
				asked = (await Effect.runPromise(personClientFor(space, "late").open(question("Late?"))))
					.id;
			},
		});

		return Effect.gen(function* () {
			const spaces = yield* Spaces;
			yield* spaces.erase(space, (yield* Files).erase);
			expect(hooked.fired()).toBe(true);
			expect(yield* spaceClientFor(space).people()).toEqual([]);
			const gone = yield* Effect.exit(personClientFor(space, "late").get(asked));
			expect(Exit.isFailure(gone) && JSON.stringify(gone.cause)).toContain("AskNotFound");
		}).pipe(
			Effect.provide(
				Spaces.layer({ ...bound, space: hooked.namespace }, caller, undefined, waitUntil),
			),
			Effect.provide(Files.layer(env.FILES)),
		);
	});

	it.live("leaves no store outside the registry when a call lands mid-erase", () => {
		const space = crypto.randomUUID();
		let landed: Exit.Exit<unknown, unknown> | undefined;

		const hooked = landing(bound.person(), {
			// As the store is erased, its agent calls again, as one with a live token can.
			after: async () => {
				landed = await Effect.runPromiseExit(
					personClientFor(space, "ada").open({ ...question("Mid-erase?"), actor: { id: "ada" } }),
				);
			},
		});

		return Effect.gen(function* () {
			yield* Effect.promise(async () => {
				await core().askQuestion(
					callerFor("ada", space),
					{
						questions: [{ question: "Before?" }],
						project: "erase-test",
					},
					undefined,
					undefined,
					undefined,
				);
			});
			const spaces = yield* Spaces;
			yield* spaces.erase(space, (yield* Files).erase);
			expect(hooked.fired()).toBe(true);
			// Refused as `SpaceErasing`, which every call to a person's store by name declares.
			expect(
				landed !== undefined && Exit.isFailure(landed) && JSON.stringify(landed.cause),
			).toContain("SpaceErasing");
			// The store holds nothing a later erasure would have to find: it never learned whose it is.
			expect(yield* Effect.promise(() => identityOf(space, "ada"))).toEqual([]);
			expect(yield* spaceClientFor(space).people()).toEqual([]);
		}).pipe(
			Effect.provide(
				Spaces.layer({ ...bound, person: hooked.namespace }, caller, undefined, waitUntil),
			),
			Effect.provide(Files.layer(env.FILES)),
		);
	});

	it.live("finishes on a second run what a first left at a person's files", () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const adaFiles = () => env.FILES.list({ prefix: filesOf(refOf(space, "ada")) });

		return Effect.gen(function* () {
			const upload = yield* Effect.promise(async () =>
				issuedUpload(await core().createUpload(ada, "image/png")),
			);

			const stored = yield* Effect.promise(
				async () =>
					(
						await core().Uploads_store(ada, {
							storeRef: upload.storeRef,
							token: upload.token,
							"Content-Type": "image/png",
							length: 3,
							body: bytes(1, 2, 3),
						})
					).status,
			);

			expect(stored).toBe(201);
			const spaces = yield* Spaces;
			const files = yield* Files;

			// R2 fails as the first run reaches ada's files.
			const first = yield* Effect.exit(
				spaces.erase(space, (ref) =>
					ref === refOf(space, "ada") ? Effect.die(new Error("R2 is down.")) : files.erase(ref),
				),
			);

			expect(Exit.hasDies(first)).toBe(true);
			expect((yield* Effect.promise(adaFiles)).objects).toHaveLength(1);

			yield* Effect.promise(() => core().erase(space));
			expect((yield* Effect.promise(adaFiles)).objects).toEqual([]);
			expect(yield* spaceClientFor(space).people()).toEqual([]);
		}).pipe(
			Effect.provide(Spaces.layer(bound, caller, undefined, waitUntil)),
			Effect.provide(Files.layer(env.FILES)),
		);
	});
});

/**
 * The core's own namespaces, a person's store reached through stubs on which an agent's wait after
 * the first opens only once `release` is called: a wait whose socket closed reconnects then, and no
 * sooner, whatever happened meanwhile.
 */
const reconnectingOnRelease = () => {
	const { promise: released, resolve: release } = Promise.withResolvers<void>();

	let waits = 0;
	const real = bound.person();

	const person = new Proxy(real, {
		get: (target, key) => {
			if (key !== "getByName") {
				// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers, as an RPC stub answers any; no typed access names them all
				const value: unknown = Reflect.get(target, key);

				const forwarded: unknown = Predicate.isFunction(value) ? value.bind(target) : value;

				return forwarded;
			}

			return (name: string, options?: DurableObjectNamespaceGetDurableObjectOptions) => {
				// SAFETY: a store's stub serves the store's call, fetch and erase, each taking what the
				// client hands it.
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the stub is read for the calls the wrapper forwards, with whatever the client called them with: typing it by the store's own signatures would fix what each forwards
				const stub = target.getByName(name, options) as {
					call: (...args: Array<unknown>) => Promise<ExitJson>;
					fetch: (request: Request) => Promise<Response>;
					erase: () => Promise<void>;
				};

				return {
					call: (...args: Array<unknown>) => stub.call(...args),
					erase: () => stub.erase(),
					fetch: async (request: Request) => {
						if (new URL(request.url).pathname.startsWith("/wait/")) {
							waits += 1;

							if (waits > 1) {
								await released;
							}
						}

						return stub.fetch(request);
					},
				};
			};
		},
	});

	return {
		layer: Spaces.layer({ ...bound, person: () => person }, caller, undefined, waitUntil),
		release,
		waits: () => waits,
	};
};

/**
 * The core's own namespaces, a person's store reached through stubs on which the first call of
 * `method` goes to the store only once `release` is called; every other call and wait goes through.
 */
const holdingCallOnRelease = (method: string) => {
	const { promise: released, resolve: release } = Promise.withResolvers<void>();

	let held = 0;
	const real = bound.person();

	const person = new Proxy(real, {
		get: (target, key) => {
			if (key !== "getByName") {
				// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers, as an RPC stub answers any; no typed access names them all
				const value: unknown = Reflect.get(target, key);

				const forwarded: unknown = Predicate.isFunction(value) ? value.bind(target) : value;

				return forwarded;
			}

			return (name: string, options?: DurableObjectNamespaceGetDurableObjectOptions) => {
				// SAFETY: a store's stub serves the store's call, fetch and erase, each taking what the
				// client hands it.
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the stub is read for the calls the wrapper forwards, with whatever the client called them with: typing it by the store's own signatures would fix what each forwards
				const stub = target.getByName(name, options) as {
					call: (...args: Array<unknown>) => Promise<ExitJson>;
					fetch: (request: Request) => Promise<Response>;
					erase: () => Promise<void>;
				};

				return {
					call: async (...args: Array<unknown>) => {
						if (args[0] === method && held === 0) {
							held += 1;
							await released;
						}

						return stub.call(...args);
					},
					erase: () => stub.erase(),
					fetch: (request: Request) => stub.fetch(request),
				};
			};
		},
	});

	return {
		layer: Spaces.layer({ ...bound, person: () => person }, caller, undefined, waitUntil),
		release,
		held: () => held,
	};
};

/** The people the workspace's registry holds, and whose store it has recorded it is, read in place. */
const registryOf = (space: string) =>
	runInDurableObject(workspaceStub(space), (_object, state) => ({
		people: state.storage.sql.exec("SELECT person FROM people").toArray(),
		identity: state.storage.sql.exec("SELECT space, person FROM identity").toArray(),
	}));

describe("an agent waiting across its person's removal", () => {
	it.each([
		{
			when: "while the removal is under way",
			remove: async (space: string) => {
				await Effect.runPromise(spaceClientFor(space).beginRemoval("ada", 1));
				await personStub(space, "ada").erase();
			},
			left: { people: [{ person: "ada" }], identity: [{ space: expect.any(String), person: "" }] },
		},
		{
			when: "once the removal has ended",
			remove: (space: string) => core().removePerson(space, "ada"),
			left: { people: [], identity: [{ space: expect.any(String), person: "" }] },
		},
		{
			when: "once the workspace's erasure has ended",
			remove: (space: string) => core().erase(space),
			left: { people: [], identity: [] },
		},
	])(
		"is answered 401 when its wait reconnects $when, and has her store learn whose it is again no more than the registry takes her back",
		async ({ remove, left }) => {
			const space = crypto.randomUUID();
			const ada = callerFor("ada", space);
			const reconnecting = reconnectingOnRelease();

			const waited = Effect.runPromise(
				askQuestion(
					ada,
					{ questions: [{ question: "Still there?" }], project: "erase-test" },
					undefined,
					{ budgetMs: 20_000, keepAliveMs: 200, progress: async () => {} },
				).pipe(Effect.provide(reconnecting.layer)),
			);

			// Her store has learned whose it is, and holds the ask her agent waits on.
			for (let tries = 0; reconnecting.waits() === 0; tries += 1) {
				if (tries === 50) {
					throw new Error("No wait opened.");
				}

				// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
				await new Promise((resolve) => {
					setTimeout(resolve, 100);
				});
			}

			// The erasure closes the wait's socket; it reconnects only once the removal got this far.
			await remove(space);
			reconnecting.release();
			const outcome = await settled(waited);
			expect(await identityOf(space, "ada")).toEqual([]);
			expect(await registryOf(space)).toEqual(left);
			expect(outcome).toEqual({
				outcome: "refused",
				status: 401,
				code: "auth.unauthorized",
				message: ERASING_MESSAGE,
			});
		},
	);
});

describe("an agent's call taking its reply across its person's removal", () => {
	it("is answered 401 when the removal ends between the reply frame and the call that takes the reply, and registers no one", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const holding = holdingCallOnRelease("takeReply");

		const waited = Effect.runPromise(
			askQuestion(
				ada,
				{
					questions: [{ question: "Still there?", options: [{ label: "Yes" }, { label: "No" }] }],
					project: "erase-test",
				},
				undefined,
				{ budgetMs: 20_000, keepAliveMs: 200, progress: async () => {} },
			).pipe(Effect.provide(holding.layer)),
		);

		let askId: string | undefined;

		for (let tries = 0; askId === undefined; tries += 1) {
			if (tries === 50) {
				throw new Error("No ask opened.");
			}

			// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
			askId = ok(await core().Snapshots_read(ada, {})).body.open[0]?.id;

			if (askId === undefined) {
				// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
				await new Promise((resolve) => {
					setTimeout(resolve, 100);
				});
			}
		}

		// The person answers: the reply frame reaches the wait, whose call to take the reply is held.
		ok(
			await core().Asks_reply(ada, {
				id: askId,
				owner: "ada",
				reply: { outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Yes"] }] },
			}),
		);

		for (let tries = 0; holding.held() === 0; tries += 1) {
			if (tries === 50) {
				throw new Error("The reply was never taken.");
			}

			// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
			await new Promise((resolve) => {
				setTimeout(resolve, 100);
			});
		}

		// Her removal runs to its end before that call reaches her store.
		await core().removePerson(space, "ada");
		holding.release();
		const outcome = await settled(waited);
		expect(await identityOf(space, "ada")).toEqual([]);
		expect(await registryOf(space)).toEqual({
			people: [],
			identity: [{ space: expect.any(String), person: "" }],
		});
		expect(outcome).toEqual({
			outcome: "refused",
			status: 401,
			code: "auth.unauthorized",
			message: ERASING_MESSAGE,
		});
	});
});

describe("a host's word on a person's pause, said across their removal", () => {
	it("reaches no store the removal erased, makes none, and registers no one", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const holding = holdingCallOnRelease("setPause");

		await core().askQuestion(
			ada,
			{ questions: [{ question: "Still there?" }], project: "erase-test" },
			undefined,
			undefined,
			undefined,
		);

		const until = Date.now() + 60 * 60_000;
		const word = { until, status: 402, code: "plan.subscribe", message: "Out." };

		const said = Effect.runPromise(
			pause(space, [{ person: "ada", pause: word }], 1).pipe(Effect.provide(holding.layer)),
		);

		await vi.waitFor(() => expect(holding.held()).toBe(1));
		// Their removal runs to its end before the word reaches their store.
		await core().removePerson(space, "ada");
		holding.release();
		expect(await settled(said)).toEqual({ older: [] });
		expect(await identityOf(space, "ada")).toEqual([]);
		expect(await registryOf(space)).toEqual({
			people: [],
			identity: [{ space: expect.any(String), person: "" }],
		});
		expect(await core().pausedNow(ada)).toBeNull();
	});
});

describe("a sharee's call reaching an owner's erased store", () => {
	it("has the store learn whose it is no more: the owner's ask is no ask", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);

		const asked = await core().askQuestion(
			ada,
			{
				questions: [{ question: "Ada's, for everyone?" }],
				project: "erase-test",
			},
			undefined,
			undefined,
			undefined,
		);

		if (asked.outcome !== "started") {
			throw new Error(asked.outcome);
		}

		const id = asked.askId;
		ok(
			await core().Asks_setAudience(ada, {
				id,
				owner: "ada",
				workspace: true,
				groups: [],
				canDecide: false,
			}),
		);
		await drain(personStub(space, "ada"), "relay");
		expect((await core().Asks_read(bo, { id, owner: "ada" })).status).toBe(200);
		// Her store is erased while the registry still holds her, as when a sharee's call found her
		// registered a moment before her removal erased it and let her go.
		await personStub(space, "ada").erase();

		const read = await settled(core().Asks_read(bo, { id, owner: "ada" }));

		expect(await identityOf(space, "ada")).toEqual([]);
		expect(read).toMatchObject({ status: 404 });
	});
});
