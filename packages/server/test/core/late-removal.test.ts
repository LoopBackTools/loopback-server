import { describe, expect, it, vi } from "@effect/vitest";
import { runInDurableObject } from "cloudflare:test";
import { env, exports, waitUntil } from "cloudflare:workers";
import { REVISION } from "@loopbacktools/contract/schema";
import { Effect, Layer, Predicate } from "effect";
import type { RemovalLate } from "../../src/core/domain/errors.ts";
import { Files, filesOf, PART_BYTES } from "../../src/core/files.ts";
import { removePerson } from "../../src/core/inbox.ts";
import { personName, personRef } from "../../src/core/space/rpc.ts";
import { runInStore } from "../../src/core/space/object.ts";
import type { ExitJson } from "../../src/core/space/rpc.ts";
import { Spaces } from "../../src/core/spaces.ts";
import { rpcOf } from "../../src/edge/index.ts";
import { CallFailed, CODE_TEXT, RPC_REVISION } from "../../src/log/service.ts";
import { coreCalls } from "../../src/rpc/calls.ts";
import { issuedUpload, ok } from "./answered.ts";
import { core, hookedCore, rawCore, TEST_CALLER } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { hearRemovals } from "./heard.ts";
import { png } from "./images.ts";
import { drain, personStub, spaceClientFor, workspaceStub } from "./stores.ts";
import type { Person } from "./worker.ts";

/**
 * A person's removal of which one run goes on late: another has ended it since, and they are back. What
 * is theirs from then on is not that run's to take, wherever it was held. And what a removal must
 * still take, though the store is from code that noted no number of one.
 */

const run = Effect.runPromise;

/** How a removal, or a step of one, comes out: `done`, or late, with the highest number its store holds. */
const outcomeOf = <A, E>(removal: Effect.Effect<A, E | RemovalLate>) =>
	Effect.match(removal, {
		onSuccess: () => "done",
		onFailure: (error) =>
			Predicate.isTagged(error, "RemovalLate") ? { late: error.standing } : "failed",
	});

/** Where a run of a removal is held: each is the last moment before the step it names. */
const STEPS = [
	"beginning the removal",
	"finishing her rooms",
	"erasing her store",
	"erasing her files",
	"ending the removal",
] as const;

type Step = (typeof STEPS)[number];

/** The step a call of a store's operation begins, if any. */
const begunBy = (operation: string): Step | undefined => {
	switch (operation) {
		case "beginRemoval":
			return "beginning the removal";
		case "finishRooms":
			return "finishing her rooms";
		case "endRemoval":
			return "ending the removal";
		default:
			return undefined;
	}
};

/** A store as the wrapper below forwards to it: with whatever the client called it with. */
interface Forwarded {
	readonly call: (operation: string, ...args: Array<unknown>) => Promise<ExitJson>;
	readonly fetch: (request: Request) => Promise<Response>;
	readonly erase: (removal?: number) => Promise<void>;
}

/** `real`, a class of stores, with `reaching` called before each call that begins a step. */
const watched = <Stores extends object>(real: Stores, reaching: (step: Step) => Promise<void>) =>
	new Proxy(real, {
		get: (target, key) => {
			// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers, as an RPC stub answers any; no typed access names them all
			const value: unknown = Reflect.get(target, key);
			const forwarded: unknown = Predicate.isFunction(value) ? value.bind(target) : value;

			if (key !== "getByName" || !Predicate.isFunction(forwarded)) {
				return forwarded;
			}

			// SAFETY: a class of stores hands out a store's stub by its name, which serves the store's
			// call, fetch and erase, each taking what the client hands it.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the stub is read for the calls the wrapper forwards, with whatever the client called them with: typing it by the store's own signatures would fix what each forwards
			const reach = forwarded as (...named: Array<unknown>) => Forwarded;

			return (...named: Array<unknown>) => {
				const stub = reach(...named);

				const wrapped: Forwarded = {
					call: async (operation, ...args) => {
						const step = begunBy(operation);

						if (step !== undefined) {
							await reaching(step);
						}

						return stub.call(operation, ...args);
					},
					erase: async (removal) => {
						await reaching("erasing her store");
						await stub.erase(removal);
					},
					fetch: (request) => stub.fetch(request),
				};

				return wrapped;
			};
		},
	});

