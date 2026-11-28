import { personPrincipal, principalsOf } from "@loopbacktools/contract";
import type { AskRef, Audience, Block } from "@loopbacktools/contract";
import { Clock, Context, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import { EVENTS } from "../../log/events.ts";
import type { AskRecord, EntryRecord } from "../domain/ask.ts";
import { retryAfter } from "../domain/batches.ts";
import { permissionsOn } from "../domain/reader.ts";
import type { Reading } from "../domain/reader.ts";
import { ADMIT_HEADER } from "../domain/room.ts";
import type { AdmitPeer } from "../domain/room.ts";
import type { AlarmJob } from "./alarm.ts";
import { askOwner } from "./asks.ts";
import { RoomLeaves } from "./groups-store.ts";
import type { RoomLeave } from "./groups-store.ts";
import { Host, Owners, Waiting } from "./services.ts";
import { SharedStore } from "./shared-store.ts";
import { stored, transaction } from "./storage.ts";
import type { Transactions } from "./storage.ts";
import { AskStore, TicketStore } from "./store.ts";
import type { RoomPass } from "./store.ts";

/**
 * A live thread's room, as its owner's store holds it: a facet of the store, named by the thread
 * (`Room`), which only the store reaches. The store admits to it whoever may see the thread, with a
 * pass it issued and spends itself, and drives it as the thread moves: the current version's
 * diagrams seed it, a new version starts it afresh, a verdict freezes it, an agent's wait lists the
 * agent in it, and closing the thread finishes it and deletes it. Whoever's access to the thread
 * changes has their sockets in it closed with 4001, and is admitted anew with what they may now do,
 * or refused: by the owner's store, as the thread's audience changes, and through the workspace's
 * store, which alone knows who is in which group, as groups change and people leave. Whether a
 * thread's room is live is a flag on the thread (`room_live`), and nothing else keeps the rooms: the
 * store's erasure finishes those still live. A call that takes someone's access away, or ends a room,
 * and fails leaves what it owes on that flag (`Debt`), and the store's alarm pays it (`roomsJob`).
 */

/** A document a room starts from: a diagram block of the thread's version, numbered from 1 as notes number blocks. */
export interface Seed {
	readonly block: number;
	readonly source: string;
}

/** A document as a room holds it. */
interface Held {
	readonly version: number;
	readonly block: number;
	readonly rev: number;
	readonly source: string;
}

/** What a store calls on one of its threads' rooms: the room's upgrade, and its own calls (`Room`). */
export interface RoomCalls {
	readonly fetch: (request: Request) => Promise<Response>;
	readonly open: (
		docs: ReadonlyArray<{
			readonly version: number;
			readonly block: number;
			readonly source: string;
		}>,
	) => Promise<void>;
	readonly reset: (version: number, docs: ReadonlyArray<Seed>) => Promise<void>;
	readonly freeze: (version: number) => Promise<void>;
	readonly agent: (
		peer: { readonly id: string; readonly name: string },
		waiting: boolean,
	) => Promise<void>;
	readonly drop: (person: string) => Promise<void>;
	readonly dropAllBut: (keep: string) => Promise<void>;
	readonly documents: () => Promise<ReadonlyArray<Held>>;
	readonly finish: () => Promise<ReadonlyArray<Held>>;
}

/** How a store reaches its threads' rooms, each a facet of it named by its thread. */
export interface Facets {
	/** The thread's room, made on first use. */
	readonly of: (askId: string) => RoomCalls;
	/** Stops the thread's room, closing its sockets, and erases what it held. */
	readonly remove: (askId: string) => void;
}

/**
 * What a store counts of a thread's room while a socket is being admitted to it (`Rooms.admitting`):
 * how many admissions are in flight on it, and how many times, since the first of them began, the
 * room moved and each person's access to it changed.
 */
interface Watched {
	admitting: number;
	moves: number;
	readonly people: Map<string, number>;
}

/** The name a thread's room goes by among its store's facets. */
export const roomName = (askId: string) => `room:${askId}`;

/**
 * What a live thread's room is owed, as a call to it failed: a close of every socket but the
 * owner's (`drop`), which stands in for any close of someone's, as each is admitted anew with what
 * they may now do, or refused; or its finish and deletion (`finish`), as its thread closed, which
 * takes in a close owed.
 */
export type Debt = "drop" | "finish";

/**
 * A thread's flag (`room_live`): 0 while its room isn't live, 1 while it is, and above that while it
 * is owed something (`Debt`), a higher number taking in a lower.
 */
const FLAG = { live: 1, drop: 2, finish: 3 } as const;

/**
 * A person's store's rooms: each thread's, reached as a facet of the store, and whether it is live,
 * which only a person's store keeps (`room_live`). Storage failing is a defect.
 */
export class Rooms extends Context.Service<
	Rooms,
	{
		/** The thread's room, made on first use. */
		readonly of: (askId: string) => RoomCalls;
		/** Stops the thread's room, closing its sockets, and erases what it held. */
		readonly remove: (askId: string) => void;
		/** Whether the thread's room is live: made for a socket, and not yet finished. */
		readonly live: (askId: string) => Effect.Effect<boolean>;
		/** Marks the thread's room live, as its first socket is admitted, or no longer, once finished. */
		readonly mark: (askId: string, live: boolean) => Effect.Effect<void>;
		/**
		 * Those of the threads named whose rooms are live, owed something or not; every one whose room
		 * is, given none.
		 */
		readonly liveOf: (askIds?: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>>;
		/**
		 * Writes on the thread's flag that its room is owed `debt`, as a call to it failed: a close is
		 * owed only by a room still live, and a finish owed stays owed whatever is owed after it.
		 */
		readonly owe: (askId: string, debt: Debt) => Effect.Effect<void>;
		/** The threads whose rooms are owed something, each with the most it is owed. */
		readonly debts: Effect.Effect<ReadonlyArray<{ readonly askId: string; readonly debt: Debt }>>;
		/**
		 * Pays what the thread's room is owed, `debt`, by running `pay`, which answers whether its
		 * calls landed: once they did, and nothing was owed meanwhile, the flag says it is paid, a room
		 * owed a close live again and one owed a finish no longer live. Anything owed while `pay` ran
		 * stays owed, as it may be owed for a socket the room was handed after it ran what `pay` asked.
		 * Answers whether `pay` landed.
		 */
		readonly settle: <R>(
			askId: string,
			debt: Debt,
			pay: Effect.Effect<boolean, never, R>,
		) => Effect.Effect<boolean, never, R>;
		/**
		 * How many times the thread's room has moved since the admissions in flight on it began, as its
		 * thread closed, took a new version or a verdict, or changed its audience; or, given `person`,
		 * how many times their access to it changed, as the workspace's store says (`leaveRooms`).
		 * Kept in memory alone, and only while a socket is being admitted to it (`admitting`): an
		 * admission notes them before it reads who may do what, and catches up with whatever moved by
		 * the time the room holds its socket (`admitRoom`). No one else reads them, so a move with no
		 * admission in flight is counted nowhere.
		 */
		readonly moved: (askId: string, person?: string) => number;
		/** The thread's room moves; or, given `people`, their access to it changed. */
		readonly move: (askId: string, people?: ReadonlyArray<string>) => void;
		/**
		 * Runs `admission`, a socket's admission to the thread's room, with its moves counted
		 * (`moved`) until it ends; once the last admission in flight on the thread ends, its counts go.
		 */
		readonly admitting: <A, E, R>(
			askId: string,
			admission: Effect.Effect<A, E, R>,
		) => Effect.Effect<A, E, R>;
		/** How many counts of moves it holds now (`moved`): of threads, and of people on them. */
		readonly counted: () => number;
	}
>()("loopback/Rooms") {
	/** The rooms of a store that reaches them through `facets`, kept over its SQL. */
	static readonly layer = (facets: Facets) =>
		Layer.effect(
			Rooms,
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				// The threads a socket is being admitted to, by their ids.
				const watched = new Map<string, Watched>();
				// How many times each thread's room was owed something while a debt of its is paid, by its id.
				const owedWhilePaid = new Map<string, number>();

				return Rooms.of({
					of: facets.of,
					remove: facets.remove,
					moved: (askId, person) => {
						const counts = watched.get(askId);

						return (person === undefined ? counts?.moves : counts?.people.get(person)) ?? 0;
					},
					move: (askId, people) => {
						const counts = watched.get(askId);

						if (counts === undefined) {
							return;
						}

						if (people === undefined) {
							counts.moves += 1;

							return;
						}

						for (const person of people) {
							counts.people.set(person, (counts.people.get(person) ?? 0) + 1);
						}
					},
					admitting: (askId, admission) =>
						Effect.suspend(() => {
							const counts = watched.get(askId) ?? { admitting: 0, moves: 0, people: new Map() };
							counts.admitting += 1;
							watched.set(askId, counts);

							return admission.pipe(
								Effect.ensuring(
									Effect.sync(() => {
										counts.admitting -= 1;

										if (counts.admitting === 0) {
											watched.delete(askId);
										}
									}),
								),
							);
						}),
					counted: () =>
						[...watched.values()].reduce((count, counts) => count + 1 + counts.people.size, 0),
					live: (askId) =>
						sql<{ readonly live: number }>`
							SELECT room_live AS live FROM asks WHERE id = ${askId}
						`.pipe(
							Effect.map((rows) => (rows[0]?.live ?? 0) >= FLAG.live),
							stored,
						),
					mark: (askId, live) =>
						sql`UPDATE asks SET room_live = ${live ? FLAG.live : 0} WHERE id = ${askId}`.pipe(
							Effect.asVoid,
							stored,
						),
					liveOf: (askIds) =>
						(askIds === undefined
							? sql<{ readonly id: string }>`SELECT id FROM asks WHERE room_live >= ${FLAG.live}`
							: sql<{ readonly id: string }>`
									SELECT id FROM asks
									WHERE room_live >= ${FLAG.live}
										AND id IN (SELECT value FROM json_each(${JSON.stringify(askIds)}))
								`
						).pipe(
							Effect.map((rows) => rows.map(({ id }) => id)),
							stored,
						),
					owe: (askId, debt) =>
						(debt === "finish"
							? sql`UPDATE asks SET room_live = MAX(room_live, ${FLAG.finish}) WHERE id = ${askId}`
							: sql`
									UPDATE asks SET room_live = MAX(room_live, ${FLAG.drop})
									WHERE id = ${askId} AND room_live >= ${FLAG.live}
								`
						).pipe(
							Effect.andThen(
								Effect.sync(() => {
									const owed = owedWhilePaid.get(askId);

									if (owed !== undefined) {
										owedWhilePaid.set(askId, owed + 1);
									}
								}),
							),
							stored,
						),
					// Written as `asks_room_owed` is, `room_live >= 2`, so the read runs on that index alone.
					debts: sql<{ readonly id: string; readonly flag: number }>`
						SELECT id, room_live AS flag FROM asks WHERE room_live >= 2
					`.pipe(
						Effect.map((rows) =>
							rows.map(({ id, flag }) => ({
								askId: id,
								debt: flag >= FLAG.finish ? ("finish" as const) : ("drop" as const),
							})),
						),
						stored,
					),
					settle: (askId, debt, pay) =>
						Effect.gen(function* () {
							owedWhilePaid.set(askId, 0);
							const landed = yield* pay;

							if (landed && owedWhilePaid.get(askId) === 0) {
								yield* (
									debt === "finish"
										? sql`UPDATE asks SET room_live = 0 WHERE id = ${askId}`
										: sql`
												UPDATE asks SET room_live = ${FLAG.live}
												WHERE id = ${askId} AND room_live = ${FLAG.drop}
											`
								).pipe(stored);
							}

							return landed;
						}).pipe(
							Effect.ensuring(
								Effect.sync(() => {
									owedWhilePaid.delete(askId);
								}),
							),
						),
				});
			}),
		);
}

