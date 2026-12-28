// The core's tests run against the core exactly as a deployment exports it, its stores reading the
// clock a test holds for its workspace (`clock.ts`).
import type { AskChange } from "@loopbacktools/contract/schema";
import { exports } from "cloudflare:workers";
import { Effect, Exit, Layer, Predicate, Random } from "effect";
import type { Clock } from "effect";
import {
	AskEvents,
	AskEventsUnavailable,
	Attention,
	AttentionUnavailable,
	Core as CoreBase,
	corePauseHook,
	coreRemovalHook,
	Person as CorePerson,
	Room as CoreRoom,
	withPorts,
} from "../../src/core/index.ts";
import {
	readyHook,
	groupsOfHook,
	clockHook,
	drainBudgetHook,
	runInStore,
} from "../../src/core/space/object.ts";
import { roomNowHook } from "../../src/core/space/room.ts";
import { Rooms } from "../../src/core/space/rooms.ts";
import { encodeExit } from "../../src/core/space/rpc.ts";
import type { CallEnvelope, ExitJson, OperationName } from "../../src/core/space/rpc.ts";
import { SpaceUnreachable } from "../../src/core/space/services.ts";
import type { StoreNamespaces } from "../../src/core/spaces.ts";
import type { PauseWord, Removal } from "../../src/rpc/index.ts";
import { heldClock, isHeld, storeClock, until } from "./clock.ts";
import { pausesHeard, removalHeard } from "./heard.ts";
import { images } from "./images.ts";
import { roomSocketNow } from "./room-clock.ts";
import { Meter } from "./meter.ts";
import { flaky, staged } from "./r2.ts";

/**
 * The core as a deployment exports it, reading, for a call made for a workspace, the clock the test
 * holds it at (`holdWorkspace`), and the system's while it isn't held.
 */
export class Core extends CoreBase {
	protected static override clock(space: string | undefined): Clock.Clock | undefined {
		return space === undefined || !isHeld(space) ? undefined : heldClock(space);
	}
}

/**
 * What the recording ports have been handed, one array for each batch they took, and whether each
 * takes the next. One for every recording store in this runtime, read each time a port is called,
 * never when it is built, so a test turns it off and on between calls.
 */
export interface Recording {
	readonly published: Array<Array<AskChange>>;
	accepting: boolean;
	/** Each batch of people the attention port took. */
	readonly hinted: Array<Array<string>>;
	/** Everyone the attention port was handed while it answers, a batch at a time, taken or not. */
	readonly offered: Array<Array<string>>;
	/** Whether the attention port takes the next batch. */
	hinting: boolean;
	/** What the attention port awaits as it takes its next batch, once: a move landing meanwhile. */
	whileHinting: (() => Promise<void>) | undefined;
	/** Whether neither port answers, as ones that hang. */
	stalling: boolean;
	/** How many batches the attention port was handed while it stalled. */
	stalled: number;
	/** Whether the attention port dies of a defect of its own as it is handed a batch. */
	dying: boolean;
	/** The people the attention port can't take now, each answered back as untaken. */
	readonly untaking: Set<string>;
	/** What the attention port answers as untaken whatever it is handed, as one that answers wrongly. */
	answering: ReadonlyArray<string> | undefined;
	/** What the attention port answers once it has taken a batch, where that isn't what the port says. */
	wrongly: { readonly answer: object | undefined } | undefined;
	/** The roll every back-off of a recording store is drawn by, in [0, 1): a random one when none. */
	roll: number | undefined;
}

const recording: Recording = {
	published: [],
	accepting: true,
	hinted: [],
	offered: [],
	hinting: true,
	whileHinting: undefined,
	stalling: false,
	stalled: 0,
	dying: false,
	untaking: new Set(),
	answering: undefined,
	wrongly: undefined,
	roll: undefined,
};

/**
 * An ask-events port that keeps each batch it is handed, refuses it while it isn't accepting, and
 * never answers while it is stalling.
 */
const recorder = Layer.succeed(
	AskEvents,
	AskEvents.of({
		publish: (changes) =>
			Effect.suspend(() => {
				if (recording.stalling) {
					return Effect.never;
				}

				return recording.accepting
					? Effect.sync(() => {
							recording.published.push([...changes]);
						})
					: Effect.fail(new AskEventsUnavailable({ reason: "The recording port is refusing." }));
			}),
	}),
);