/**
 * A run of ada's removal from `space` that stops right before `step`, until `release`: as one whose
 * core has lost its caller, or waits on a store that is slow to answer. It goes by the number `removal`,
 * or one the workspace's store gives. `removed` is how it came out.
 */
const heldBefore = (space: string, step: Step, removal?: number) => {
	const { promise: released, resolve: release } = Promise.withResolvers<void>();
	let held = false;

	const reaching = async (reached: Step) => {
		if (reached === step) {
			held = true;
			await released;
		}
	};

	const stores = Spaces.layer(
		{
			space: () => watched(exports.Space, reaching),
			person: () => watched(exports.Person, reaching),
		},
		{ revision: REVISION },
		undefined,
		waitUntil,
	);

	const files = Layer.effect(
		Files,
		Effect.map(Files, (real) =>
			Files.of({
				...real,
				erase: (ref, number) =>
					Effect.andThen(
						Effect.promise(() => reaching("erasing her files")),
						real.erase(ref, number),
					),
			}),
		),
	).pipe(Layer.provide(Files.layer(env.FILES)));

	const removed = run(
		outcomeOf(removePerson(space, "ada", removal).pipe(Effect.provide([files, stores]))),
	);

	return {
		removed,
		release,
		atStep: () => vi.waitFor(() => expect(held).toBe(true), { timeout: 10_000 }),
	};
};

/** Has `person`'s agent ask them something in `space`, and answers the ask's id. */
const asks = async (space: string, person: string, question: string) => {
	const caller = callerFor(person, space);

	await core().askQuestion(
		caller,
		{ questions: [{ question }], project: "late-removal" },
		undefined,
		undefined,
		undefined,
	);

	const asked = ok(await core().Snapshots_read(caller, {})).body.open.find(
		({ owner }) => owner === person,
	);

	if (asked === undefined) {
		throw new Error("No ask opened.");
	}

	return asked.id;
};

/** Has ada's agent upload a file of `size` bytes in `space`. */
const uploads = async (space: string, size = 3) => {
	const caller = callerFor("ada", space);
	const { storeRef, token } = issuedUpload(await core().createUpload(caller, "video/mp4"));

	const stored = await core().Uploads_store(caller, {
		storeRef,
		token,
		"Content-Type": "video/mp4",
		length: size,
		body: new Response(new Uint8Array(size)).body,
	});

	expect(stored.status).toBe(201);
};

/** Has the host store a picture of ada's in `space`. */
const pictures = async (space: string) => {
	const image = png();

	const stored = await coreCalls(rpcOf(env.IMAGES_CORE), TEST_CALLER).setPicture(
		space,
		{ kind: "person", person: "ada" },
		"A".repeat(22),
		new Response(image).body!,
		image.byteLength,
	);

	expect(stored.status).toBe(201);
};

/** What each of ada's files in `space` weighs and noted, the smallest first. */
const filesIn = async (space: string) => {
	const ref = personRef(exports.Person.idFromName(personName(space, "ada")).toString());
	const { objects } = await env.FILES.list({ prefix: filesOf(ref), include: ["customMetadata"] });

	return objects
		.map(({ size, customMetadata }) => ({ size, noted: customMetadata }))
		.toSorted((a, b) => a.size - b.size);
};

/** Puts ada in a group of `space`, and has bo share an ask of his with her by name. */
const letsHerIn = async (space: string) => {
	const bo = callerFor("bo", space);
	const id = await asks(space, "bo", "What does ada think?");
	const group = await core().Groups_create(bo, { name: "Team" });

	if (group.status !== 201) {
		throw new Error(JSON.stringify(group));
	}

	ok(await core().Groups_setMembers(bo, { id: group.body.id, members: ["ada"] }));

	ok(
		await core().Asks_setAudience(bo, {
			id,
			owner: "bo",
			workspace: false,
			groups: [],
			people: ["ada"],
			canDecide: false,
		}),
	);

	await drain(personStub(space, "bo"), "relay");
};

/** Has ada come back to `space`, with an ask, a file, a picture, a group and an ask shared with her. */
const comesBack = async (space: string) => {
	await asks(space, "ada", "Now that you're back?");
	await uploads(space);
	await pictures(space);
	await letsHerIn(space);
};