/**
 * The documents a thread's room starts from: the diagram blocks of what its version shows, each by
 * its block's number, whatever kind of thread it is. A review's and an update's blocks may hold
 * some; a question and an action show none.
 */
export const diagramsOf = (record: AskRecord): ReadonlyArray<Seed> =>
	blocksOf(record).flatMap((block, index) =>
		block.type === "diagram" ? [{ block: index + 1, source: block.source }] : [],
	);

/** The blocks what a thread's version shows holds, by its kind. */
const blocksOf = (record: AskRecord): ReadonlyArray<Block> => {
	switch (record.kind) {
		case "review":
			return record.prompt.content;
		case "update":
			return record.prompt.content ?? [];
		case "question":
		case "action":
			return [];
	}
};

/**
 * The agent waiting on the thread, as its room lists it: the agent of whoever raised the thread, by
 * the name of its client, which no person's id in the room is.
 */
const agentOf = (record: AskRecord) => ({
	id: `agent:${record.raisedBy.id}`,
	name: record.client ?? "Agent",
});

/**
 * Runs a call on a thread's room, and answers whether it landed. One that fails is logged, with
 * `message`, and whatever it followed stands.
 */
const landed = <A>(askId: string, message: string, call: (room: RoomCalls) => Promise<A>) =>
	Effect.gen(function* () {
		const rooms = yield* Rooms;
		yield* Effect.tryPromise(() => call(rooms.of(askId)));

		return true;
	}).pipe(
		Effect.catchCause((cause) => Effect.as(Effect.logWarning(message, cause), false)),
		Effect.annotateLogs({ event: EVENTS.roomUnmoved, "loopback.ask.id": askId }),
	);

