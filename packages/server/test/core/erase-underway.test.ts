import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { Effect, Exit, Layer, ManagedRuntime, Scheduler } from "effect";
import { describe, expect, it, vi } from "vitest";
import { admitHook, runInStore } from "../../src/core/space/object.ts";
import { IdentityStore } from "../../src/core/space/outbox-store.ts";
import { Rooms } from "../../src/core/space/rooms.ts";
import { transaction } from "../../src/core/space/storage.ts";
import { EVENTS } from "../../src/log/events.ts";
import { platformRetryable } from "../../src/restart.ts";
import { STUCK_REASON, StoreRuntime } from "../../src/runtime.ts";
import { REGISTER_MS } from "../../src/core/space/person.ts";
import { holdWorkspace, releaseWorkspace, until } from "./clock.ts";
import { drain, personClientFor, personStub, spaceClientFor } from "./stores.ts";
import { failRoomBookkeeping, holdRegistering } from "./worker.ts";
import type { Person } from "./worker.ts";

/**
 * A store erased, or learning whose it is, while it is doing something else. What it is doing may be
 * paused anywhere, as Effect pauses a fiber every so many steps, and what is paused can't go on while
 * the store takes no calls. So whatever the store waits for in there must not wait on anything that
 * began outside, or the platform resets it after 30 seconds.
 */

const ADA = { id: "ada" };

const run = Effect.runPromise;

const DAY = 24 * 60 * 60_000;

/**
 * How often a fiber pauses, in steps: some of those, of every one from 1 to 89, that kept a store
 * from ever being erased, or from learning whose it is, while it waited for what had paused.
 */
const PAUSES = [1, 5, 13, 34, 35, 36, 55, 89];

/** Far less than the 30 seconds the platform waits for a store that takes no calls. */
const AT_ONCE_MS = 5000;

const fresh = () => {
	const space = crypto.randomUUID();

	return { space, ada: personClientFor(space, "ada"), stub: personStub(space, "ada") };
};

const open = (ada: ReturnType<typeof fresh>["ada"], title = "One") =>
	ada.open({
		actor: ADA,
		kind: "review",
		input: {
			title,
			content: [{ type: "markdown", text: "Read this." }],
			project: "erasing",
		},
		client: "Claude Code",
		asTask: true,
	});

/** A store that holds one thread. */
const holding = async () => {
	const made = fresh();
	const { id } = await run(open(made.ada));

	return { ...made, askId: id };
};

type Stub = ReturnType<typeof personStub>;

/** What a store holds: its threads, whether it knows whose it is, and the alarm it is set to. */
const heldBy = (stub: Stub) =>
	runInDurableObject(stub, async (_object, state) => {
		const count = (table: string) =>
			state.storage.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n;

		return {
			asks: count("asks"),
			identity: count("identity"),
			alarm: await state.storage.getAlarm(),
		};
	});

const NOTHING = { asks: 0, identity: 0, alarm: null };

/** How a promise came out, and how long it took. */
const timed = async (doing: Promise<unknown>) => {
	const from = Date.now();

	try {
		await doing;

		return { how: "done", ms: Date.now() - from };
	} catch (error) {
		return { how: `refused: ${String(error)}`, ms: Date.now() - from };
	}
};

/** Has `effect` run in the store over and over, pausing every `pause` steps, until it is let go. */
const busyWith = async (
	stub: Stub,
	effect: Effect.Effect<unknown, never, Rooms | IdentityStore>,
	pause = 2048,
) => {
	const state = { on: true, running: 0 };

	await runInDurableObject(stub, (object: Person) => {
		state.running += 1;

		void object[runInStore](
			Effect.gen(function* () {
				while (state.on) {
					yield* effect;
				}
			}).pipe(
				Effect.provideService(Scheduler.MaxOpsBeforeYield, pause),
				Effect.ensuring(
					Effect.sync(() => {
						state.running -= 1;
					}),
				),
			),
		).catch(() => undefined);
	});

	return state;
};

/** Counts how often the store's storage is deleted, and calls `then` each time it has been asked to be. */
const countDeletions = async (stub: Stub, then?: (object: Person) => void) => {
	const counted = { deletions: 0 };

	await runInDurableObject(stub, (object: Person, { storage }) => {
		const real = storage.deleteAll.bind(storage);

		Object.assign(storage, {
			deleteAll: (...args: Parameters<typeof real>) => {
				const deleting = real(...args);
				counted.deletions += 1;
				then?.(object);

				return deleting;
			},
		});
	});

	return counted;
};