/** What `space` holds of ada: read in its stores, as a call of hers would enter her again. */
const hersIn = async (space: string) => {
	const inWorkspace = await runInDurableObject(workspaceStub(space), (_object, { storage }) => {
		const count = (query: string) => storage.sql.exec(query).toArray().length;

		return {
			registered: count("SELECT 1 FROM people WHERE person = 'ada'"),
			groups: count("SELECT 1 FROM group_members WHERE user_id = 'ada'"),
			sharedWithHer: count("SELECT 1 FROM shared WHERE principal = 'u:ada'"),
			removals: count("SELECT 1 FROM removals WHERE person = 'ada'"),
		};
	});

	const inHers = await runInDurableObject(personStub(space, "ada"), (_object, { storage }) => ({
		known: storage.sql.exec("SELECT 1 FROM identity").toArray().length,
		asks: storage.sql.exec("SELECT 1 FROM asks").toArray().length,
	}));

	return { ...inWorkspace, ...inHers, files: (await filesIn(space)).length };
};

const BACK = {
	registered: 1,
	groups: 1,
	sharedWithHer: 1,
	removals: 0,
	known: 1,
	asks: 1,
	files: 2,
};

const GONE = {
	registered: 0,
	groups: 0,
	sharedWithHer: 0,
	removals: 0,
	known: 0,
	asks: 0,
	files: 0,
};

/** The number of ada's last removal from `space`, and what her store noted as it registered. */
const numbersIn = async (space: string) => ({
	last: await runInDurableObject(workspaceStub(space), (_object, { storage }) =>
		storage.sql.exec("SELECT epoch, away FROM departures WHERE person = 'ada'").toArray(),
	),
	noted: await runInDurableObject(personStub(space, "ada"), (_object, { storage }) =>
		storage.sql.exec("SELECT removal FROM identity").toArray(),
	),
});

/** Has ada's store in `space` be as code before the number left it: knowing whose it is, and no more. */
const unnoted = (space: string) =>
	runInDurableObject(personStub(space, "ada"), (_object, { storage }) => {
		storage.sql.exec("UPDATE identity SET removal = NULL");
	});