/**
 * Runs a call on a thread's room once the change to the thread it follows has committed. One that
 * fails is logged, with `message`, and the change stands: the room is behind the thread until the
 * thread next moves, or someone is next admitted, which starts it afresh if it holds another version
 * (`seeded`).
 */
const onRoom = <A>(askId: string, message: string, call: (room: RoomCalls) => Promise<A>) =>
	Effect.asVoid(landed(askId, message, call));

/**
 * Writes that the thread's room is owed `debt` (`Rooms.owe`), and has the store's alarm pay it
 * (`roomsJob`) now, in one transaction, so a store reset as it commits finds both.
 */
const owing = (askId: string, debt: Debt) =>
	Effect.gen(function* () {
		const rooms = yield* Rooms;
		const host = yield* Host;
		const now = yield* Clock.currentTimeMillis;
		yield* transaction(Effect.andThen(rooms.owe(askId, debt), host.arm(ROOMS_JOB, now)));
	});

/**
 * Runs a call on a thread's room that closes the sockets of those whose access to it changed: one
 * that fails is logged, with `message`, and leaves the room owed a close of every socket but its
 * owner's (`owing`), which the store's alarm pays.
 */
const dropping = <A>(askId: string, message: string, call: (room: RoomCalls) => Promise<A>) =>
	Effect.gen(function* () {
		if (!(yield* landed(askId, message, call))) {
			yield* owing(askId, "drop");
		}
	});

