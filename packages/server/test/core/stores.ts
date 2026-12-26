// The core's two kinds of store as the tests reach them: a person's, holding the asks their agents
// raise, and the workspace's, holding the asks from before them. Each call carries the envelope the
// core Worker would send.
import { SqliteClient } from "@effect/sql-sqlite-do";
import { PAGE_SIZE } from "@loopbacktools/contract";
import type { Me } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect, Layer } from "effect";
import { newGroupId } from "../../src/core/domain/ids.ts";
import { Reader, StoreOwner } from "../../src/core/domain/reader.ts";
import type { Reading } from "../../src/core/domain/reader.ts";
import { GroupStore } from "../../src/core/space/groups-store.ts";
import { runInStore } from "../../src/core/space/object.ts";
import { Rooms } from "../../src/core/space/rooms.ts";
import type { StoreName } from "../../src/core/space/names.ts";
import { AskStore } from "../../src/core/space/store.ts";
import { personClient, personName, spaceClient } from "../../src/core/space/rpc.ts";
import type { AskClient, CallEnvelope } from "../../src/core/space/rpc.ts";

/** A reader in no group, for a call that reads nothing of anyone's. */
const ANYONE: Me = { id: "anyone", groups: [] };

const envelope = (reader: Reading, store: StoreName): CallEnvelope => ({
	revision: REVISION,
	reader,
	store,
});

/**
 * A person's store's rooms, for a test that runs the store's operations with services it builds
 * itself: kept over the store's SQL, and reaching no room, as no thread such a test runs has one
 * live. One that reached a room would be a fault, thrown.
 */
export const roomless = Rooms.layer({
	of: () => {
		throw new Error("A test's own services reached a room, which they hold none of.");
	},
	remove: () => undefined,
}).pipe(Layer.provide(AskStore.layer));

/** The store of `person`'s asks in the workspace `space`. */
export const personStub = (space: string, person: string) =>
	exports.Person.getByName(personName(space, person));

/**
 * The namespace of the people's stores, as the test project's Miniflare binds it (`PERSON_STORES`,
 * in `vitest.config.ts`), for counting them with `listDurableObjectIds`: the core reaches them
 * through its own exports, which name no binding.
 */
export const personStores = () => env.PERSON_STORES;

/** The workspace's own store: its registry, its groups and the pointers to its people's asks. */
export const workspaceStub = (space: string) => exports.Space.getByName(space);

/**
 * A person's store, called as the core Worker calls it: by default, as that person; or as the
 * workspace's store calls it for a sharee, with the number of their last removal (`Reading.epoch`).
 */
export const personClientFor = (
	space: string,
	person: string,
	reader: Reading = { id: person, groups: [] },
) => personClient(() => personStub(space, person), envelope(reader, { space, person }));

/** The workspace's store, called as the core Worker calls it. */
export const spaceClientFor = (space: string, reader: Me = ANYONE) =>
	spaceClient(() => workspaceStub(space), envelope(reader, { space }));

/**
 * Begins the removal of `person` as the core does when its host names no number: with the one the
 * workspace's store gives it, or that of the removal under way.
 */
export const begun = (workspace: ReturnType<typeof spaceClientFor>, person: string) =>
	Effect.flatMap(workspace.removalOf(person), (removal) => workspace.beginRemoval(person, removal));

/**
 * A store's newest open asks and its most recently closed, a page of each, as an inbox's first
 * frame lists them.
 */
export const listedIn = (client: AskClient) =>
	Effect.map(
		Effect.all([client.page("open", null, PAGE_SIZE), client.page("recent", null, PAGE_SIZE)]),
		([open, recent]) => ({ open: open.items, recent: recent.items }),
	);

/**
 * Runs `effect`, made of a store's own operations, inside the store `stub` names, as `person` reads
 * it and as its owner, in one call: how a test sets up many asks, each still in its own transaction
 * with its change and its alarm, as a call through the client makes it. Under a loaded full run each
 * call into a store waits its turn, which a test of what the asks then show doesn't check. The store
 * learns whose it is from its first call through the client, which this is not.
 */
export const inStore = <A>(
	stub: DurableObjectStub<Rpc.DurableObjectBranded | undefined>,
	person: string,
	effect: Effect.Effect<A, unknown, unknown>,
): Promise<A> =>
	runInDurableObject(stub, (object) => {
		// SAFETY: every store has a protected runner, `runInStore`, which runs an effect in the store as
		// its operations run, with its own services.
		// oxlint-disable-next-line anti-slop/no-chained-type-assertions, quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- the test runs an effect in the store through its protected runner, which no public type names; making it public would change the published stores' API, and no check could tell the store's protected runner apart
		const store = object as unknown as {
			[runInStore]<B>(effect: Effect.Effect<B, unknown, unknown>): Promise<B>;
		};

		return store[runInStore](
			effect.pipe(
				Effect.provideService(Reader, { id: person, groups: [] }),
				Effect.provideService(StoreOwner, { person }),
			),
		);
	});