describe("a run of a person's removal that goes on once they are back", () => {
	it.each(STEPS)("leaves what is theirs since, held until then before %s", async (step) => {
		const space = crypto.randomUUID();
		await asks(space, "ada", "Before you went?");
		const held = heldBefore(space, step);
		await held.atStep();

		// Its host heard nothing of that run, so it removes her again. That one ends, and lets her go.
		await core().removePerson(space, "ada");
		expect(await hersIn(space)).toEqual(GONE);

		await comesBack(space);
		expect(await hersIn(space)).toEqual(BACK);

		held.release();
		await held.removed;

		expect(await hersIn(space)).toEqual(BACK);
	});

	it("leaves the files she uploaded since, of one part and of several, which the next takes", async () => {
		const space = crypto.randomUUID();
		await asks(space, "ada", "Before you went?");
		await uploads(space);
		await uploads(space, PART_BYTES + 1);
		const none = { removal: "0" };

		expect(await filesIn(space)).toEqual([
			{ size: 3, noted: none },
			{ size: PART_BYTES + 1, noted: none },
		]);

		const held = heldBefore(space, "erasing her store");
		await held.atStep();
		await core().removePerson(space, "ada");
		expect(await filesIn(space)).toEqual([]);

		await uploads(space);
		await uploads(space, PART_BYTES + 1);
		const first = { removal: "1" };

		const since = [
			{ size: 3, noted: first },
			{ size: PART_BYTES + 1, noted: first },
		];

		expect(await filesIn(space)).toEqual(since);

		held.release();
		await held.removed;
		expect(await filesIn(space)).toEqual(since);

		await core().removePerson(space, "ada");
		expect(await filesIn(space)).toEqual([]);
	});

	it.each(STEPS)(
		"leaves a later removal to end itself, held until then before %s",
		async (step) => {
			const space = crypto.randomUUID();
			await asks(space, "ada", "Before you went?");
			const held = heldBefore(space, step);
			await held.atStep();
			await core().removePerson(space, "ada");
			await comesBack(space);

			const later = heldBefore(space, "finishing her rooms");
			await later.atStep();
			// Bo's store tells the workspace's in its own time that his ask is shared with her no more.
			await drain(personStub(space, "bo"), "relay");
			const under = { ...BACK, groups: 0, sharedWithHer: 0, removals: 1 };
			expect(await hersIn(space)).toEqual(under);

			held.release();
			// The one between took a number of its own only where the held one hadn't begun: otherwise it
			// went on with it.
			expect(await held.removed).toEqual({ late: step === "beginning the removal" ? 3 : 2 });
			expect(await hersIn(space)).toEqual(under);

			later.release();
			expect(await later.removed).toBe("done");
			expect(await hersIn(space)).toEqual(GONE);
		},
	);

	it("is late when it only begins then, and says the highest number there is, of anyone's", async () => {
		const space = crypto.randomUUID();
		await asks(space, "ada", "Before you went?");
		const held = heldBefore(space, "beginning the removal", 5);
		await held.atStep();
		expect(await rawCore().removePerson(space, "ada", { removal: 6 })).toMatchObject({ ok: true });
		expect(await rawCore().removePerson(space, "bo", { removal: 9 })).toMatchObject({ ok: true });
		await comesBack(space);

		held.release();

		expect(await held.removed).toEqual({ late: 9 });
		expect(await hersIn(space)).toEqual(BACK);
	});

	it("cuts nothing short in their store", async () => {
		const space = crypto.randomUUID();
		await asks(space, "ada", "Before you went?");
		await core().removePerson(space, "ada");
		await asks(space, "ada", "Now that you're back?");

		const how = await runInDurableObject(personStub(space, "ada"), async (object: Person) => {
			const { promise: finished, resolve: finish } = Promise.withResolvers<string>();
			const underway = object[runInStore](Effect.promise(() => finished)).catch(() => "cut short");
			await object.erase(1);
			finish("done");

			return underway;
		});

		expect(how).toBe("done");
	});
});

describe("a call of a removal's that is made again and lands once they are back", () => {
	it("changes nothing, whichever step it is", async () => {
		const space = crypto.randomUUID();
		const workspace = spaceClientFor(space);
		await asks(space, "ada", "Before you went?");
		await run(workspace.beginRemoval("ada", 1));
		await personStub(space, "ada").erase(1);
		await run(workspace.endRemoval("ada", 1));
		await comesBack(space);

		expect(await run(outcomeOf(workspace.beginRemoval("ada", 1)))).toEqual({ late: 1 });
		await personStub(space, "ada").erase(1);
		await run(workspace.endRemoval("ada", 1));

		expect(await hersIn(space)).toEqual(BACK);
	});

	it("only wastes a number when it asks for one", async () => {
		const space = crypto.randomUUID();
		const workspace = spaceClientFor(space);
		await core().removePerson(space, "ada");
		await comesBack(space);

		expect(await run(workspace.removalOf("ada"))).toBe(2);

		expect(await hersIn(space)).toEqual(BACK);
		expect(await run(workspace.removalOf("ada"))).toBe(3);
	});
});

/** Runs `then` in ada's store in `space` as it stops taking calls, once, to be erased. */
const asItStops = (space: string, then: (object: Person, storage: DurableObjectStorage) => void) =>
	runInDurableObject(personStub(space, "ada"), (object: Person, state) => {
		const closing = state.blockConcurrencyWhile.bind(state);
		let stopped = false;

		Object.assign(state, {
			blockConcurrencyWhile: <T>(work: () => Promise<T>) => {
				if (!stopped) {
					stopped = true;
					then(object, state.storage);
				}

				return closing(work);
			},
		});
	});