/**
 * Whether a verdict on the thread's `version` is in: a reply on it that isn't a question back, as a
 * request for changes is, which leaves the thread open and its version judged.
 */
const judgedAt = (version: number, thread: ReadonlyArray<EntryRecord>): boolean =>
	thread.some(
		({ entry }) =>
			entry.author === "human" &&
			entry.reply.outcome !== "follow_up" &&
			"version" in entry.reply &&
			entry.reply.version === version,
	);

/** A version judged takes no edit in its room (`freeze`), even one judged before the room opened. */
const frozenIfJudged = Effect.fnUntraced(function* (record: AskRecord) {
	if (judgedAt(record.version, yield* (yield* AskStore).thread(record))) {
		const room = (yield* Rooms).of(record.id);
		yield* Effect.promise(() => room.freeze(record.version));
	}
});

/**
 * Brings a live room to the thread as it stands: started afresh from the version the thread is at
 * (`reset`) if it holds another, or fewer of its diagrams, as when the store's call to start the
 * version's round never reached it, a seeding of the version before landed after it, or its first
 * seeding failed; the agent of the thread listed among its peers while it waits on the thread, and
 * not once it doesn't, read only once the room has answered, as a wait that ends meanwhile tells a
 * room that doesn't list it yet; and the version, if judged, frozen.
 */
const converged = Effect.fnUntraced(function* (record: AskRecord) {
	const room = (yield* Rooms).of(record.id);
	const docs = diagramsOf(record);
	const held = yield* Effect.promise(() => room.documents());

	if (held.some((doc) => doc.version !== record.version) || held.length < docs.length) {
		yield* Effect.promise(() => room.reset(record.version, docs));
	}

	const waiting = (yield* Waiting).waiters(record.id) > 0;
	yield* Effect.promise(() => room.agent(agentOf(record), waiting));
	yield* frozenIfJudged(record);
});

/**
 * Makes the thread's room ready for a socket, as the thread stands: the room never reads the thread.
 * On its first, it is marked live before anything is asked of it, so whatever lands while it is
 * seeded reaches it, and the admission catches up with it once the room holds its socket
 * (`admitRoom`); then it is seeded with the diagrams of the version the thread is at, at revision 0
 * (`open`). Then, first or not, it is brought to the thread as it stands (`converged`), the agent
 * waiting on it among its peers.
 */
const seeded = Effect.fnUntraced(function* (record: AskRecord) {
	const rooms = yield* Rooms;

	if (!(yield* rooms.live(record.id))) {
		yield* rooms.mark(record.id, true);
		const room = rooms.of(record.id);

		yield* Effect.promise(() =>
			room.open(
				diagramsOf(record).map((doc) => ({
					version: record.version,
					block: doc.block,
					source: doc.source,
				})),
			),
		);
	}

	yield* converged(record);
});

/**
 * The upgrade the store hands a thread's room: a request of its own, with the upgrade's own
 * `Upgrade` and `Sec-WebSocket-*` headers and whom the room admits (`ADMIT_HEADER`) alone, so no
 * header a client sent, an admit of its own among them, ever reaches the room.
 */
const handedOver = (request: Request, admit: AdmitPeer): Request => {
	const headers = new Headers();

	for (const [name, value] of request.headers) {
		if (name === "upgrade" || name.startsWith("sec-websocket-")) {
			headers.set(name, value);
		}
	}

	headers.set(ADMIT_HEADER, JSON.stringify(admit));

	return new Request("https://room/", { headers });
};