/**
 * An attention port that keeps each batch it is handed, but the people it can't take now, whom it
 * answers back, or refuses the batch while it isn't hinting, and dies while it is dying.
 */
const hints = Layer.succeed(
	Attention,
	Attention.of({
		publish: (people) =>
			Effect.suspend(() => {
				const meanwhile = recording.whileHinting;
				recording.whileHinting = undefined;

				if (recording.stalling) {
					recording.stalled += 1;

					return Effect.never;
				}

				if (recording.dying) {
					return Effect.die(new Error("The recording port died."));
				}

				return recording.hinting
					? Effect.promise(async () => {
							await meanwhile?.();

							const untaken =
								recording.answering ?? people.filter((person) => recording.untaking.has(person));

							const taken = people.filter((person) => !untaken.includes(person));
							recording.offered.push([...people]);

							if (taken.length > 0) {
								recording.hinted.push(taken);
							}

							if (recording.wrongly !== undefined) {
								// SAFETY: a deployment's port can answer what its type rules out, which a test has this one do.
								// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the wrong answer is what's under test
								return recording.wrongly.answer as { readonly untaken: ReadonlyArray<string> };
							}

							return { untaken };
						})
					: Effect.fail(new AttentionUnavailable({ reason: "The recording port is refusing." }));
			}),
	}),
);

/** The rolls the recording stores draw, pinned while a test pins them (`Recording.roll`). */
const rolls = Layer.succeed(Random.Random, {
	nextDoubleUnsafe: () => recording.roll ?? Math.random(),
	nextIntUnsafe: () => Math.floor(Math.random() * Number.MAX_SAFE_INTEGER),
});

/** The stores as a deployment that gives both ports exports them, each port recording. */
const recordingStores = withPorts(() => Layer.mergeAll(recorder, hints, rolls));

/**
 * The workspace's store, as a deployment giving the attention port exports it, reading the clock its
 * workspace is held at.
 */
/** The budget, in ms, the stores of each workspace a test tightens hand their hints over in. */
const drainTight = new Map<string, number>();

/**
 * Has the stores of `space` hand over their hints in `budget` ms as they erase: by default none, so
 * they hand over one batch and stop.
 */
export const tightenDrain = (space: string, budget = 0): void => {
	drainTight.set(space, budget);
};

/** Has the stores of `space` hand over hints as deployed. */
export const loosenDrain = (space: string): void => {
	drainTight.delete(space);
};

/** The workspaces whose stores hold each registration of a person's store, with how many they were asked for. */
const registering = new Map<string, { asked: number }>();

/**
 * Has the workspace's store of `space` hold each registration of a person's store (`register`), as one
 * slow to answer does, until `answer` is called. `asked` says how many it was asked for since.
 */
export const holdRegistering = (space: string) => {
	const held = { asked: 0 };
	registering.set(space, held);

	return {
		asked: () => held.asked,
		answer: (): void => {
			registering.delete(space);
		},
	};
};

export class Space extends recordingStores.Space {
	/** What the recording ports have been handed, for a test to read and steer. */
	readonly recording = recording;

	override async call(
		method: OperationName,
		args: ReadonlyArray<unknown>,
		envelope: CallEnvelope,
	): Promise<ExitJson> {
		const space = this.ctx.id.name ?? "";
		const held = registering.get(space);

		if (method === "register" && held !== undefined) {
			held.asked += 1;
			await until(() => registering.get(space) !== held);
		}

		return super.call(method, args, envelope);
	}

	protected override [drainBudgetHook](): number {
		return drainTight.get(this.ctx.id.name ?? "") ?? super[drainBudgetHook]();
	}

	protected override [clockHook](): Clock.Clock {
		return storeClock(this.ctx);
	}
}

/**
 * The workspaces whose people's stores answer no call to close someone's room sockets
 * (`leaveRooms`), as a store that never answers, for a test of what doesn't wait on one.
 */
const leavingRefused = new Set<string>();

/** Has every person's store of `space` answer no call to close someone's room sockets. */
export const refuseLeavingRooms = (space: string): void => {
	leavingRefused.add(space);
};

