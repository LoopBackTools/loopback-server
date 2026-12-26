import { personPrincipal, principalsOf } from "@loopbacktools/contract";
import type { AskRef, Audience, Block } from "@loopbacktools/contract";
import { Clock, Context, Effect, Layer, Option } from "effect";
import { EVENTS } from "../../log/events.ts";
import type { AskRecord, EntryRecord } from "../domain/ask.ts";
import { drawRetryAfter } from "../domain/batches.ts";
import { closedAt, hasEnded } from "../domain/ends.ts";
import type { SocketEnd } from "../domain/ends.ts";
import { permissionsOn } from "../domain/reader.ts";
import type { Reading } from "../domain/reader.ts";
import { ADMIT_HEADER } from "../domain/room.ts";
import type { AdmitPeer } from "../domain/room.ts";
import { ANSWER_MS, RETRY_AFTER_MS } from "./alarm.ts";
import type { AlarmJob } from "./alarm.ts";
import { askOwner } from "./asks.ts";
import { RoomLeaves } from "./groups-store.ts";
import { JobStreaks } from "./job-streaks.ts";
import type { RoomLeave } from "./groups-store.ts";
import { IdentityStore } from "./outbox-store.ts";
import { eachOwner } from "./owners.ts";
import { Host, Owners, Waiting } from "./services.ts";
import { transaction } from "./storage.ts";
import type { Transactions } from "./storage.ts";
import { AskStore, TicketStore } from "./store.ts";
import type { RoomDebt, RoomPass } from "./store.ts";

/**
 * A live thread's room, as its owner's store holds it: a facet of the store, named by the thread
 * (`Room`), which only the store reaches. The store admits to it whoever may see the thread, with a
 * pass it issued and spends itself, and drives it as the thread moves: the current version's
 * diagrams seed it, a new version starts it afresh, a verdict freezes it, an agent's wait lists the
 * agent in it, and closing the thread finishes it, and the store's alarm deletes it. Whoever's access to the thread
 * changes has their sockets in it closed with 4001, and is admitted anew with what they may now do,
 * or refused: by the owner's store, as the thread's audience changes, and through the workspace's
 * store, which alone knows who is in which group, as groups change and people leave. Whether a
 * thread's room is live is a flag on the thread (`room_live`), and nothing else keeps the rooms:
 * the store's erasure finishes those still live. A call that takes someone's access away, or ends a
 * room, and fails leaves what it owes on that flag (`RoomDebt`), as a finished room leaves its
 * deletion, and the store's alarm pays it (`roomsJob`). When a room has sockets to close, as their
 * credentials run out, is kept beside the threads (`room_ends`), and the alarm has it close them
 * then (`roomSocketsJob`).
 */

/**
 * A document a room starts from: a diagram block of the thread's version, numbered from 1 as notes
 * number blocks.
 */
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

/**
 * What a store calls on one of its threads' rooms: the room's upgrade, and its own calls (`Room`).
 */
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
	readonly closeEnded: () => Promise<void>;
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
 * What a store counts of a thread's room while a socket is being admitted to it
 * (`Rooms.admitting`): how many admissions are in flight on it, and how many times, since the first
 * of them began, the room moved and each person's access to it changed.
 */