/**
 * Gives an ask in `person`'s store the id `to`, and when `at` is given (ms), that moment as when it
 * opened, last changed and, if closed, closed: `asks` and `entries` rewritten with raw SQL, as two
 * people's agents drawing one id between them, or doing so at one moment, would leave them.
 */
export const renameAsk = async (
	space: string,
	person: string,
	from: string,
	to: string,
	options: { readonly at?: number } = {},
): Promise<void> => {
	await runInDurableObject(personStub(space, person), (_object, state) => {
		const { sql } = state.storage;
		state.storage.transactionSync(() => {
			// An entry names its ask, so the two move together, checked once both have.
			sql.exec("PRAGMA defer_foreign_keys = ON");
			sql.exec("UPDATE asks SET id = ? WHERE id = ?", to, from);
			sql.exec("UPDATE entries SET ask_id = ? WHERE ask_id = ?", to, from);
			const { at } = options;

			if (at === undefined) {
				return;
			}

			const moment = new Date(at).toISOString();
			sql.exec(
				`UPDATE asks SET created_at = ?1, updated_at = ?1,
					closed_at = CASE WHEN closed_at IS NULL THEN NULL ELSE ?1 END, sort_at = ?2
				WHERE id = ?3`,
				moment,
				at,
				to,
			);
		});
	});
};

/** A store's queue a test waits on: its relay, its ask-events outbox, or its attention hints. */
export type Queue = "relay" | "outbox" | "attention";

/**
 * How many rows the store's `relay`, its ask-events `outbox` or its `attention` holds waiting to be
 * sent: every row of the relay and of attention, and every row of the outbox but its first, which
 * is the last change handed over (or, before any was, the row its migration starts it with), kept so
 * no number is used again.
 */
export const waitingIn = (
	stub: DurableObjectStub<Rpc.DurableObjectBranded | undefined>,
	table: Queue,
): Promise<number> =>
	runInDurableObject(
		stub,
		(_object, state) =>
			state.storage.sql
				.exec<{ n: number }>(
					table === "outbox"
						? "SELECT COUNT(*) AS n FROM outbox WHERE seq > (SELECT MIN(seq) FROM outbox)"
						: `SELECT COUNT(*) AS n FROM ${table}`,
				)
				.one().n,
	);

/**
 * Runs the store's alarm until `table` (`relay`, the ask-events `outbox` or `attention`) holds nothing waiting
 * (`waitingIn`), at most ten times, failing past that: what a test does before it reads what the
 * relay or the outbox made, as none relies on whether the runtime runs a due alarm by itself.
 */
export const drain = async (
	stub: DurableObjectStub<Rpc.DurableObjectBranded | undefined>,
	table: Queue,
): Promise<void> => {
	const waiting = () => waitingIn(stub, table);

	for (let run = 0; run < 10; run += 1) {
		// oxlint-disable-next-line no-await-in-loop -- each run starts once the one before it has finished, as a store's alarm and the jobs it runs do
		if ((await waiting()) === 0) {
			return;
		}

		// oxlint-disable-next-line no-await-in-loop -- each run starts once the one before it has finished, as a store's alarm and the jobs it runs do
		await runDurableObjectAlarm(stub);
	}

	const left = await waiting();

	if (left > 0) {
		throw new Error(`The store's ${table} still holds ${left} rows after ten alarms.`);
	}
};

/**
 * Has the store die as its next storage transaction commits, as an object reset by a deploy at that
 * moment would: from then on, every read, write and delete of its alarm throws, so nothing the store
 * does after the commit reaches its alarm. Answers what puts its storage back, which a test calls
 * before it restarts the store.
 */