/** Reads the store, and writes to it whose it is: a name no store has. */
const readAndWrite = Effect.gen(function* () {
	yield* (yield* Rooms).debts;
	yield* (yield* IdentityStore).record({ space: "ghost", person: "ghost" });
});

describe("a store erased while it is doing something else", () => {
	it("ends that before it stops taking calls, however often it pauses, and is left empty", async () => {
		const wrong: Array<unknown> = [];

		for (const pause of PAUSES) {
			/* oxlint-disable no-await-in-loop -- one store after another, each beside its own reader */
			const { stub } = await holding();
			const busy = await busyWith(stub, readAndWrite, pause);
			let atLock: number | undefined;

			await runInDurableObject(stub, (_object, state) => {
				const closing = state.blockConcurrencyWhile.bind(state);

				Object.assign(state, {
					blockConcurrencyWhile: <T>(work: () => Promise<T>) => {
						atLock = busy.running;

						return closing(work);
					},
				});
			});

			const { how, ms } = await timed(stub.erase());
			busy.on = false;

			if (how !== "done" || ms > AT_ONCE_MS || atLock !== 0) {
				wrong.push({ pause, how, ms, atLock });
				break;
			}

			const held = await heldBy(stub);

			if (JSON.stringify(held) !== JSON.stringify(NOTHING)) {
				wrong.push({ pause, held });
				break;
			}
			/* oxlint-enable no-await-in-loop */
		}

		expect(wrong).toEqual([]);
	}, 170_000);

	it("doesn't wait for a call under way that asks it back by way of another store", async () => {
		const { space, ada, stub, askId } = await holding();
		const shared = { workspace: false, groups: [], people: ["bo"], canDecide: false };
		await run(ada.setAudience(askId, shared, ADA, true, { bo: 0 }));
		await drain(stub, "relay");
		const bo = spaceClientFor(space, { id: "bo", groups: [] });
		let answered = 0;

		// Bo's read of ada's thread is asked of the workspace's store, which asks hers. Once asked, it
		// can't be interrupted until it is answered. It rests a moment between two, as the runtime gives
		// no timer its turn, the test's own included, while calls follow each other at once.
		await busyWith(
			stub,
			Effect.uninterruptible(
				Effect.promise(async () => {
					const read = await run(Effect.exit(bo.readTheirs("ada", askId)));
					answered += Exit.isSuccess(read) ? 1 : 0;
					await scheduler.wait(1);
				}),
			),
		);
		await vi.waitFor(() => expect(answered).toBeGreaterThan(2));

		const { how, ms } = await timed(stub.erase());

		expect(how).toBe("done");
		expect(ms).toBeLessThan(AT_ONCE_MS);
		expect(await heldBy(stub)).toEqual(NOTHING);
	}, 60_000);

	it("refuses at once a call that reaches it meanwhile, and takes the next once it is empty", async () => {
		const { ada, stub } = await holding();

		// Nothing interrupts it for a second, so the erasure takes that long.
		await busyWith(stub, Effect.uninterruptible(Effect.promise(() => scheduler.wait(1000))));

		const order: Array<string> = [];
		const erased = stub.erase().then(() => order.push("erased"));
		const refused = await run(Effect.flip(ada.page("open", null, 1, "ada")));
		order.push("refused");
		await erased;

		expect(refused._tag).toBe("SpaceErasing");
		expect(order).toEqual(["refused", "erased"]);
		await run(open(ada));
		expect((await heldBy(stub)).asks).toBe(1);
	}, 60_000);

	it("refuses a call it admitted before, which must write nothing into the empty store", async () => {
		const { ada, stub } = await holding();
		const admission = Promise.withResolvers<void>();
		let admitting = false;

		await runInDurableObject(stub, (object: Person) => {
			const admit = object[admitHook].bind(object);

			Object.assign(object, {
				[admitHook]: async (...args: Parameters<typeof admit>) => {
					await admit(...args);
					admitting = true;
					await admission.promise;
				},
			});
		});

		const answered = run(Effect.flip(open(ada)));
		await vi.waitFor(() => expect(admitting).toBe(true));
		await stub.erase();
		admission.resolve();

		expect((await answered)._tag).toBe("SpaceErasing");
		expect(await heldBy(stub)).toEqual(NOTHING);
	}, 60_000);

	it("is erased once when asked twice at once", async () => {
		const { stub } = await holding();
		await busyWith(stub, readAndWrite, 5);
		const counted = await countDeletions(stub);

		// From inside, so that both are under way at once: from outside, the second may arrive only after
		// the first.
		await runInDurableObject(stub, (object: Person) =>
			Promise.all([object.erase(), object.erase()]),
		);

		expect(counted.deletions).toBe(1);
		expect(await heldBy(stub)).toEqual(NOTHING);
	}, 60_000);

	it("resets itself when that doesn't end, with nothing deleted, in a way its caller tries again, and the next erasure ends", async () => {
		const { space, stub } = await holding();
		const logged = vi.spyOn(console, "error");
		await busyWith(stub, Effect.uninterruptible(Effect.never));

		const from = Date.now();
		let refused: { readonly why: string; readonly retryable: boolean } | undefined;

		try {
			await stub.erase();
		} catch (error) {
			refused = { why: String(error), retryable: platformRetryable(error) };
		}

		const ms = Date.now() - from;

		const events = logged.mock.calls.map(([line]) => {
			const written: { readonly event?: unknown } | undefined = line;

			return written?.event;
		});

		logged.mockRestore();

		expect(refused?.why).toContain(STUCK_REASON);
		expect(refused?.retryable).toBe(true);
		expect(ms).toBeGreaterThan(9000);
		expect(ms).toBeLessThan(15_000);
		expect(events.filter((event) => event === EVENTS.eraseStuck)).toHaveLength(1);

		const again = personStub(space, "ada");
		expect((await heldBy(again)).asks).toBe(1);
		await again.erase();
		expect(await heldBy(again)).toEqual(NOTHING);
	}, 60_000);
});