/** Has every person's store of `space` answer those calls again. */
export const answerLeavingRooms = (space: string): void => {
	leavingRefused.delete(space);
};

/** The workspaces whose people's stores hold each call to close someone's room sockets, until let go. */
const leavingHeld = new Set<string>();

/**
 * Has every person's store of `space` hold each call to close someone's room sockets (`leaveRooms`)
 * until the answer is called, as a store slow to answer does.
 */
export const holdLeavingRooms = (space: string): (() => void) => {
	leavingHeld.add(space);

	return () => {
		leavingHeld.delete(space);
	};
};

/** The people's stores that are silent to each call to close someone's room sockets, by their names. */
const leavingSilent = new Set<string>();

/**
 * Has the person's store named `name` be silent to each call to close someone's room sockets
 * (`leaveRooms`) it is made from here on, as a store that never answers is: such a call runs nothing,
 * then or later. Answers what has it run the calls it is made after.
 */
export const silenceLeavingRooms = (name: string): (() => void) => {
	leavingSilent.add(name);

	return () => {
		leavingSilent.delete(name);
	};
};

/** A call on a room here that a test can have fail, or the deletion of a room by its store. */
type RoomCall = "closeEnded" | "documents" | "drop" | "dropAllBut" | "finish" | "remove" | "reset";

/** The room calls still to fail, each as many times as it stands here. */
const roomCallsFailing: Array<RoomCall> = [];

/**
 * Has the next of each call named fail, once for each time it is named: a room's `closeEnded`, `documents`, `drop`, `dropAllBut`, `finish` or
 * `reset`, or a store's deletion of a room (`remove`), as a call to a room can.
 */
export const failNextRoomCall = (...calls: ReadonlyArray<RoomCall>): void => {
	roomCallsFailing.push(...calls);
};

/** Throws if a test had the next `call` fail. */
const failingRoomCall = (call: RoomCall): void => {
	const at = roomCallsFailing.indexOf(call);

	if (at !== -1) {
		roomCallsFailing.splice(at, 1);
		throw new Error(`This room's ${call} failed.`);
	}
};

/** Where a person's store here is reset, if a test has it so: at which end of a room, after how many, how often. */
let storeCut:
	| { readonly end: "finish" | "remove"; readonly times: number; left: number; cuts: number }
	| undefined;

/**
 * Has the runtime reset a person's store that reaches for one more end of a room, of this kind, once
 * `after` have run, and every one after it, until the test lets go or it was reset `times` times: what a
 * deploy that replaces its code does, or the platform to one that takes no calls for too long. The call it
 * was answering breaks off, and the store starts anew over what it wrote. Answers what lets go, which
 * answers how often it was reset.
 */
export const cutStoreAt = (end: "finish" | "remove", after: number, times = Infinity) => {
	const cut = { end, times, left: after, cuts: 0 };
	storeCut = cut;

	return {
		release: () => {
			storeCut = undefined;

			return cut.cuts;
		},
	};
};

/** Resets the store of `ctx` if a test has it cut off here. */
const cuttingAt = (ctx: DurableObjectState, end: "finish" | "remove"): void => {
	if (storeCut?.end !== end || storeCut.cuts >= storeCut.times) {
		return;
	}

	if (storeCut.left > 0) {
		storeCut.left -= 1;

		return;
	}

	storeCut.cuts += 1;
	ctx.abort("Cut off by the test.");
};

/**
 * Whether a statement is one on the rooms' flags (`room_live`) that a person's store here fails while
 * a test has them fail: one that reads or writes them on the asks, as the rooms do, and no
 * migration, which reads the table's columns and makes its index.
 */
const roomBookkeeping = (query: string): boolean =>
	query.includes("room_live") && (query.includes("FROM asks") || query.includes("UPDATE asks"));

/** Whether the statements on the rooms' flags fail now. */
let roomBookkeepingFailing = false;

/**
 * Has every statement a person's store here runs on its rooms' flags fail, as storage can, until
 * the answer is called.
 */
export const failRoomBookkeeping = (): (() => void) => {
	roomBookkeepingFailing = true;

	return () => {
		roomBookkeepingFailing = false;
	};
};

/**
 * The name of each facet a person's store here reached, in order, each as it was reached: a room is
 * made as it is first reached, so a test that finds a thread's room's name missing knows no call
 * made it.
 */