describe("a store asked to go with a removal, while it is being erased", () => {
	it("stays if its person came back as that began", async () => {
		const space = crypto.randomUUID();
		await asks(space, "ada", "Before you went?");
		await asItStops(space, (_object, storage) => {
			storage.sql.exec("UPDATE identity SET removal = 1");
		});

		await personStub(space, "ada").erase(1);

		expect(await hersIn(space)).toMatchObject({ known: 1, asks: 1 });
		// It goes on, its alarm set for what was cut short.
		expect(
			await runInDurableObject(personStub(space, "ada"), (_object, { storage }) =>
				storage.getAlarm(),
			),
		).not.toBeNull();
		await asks(space, "ada", "Still there?");
		expect((await hersIn(space)).asks).toBe(2);
	});

	it("goes with a later removal, though a late run of an earlier one leaves it", async () => {
		const space = crypto.randomUUID();
		await asks(space, "ada", "Before you went?");
		const { promise: later, resolve } = Promise.withResolvers<void>();
		await asItStops(space, (object, storage) => {
			storage.sql.exec("UPDATE identity SET removal = 1");
			resolve(object.erase(2));
		});

		await personStub(space, "ada").erase(1);
		await later;

		expect(await hersIn(space)).toMatchObject({ known: 0, asks: 0 });
	});
});

describe("a person's removal", () => {
	it("takes what someone brought back who had left, and nobody shared anything with", async () => {
		const space = crypto.randomUUID();
		await asks(space, "ada", "Before you went?");
		await core().removePerson(space, "ada");
		await asks(space, "ada", "By a token still good?");

		await core().removePerson(space, "ada");

		expect(await hersIn(space)).toEqual(GONE);
	});

	it("ends one that was begun and never went on", async () => {
		const space = crypto.randomUUID();
		await asks(space, "ada", "Before you went?");
		await run(spaceClientFor(space).beginRemoval("ada", 1));
		expect((await hersIn(space)).removals).toBe(1);

		await core().removePerson(space, "ada");

		expect(await hersIn(space)).toEqual(GONE);
	});

	it("joins one under way when its host names no number, and either run ends it", async () => {
		const space = crypto.randomUUID();
		await asks(space, "ada", "Before you went?");
		const first = heldBefore(space, "finishing her rooms");
		await first.atStep();
		const second = heldBefore(space, "finishing her rooms");
		await second.atStep();

		first.release();
		expect(await first.removed).toBe("done");
		expect(await hersIn(space)).toEqual(GONE);

		second.release();
		expect(await second.removed).toBe("done");
		expect(await hersIn(space)).toEqual(GONE);
	});

	it("takes over one under way by a higher number, which is late from then on", async () => {
		const space = crypto.randomUUID();
		await asks(space, "ada", "Before you went?");
		const first = heldBefore(space, "ending the removal", 3);
		await first.atStep();
		const second = heldBefore(space, "ending the removal", 4);
		await second.atStep();

		first.release();
		expect(await first.removed).toEqual({ late: 4 });
		expect((await hersIn(space)).removals).toBe(1);

		second.release();
		expect(await second.removed).toBe("done");
		expect(await hersIn(space)).toEqual(GONE);
	});

	it("is done at the first try for each of ten people removed at the same time", async () => {
		const space = crypto.randomUUID();
		const people = Array.from({ length: 10 }, (_, at) => `person-${at}`);

		const named = await Promise.all(
			people.map((person, at) => rawCore().removePerson(space, person, { removal: 10 - at })),
		);

		const unnamed = await Promise.all(
			people.map((person) => rawCore().removePerson(space, person)),
		);

		expect([...named, ...unnamed].map(({ ok: done }) => done)).toEqual(
			Array.from({ length: 20 }, () => true),
		);
	});

	it("is answered as late over RPC, with the number that stands", async () => {
		const space = crypto.randomUUID();
		await core().removePerson(space, "ada", { removal: 7 });

		expect(await rawCore().removePerson(space, "ada", { removal: 7 })).toEqual({
			rpc: RPC_REVISION,
			ok: false,
			error: { code: "RemovalLate", message: CODE_TEXT.RemovalLate, standing: 7 },
		});
	});

	it.each([{ removal: 0 }, { removal: 1.5 }, { removal: "4" }, {}])(
		"is refused when it is named by anything but a whole number above 0: %j",
		async (named) => {
			const space = crypto.randomUUID();
			await asks(space, "ada", "Still here?");

			// SAFETY: a caller over RPC can send anything, which the types here can't say.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the malformed value is the case: the core reads what it is sent, never trusting the type
			const answer = await rawCore().removePerson(space, "ada", named as { removal: number });

			expect(answer).toMatchObject({ ok: false, error: { code: "CallInvalid" } });
			expect(await hersIn(space)).toMatchObject({ registered: 1, asks: 1 });
		},
	);
});