describe("a store whose services fail as they end", () => {
	it("is reset too, with nothing deleted, and says what they failed with: it would have none to run in", async () => {
		const did: Array<string> = [];
		const failed = new Error("Its services failed as they ended.");
		let cause: unknown;
		let refused = "";

		await runInDurableObject(fresh().stub, async (_object, state) => {
			Object.assign(state, { abort: (reason: string) => did.push(reason) });
			const started = Promise.withResolvers<void>();

			const runtime = new StoreRuntime(
				state,
				() =>
					ManagedRuntime.make(Layer.effectDiscard(Effect.addFinalizer(() => Effect.die(failed)))),
				async (services) => {
					await services.runPromise(Effect.void);
					started.resolve();
				},
			);

			await started.promise;

			try {
				await runtime.empty({
					stuck: (why) => {
						cause = why;
					},
					first: async () => {
						did.push("went on");

						return "go";
					},
					emptied: () => did.push("emptied"),
				});
			} catch (error) {
				refused = String(error);
			}
		});

		expect(refused).toContain(STUCK_REASON);
		expect(did).toEqual([STUCK_REASON]);
		expect(cause).toBe(failed);
	});
});

describe("the alarm of a store being erased", () => {
	it("is set no more once the store is empty, though it was running as the erasure began, and nothing wakes it later", async () => {
		const { space, stub } = await holding();
		const alarms: Array<Promise<void>> = [];
		// One that fails just after the storage was deleted, as late as one could.
		const counted = await countDeletions(stub, (object) => alarms.push(object.alarm()));

		await runInDurableObject(stub, async (object: Person) => {
			alarms.push(object.alarm());
			const erased = object.erase();
			alarms.push(object.alarm());
			await erased;
			await Promise.all(alarms);
		});
		expect(counted.deletions).toBe(1);

		expect(await heldBy(stub)).toEqual(NOTHING);
		holdWorkspace(space, Date.now() + DAY);

		try {
			expect(await runDurableObjectAlarm(stub)).toBe(false);
		} finally {
			releaseWorkspace(space);
		}

		expect(await heldBy(stub)).toEqual(NOTHING);
	}, 60_000);

	// The alarm sets itself again, and so does the erasure that failed: either does alone, so this fails
	// only with both gone, and neither is one too many.
	it("is set once an erasure it fired during failed, with everything still there", async () => {
		const { stub } = await holding();
		await drain(stub, "relay");
		await runInDurableObject(stub, (_object, state) => state.storage.deleteAlarm());
		const before = await heldBy(stub);
		expect(before).toMatchObject({ asks: 1, alarm: null });

		const restore = failRoomBookkeeping();

		const came = await runInDurableObject(stub, async (object: Person, state) => {
			const real = state.blockConcurrencyWhile.bind(state);
			const alarms: Array<Promise<void>> = [];

			// Fired as the store has ended what it was doing, and before it is known what comes of the erasure.
			Object.assign(state, {
				blockConcurrencyWhile: (work: Parameters<typeof real>[0]) => {
					alarms.push(object.alarm());

					return real(work);
				},
			});

			const erased = await object.erase().then(
				() => "erased",
				() => "refused",
			);

			Object.assign(state, { blockConcurrencyWhile: real });
			await Promise.all(alarms);

			return { erased, fired: alarms.length };
		});

		restore();

		expect(came).toEqual({ erased: "refused", fired: 1 });
		const after = await heldBy(stub);
		expect(after).toMatchObject({ asks: 1, identity: before.identity });
		expect(after.alarm).not.toBeNull();
		expect(await runDurableObjectAlarm(stub)).toBe(true);
	}, 60_000);

	it("is set, and does its work, once an erasure failed, with everything still there and the store taking calls", async () => {
		const { ada, stub, askId } = await holding();
		await drain(stub, "relay");
		// Without the alarm its thread set, so one it has afterwards is the failed erasure's.
		await runInDurableObject(stub, (_object, state) => state.storage.deleteAlarm());
		const before = await heldBy(stub);
		expect(before).toMatchObject({ asks: 1, alarm: null });

		const restore = failRoomBookkeeping();
		const refused = await run(Effect.exit(Effect.promise(() => stub.erase())));
		restore();

		expect(Exit.isFailure(refused)).toBe(true);
		const after = await heldBy(stub);
		expect(after).toMatchObject({ asks: before.asks, identity: before.identity });
		expect(after.alarm).not.toBeNull();
		expect(await runDurableObjectAlarm(stub)).toBe(true);

		await run(open(ada, "Two"));
		expect((await heldBy(stub)).asks).toBe(2);
		const shared = { workspace: false, groups: [], people: ["bo"], canDecide: false };
		await run(ada.setAudience(askId, shared, ADA, true, { bo: 0 }));
		await drain(stub, "relay");

		await stub.erase();
		expect(await heldBy(stub)).toEqual(NOTHING);
	}, 60_000);
});

