import { personPrincipal, principalsOf } from "@loopbacktools/contract";
import type { AskRef, Audience, Block } from "@loopbacktools/contract";
import { Context, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import { EVENTS } from "../../log/events.ts";
import type { AskRecord, EntryRecord } from "../domain/ask.ts";
import { permissionsOn } from "../domain/reader.ts";
import type { Reading } from "../domain/reader.ts";
import { ADMIT_HEADER } from "../domain/room.ts";
import type { AdmitPeer } from "../domain/room.ts";
import { askOwner } from "./asks.ts";
import { Owners, Waiting } from "./services.ts";
import { SharedStore } from "./shared-store.ts";
import { stored } from "./storage.ts";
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
 * store's erasure finishes those still live.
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

/** What a thread's room's moves are counted under: its thread, or its thread and a person, as JSON. */
const movesKey = (askId: string, person?: string) =>
	person === undefined ? askId : JSON.stringify([askId, person]);

/** The name a thread's room goes by among its store's facets. */
export const roomName = (askId: string) => `room:${askId}`;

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
		/** Those of the threads named whose rooms are live; every one whose room is, given none. */
		readonly liveOf: (askIds?: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>>;
		/**
		 * How many times the thread's room has moved while this object has been up, as its thread
		 * closed, took a new version or a verdict, or changed its audience; or, given `person`, how
		 * many times their access to it changed, as the workspace's store says (`leaveRooms`). Kept in
		 * memory alone: an admission notes them before it reads who may do what, and catches up with
		 * whatever moved by the time the room holds its socket (`admitRoom`).
		 */
		readonly moved: (askId: string, person?: string) => number;
		/** The thread's room moves; or, given `people`, their access to it changed. */
		readonly move: (askId: string, people?: ReadonlyArray<string>) => void;
	}
>()("loopback/Rooms") {
	/** The rooms of a store that reaches them through `facets`, kept over its SQL. */
	static readonly layer = (facets: Facets) =>
		Layer.effect(
			Rooms,
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				// By the thread's id, and by the thread and a person (`movesKey`).
				const moves = new Map<string, number>();

				const bump = (key: string) => {
					moves.set(key, (moves.get(key) ?? 0) + 1);
				};

				return Rooms.of({
					of: facets.of,
					remove: facets.remove,
					moved: (askId, person) => moves.get(movesKey(askId, person)) ?? 0,
					move: (askId, people) => {
						if (people === undefined) {
							bump(movesKey(askId));

							return;
						}

						for (const person of people) {
							bump(movesKey(askId, person));
						}
					},
					live: (askId) =>
						sql<{ readonly live: number }>`
							SELECT room_live AS live FROM asks WHERE id = ${askId}
						`.pipe(
							Effect.map((rows) => rows[0]?.live === 1),
							stored,
						),
					mark: (askId, live) =>
						sql`UPDATE asks SET room_live = ${live ? 1 : 0} WHERE id = ${askId}`.pipe(
							Effect.asVoid,
							stored,
						),
					liveOf: (askIds) =>
						(askIds === undefined
							? sql<{ readonly id: string }>`SELECT id FROM asks WHERE room_live = 1`
							: sql<{ readonly id: string }>`
									SELECT id FROM asks
									WHERE room_live = 1
										AND id IN (SELECT value FROM json_each(${JSON.stringify(askIds)}))
								`
						).pipe(
							Effect.map((rows) => rows.map(({ id }) => id)),
							stored,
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
 * Runs a call on a thread's room once the change to the thread it follows has committed. One that
 * fails is logged, with `message`, and the change stands: the room is behind the thread until the
 * thread next moves, or someone is next admitted, which starts it afresh if it holds another version
 * (`seeded`).
 */
const onRoom = <A>(askId: string, message: string, call: (room: RoomCalls) => Promise<A>) =>
	Effect.gen(function* () {
		const rooms = yield* Rooms;
		yield* Effect.tryPromise(() => call(rooms.of(askId)));
	}).pipe(
		Effect.ignoreCause({ log: "Warn", message }),
		Effect.annotateLogs({ event: EVENTS.roomUnmoved, "loopback.ask.id": askId }),
	);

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
 * the room or their access to it is counted (`Rooms.moved`), noted before their access is read, and
 * once the room holds the socket, whatever moved meanwhile is caught up with (`caughtUp`). A room
 * that failed under the admission while its thread moved, as one deleted as its thread closed,
 * admits no one.
 */
export const admitRoom = Effect.fnUntraced(function* (
	request: Request,
	person: string,
	pass: RoomPass,
) {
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
 * thread as it now stands isn't what they were admitted with (`canEdit`).
 */
const caughtUp = Effect.fnUntraced(function* (
	askId: string,
	reader: Reading,
	canEdit: boolean,
	accessMoved: boolean,
) {
	const rooms = yield* Rooms;
	const found = yield* (yield* AskStore).find(askId);

	if (Option.isNone(found) || found.value.status === "closed") {
		yield* finishing(askId);

		return;
	}

	yield* converged(found.value);
	const may = permissionsOn(found.value, yield* askOwner, reader);

	if (accessMoved || !may.see || may.decide !== canEdit) {
		const room = rooms.of(askId);
		yield* Effect.promise(() => room.drop(reader.id));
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
 * finished, as its sockets go with it; then the thread's flag says it is no longer live.
 */
const finishing = (askId: string) =>
	Effect.gen(function* () {
		const rooms = yield* Rooms;

		yield* onRoom(askId, "A thread's room couldn't finish", (room) => room.finish());
		yield* Effect.try(() => rooms.remove(askId)).pipe(
			Effect.ignoreCause({ log: "Warn", message: "A thread's room couldn't be deleted" }),
			Effect.annotateLogs({ event: EVENTS.roomUnmoved, "loopback.ask.id": askId }),
		);
		yield* rooms.mark(askId, false);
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
 * Every live room of the store's, finished and deleted, as the store's erasure ends them before its
 * storage goes: a room's sockets are its own, which the store's closing of its own leaves open.
 */
export const finishEveryRoom = Effect.gen(function* () {
	yield* Effect.forEach(yield* (yield* Rooms).liveOf(), finishing, { discard: true });
});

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
		yield* onRoom(
			askId,
			"A thread's room couldn't close the sockets of those its access changed for",
			(room) => room.dropAllBut(owner),
		);

		return;
	}

	yield* onRoom(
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
		yield* onRoom(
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