export const facetsReached: Array<string> = [];

/**
 * Each finish a room here ran and each deletion of a room by its store, in order: a test reads
 * which call deleted a room it had just finished.
 */
export const roomEnds: Array<string> = [];

/** The name of each person's store made in this runtime, as `[workspace, person]`, in order. */
export const peopleMade: Array<string> = [];

/**
 * The workspaces whose people's stores answer no read of their asks by another (`findMany`), as a
 * store that never answers, for a test of what an owner's store failing does to a read.
 */
const theirsRefused = new Set<string>();

/** Has every person's store of `space` answer no read of their asks by another. */
export const refuseReadingTheirs = (space: string): void => {
	theirsRefused.add(space);
};

/** The thread of each read a person's store here was asked for what people are editing in its room. */
export const workingAsked: Array<string> = [];

/**
 * The ask of each statement a person's store here ran, while it read what people are editing in a
 * thread's room (`workingOf`), that read the ask whole, to decode it: its prompt among what it
 * selected. A test that finds a thread missing knows that read never decoded its ask.
 */
export const workingDecoded: Array<SqlStorageValue> = [];

/** Whether a statement reads an ask whole, as a store reads one to decode it: its prompt and all. */
const wholeAsk = (query: string): boolean =>
	query.includes("FROM asks") && query.includes("prompt");

/** How many reads of what people are editing a person's store here is running now. */
let workingReads = 0;

/**
 * A person's store, as the core exports it, reading the clock its workspace is held at, and
 * answering no call to close someone's room sockets in a workspace a test refuses them in. Each
 * facet it reaches is noted (`facetsReached`), and each read of what people are editing
 * (`workingAsked`), with each ask such a read decodes (`workingDecoded`); the next such read waits,
 * before it reads anything, while a test holds it (`holdNextWorking`). A room's deletion fails
 * where a test has it fail (`failNextRoomCall`), and so does each statement on the rooms' flags
 * while a test has them fail (`failRoomBookkeeping`).
 */
export class Person extends CorePerson {
	constructor(ctx: DurableObjectState, env: Env) {
		peopleMade.push(ctx.id.name ?? "");
		const facets = ctx.facets;
		const reach = facets.get.bind(facets);
		const remove = facets.delete.bind(facets);
		Object.assign(facets, {
			get: (name: string, options: Parameters<DurableObjectFacets["get"]>[1]) => {
				facetsReached.push(name);
				cuttingAt(ctx, "finish");

				return reach(name, options);
			},
			delete: (name: string) => {
				failingRoomCall("remove");
				cuttingAt(ctx, "remove");
				roomEnds.push("remove");
				remove(name);
			},
		});

		// Installed before the store's own constructor, whose runtime captures `sql.exec`.
		const sql = ctx.storage.sql;
		const exec = sql.exec.bind<SqlStorage["exec"]>(sql);
		Object.assign(sql, {
			exec: (query: string, ...bindings: Array<SqlStorageValue>) => {
				if (roomBookkeepingFailing && roomBookkeeping(query)) {
					throw new Error("This store's storage failed.");
				}

				// The ask's id is the statement's first binding.
				if (workingReads > 0 && wholeAsk(query)) {
					workingDecoded.push(bindings[0] ?? null);
				}

				return exec(query, ...bindings);
			},
		});

		super(ctx, env);
	}

	protected override [clockHook](): Clock.Clock {
		return storeClock(this.ctx);
	}

	override async call(
		method: OperationName,
		args: ReadonlyArray<unknown>,
		envelope: CallEnvelope,
	): Promise<ExitJson> {
		const space = envelope.store?.space ?? "";

		if (method === "workingOf") {
			workingAsked.push(String(args[0]));
			const hold = workingHeld;
			workingHeld = undefined;

			if (hold !== undefined) {
				hold.reached = true;
				await until(() => hold.released);
			}

			workingReads += 1;

			try {
				return await super.call(method, args, envelope);
			} finally {
				workingReads -= 1;
			}
		}

		if (method === "leaveRooms") {
			const name = this.ctx.id.name ?? "";

			if (leavingSilent.has(name)) {
				await until(() => !leavingSilent.has(name));

				throw new Error("This store never ran the call.");
			}

			await until(() => !leavingHeld.has(space));
		}

		// As its caller finds a store that never answered once its tries are spent.
		if (method === "findMany" && theirsRefused.has(space)) {
			return encodeExit(
				Exit.die(new SpaceUnreachable({ cause: new Error("This store didn't answer.") })),
			);
		}

		// As its caller finds a store that never answered once its tries are spent.
		if (method === "leaveRooms" && leavingRefused.has(space)) {
			return encodeExit(
				Exit.die(new SpaceUnreachable({ cause: new Error("This store didn't answer.") })),
			);
		}

		return super.call(method, args, envelope);
	}
}