/**
 * Admits a socket to a thread's room with a pass the store issued and has just spent, for `person`,
 * whom it was issued to: their access is read again, in the groups and at the departures they were
 * read with as it was issued (`RoomPass`), against the thread as it stands now (`permissionsOn`), so
 * a pass issued before their access changed admits them only to what they may do now. They must
 * still see the thread, and may edit in its room only if they may decide it. A thread gone or
 * closed, or one they may no longer see, admits no one: none, which the store answers as a pass it
 * refuses. The room is made and seeded before the first socket is handed over (`seeded`), and the
 * upgrade handed to it as a request of the store's own (`handedOver`). Run as the store's own
 * person, who reads every thread it holds.
 *
 * Making the room ready and handing it the socket each wait on the room, and meanwhile the store
 * takes other calls, as the inbox's sockets do while they open (`Inboxes.accept`). So what moves
 * the room or their access to it is counted while the admission is in flight (`Rooms.admitting`),
 * noted before their access is read, and once the room holds the socket, whatever moved meanwhile
 * is caught up with (`caughtUp`). A room that failed under the admission while its thread moved, as
 * one deleted as its thread closed, admits no one.
 */
export const admitRoom = Effect.fnUntraced(function* (
	request: Request,
	person: string,
	pass: RoomPass,
) {
	return yield* (yield* Rooms).admitting(pass.askId, admitted(request, person, pass));
});

/** A socket's admission to a thread's room (`admitRoom`), its moves counted as it runs. */
const admitted = Effect.fnUntraced(function* (request: Request, person: string, pass: RoomPass) {
	const rooms = yield* Rooms;
	const { askId } = pass;
	const noted = { thread: rooms.moved(askId), access: rooms.moved(askId, person) };
	const owner = yield* askOwner;
	const found = yield* (yield* AskStore).find(askId);

	if (Option.isNone(found) || found.value.status === "closed") {
		return undefined;
	}

	const record = found.value;
	const { name, groups, epoch, hz } = pass.admit;

	const reader: Reading =
		epoch === undefined ? { id: person, groups } : { id: person, groups, epoch };

	const may = permissionsOn(record, owner, reader);

	if (!may.see) {
		return undefined;
	}

	const admit: AdmitPeer = {
		id: person,
		name,
		kind: "person",
		canEdit: may.decide,
		epoch: epoch ?? 0,
		hz,
	};

	const handed = yield* Effect.gen(function* () {
		yield* seeded(record);

		return yield* Effect.promise(() => rooms.of(askId).fetch(handedOver(request, admit)));
	}).pipe(
		Effect.catchDefect((defect) =>
			rooms.moved(askId) === noted.thread
				? Effect.die(defect)
				: Effect.as(caughtUp(askId, reader, may.decide, false), undefined),
		),
	);

	if (handed === undefined) {
		return undefined;
	}

	const threadMoved = rooms.moved(askId) !== noted.thread;
	const accessMoved = rooms.moved(askId, person) !== noted.access;

	if (threadMoved || accessMoved) {
		yield* caughtUp(askId, reader, may.decide, accessMoved);
	}

	return handed;
});

/**
 * What moved the thread's room, or `reader`'s access to it, while their socket was admitted to it,
 * caught up with once the room holds the socket: a thread closed or gone meanwhile has its room
 * finished, the socket's with it (`finishing`); one still open has its room brought to it as it now
 * stands (`converged`), and their sockets in it closed with 4001, to be admitted anew with what they
 * may now do, or refused, when their access changed (`accessMoved`), or what they may do with the
 * thread as it now stands isn't what they were admitted with (`canEdit`). A close that fails leaves
 * the room owed one (`dropping`), so the socket it holds is closed as the store's alarm pays it.
 */
const caughtUp = Effect.fnUntraced(function* (
	askId: string,
	reader: Reading,
	canEdit: boolean,
	accessMoved: boolean,
) {
	const found = yield* (yield* AskStore).find(askId);

	if (Option.isNone(found) || found.value.status === "closed") {
		yield* finishing(askId);

		return;
	}

	yield* converged(found.value);
	const may = permissionsOn(found.value, yield* askOwner, reader);

	if (accessMoved || !may.see || may.decide !== canEdit) {
		yield* dropping(
			askId,
			"A thread's room couldn't close the socket of someone whose access changed as it was admitted",
			(room) => room.drop(reader.id),
		);
	}
});

/** The agent posted the thread's next version: its room starts afresh from that version's diagrams. */
export const roomRevised = Effect.fnUntraced(function* (record: AskRecord) {
	const rooms = yield* Rooms;
	rooms.move(record.id);

	if (!(yield* rooms.live(record.id))) {
		return;
	}

	const docs = diagramsOf(record);

	yield* onRoom(record.id, "A thread's room couldn't start its new version's round", (room) =>
		room.reset(record.version, docs),
	);
});