export const dieAtCommit = (stub: DurableObjectStub<Rpc.DurableObjectBranded | undefined>) =>
	runInDurableObject(stub, (_object, state) => {
		const storage = state.storage;
		const real = storage.transaction.bind(storage);
		let dead = false;

		const gone = () => {
			if (dead) {
				throw new Error("The store died as its change committed.");
			}
		};

		const alarm = {
			getAlarm: storage.getAlarm.bind(storage),
			setAlarm: storage.setAlarm.bind(storage),
			deleteAlarm: storage.deleteAlarm.bind(storage),
		};

		Object.assign(storage, {
			transaction: async (...args: Parameters<typeof real>) => {
				const done = await real(...args);
				dead = true;

				return done;
			},
			getAlarm: (...args: Parameters<typeof alarm.getAlarm>) => {
				gone();

				return alarm.getAlarm(...args);
			},
			setAlarm: (...args: Parameters<typeof alarm.setAlarm>) => {
				gone();

				return alarm.setAlarm(...args);
			},
			deleteAlarm: (...args: Parameters<typeof alarm.deleteAlarm>) => {
				gone();

				return alarm.deleteAlarm(...args);
			},
		});

		return () =>
			runInDurableObject(stub, (_restoredObject, restored) => {
				for (const method of ["transaction", "getAlarm", "setAlarm", "deleteAlarm"]) {
					Reflect.deleteProperty(restored.storage, method);
				}
			});
	});

/**
 * Writes pointers into a workspace's store with raw SQL, as the relay would have: one for each ask,
 * held by `principal`, owned by `owner`, at when it opened, or closed once closed. The owner is in
 * the registry, as anyone whose store relayed is: a page reaches no one else's store.
 */
export const pointTo = async (
	stub: DurableObjectStub<Rpc.DurableObjectBranded | undefined>,
	owner: string,
	principal: string,
	asks: ReadonlyArray<{
		readonly id: string;
		readonly createdAt: string;
		readonly closedAt: string | null;
	}>,
): Promise<void> => {
	await runInDurableObject(stub, (_object, state) => {
		state.storage.transactionSync(() => {
			state.storage.sql.exec("INSERT OR IGNORE INTO people (person) VALUES (?)", owner);

			for (const ask of asks) {
				state.storage.sql.exec(
					`INSERT OR IGNORE INTO shared (principal, state, at, ask_id, owner, can_decide)
					VALUES (?, ?, ?, ?, ?, 0)`,
					principal,
					ask.closedAt === null ? 0 : 1,
					Date.parse(ask.closedAt ?? ask.createdAt),
					ask.id,
					owner,
				);
			}
		});
	});
};

/**
 * Runs `program` on the workspace's groups inside its Durable Object, its store drawing each new
 * group's id with `draw`.
 */
export const inGroups = <A>(
	space: string,
	program: (groups: GroupStore["Service"]) => Effect.Effect<A>,
	draw: () => string = newGroupId,
) =>
	runInDurableObject(workspaceStub(space), (_object, state) =>
		Effect.runPromise(
			Effect.flatMap(GroupStore, program).pipe(
				Effect.provide(
					Layer.effect(GroupStore, GroupStore.make(draw)).pipe(
						Layer.provide(SqliteClient.layer({ storage: state.storage })),
					),
				),
			),
		),
	);

/** The `index`th of a run of group ids that sort as they are drawn: `ordered` and three letters. */
const orderedGroupId = (index: number) => {
	const letter = (place: number) => "abcdefghijklmnopqrstuvwxyz"[Math.floor(index / place) % 26];

	return `ordered${letter(676)}${letter(26)}${letter(1)}`;
};

/**
 * `count` groups made in the workspace's store directly, in one call inside it rather than calls
 * through the core for each, each holding `person` alone, or no one without one. Their ids sort in
 * the order they were made. Answers the ids, in that order.
 */
const groupsMade = (space: string, count: number, person: string | undefined) => {
	let drawn = 0;

	return inGroups(
		space,
		(groups) =>
			Effect.forEach(
				Array.from({ length: count }, (_, index) => index + 1),
				(index) =>
					groups.create(`Group ${index}`).pipe(
						Effect.tap((group) =>
							person === undefined ? Effect.void : groups.setMembers(group.id, [person]),
						),
						Effect.map((group) => group.id),
					),
			),
		() => orderedGroupId(drawn++),
	);
};

/**
 * `count` groups, each holding `person` alone (`groupsMade`): what a test of a person in many groups
 * starts from. The last made is the last of the person's groups.
 */
export const groupsHolding = (space: string, person: string, count: number) =>
	groupsMade(space, count, person);

/**
 * `count` groups holding no one (`groupsMade`): what a test of the workspace's own limit starts from,
 * which counts groups, not who is in them. Setting each one's member is a storage transaction of its
 * own: a thousand took 2.4 to 3.1 s alone on Linux, where a thousand empty took 80 ms, and their
 * test took up to 7 s on CI.
 */
export const emptyGroups = (space: string, count: number) => groupsMade(space, count, undefined);