/** How many counts of its rooms' moves a person's store holds in memory now (`Rooms.counted`). */
export const roomCountsIn = (store: CorePerson): Promise<number> => {
	// SAFETY: every store has a protected runner, which runs an effect in its runtime, with its services.
	// oxlint-disable-next-line anti-slop/no-chained-type-assertions, quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- the test reads the store's rooms through its protected runner, which no public type names; making it public would change the published Person's API, and no check could tell the store's protected method apart
	const runner = store as unknown as {
		[runInStore]<A>(effect: Effect.Effect<A, never, Rooms>): Promise<A>;
	};

	return runner[runInStore](
		Effect.gen(function* () {
			return (yield* Rooms).counted();
		}),
	);
};

/** A space whose SQL is metered from its first statement, for tests of the rows a call reads. */
export class MeteredSpace extends Space {
	readonly meter: Meter;

	constructor(ctx: DurableObjectState, env: Env) {
		// Installed before the space's own constructor, whose runtime captures `sql.exec`.
		const meter = new Meter(ctx.storage.sql);
		super(ctx, env);
		this.meter = meter;
	}
}

/**
 * A workspace's store that runs `meanwhile`, once, when an inbox socket's accept has read its
 * reader's groups and before it holds the socket: where a change to a group can land while a socket
 * opens. Everything else is the workspace's store as it is.
 */
export class ParkedSpace extends Space {
	meanwhile: (() => Promise<ExitJson>) | undefined;

	protected override [groupsOfHook](person: string) {
		return super[groupsOfHook](person).pipe(
			Effect.tap(() =>
				Effect.promise(async () => {
					const run = this.meanwhile;
					this.meanwhile = undefined;
					await run?.();
				}),
			),
		);
	}
}

/** A person's store whose SQL is metered from its first statement, for tests of the rows written. */
export class MeteredPerson extends Person {
	readonly meter: Meter;

	constructor(ctx: DurableObjectState, env: Env) {
		// Installed before the store's own constructor, whose runtime captures `sql.exec`.
		const meter = new Meter(ctx.storage.sql);
		super(ctx, env);
		this.meter = meter;
	}
}

/**
 * A person's store whose host gives it both ports, each recording what it takes. It reads the clock
 * its workspace is held at, as every store here does, and each statement on its rooms' flags fails
 * while a test has them fail (`failRoomBookkeeping`).
 */
export class RecordingPerson extends recordingStores.Person {
	/** What the recording port has been handed, for a test to read and steer. */
	readonly recording = recording;

	constructor(ctx: DurableObjectState, env: Env) {
		// Installed before the store's own constructor, whose runtime captures `sql.exec`.
		const sql = ctx.storage.sql;
		const exec = sql.exec.bind<SqlStorage["exec"]>(sql);
		Object.assign(sql, {
			exec: (query: string, ...bindings: Array<SqlStorageValue>) => {
				if (roomBookkeepingFailing && roomBookkeeping(query)) {
					throw new Error("This store's storage failed.");
				}

				return exec(query, ...bindings);
			},
		});

		super(ctx, env);
	}

	protected override [clockHook](): Clock.Clock {
		return storeClock(this.ctx);
	}
}

/**
 * A recording person's store whose next readying a test can hold (`holdReady`), and which fails
 * there once let go (`failReady`): the store's alarm, run next, failing as it gets ready while a
 * change lands in its store. Every other readying, as a call's, is the store's own.
 */
export class FailingAlarmPerson extends RecordingPerson {
	/** Whether the next readying holds. */
	#holdsNext = false;
	/** What a held readying waits on. */
	#hold = Promise.withResolvers<void>();
	#held = Promise.withResolvers<void>();