describe("a store learning whose it is while it is doing something else", () => {
	it("learns it, however often that pauses", async () => {
		const wrong: Array<unknown> = [];

		for (const pause of PAUSES) {
			/* oxlint-disable no-await-in-loop -- one store after another, each beside its own reader */
			const { space, ada, stub } = fresh();

			const busy = await busyWith(
				stub,
				Effect.flatMap(Rooms, (rooms) => rooms.debts),
				pause,
			);

			const { how, ms } = await timed(run(open(ada)));
			busy.on = false;

			if (how !== "done" || ms > AT_ONCE_MS) {
				wrong.push({ pause, how, ms });
				break;
			}

			const known = await runInDurableObject(stub, (_object, state) =>
				state.storage.sql.exec("SELECT space, person FROM identity").toArray(),
			);

			expect(known).toEqual([{ space, person: "ada" }]);
			/* oxlint-enable no-await-in-loop */
		}

		expect(wrong).toEqual([]);
	}, 170_000);

	it("learns it while something else is paused with its turn at the storage", async () => {
		const { space, ada, stub } = fresh();
		let closings = 0;

		// The store lets one at a time at its storage. Where a reader pauses with its turn, by luck alone,
		// moves with the code, so this one has its turn, and pauses, just as the store stops taking calls.
		await runInDurableObject(stub, (object: Person, state) => {
			const closing = state.blockConcurrencyWhile.bind(state);

			Object.assign(state, {
				blockConcurrencyWhile: async <T>(work: () => Promise<T>) => {
					const turn = Promise.withResolvers<void>();

					void object[runInStore](
						transaction(
							Effect.andThen(
								Effect.sync(() => turn.resolve()),
								Effect.sleep(50),
							),
						),
					);

					await turn.promise;
					closings += 1;

					return closing(work);
				},
			});
		});

		const { how, ms } = await timed(run(open(ada)));

		expect(closings).toBe(1);
		expect(how).toBe("done");
		expect(ms).toBeLessThan(AT_ONCE_MS);
		expect(
			await runInDurableObject(stub, (_object, state) =>
				state.storage.sql.exec("SELECT space, person FROM identity").toArray(),
			),
		).toEqual([{ space, person: "ada" }]);
	}, 60_000);

	it("gives up on a workspace's store that doesn't answer, and learns it at the next call", async () => {
		const { space, ada, stub } = fresh();
		const registering = holdRegistering(space);

		const first = await timed(run(open(ada)));

		expect(first.how).toMatch(/didn't answer/);
		expect(first.ms).toBeGreaterThanOrEqual(REGISTER_MS - 100);
		// Refused by its own limit, well before the platform would reset it.
		expect(first.ms).toBeLessThan(REGISTER_MS + AT_ONCE_MS);
		expect(await heldBy(stub)).toEqual(NOTHING);

		registering.answer();

		const second = await timed(run(open(ada)));
		expect(second.how).toBe("done");
		expect(await heldBy(stub)).toMatchObject({ asks: 1, identity: 1 });
	}, 60_000);

	it("registers once for all that call it meanwhile, those that can't make it learn among them", async () => {
		const { space, ada, stub } = fresh();
		const registering = holdRegistering(space);

		const opening = Array.from({ length: 5 }, (_, at) => run(open(ada, `Thread ${at}`)));
		await until(() => registering.asked() > 0);

		// As a call by ref does, which names no store: it waits for what the others have it learn.
		const byRef = runInDurableObject(stub, async (object: Person) =>
			object[admitHook](undefined, false),
		).then(
			() => "admitted",
			() => "refused",
		);

		// The store answers as it registers: what it's asked now doesn't wait for the workspace's store.
		const { ms } = await timed(heldBy(stub));
		expect(ms).toBeLessThan(AT_ONCE_MS);
		expect(registering.asked()).toBe(1);

		registering.answer();
		await Promise.all(opening);

		expect(await byRef).toBe("admitted");
		expect(registering.asked()).toBe(1);
		expect(await heldBy(stub)).toMatchObject({ asks: 5, identity: 1 });
	}, 60_000);

	it("is erased at once while it registers, and learns whose it is afresh", async () => {
		const { space, ada, stub } = fresh();
		const registering = holdRegistering(space);
		const opening = timed(run(open(ada)));
		await until(() => registering.asked() > 0);

		const erasing = await timed(stub.erase());
		expect(erasing.how).toBe("done");
		expect(erasing.ms).toBeLessThan(AT_ONCE_MS);

		registering.answer();

		expect((await opening).how).toMatch(/SpaceErasing/);
		expect(await heldBy(stub)).toEqual(NOTHING);

		// And whoever calls it next has it learn whose it is afresh.
		await run(open(ada));
		expect(await heldBy(stub)).toMatchObject({ asks: 1, identity: 1 });
	}, 60_000);

	it("records nothing of what it was told before it was erased", async () => {
		const { ada, stub } = fresh();
		const seen = { told: false, erased: false };

		// It has its answer, and an erasure stops the store taking calls just before it can itself. Which
		// comes first is luck alone, so here the one that writes the answer down waits for the other.
		await runInDurableObject(stub, (_object: Person, state) => {
			const closing = state.blockConcurrencyWhile.bind(state);
			let closings = 0;

			Object.assign(state, {
				blockConcurrencyWhile: async <T>(work: () => Promise<T>) => {
					closings += 1;

					if (closings === 1) {
						seen.told = true;
						await until(() => seen.erased);
					}

					return closing(work);
				},
			});
		});

		const opening = timed(run(open(ada)));
		await until(() => seen.told);
		expect((await timed(stub.erase())).how).toBe("done");
		seen.erased = true;

		expect((await opening).how).toMatch(/SpaceErasing/);
		expect(await heldBy(stub)).toEqual(NOTHING);
	}, 60_000);
});