interface Watched {
	admitting: number;
	moves: number;
	readonly people: Map<string, number>;
}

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
		/**
		 * Whether the thread's room is live: made for a socket, and not yet finished. A finished room
		 * owed its deletion isn't, so nothing calls it again: deleting it would abort the call.
		 */
		readonly live: (askId: string) => Effect.Effect<boolean>;
		/**
		 * Marks the thread's room live, as its first socket is admitted, unless it is finished and owed
		 * its deletion: answers whether it was marked.
		 */
		readonly mark: (askId: string) => Effect.Effect<boolean>;
		/**
		 * Those of the threads named whose rooms are live, owed a close or a finish or not; every one
		 * whose room is, given none. A finished room owed its deletion isn't live.
		 */
		readonly liveOf: (askIds?: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>>;
		/** Every thread whose room the store still holds: live, or finished and owed its deletion. */
		readonly held: Effect.Effect<ReadonlyArray<string>>;
		/**
		 * Writes on the thread's flag that its room is owed `debt`, as a call to it failed or it
		 * finished: a close is owed only by a room still live, and a finish or a deletion owed stays
		 * owed whatever is owed after it.
		 */
		readonly owe: (askId: string, debt: RoomDebt) => Effect.Effect<void>;
		/** The threads whose rooms are owed something, each with the most it is owed. */
		readonly debts: Effect.Effect<
			ReadonlyArray<{ readonly askId: string; readonly debt: RoomDebt }>
		>;
		/**
		 * Pays what the thread's room is owed, `debt`, by running `pay`, which answers whether its
		 * calls landed: once they did, and nothing was owed meanwhile, the flag says it is paid, a room
		 * owed a close live again, one owed a finish owed its deletion, and one deleted no longer
		 * live. Anything owed while `pay` ran
		 * stays owed, as it may be owed for a socket the room was handed after it ran what `pay` asked.
		 * Answers whether `pay` landed.
		 */
		readonly settle: <R>(
			askId: string,
			debt: RoomDebt,
			pay: Effect.Effect<boolean, never, R>,
		) => Effect.Effect<boolean, never, R>;
		/**
		 * Keeps that the thread's room has a socket to close at `at` (`closedAt`). Each such moment is
		 * kept on its own, so one kept as those before it are closed is never lost.
		 */
		readonly endsAt: (askId: string, at: number) => Effect.Effect<void>;
		/** The threads whose rooms have sockets to close by `by`. */
		readonly ending: (by: number) => Effect.Effect<ReadonlyArray<string>>;
		/** Forgets what the thread's room had to close by `by`, as it has. */
		readonly ended: (askId: string, by: number) => Effect.Effect<void>;
		/** When the next of the rooms has a socket to close, or null for none. */
		readonly nextEnd: Effect.Effect<number | null>;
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
				const asks = yield* AskStore;
				// The threads a socket is being admitted to, by their ids.
				const watched = new Map<string, Watched>();
				// How many times each thread's room was owed something while a debt of its is paid, by its
				// id.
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
					live: (askId) => asks.roomLive(askId),
					mark: (askId) => asks.markRoom(askId),
					liveOf: (askIds) => asks.liveRooms(askIds),
					held: asks.heldRooms,
					owe: (askId, debt) =>
						asks.oweRoom(askId, debt).pipe(
							Effect.andThen(
								Effect.sync(() => {
									const owed = owedWhilePaid.get(askId);

									if (owed !== undefined) {
										owedWhilePaid.set(askId, owed + 1);
									}
								}),
							),
						),
					debts: asks.roomDebts,
					endsAt: asks.roomEndsAt,
					ending: asks.roomsEnding,
					ended: asks.roomEnded,
					nextEnd: asks.nextRoomEnd,
					settle: (askId, debt, pay) =>
						Effect.gen(function* () {
							owedWhilePaid.set(askId, 0);
							const landed = yield* pay;

							if (landed && owedWhilePaid.get(askId) === 0) {
								yield* asks.paidRoom(askId, debt);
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
 * Writes that the thread's room has a socket to close at `at` (`Rooms.endsAt`), and has the store's
 * alarm see to it by then (`roomSocketsJob`), in one transaction, so a store reset as it commits finds
 * both.
 */
const ending = (askId: string, at: number) =>
	Effect.gen(function* () {
		const rooms = yield* Rooms;
		const host = yield* Host;
		yield* transaction(Effect.andThen(rooms.endsAt(askId, at), host.arm(ROOM_SOCKETS_JOB, at)));
	});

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
 * thread next moves, or someone is next admitted, which starts it afresh if it holds another
 * version (`seeded`).
 */
const onRoom = <A>(askId: string, message: string, call: (room: RoomCalls) => Promise<A>) =>
	Effect.asVoid(landed(askId, message, call));

/**
 * Writes that the thread's room is owed `debt` (`Rooms.owe`), and has the store's alarm pay it
 * (`roomsJob`) now, in one transaction, so a store reset as it commits finds both. A deletion owed
 * as the room finished is never paid in the call that finished it: the rooms job pays only what was
 * owed as it began, and runs first in the alarm, so a later job of it that finishes a room leaves
 * the deletion to the alarm's next run.
 */
const owing = (askId: string, debt: RoomDebt) =>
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

/**
 * A version judged takes no edit in its room (`freeze`), even one judged before the room opened.
 */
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
 * Makes the thread's room ready for a socket, as the thread stands: the room never reads the
 * thread. On its first, it is marked live before anything is asked of it, so whatever lands while
 * it is seeded reaches it, and the admission catches up with it once the room holds its socket
 * (`admitRoom`); then it is seeded with the diagrams of the version the thread is at, at revision 0
 * (`open`). Then, first or not, it is brought to the thread as it stands (`converged`), the agent
 * waiting on it among its peers. A room finished and owed its deletion, as its store's erasure began,
 * is called no more: it admits no one. Answers whether the room was made ready.
 */
const seeded = Effect.fnUntraced(function* (record: AskRecord) {
	const rooms = yield* Rooms;

	if (!(yield* rooms.live(record.id))) {
		if (!(yield* rooms.mark(record.id))) {
			return false;
		}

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

	return true;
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
 * whom it was issued to, until their socket ends at `until` (`SocketEnd`): their access is read
 * again, in the groups and at the number of their last removal they were read with as it was issued (`RoomPass`),
 * against the thread as it stands now (`permissionsOn`), so a pass issued before their access
 * changed admits them only to what they may do now. They must still see the thread, and may edit in
 * its room only if they may decide it. A thread gone or closed, or one they may no longer see,
 * admits no one: none, which the store answers as a pass it refuses. The room is made and seeded
 * before the first socket is handed over (`seeded`), and the upgrade handed to it as a request of
 * the store's own (`handedOver`). Run as the store's own person, who reads every thread it holds.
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
	until: SocketEnd,
) {
	return yield* (yield* Rooms).admitting(pass.askId, admitted(request, person, pass, until));
});

/** A socket's admission to a thread's room (`admitRoom`), its moves counted as it runs. */
const admitted = Effect.fnUntraced(function* (
	request: Request,
	person: string,
	pass: RoomPass,
	until: SocketEnd,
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
		until,
	};

	const handed = yield* Effect.gen(function* () {
		if (!(yield* seeded(record)) || hasEnded(until, yield* Clock.currentTimeMillis)) {
			return undefined;
		}

		// Before the room holds the socket, so that a store reset in between has it closed all the same.
		if (until !== null) {
			yield* ending(askId, closedAt(until));
		}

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

	if ((threadMoved || accessMoved) && !(yield* caughtUp(askId, reader, may.decide, accessMoved))) {
		return undefined;
	}

	return handed;
});

/**
 * What moved the thread's room, or `reader`'s access to it, while their socket was admitted to it,
 * caught up with once the room holds the socket: a thread closed or gone meanwhile has its room
 * finished, the socket's with it (`finishing`), unless the close finished it already (`roomClosed`):
 * then no call reaches the room, the admission is refused, and the room is owed its deletion, as
 * it was, or anew where the alarm deleted it meanwhile, as the admission's next call to it made it
 * afresh, empty: the alarm deletes it, the socket with it. One still open has its room brought to it as it now stands (`converged`), and their
 * sockets in it closed with 4001, to be admitted anew with what they may now do, or refused, when
 * their access changed (`accessMoved`), or what they may do with the thread as it now stands isn't
 * what they were admitted with (`canEdit`). A close that fails leaves the room owed one
 * (`dropping`), so the socket it holds is closed as the store's alarm pays it. Answers whether the
 * admission stands.
 */
const caughtUp = Effect.fnUntraced(function* (
	askId: string,
	reader: Reading,
	canEdit: boolean,
	accessMoved: boolean,
) {
	const found = yield* (yield* AskStore).find(askId);

	if (Option.isNone(found) || found.value.status === "closed") {
		if (!(yield* (yield* Rooms).live(askId))) {
			yield* owing(askId, "delete");

			return false;
		}

		yield* finishing(askId);

		return true;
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

	return true;
});

/**
 * The agent posted the thread's next version: its room starts afresh from that version's diagrams.
 */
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

/**
 * A verdict on the thread's `version` is in: its room takes no edit to that version from now on.
 */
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
 * Deletes a thread's room, which ends it whatever its state, its sockets with it. Answers whether
 * it was deleted. Only ever the store's alarm's call (`roomsJob`), in which nothing else calls the
 * room: deleting a facet aborts any call still running on it.
 */
const deleted = (askId: string) =>
	Effect.gen(function* () {
		const rooms = yield* Rooms;

		return yield* Effect.try(() => rooms.remove(askId)).pipe(
			Effect.as(true),
			Effect.catchCause((cause) =>
				Effect.as(Effect.logWarning("A thread's room couldn't be deleted", cause), false),
			),
		);
	}).pipe(Effect.annotateLogs({ event: EVENTS.roomUnmoved, "loopback.ask.id": askId }));

/**
 * Finishes a thread's room: every socket in it is closed (1000). Then it is owed its deletion, which
 * the store's alarm pays at once in a call of its own (`roomsJob`), never in this one, as the
 * room's finish is still running as its answer lands, and deleting the facet would abort it. When
 * the finish fails, it is owed the finish, which the alarm pays first.
 */
const finishing = (askId: string) =>
	Effect.gen(function* () {
		const done = yield* landed(askId, "A thread's room couldn't finish", (room) => room.finish());
		yield* owing(askId, done ? "delete" : "finish");
	});

/**
 * The thread closed, answered, dismissed, closed by its agent or expired: its room, if live, is
 * finished, and deleted by the store's alarm (`finishing`).
 */
export const roomClosed = Effect.fnUntraced(function* (askId: string) {
	const rooms = yield* Rooms;
	rooms.move(askId);

	if (yield* rooms.live(askId)) {
		yield* finishing(askId);
	}
});

/**
 * Every live room of the store's not yet finished, finished as its erasure begins, in a call of its
 * own before the one that erases it, which the core makes as the store's person: every socket in it
 * is closed (1000), and it is owed its deletion, as when its thread closes (`finishing`). A room that
 * can't finish is owed its finish, and the erasure ends it all the same (`deleteEveryRoom`). A store
 * that doesn't go with the removal numbered `removal`, its person being back, finishes none
 * (`IdentityStore.goesWith`). Safe to run again, finding them finished. Answers null, as JSON can.
 */
export const finishRooms = Effect.fn("Space.finishRooms")(function* (removal?: number) {
	if (yield* (yield* IdentityStore).goesWith(removal)) {
		yield* Effect.forEach(yield* (yield* Rooms).liveOf(), finishing, { discard: true });
	}

	return null;
});

/**
 * Every room of the store's that is finished and owed its deletion, deleted as the store's erasure
 * begins, before it stops taking calls (`Store.erase`). The platform gives a store that takes none 30
 * seconds, and a person's thousands of rooms could take longer, so what is left for that time is
 * only what this couldn't do. Each is paid as the store's alarm would pay it (`roomsJob`), and the
 * store's other calls run between them: one its thread is owed anew meanwhile stays owed. It takes only what was owed as it began, and never fails: a room it can't delete, or the lot
 * where it can't tell which they are, is logged and left to `deleteEveryRoom`.
 */
export const deleteFinishedRooms = Effect.gen(function* () {
	const rooms = yield* Rooms;
	const finished = (yield* rooms.debts).filter(({ debt }) => debt === "delete");

	for (const { askId, debt } of finished) {
		yield* rooms.settle(askId, debt, deleted(askId));
	}
}).pipe(
	Effect.catchCause((cause) =>
		Effect.logWarning(
			"A store couldn't delete its finished rooms before it was erased, so it deletes them as it is",
			cause,
		).pipe(Effect.annotateLogs({ event: EVENTS.roomUnmoved })),
	),
);

/**
 * Every room of the store's still live or owed, deleted as the store is erased, before its storage
 * goes: a room's sockets and storage are its own, which neither the store's closing of its own
 * sockets nor its `deleteAll` is sure to end. Those finished are gone by then
 * (`deleteFinishedRooms`), so it is what that left. None is called first: its finish ran in the store's
 * call before this one (`finishRooms`), and deleting a facet aborts any call to it still running.
 * Deleting it ends it whatever its state, so a room that couldn't finish is ended all the same. A
 * room that can't be deleted fails the erasure, once every other has been, as do live rooms that
 * can't be read: the erasure carries on past no room, and is run again. Their flags go with the
 * store's storage, so none is written.
 */
export const deleteEveryRoom = Effect.gen(function* () {
	const rooms = yield* Rooms;

	const ended = yield* Effect.forEach(yield* rooms.held, (askId) =>
		Effect.exit(
			Effect.sync(() => {
				rooms.remove(askId);
			}),
		),
	);

	for (const exit of ended) {
		yield* exit;
	}
});

/** The name of the store's alarm job that pays what its rooms are owed (`roomsJob`). */
const ROOMS_JOB = "rooms";

/**
 * Pays what a thread's room is owed (`RoomDebt`): a finish, by finishing it, which leaves it owed its
 * deletion, paid on the job's next run; a deletion, by deleting it (`deleted`), with no call to the
 * room in the same run; or a close, by closing every socket in it but its owner's.
 */
const paying = (askId: string, debt: RoomDebt) => {
	switch (debt) {
		case "finish":
			return landed(askId, "A thread's room couldn't finish", (room) => room.finish());
		case "delete":
			return deleted(askId);
		case "drop":
			return Effect.flatMap(askOwner, (owner) =>
				landed(
					askId,
					"A thread's room couldn't close the sockets of those its access changed for",
					(room) => room.dropAllBut(owner),
				),
			);
	}
};

/**
 * The rooms job: pays what each of the store's threads' rooms is owed (`RoomDebt`), as a call to it
 * failed or it finished, each on its own (`Rooms.settle`). It pays only what was owed as it began,
 * read once, and it is the first job the store's alarm runs, so it never deletes a room finished in
 * the same run, by itself or by a job after it: deleting a facet aborts a call still running on it.
 * It is due again at once while anything is owed as it ends, and not until asked once nothing is. A
 * room it couldn't pay stays owed, and is paid again 5 to 10 s on, the wait doubling with each run
 * in a row that left one unpaid, up to five minutes, the count kept with the store (`JobStreaks`)
 * so a restart carries it on. It runs as the store's own person, who sees every thread.
 */
export const roomsJob: AlarmJob<Rooms | JobStreaks | Host | Transactions> = {
	name: ROOMS_JOB,
	run: Effect.gen(function* () {
		const rooms = yield* Rooms;
		const streaks = yield* JobStreaks;
		const now = yield* Clock.currentTimeMillis;
		let unpaid = false;

		for (const { askId, debt } of yield* rooms.debts) {
			if (!(yield* rooms.settle(askId, debt, paying(askId, debt)))) {
				unpaid = true;
			}
		}

		if (unpaid) {
			const runs = (yield* streaks.of(ROOMS_JOB)).failed + 1;
			const dueAt = now + (yield* drawRetryAfter(runs));
			yield* streaks.keep(ROOMS_JOB, { failed: runs, refused: 0, dueAt });

			return dueAt;
		}

		yield* streaks.end(ROOMS_JOB);

		return (yield* rooms.debts).length > 0 ? now : null;
	}),
	next: Effect.gen(function* () {
		const owed = yield* (yield* Rooms).debts;

		if (owed.length === 0) {
			return null;
		}

		// A store that wakes is told when the job's last try put it off to, not that it is due now.
		return Math.max(
			yield* Clock.currentTimeMillis,
			(yield* (yield* JobStreaks).of(ROOMS_JOB)).dueAt,
		);
	}),
};

/** The name of the store's alarm job that closes its rooms' sockets that have ended. */
const ROOM_SOCKETS_JOB = "room-sockets";

/**
 * Has each live room close its sockets that have ended (`SocketEnd`), as the moment kept for them
 * comes (`Rooms.endsAt`), and is due again at the next that is kept. A room that couldn't is asked
 * again a while later, and the others are asked all the same. A room no longer live has none left.
 */
export const roomSocketsJob: AlarmJob<Rooms> = {
	name: ROOM_SOCKETS_JOB,
	run: Effect.gen(function* () {
		const rooms = yield* Rooms;
		const now = yield* Clock.currentTimeMillis;

		for (const askId of yield* rooms.ending(now)) {
			if (
				(yield* rooms.live(askId)) &&
				!(yield* landed(askId, "A thread's room couldn't close its sockets that ended", (room) =>
					room.closeEnded(),
				))
			) {
				yield* rooms.endsAt(askId, now + RETRY_AFTER_MS);
			}

			yield* rooms.ended(askId, now);
		}

		return yield* rooms.nextEnd;
	}),
	next: Effect.flatMap(Rooms, ({ nextEnd }) => nextEnd),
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
 * named it no longer names, when that is all it lost; or everyone but the owner, when it lost a
 * group or the workspace, whose members the owner's store doesn't know, or changed who may decide
 * it, which changes what everyone in it may do. An audience that only reaches more, as it did,
 * takes nothing from anyone, and closes nothing: those it now reaches join with a pass of their
 * own.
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
 * the workspace's store knows of, as a group they were in changed or their removal from the
 * workspace began (`leaveRoomsOf`), so each is admitted anew with what they may now do, or refused.
 * The store's own person is left as they are: nothing changes what they may do with their own
 * threads. A thread whose room isn't live has nothing to close. Safe to run again. Answers null, as
 * JSON can.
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
 * In the workspace's store: has each owner's store of the threads `shared` close the room sockets
 * `people` hold on them (`leaveRooms`), as many at once as `LEAVING`, called as each owner, so
 * whatever they may now do with those threads, each is admitted anew with it, or refused. An owner
 * among `people` is passed over for their own threads, and an owner whose store refuses as
 * `SpaceErasing`, as it is erased with its owner, holds no room. Every owner's store is tried, and
 * then it dies as the first that failed did, its sockets still open: a caller that must not carry
 * on past that, as a removal, fails with it; any other logs it.
 */
export const leaveRoomsOf = Effect.fnUntraced(function* (
	people: ReadonlyArray<string>,
	shared: ReadonlyArray<AskRef>,
) {
	const leaving = new Set(people);
	const owners = yield* Owners;

	yield* eachOwner(shared, leaving, LEAVING, (owner, ids) =>
		Effect.asVoid(
			owners.of(owner, { id: owner, groups: [], epoch: 0 }).leaveRooms([...leaving], ids),
		),
	);
});

/**
 * In the workspace's store: the leaves a group change owes as `people` leave it (`RoomLeave`), one
 * for each owner of the threads `shared`, those still open shared with the group: each owner's
 * store closes the room sockets `people` hold on its threads. An owner among `people` is owed one
 * all the same, as the others may have lost their access to the owner's threads by the group, and
 * its store leaves its own person as they are (`leaveRooms`).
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

/** When the first leave owed is due: never in the past, as an alarm can't be set for 0. */
const leavesDue = Effect.gen(function* () {
	const at = yield* (yield* RoomLeaves).nextDue;

	return at === null ? null : Math.max(at, yield* Clock.currentTimeMillis);
});

/**
 * The leaves job, in the workspace's store: delivers the leaves its group changes owe
 * (`RoomLeaves`) that are due, the oldest first, as many owners' stores at once as `LEAVING`, each
 * called as its owner to close the room sockets of the people its leave names on its threads
 * (`leaveRooms`), and forgets each once its store has taken it. One whose store refuses as
 * `SpaceErasing`, as it is erased with its owner, holds no room, and is taken. A leave an owner's
 * store didn't take, or didn't answer for in its time (`ANSWER_MS`), is logged, kept, and delivered
 * again 5 to 10 s on, its own wait doubling each time in a row up to five minutes, whatever becomes
 * of the others. Its count and its time are kept with it, so a store that restarts or sleeps
 * carries on where it was. The job is due when the first is.
 */
export const leavesJob: AlarmJob<RoomLeaves | Owners> = {
	name: LEAVES_JOB,
	run: Effect.gen(function* () {
		const leaves = yield* RoomLeaves;
		const owners = yield* Owners;
		const owed = yield* leaves.next(LEAVING, yield* Clock.currentTimeMillis);

		const tried = yield* Effect.forEach(
			owed,
			({ id, owner, people, askIds, attempts }) =>
				owners
					.of(owner, { id: owner, groups: [], epoch: 0 })
					.leaveRooms(people, askIds)
					.pipe(
						Effect.timeout(ANSWER_MS),
						Effect.andThen(leaves.done(id)),
						Effect.catchCause((cause) =>
							Effect.andThen(
								Effect.logWarning(
									"An owner's store didn't close the room sockets of people a group change moved, so it's asked again",
									cause,
								).pipe(Effect.annotateLogs({ event: EVENTS.roomsUnreached })),
								Effect.flatMap(Clock.currentTimeMillis, (now) =>
									Effect.flatMap(drawRetryAfter(attempts + 1), (wait) =>
										leaves.missed(id, attempts + 1, now + wait),
									),
								),
							),
						),
						// One whose miss can't be kept fails the job, once every other has been tried.
						Effect.exit,
					),
			{ concurrency: LEAVING },
		);

		for (const exit of tried) {
			yield* exit;
		}

		return yield* leavesDue;
	}),
	next: leavesDue,
};