	/** Holds the store's next readying, until `failReady`. */
	holdReady(): void {
		this.#holdsNext = true;
		this.#hold = Promise.withResolvers();
		this.#held = Promise.withResolvers();
	}

	/** Resolves once a readying holds. */
	get readyHeld(): Promise<void> {
		return this.#held.promise;
	}

	/** Lets the held readying go on, to fail. */
	failReady(): void {
		this.#hold.resolve();
	}

	protected override [readyHook]() {
		if (!this.#holdsNext) {
			return super[readyHook]();
		}

		this.#holdsNext = false;
		this.#held.resolve();
		const hold = this.#hold;

		return Effect.andThen(
			Effect.promise(() => hold.promise),
			Effect.die(new Error("The store failed as it got ready.")),
		);
	}
}

/**
 * A core made moments ago, as it is for its first seconds: its Worker's `Person` class isn't bound
 * yet, and its `Space` is.
 */
export class UnboundCore extends Core {
	protected static override readonly stores: StoreNamespaces = {
		space: () => exports.Space,
		person: () => undefined,
	};
}

/**
 * A core whose deployment hears each of the host's words on people once the core took them
 * (`corePauseHook`), as a host whose cores serve Messages says them to Messages: a test says what it
 * does with them for its own workspace (`hearPauses`). And one that removes a person from what it serves
 * beside the inbox too (`coreRemovalHook`, `hearRemovals`).
 */
export class HookedCore extends Core {
	protected override [corePauseHook](
		space: string,
		said: ReadonlyArray<PauseWord>,
		revision: number,
	) {
		return pausesHeard(space, said, revision);
	}

	protected override [coreRemovalHook](
		space: string,
		person: string,
		removal: Removal | undefined,
	) {
		return removalHeard(space, person, removal);
	}
}

/** What a store, or R2, that answers nothing rejects a call with, as the platform rejects one it can't deliver. */
const unanswered = () => new Error("internal error; reference = unanswering");

/**
 * A store's stub that answers nothing: every call to it, and every request, rejects (`unanswered`).
 * Its id and name are the stub's own, as the core reads them to name the store.
 */
const unansweringStub = <Stub extends object>(stub: Stub): Stub =>
	new Proxy(stub, {
		get: (target, key) => {
			if (key === "id" || key === "name") {
				// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a stub's own id and name, read as the stub answers them
				const own: unknown = Reflect.get(target, key);

				return own;
			}

			return key === "then"
				? undefined
				: async () => {
						throw unanswered();
					};
		},
	});

/** A store class's namespace whose every stub answers nothing (`unansweringStub`); its ids are its own. */
const unansweringNamespace = <Store extends Rpc.DurableObjectBranded | undefined>(
	namespace: DurableObjectNamespace<Store> | undefined,
): DurableObjectNamespace<Store> | undefined =>
	namespace === undefined
		? undefined
		: new Proxy(namespace, {
				get: (target, key) => {
					// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a namespace's members, forwarded as it answers them
					const value: unknown = Reflect.get(target, key);

					if (!Predicate.isFunction(value)) {
						return value;
					}

					if (key === "get" || key === "getByName") {
						return (...args: Array<unknown>) => {
							// oxlint-disable-next-line anti-slop/no-reflect-apply, quality/no-reflect-apply, typescript/no-unsafe-assignment -- the namespace's own method, on the namespace, answering a stub
							const stub: object = Reflect.apply(value, target, args);

							return unansweringStub(stub);
						};
					}

					const own: unknown = value.bind(target);

					return own;
				},
			});

/** Rejects, as a call to R2 under load does (`unanswered`). */
const rejecting = async (): Promise<never> => {
	throw unanswered();
};

/** R2 that answers nothing: every call to it rejects (`unanswered`). */
const unansweringBucket: R2Bucket = {
	head: rejecting,
	get: rejecting,
	put: rejecting,
	createMultipartUpload: rejecting,
	resumeMultipartUpload: () => {
		throw unanswered();
	},
	delete: rejecting,
	list: rejecting,
};