describe("a workspace taken back to the code before numbers, and forward again", () => {
	it("goes on above what that code counted", async () => {
		const space = crypto.randomUUID();
		await asks(space, "ada", "Before you went?");
		await core().removePerson(space, "ada");
		// At 0, so that code counts the next removal, and no share from before it reaches them.
		expect((await numbersIn(space)).last).toEqual([{ epoch: 1, away: 0 }]);

		// As that code removes her once more: it counts one up, and marks her as staying away.
		await runInDurableObject(workspaceStub(space), (_object, { storage }) => {
			storage.sql.exec("UPDATE departures SET epoch = epoch + 1, away = 1");
		});
		await comesBack(space);
		await core().removePerson(space, "ada");

		expect(await hersIn(space)).toEqual(GONE);
		expect((await numbersIn(space)).last).toEqual([{ epoch: 3, away: 0 }]);
	});
});

describe("a person's store registering with the workspace's", () => {
	it("is told the number of their last removal, the same when it registers again, and notes it", async () => {
		const space = crypto.randomUUID();
		const workspace = spaceClientFor(space);
		const never = { pause: null, revision: 0, removal: 0 };
		expect(await run(workspace.register("ada"))).toEqual(never);
		await core().removePerson(space, "ada", { removal: 4 });

		expect(await run(workspace.register("ada"))).toEqual({ ...never, removal: 4 });
		expect(await run(workspace.register("ada"))).toEqual({ ...never, removal: 4 });

		await asks(space, "ada", "Now that you're back?");
		expect((await numbersIn(space)).noted).toEqual([{ removal: 4 }]);
	});

	it("goes with any removal, having registered on code before the number", async () => {
		const space = crypto.randomUUID();
		await asks(space, "ada", "Before you went?");
		await unnoted(space);

		await core().removePerson(space, "ada");

		expect(await hersIn(space)).toEqual(GONE);
	});
});

/** What the removal of a part that never answered fails with. */
const unanswered = (space: string) =>
	new CallFailed({
		error: { code: "StoreUnreachable", message: CODE_TEXT.StoreUnreachable },
		call: "removePerson",
		space,
	});

describe("a removal in a deployment whose cores serve more than the inbox", () => {
	it("answers once the rest let them go too, told whom and by which number", async () => {
		const caller = callerFor("ada");
		const heard: Array<object> = [];
		await core().Session_whoami(caller, {});

		hearRemovals(caller.space, (person, removal) =>
			Effect.sync(() => {
				heard.push({ person, removal });
			}),
		);

		expect(await hookedCore().removePerson(caller.space, "ada", { removal: 4 })).toMatchObject({
			ok: true,
		});
		expect(heard).toEqual([{ person: "ada", removal: { removal: 4 } }]);
	});

	it("fails while the rest fail, though the inbox let them go, and the next goes through all", async () => {
		const caller = callerFor("ada");
		let tries = 0;
		await core().Session_whoami(caller, {});

		hearRemovals(caller.space, () =>
			Effect.suspend(() => {
				tries += 1;

				return tries === 1 ? Effect.die(unanswered(caller.space)) : Effect.void;
			}),
		);

		const remove = async (removal: number) =>
			hookedCore().removePerson(caller.space, "ada", { removal });

		expect(await remove(1)).toMatchObject({ ok: false, error: { code: "StoreUnreachable" } });
		// Said again by the same number, it is over for the inbox, and says by which a host goes on.
		expect(await remove(1)).toMatchObject({
			ok: false,
			error: { code: "RemovalLate", standing: 1 },
		});
		expect(await remove(2)).toMatchObject({ ok: true });
		expect(tries).toBe(3);
	});

	it("answers that a part may still be at it before that another came late", async () => {
		const space = crypto.randomUUID();
		await core().Session_whoami(callerFor("ada", space), {});
		await core().removePerson(space, "ada", { removal: 5 });
		hearRemovals(space, () => Effect.die(unanswered(space)));

		expect(await hookedCore().removePerson(space, "ada", { removal: 5 })).toMatchObject({
			error: { code: "StoreUnreachable" },
		});
	});
});