/** A verdict on the thread's `version` is in: its room takes no edit to that version from now on. */
export const roomJudged = Effect.fnUntraced(function* (askId: string, version: number) {
	const rooms = yield* Rooms;
	rooms.move(askId);

	if (!(yield* rooms.live(askId))) {
		return;
	}

	yield* onRoom(askId, "A thread's room couldn't freeze the version judged", (room) =>
		room.freeze(version),
	);
});

/**
 * Finishes a thread's room: every socket in it is closed (1000), and it is deleted, whether or not it
 * finished, as its sockets go with it. Answers whether it was deleted.
 */
const finished = (askId: string) =>
	Effect.gen(function* () {
		const rooms = yield* Rooms;

		yield* onRoom(askId, "A thread's room couldn't finish", (room) => room.finish());

		return yield* Effect.try(() => rooms.remove(askId)).pipe(
			Effect.as(true),
			Effect.catchCause((cause) =>
				Effect.as(Effect.logWarning("A thread's room couldn't be deleted", cause), false),
			),
			Effect.annotateLogs({ event: EVENTS.roomUnmoved, "loopback.ask.id": askId }),
		);
	});

/**
 * Finishes a thread's room and deletes it (`finished`); then the thread's flag says it is no longer
 * live, or, when it couldn't be deleted, that it is owed its finish (`owing`), which the store's
 * alarm pays.
 */
const finishing = (askId: string) =>
	Effect.gen(function* () {
		if (yield* finished(askId)) {
			yield* (yield* Rooms).mark(askId, false);
		} else {
			yield* owing(askId, "finish");
		}
	});

/**
 * The thread closed, answered, dismissed, closed by its agent or expired: its room, if live, is
 * finished and deleted (`finishing`).
 */
export const roomClosed = Effect.fnUntraced(function* (askId: string) {
	const rooms = yield* Rooms;
	rooms.move(askId);

	if (yield* rooms.live(askId)) {
		yield* finishing(askId);
	}
});

/**
 * Every live room of the store's, ended as the store's erasure ends them before its storage goes: a
 * room's sockets and storage are its own, which neither the store's closing of its own sockets nor
 * its `deleteAll` is sure to end. Each is finished, its sockets closed (1000), and then its facet is
 * deleted, which ends it whatever its state, so a room that can't finish is ended all the same. A
 * room that can't be deleted fails the erasure, once every other has been ended, as do live rooms
 * that can't be read: the erasure carries on past no room, and is run again. Their flags go with
 * the store's storage, so none is written.
 */
export const finishEveryRoom = Effect.gen(function* () {
	const rooms = yield* Rooms;

	const ended = yield* Effect.forEach(yield* rooms.liveOf(), (askId) =>
		Effect.exit(
			Effect.andThen(
				onRoom(askId, "A thread's room couldn't finish as its store was erased", (room) =>
					room.finish(),
				),
				Effect.sync(() => {
					rooms.remove(askId);
				}),
			),
		),
	);

	for (const exit of ended) {
		yield* exit;
	}
});

/** The name of the store's alarm job that pays what its rooms are owed (`roomsJob`). */
const ROOMS_JOB = "rooms";

/**
 * How many runs in a row of each store's rooms job left something unpaid, by its rooms, which its
 * back-off waits on. Kept in its object's memory, so a restarted store starts afresh.
 */
const unpaidRuns = new WeakMap<Rooms["Service"], number>();

/**
 * Pays what a thread's room is owed (`Debt`): a finish, by finishing it and deleting it (`finished`),
 * which lands once it is deleted; or a close, by closing every socket in it but its owner's.
 */
const paying = (askId: string, debt: Debt) =>
	debt === "finish"
		? finished(askId)
		: Effect.flatMap(askOwner, (owner) =>
				landed(
					askId,
					"A thread's room couldn't close the sockets of those its access changed for",
					(room) => room.dropAllBut(owner),
				),
			);

/**
 * The rooms job: pays what each of the store's threads' rooms is owed (`Debt`), as a call to it
 * failed, each on its own (`Rooms.settle`). It is due again at once while anything was owed as it
 * paid, and not until asked once nothing is. A room it couldn't pay stays owed, and is paid again
 * 10 s on, the wait doubling with each run in a row that left one unpaid, up to five minutes. It
 * runs as the store's own person, who sees every thread.
 */
export const roomsJob: AlarmJob<Rooms | Host | Transactions> = {
	name: ROOMS_JOB,
	run: Effect.gen(function* () {
		const rooms = yield* Rooms;
		const now = yield* Clock.currentTimeMillis;
		let unpaid = false;

		for (const { askId, debt } of yield* rooms.debts) {
			if (!(yield* rooms.settle(askId, debt, paying(askId, debt)))) {
				unpaid = true;
			}
		}

		if (unpaid) {
			const runs = (unpaidRuns.get(rooms) ?? 0) + 1;
			unpaidRuns.set(rooms, runs);

			return now + retryAfter(runs);
		}

		unpaidRuns.delete(rooms);

		return (yield* rooms.debts).length > 0 ? now : null;
	}),
	next: Effect.gen(function* () {
		const owed = yield* (yield* Rooms).debts;

		return owed.length > 0 ? yield* Clock.currentTimeMillis : null;
	}),
};