/**
 * A core none of whose stores answers, nor R2: every call it makes to one rejects, as the platform
 * rejects a call to an object it can't reach, or to a bucket under load. It takes pictures, so a
 * picture's calls reach R2.
 */
export class UnansweringCore extends Core {
	protected static override readonly stores: StoreNamespaces = {
		space: () => unansweringNamespace(exports.Space),
		person: () => unansweringNamespace(exports.Person),
	};

	constructor(ctx: ExecutionContext, env: Env) {
		super(ctx, { ...env, FILES: unansweringBucket, IMAGES: images.binding });
	}
}

/**
 * The core over R2 as it is now and then under load (`flaky`): the first read, delete and store each
 * of its calls asks R2 for fail, and R2 answers the rest.
 */
export class FlakyFilesCore extends Core {
	constructor(ctx: ExecutionContext, env: Env) {
		super(ctx, { ...env, FILES: flaky(env.FILES, 1) });
	}
}

/**
 * The core over R2 that keeps failing: the first three reads, deletes and stores each of its calls
 * asks R2 for fail, as many as the core tries one, and R2 answers the rest.
 */
export class FailingFilesCore extends Core {
	constructor(ctx: ExecutionContext, env: Env) {
		super(ctx, { ...env, FILES: flaky(env.FILES, 3) });
	}
}

/**
 * The core with Cloudflare Images, stood in (`images.ts`): the one core here that takes pictures.
 * `Core` itself has no Images binding, as a deployment that declares none.
 */
export class ImagesCore extends Core {
	constructor(ctx: ExecutionContext, env: Env) {
		super(ctx, { ...env, IMAGES: images.binding });
	}
}

/**
 * The core with Cloudflare Images stood in, over R2 that answers as a test stages it (`staged`):
 * listings that wait while it holds them, a put in flight, files listed at times it stamps and a
 * delete applied in part. A picture's keep lists only to delete the holder's others, once it has read
 * when its own was stored, so holding the listings holds each keep between that read and its
 * deletes, and a keep naming what it holds decides by its listing alone.
 */
export class HeldKeepsCore extends Core {
	constructor(ctx: ExecutionContext, env: Env) {
		super(ctx, { ...env, FILES: staged(env.FILES), IMAGES: images.binding });
	}
}

/**
 * The names of the headers of each upgrade a room here was handed, in the order it was handed them:
 * what a test reads to see that no header of a client's reaches a room through its store.
 */
export const roomUpgrades: Array<ReadonlyArray<string>> = [];

/** A hold on the next room's first seeding: whether it has been reached, and let go of. */
interface OpenHold {
	reached: boolean;
	released: boolean;
}

let openHeld: OpenHold | undefined;

/**
 * Holds the next room's seeding (`open`) until the test lets go: where a socket's admission waits
 * once it has read who may do what, and before the room holds the socket, for a change to land
 * meanwhile. Answers when the hold is reached, and what lets it go.
 */
export const holdNextRoomOpen = () => {
	const hold: OpenHold = { reached: false, released: false };
	openHeld = hold;

	return {
		reached: until(() => hold.reached),
		release: () => {
			hold.released = true;
		},
	};
};

let dropHeld: OpenHold | undefined;

/**
 * Holds the next room's close of every socket but one (`dropAllBut`) once it has closed them, until
 * the test lets go: where the store waits on the room's answer, for a change to land meanwhile.
 * Answers when the hold is reached, and what lets it go.
 */
export const holdNextRoomDrop = () => {
	const hold: OpenHold = { reached: false, released: false };
	dropHeld = hold;

	return {
		reached: until(() => hold.reached),
		release: () => {
			hold.released = true;
		},
	};
};

let endsHeld: OpenHold | undefined;

/**
 * Holds the next room's close of its sockets that ended (`closeEnded`) once it has closed them, until
 * the test lets go: where the store's alarm waits on the room's answer, for a socket to be admitted
 * meanwhile. Answers when the hold is reached, and what lets it go.
 */
export const holdNextRoomEnds = () => {
	const hold: OpenHold = { reached: false, released: false };
	endsHeld = hold;

	return {
		reached: until(() => hold.reached),
		release: () => {
			hold.released = true;
		},
	};
};

let workingHeld: OpenHold | undefined;