/**
 * An agent's wait on the thread opened, or its last one closed: its room lists the agent among its
 * peers, which can't edit and point at nothing, or no longer.
 */
export const roomWaited = Effect.fnUntraced(function* (record: AskRecord, waiting: boolean) {
	if (!(yield* (yield* Rooms).live(record.id))) {
		return;
	}

	yield* onRoom(record.id, "A thread's room couldn't list who waits on it", (room) =>
		room.agent(agentOf(record), waiting),
	);
});

/** The people a principal names one by one: none for a group or the workspace. */
const personOf = (principal: string): string | undefined =>
	principal.startsWith(personPrincipal(""))
		? principal.slice(personPrincipal("").length)
		: undefined;

/**
 * The thread's audience changed from `before` to `after`, as its owner shared or unshared it, or
 * took out someone who is leaving. In its room, the sockets of whoever it may have taken something
 * from are closed with 4001, and each is admitted anew with what they may now do, or refused: those
 * named it no longer names, when that is all it lost; or everyone but the owner, when it lost a group
 * or the workspace, whose members the owner's store doesn't know, or changed who may decide it, which
 * changes what everyone in it may do. An audience that only reaches more, as it did, takes nothing
 * from anyone, and closes nothing: those it now reaches join with a pass of their own.
 */
export const roomReshared = Effect.fnUntraced(function* (
	askId: string,
	before: Audience,
	after: Audience,
) {
	const rooms = yield* Rooms;
	rooms.move(askId);

	if (!(yield* rooms.live(askId))) {
		return;
	}

	const owner = yield* askOwner;
	const reaches = new Set(principalsOf({ owner, audience: after }));
	const lost = principalsOf({ owner, audience: before }).filter((each) => !reaches.has(each));
	const decides = before.canDecide !== after.canDecide;

	if (lost.length === 0 && !decides) {
		return;
	}

	const named = lost.flatMap((each) => {
		const person = personOf(each);

		return person === undefined ? [] : [person];
	});

	if (decides || named.length < lost.length) {
		yield* dropping(
			askId,
			"A thread's room couldn't close the sockets of those its access changed for",
			(room) => room.dropAllBut(owner),
		);

		return;
	}

	yield* dropping(
		askId,
		"A thread's room couldn't close the sockets of those its access changed for",
		(room) => Promise.all(named.map((person) => room.drop(person))),
	);
});

/**
 * Closes the room sockets each of `people` holds on the threads named with 4001, and voids every
 * pass onto those rooms issued them and not yet spent: their access to them changed in a way only
 * the workspace's store knows of, as a group they were in changed or their removal from the workspace
 * began (`leaveRoomsOf`), so each is admitted anew with what they may now do, or refused. The store's
 * own person is left as they are: nothing changes what they may do with their own threads. A thread
 * whose room isn't live has nothing to close. Safe to run again. Answers null, as JSON can.
 */
export const leaveRooms = Effect.fn("Space.leaveRooms")(function* (
	people: ReadonlyArray<string>,
	askIds: ReadonlyArray<string>,
) {
	const owner = yield* askOwner;
	const others = [...new Set(people)].filter((person) => person !== owner);

	if (others.length === 0 || askIds.length === 0) {
		return null;
	}

	const rooms = yield* Rooms;

	for (const askId of askIds) {
		rooms.move(askId, others);
	}

	yield* (yield* TicketStore).forgetRooms(others, askIds);

	for (const askId of yield* rooms.liveOf(askIds)) {
		yield* dropping(
			askId,
			"A thread's room couldn't close the sockets of those its access changed for",
			(room) => Promise.all(others.map((person) => room.drop(person))),
		);
	}

	return null;
});

/** How many owners' stores the workspace's store has close room sockets at once. */
const LEAVING = 16;

/**
 * The threads still open shared with any of `principals`, by their owner and id, as the workspace's
 * store's pointers say: those whose rooms the people holding them may be in.
 */
export const openSharedWith = Effect.fnUntraced(function* (principals: ReadonlyArray<string>) {
	return yield* (yield* SharedStore).openHeld(principals);
});

/**
 * In the workspace's store: has each owner's store of the threads `shared` close the room sockets
 * `people` hold on them (`leaveRooms`), as many at once as `LEAVING`, called as each owner, so
 * whatever they may now do with those threads, each is admitted anew with it, or refused. An owner
 * among `people` is passed over for their own threads, and an owner whose store refuses as
 * `SpaceErasing`, as it is erased with its owner, holds no room. Every owner's store is tried, and
 * then it dies as the first that failed did, its sockets still open: a caller that must not carry on
 * past that, as a removal, fails with it; any other logs it.
 */
export const leaveRoomsOf = Effect.fnUntraced(function* (
	people: ReadonlyArray<string>,
	shared: ReadonlyArray<AskRef>,
) {
	const leaving = new Set(people);
	const byOwner = new Map<string, Array<string>>();

	for (const { owner, id } of shared) {
		if (leaving.has(owner)) {
			continue;
		}

		const ids = byOwner.get(owner);

		if (ids === undefined) {
			byOwner.set(owner, [id]);
		} else {
			ids.push(id);
		}
	}

	const owners = yield* Owners;

	const left = yield* Effect.forEach(
		byOwner,
		([owner, ids]) =>
			owners
				.of(owner, { id: owner, groups: [], epoch: 0 })
				.leaveRooms([...leaving], ids)
				.pipe(Effect.exit),
		{ concurrency: LEAVING },
	);

	for (const exit of left) {
		yield* exit;
	}
});

/**
 * In the workspace's store: the leaves a group change owes as `people` leave it (`RoomLeave`), one
 * for each owner of the threads `shared`, those still open shared with the group: each owner's store
 * closes the room sockets `people` hold on its threads. An owner among `people` is owed one all the
 * same, as the others may have lost their access to the owner's threads by the group, and its store
 * leaves its own person as they are (`leaveRooms`).
 */
export const leavesOwed = (
	people: ReadonlyArray<string>,
	shared: ReadonlyArray<AskRef>,
): ReadonlyArray<RoomLeave> => {
	if (people.length === 0) {
		return [];
	}

	const byOwner = new Map<string, Array<string>>();

	for (const { owner, id } of shared) {
		const ids = byOwner.get(owner);

		if (ids === undefined) {
			byOwner.set(owner, [id]);
		} else {
			ids.push(id);
		}
	}

	return [...byOwner].map(([owner, askIds]) => ({ owner, people, askIds }));
};

/** The name of the workspace's store's alarm job that delivers the leaves owed (`leavesJob`). */
export const LEAVES_JOB = "leaves";

/**
 * How many runs in a row of each workspace's store's leaves job left a leave undelivered, by its
 * leaves, which its back-off waits on. Kept in its object's memory, so a restarted store starts
 * afresh.
 */
const undeliveredRuns = new WeakMap<RoomLeaves["Service"], number>();

/**
 * The leaves job, in the workspace's store: delivers the leaves its group changes owe (`RoomLeaves`),
 * the oldest first, as many owners' stores at once as `LEAVING`, each called as its owner to close
 * the room sockets of the people its leave names on its threads (`leaveRooms`), and forgets each
 * once its store has taken it. One whose store refuses as `SpaceErasing`, as it is erased with its
 * owner, holds no room, and is taken. It is due again at once while any leave is left, and not until
 * asked once none is. A leave an owner's store didn't take is logged, kept, and delivered again
 * 10 s on, the wait doubling with each run in a row that left one, up to five minutes.
 */
export const leavesJob: AlarmJob<RoomLeaves | Owners> = {
	name: LEAVES_JOB,
	run: Effect.gen(function* () {
		const leaves = yield* RoomLeaves;
		const owners = yield* Owners;
		const now = yield* Clock.currentTimeMillis;
		const owed = yield* leaves.next(LEAVING);

		const delivered = yield* Effect.forEach(
			owed,
			({ id, owner, people, askIds }) =>
				owners
					.of(owner, { id: owner, groups: [], epoch: 0 })
					.leaveRooms(people, askIds)
					.pipe(
						Effect.andThen(leaves.done(id)),
						Effect.as(true),
						Effect.catchCause((cause) =>
							Effect.as(
								Effect.logWarning(
									"An owner's store didn't close the room sockets of people a group change moved, so it's asked again",
									cause,
								).pipe(Effect.annotateLogs({ event: EVENTS.roomsUnreached })),
								false,
							),
						),
					),
			{ concurrency: LEAVING },
		);

		if (delivered.includes(false)) {
			const runs = (undeliveredRuns.get(leaves) ?? 0) + 1;
			undeliveredRuns.set(leaves, runs);

			return now + retryAfter(runs);
		}

		undeliveredRuns.delete(leaves);

		return (yield* leaves.owing) ? now : null;
	}),
	next: Effect.gen(function* () {
		return (yield* (yield* RoomLeaves).owing) ? yield* Clock.currentTimeMillis : null;
	}),
};