/**
 * Holds a person's store's next read of what people are editing in a thread's room (`workingOf`)
 * before it reads anything, until the test lets go: where read_ask has read the review and waits on
 * that second read, for a reply to land meanwhile. Answers when the hold is reached, and what lets
 * it go.
 */
export const holdNextWorking = () => {
	const hold: OpenHold = { reached: false, released: false };
	workingHeld = hold;

	return {
		reached: until(() => hold.reached),
		release: () => {
			hold.released = true;
		},
	};
};

/** Whether the next room's first seeding fails, as a call to a room can. */
let openFails = false;

/** Has the next room's seeding (`open`) fail once, before it seeds anything. */
export const failNextRoomOpen = (): void => {
	openFails = true;
};

/** Each call a room here was made to list an agent among its peers, or no longer, in order. */
export const roomAgents: Array<{ readonly id: string; readonly waiting: boolean }> = [];

/**
 * A live presence room, as the core exports it, noting the headers of each upgrade it is handed,
 * each agent it is told of, and seeded only once a test lets
 * go of a hold it put on it, or failing once where a test has it fail. It counts each socket's frames
 * by the moment a test holds it at (`./room-clock.ts`).
 */
export class Room extends CoreRoom {
	protected override [roomNowHook](socket: { readonly client: string }): number {
		return roomSocketNow(socket.client);
	}

	override async fetch(request: Request): Promise<Response> {
		roomUpgrades.push([...request.headers.keys()].toSorted());

		return super.fetch(request);
	}

	// oxlint-disable-next-line typescript/no-misused-promises -- the room's seeding is called over RPC, which awaits whatever it answers: this one waits on a test's hold first, which the base's synchronous seeding never does
	override async open(docs: Parameters<CoreRoom["open"]>[0]): Promise<void> {
		if (openFails) {
			openFails = false;

			throw new Error("This room couldn't be seeded.");
		}

		const hold = openHeld;
		openHeld = undefined;

		if (hold !== undefined) {
			hold.reached = true;
			await until(() => hold.released);
		}

		super.open(docs);
	}

	override agent(peer: Parameters<CoreRoom["agent"]>[0], waiting: boolean): void {
		roomAgents.push({ id: peer.id, waiting });
		super.agent(peer, waiting);
	}

	override reset(version: number, docs: Parameters<CoreRoom["reset"]>[1]): void {
		failingRoomCall("reset");
		super.reset(version, docs);
	}

	override drop(personId: string): void {
		failingRoomCall("drop");
		super.drop(personId);
	}

	// oxlint-disable-next-line typescript/no-misused-promises -- the room's close of every socket but one is called over RPC, which awaits whatever it answers: this one waits on a test's hold once it has closed them, which the base's synchronous close never does
	override async dropAllBut(keep: string): Promise<void> {
		failingRoomCall("dropAllBut");
		super.dropAllBut(keep);
		const hold = dropHeld;
		dropHeld = undefined;

		if (hold !== undefined) {
			hold.reached = true;
			await until(() => hold.released);
		}
	}

	// oxlint-disable-next-line typescript/no-misused-promises -- the room's close of its sockets that ended is called over RPC, which awaits whatever it answers: this one waits on a test's hold once it has closed them, which the base's synchronous close never does
	override async closeEnded(): Promise<void> {
		failingRoomCall("closeEnded");
		super.closeEnded();
		const hold = endsHeld;
		endsHeld = undefined;

		if (hold !== undefined) {
			hold.reached = true;
			await until(() => hold.released);
		}
	}

	override finish(): ReturnType<CoreRoom["finish"]> {
		failingRoomCall("finish");
		roomEnds.push("finish");

		return super.finish();
	}

	override documents(): ReturnType<CoreRoom["documents"]> {
		failingRoomCall("documents");

		return super.documents();
	}

	/**
	 * Rewrites each socket's attachment to say it was accepted on `build`, keeping the rest as the
	 * room wrote it: as code from an earlier deploy would have accepted it.
	 */
	backdate(build: string): void {
		for (const socket of this.ctx.getWebSockets()) {
			// SAFETY: a room's socket keeps the object `fetch` serialized, which this keeps whole.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- read as written by the room
			const held = socket.deserializeAttachment() as object;
			socket.serializeAttachment({ ...held, build });
		}
	}
}
