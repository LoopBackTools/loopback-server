import { Cause, Clock, Context, Effect, Layer, Option, Schema, Semaphore } from "effect";
import type { Entry } from "../../contract/schema.ts";
import { checkHolder } from "../../domain/claims.ts";
import { CursorAhead, ThreadNotFound } from "../../domain/errors.ts";
import type { Refusal } from "../../domain/errors.ts";
import { MAX_READ_PAGE } from "../../domain/limits.ts";
import { reasonsAt } from "../../domain/recipients.ts";
import { EVENTS } from "../../log/index.ts";
import { threadId, threadSeq } from "../../domain/rules.ts";
import { ENDED_CODE } from "../../rpc/types.ts";
import type { LiveInput } from "../../rpc/types.ts";
import { transaction } from "../storage.ts";
import type { Transactions } from "../storage.ts";
import { Entries, openEntries } from "./entries.ts";
import type { Filter } from "./entries.ts";
import { indexedOf, keptFilterOf, Keys } from "./keys.ts";
import { Host } from "./host.ts";
import { authorOf, Caller, Names, tokenHash } from "./names.ts";
import { Owed } from "./owed.ts";
import { Recipients } from "./projection.ts";
import { Threads } from "./threads.ts";

/**
 * A board's live sockets (docs/messages.md, "Following a board over MCP Events"): each follows the
 * board, or what `read`'s filters keep of it, for whoever opened it. It is answered its 101 as soon as
 * the board knows what it follows, and is sent the backlog after its cursor from then on, a frame at a
 * time, and then, after every write, what the write added that its filters keep, in frames of at most
 * `MAX_READ_PAGE` entries (`LiveFrame`). The board keeps what each follows in the socket's attachment,
 * so it can hibernate while they stay open.
 *
 * Following is watching: a socket keeps no name live, moves no name's cursor, and writes nothing, so
 * anyone who may read the board may open one, a person's own credential included. One opened `for` a
 * name acts as the name to find what reaches it, as a read for the name does, so it is an agent's;
 * it closes once the name's claim ends, as the name's waits do. Every socket closes once the
 * credential it was opened with runs out, at the board's alarm, and is sent nothing after; every
 * socket a person opened closes as they are removed, and every socket as the board is erased.
 *
 * What an agent wrote is opened outside every storage transaction, with an opener taken before it,
 * as a read opens its page (`openPage`), and a label filter's value is kept as its index on the
 * board's key (`keptLabel`), never as itself. A removed entry goes out as the `removed` entry that
 * says it went, which holds none of its text.
 *
 * The board sends to its sockets one frame at a time (`Lives`), a backlog's and a write's alike, each
 * from the cursor in the socket's attachment, so each socket is sent each entry once, in order,
 * whatever writes run meanwhile, and a write waits for no backlog but the frame being sent.
 */

/**
 * What a live socket follows, as the board keeps it in the socket's attachment: the socket's own id,
 * whose socket it is, the seq of the last entry it was sent or passed over, and `read`'s filters as
 * the board matches
 * them: the thread by its seq, the label as it keeps one (`keptLabel`), the author, and the name it
 * follows, at its claim's epoch, or none; and when the credential it was opened with runs out, or
 * never.
 */
const Follow = Schema.Struct({
	id: Schema.String,
	person: Schema.String,
	sent: Schema.Number,
	thread: Schema.NullOr(Schema.Number),
	label: Schema.NullOr(Schema.String),
	author: Schema.NullOr(Schema.String),
	name: Schema.NullOr(Schema.String),
	epoch: Schema.Number,
	until: Schema.NullOr(Schema.Number),
	/** The revision of the contract its opener reads; absent from one opened before it was kept. */
	reads: Schema.optionalKey(Schema.Number),
});

type Follow = typeof Follow.Type;

/** The tag every live socket is accepted under. */
const LIVE_TAG = "live";

/** What following the board needs of it. */
export type LiveServices =
	| Entries
	| Threads
	| Names
	| Host
	| Keys
	| Transactions
	| Recipients
	| Owed;

/** A board's live sockets as its operations reach them. */
export class Following extends Context.Service<
	Following,
	{
		/**
		 * Opens a live socket for the caller, following what `input` names, until `until`, when the
		 * caller's credential runs out, if it does, and answers its 101: a read for a name it acts as is
		 * refused as a read is (`authorOf`), and so are a thread the board doesn't have and a cursor
		 * beyond the head.
		 */
		readonly open: (
			input: LiveInput,
			until: number | undefined,
		) => Effect.Effect<Response, Refusal, OpenServices>;
		/**
		 * Sends every live socket what was written since it was last sent anything, that its filters
		 * keep, and closes each that follows a name whose claim has ended, or whose credential has run
		 * out.
		 */
		readonly push: Effect.Effect<void, never, LiveServices>;
		/**
		 * Closes every live socket whose credential has run out by `now`, and answers when the next of
		 * the others' does, or none, for the board's alarm.
		 */
		readonly expire: (now: number) => Effect.Effect<number | null>;
		/** Closes every live socket the person `person` opened: they were removed. */
		readonly leave: (person: string) => Effect.Effect<void>;
	}
>()("loopback/messages/Following") {}

/** What opening a socket needs: who opens it, beside what following needs. */
type OpenServices = LiveServices | Caller;

/**
 * Closes a socket. One closing or closed already, as the board's erasure closes every socket, is left
 * as it is, as `close` leaves it.
 */
const closing = (socket: WebSocket, code: number, reason: string) => {
	socket.close(code, reason);
};

/**
 * The close code a live socket that refused a frame while open is closed with: 1011, as the fault is the
 * server's own (RFC 6455, section 7.4.1). 1009 would tell the client that it sent too much.
 */
const SEND_REFUSED = 1011;

/**
 * Sends a live socket a frame. One no longer open misses it. One still open that refuses it, as the
 * platform refuses a message too large to take, would stay open having missed it: the refusal is
 * logged, and the socket closed with `SEND_REFUSED`, so its client reconnects, as the server's inbox
 * sockets are (packages/server/src/core/space/sockets.ts).
 */
const sendFrame = (socket: WebSocket, frame: string) =>
	Effect.suspend(() => {
		if (socket.readyState !== WebSocket.READY_STATE_OPEN) {
			return Effect.void;
		}

		try {
			socket.send(frame);

			return Effect.void;
		} catch (error) {
			closing(socket, SEND_REFUSED, "A frame couldn't be sent.");

			return Effect.logError(
				"A board's live socket refused a frame, so it's closed",
				Cause.die(error),
			).pipe(
				Effect.annotateLogs({ event: EVENTS.frameRefused, "loopback.frame.chars": frame.length }),
			);
		}
	});

/** Whether the credential a socket was opened with has run out by `now`. */
const ranOut = ({ until }: Follow, now: number) => until !== null && until <= now;

/** Why a socket whose credential has run out is closed. */
const RAN_OUT = "The credential the socket was opened with has run out.";

/** Whether the claim a socket follows a name at still holds, for its own person, as a read's would. */
const claimHolds = ({ name, epoch, person }: Follow) =>
	name === null
		? Effect.succeed(true)
		: Effect.gen(function* () {
				const state = yield* (yield* Names).find(name);

				return yield* Effect.isSuccess(
					checkHolder(
						Option.getOrUndefined(state),
						{ epoch, person },
						person,
						yield* Clock.currentTimeMillis,
						(yield* Host).lease,
					),
				);
			});

/**
 * Sends `socket` a frame of what `follow` keeps after its cursor, at most `MAX_READ_PAGE` entries,
 * read in a transaction of its own and opened after it, and answers what it follows now, its cursor
 * at the last entry sent, or at the head once nothing more is there, so what its filters left out is
 * not looked at again, and whether more is there. A socket that is closing misses the frame.
 */
const frameTo = (socket: WebSocket, follow: Follow) =>
	Effect.gen(function* () {
		const entries = yield* Entries;
		const open = yield* (yield* Keys).opener;

		const read = yield* transaction(
			Effect.gen(function* () {
				const head = yield* entries.head;
				const reads = follow.reads ?? 1;

				// A watch over a name moves at most to the lesser of the head and the checkpoint, so it
				// never passes an entry whose recipients the catch-up hasn't written yet.
				const reached =
					follow.name === null ? head : Math.min(head, yield* (yield* Recipients).checkpoint);

				const filter: Filter = {
					after: follow.sent,
					thread: follow.thread ?? undefined,
					label: follow.label === null ? undefined : indexedOf(follow.label),
					author: follow.author ?? undefined,
					reads,
				};

				const found = yield* entries.page(
					follow.name === null
						? filter
						: {
								...filter,
								recipients: { name: follow.name, reasons: reasonsAt(reads), keep: "watch" },
								upTo: reached,
							},
					MAX_READ_PAGE,
				);

				return { found, head: reached };
			}),
		);

		const opened: ReadonlyArray<Entry> = yield* openEntries(read.found.rows, open);
		const last = read.found.rows.at(-1)?.seq;

		if (opened.length > 0) {
			yield* sendFrame(
				socket,
				JSON.stringify({ type: "entries", entries: opened, head: read.head }),
			);
		}

		const { more } = read.found;
		const sent = more && last !== undefined ? last : Math.max(follow.sent, read.head);

		return { follow: { ...follow, sent }, more };
	});

/** Sends `socket` what `follow` keeps after its cursor, a frame at a time (`frameTo`), up to the head. */
const sendTo = (socket: WebSocket, follow: Follow) =>
	Effect.gen(function* () {
		let now = yield* frameTo(socket, follow);

		while (now.more) {
			now = yield* frameTo(socket, now.follow);
		}

		return now.follow;
	});

/**
 * A board's live sockets: the sockets it accepts for whoever follows it, and the one permit every
 * frame sent to them takes, a backlog's and a write's alike, so each socket is sent each entry once,
 * in order. A socket whose backlog is still being sent is the backlog's to send to (`#draining`): a
 * write's push passes it over, and its backlog's next frame reads on to what the write added.
 */
export class Lives {
	readonly #ctx: DurableObjectState;
	readonly #sending = Semaphore.makeUnsafe(1);
	/**
	 * The ids of the sockets whose backlog is still being sent, in the board's memory alone, as what
	 * sends it is: one the board was evicted from is sent all it missed by the next write's push.
	 */
	readonly #draining = new Set<string>();
	/** The live sockets as the board's operations reach them (`Following`). */
	readonly layer: Layer.Layer<Following>;

	constructor(ctx: DurableObjectState) {
		this.#ctx = ctx;

		this.layer = Layer.succeed(
			Following,
			Following.of({
				open: (input, until) => this.#sending.withPermit(this.#open(input, until)),
				push: this.#sending.withPermit(this.#push()),
				expire: (now) =>
					Effect.sync(() => {
						let next: number | null = null;

						for (const { socket, follow } of this.#follows()) {
							if (ranOut(follow, now)) {
								closing(socket, ENDED_CODE, RAN_OUT);
							} else if (follow.until !== null) {
								next = Math.min(next ?? follow.until, follow.until);
							}
						}

						return next;
					}),
				leave: (person) =>
					Effect.sync(() => {
						for (const { socket, follow } of this.#follows()) {
							if (follow.person === person) {
								closing(socket, ENDED_CODE, "The person was removed.");
							}
						}
					}),
			}),
		);
	}

	/**
	 * Opens a socket following what `input` names, and answers its 101 as soon as what it follows is
	 * kept in its attachment: its backlog is sent after, a frame at a time (`#drain`). It is accepted,
	 * and kept as its caller's, before anything is checked, so a removal of its person meanwhile
	 * closes it either way; a refused one is closed again, and answers nothing but its refusal.
	 */
	readonly #open = Effect.fn("Board.openLive")(
		{ self: this },
		function* (this: Lives, input: LiveInput, until: number | undefined) {
			const { person, reads } = yield* Caller;

			const thread = input.thread === undefined ? null : yield* threadSeq(input.thread);
			const label = yield* keptFilterOf(input.label);
			const held = input.for === undefined ? undefined : yield* tokenHash(input.for);
			const entries = yield* Entries;

			const { 0: client, 1: server } = new WebSocketPair();
			this.#ctx.acceptWebSocket(server, [LIVE_TAG]);

			const provisional: Follow = {
				id: crypto.randomUUID(),
				person: person.id,
				sent: input.after ?? 0,
				thread,
				label,
				author: input.author ?? null,
				name: null,
				epoch: 0,
				until: until ?? null,
				reads,
			};

			server.serializeAttachment(provisional);

			const opened = Effect.gen(function* () {
				const follow = yield* transaction(
					Effect.gen(function* () {
						const head = yield* entries.head;
						const reached = Math.min(head, yield* (yield* Recipients).checkpoint);

						// A watch over a name with no cursor starts just before its oldest owed row, or at the
						// lesser of the head and the checkpoint when nothing is owed.
						const reader =
							held === undefined
								? undefined
								: yield* Effect.flatMap(authorOf(held), ({ name, state }) =>
										Effect.map(
											Effect.flatMap(Owed, (owed) => owed.oldest(name, reads)),
											(oldest) => ({
												name,
												epoch: state.epoch,
												cursor: oldest ?? reached,
											}),
										),
									);

						if (thread !== null && Option.isNone(yield* (yield* Threads).find(thread))) {
							return yield* new ThreadNotFound({ thread: threadId(thread) });
						}

						const after = input.after ?? reader?.cursor ?? 0;

						if (after > head) {
							return yield* new CursorAhead({ head });
						}

						const following: Follow = {
							...provisional,
							sent: after,
							name: reader?.name ?? null,
							epoch: reader?.epoch ?? 0,
						};

						return following;
					}),
				);

				server.serializeAttachment(follow);

				// The board's alarm closes it once its credential runs out.
				if (until !== undefined) {
					yield* (yield* Host).arm(until);
				}
			});

			yield* opened.pipe(
				Effect.onError(() =>
					Effect.sync(() => closing(server, 1011, "The live socket wasn't opened.")),
				),
			);

			// Its backlog is the drain's from now: it sends the first frame once this open lets go of the
			// permit, with the 101 on its way.
			this.#draining.add(provisional.id);
			yield* Effect.forkDetach(this.#drain(server, provisional.id));

			return new Response(null, { status: 101, webSocket: client });
		},
	);

	/**
	 * Sends the socket `socket`, whose id is `id`, its backlog, a frame at a time, each under the
	 * permit (`#frame`), until it has caught up with the head: a write meanwhile waits for one frame,
	 * never the whole backlog. One that couldn't be sent is logged once, here, and its socket closed,
	 * so its client opens another from where it got to.
	 */
	readonly #drain = Effect.fn("Board.drainLive")(
		{ self: this },
		function* (this: Lives, socket: WebSocket, id: string) {
			let more = true;

			while (more) {
				more = yield* this.#sending.withPermit(this.#frame(socket, id));
			}
		},
		(effect, socket, id) =>
			effect.pipe(
				Effect.catchCause((cause) =>
					Effect.andThen(
						Effect.sync(() => {
							this.#draining.delete(id);
							closing(socket, 1011, "The live socket's backlog couldn't be sent.");
						}),
						Effect.logError("A board couldn't send a live socket its backlog", cause).pipe(
							Effect.annotateLogs({ event: EVENTS.liveFailed }),
						),
					),
				),
			),
	);

	/**
	 * Sends the socket `socket`, whose id is `id`, the next frame of its backlog, from the cursor in
	 * its attachment (`frameTo`), and answers whether more is to come. Once nothing more is, it is no
	 * longer the drain's, in the same turn of the permit, so the next write's push sends to it. A
	 * socket that has closed is sent nothing more.
	 */
	readonly #frame = Effect.fn("Board.frameLive")(
		{ self: this },
		function* (this: Lives, socket: WebSocket, id: string) {
			const follow = this.#follows().find(({ follow: { id: each } }) => each === id)?.follow;

			if (follow === undefined) {
				this.#draining.delete(id);

				return false;
			}

			const { follow: next, more } = yield* frameTo(socket, follow);

			if (next.sent !== follow.sent) {
				socket.serializeAttachment(next);
			}

			if (!more) {
				this.#draining.delete(id);
			}

			return more;
		},
	);

	/**
	 * Sends each open socket what was written since its cursor, as `sendTo` does, and closes each that
	 * follows a name whose claim has ended, or whose credential has run out. A socket whose backlog is
	 * still being sent is sent nothing here: its backlog's next frame reads on to what was written.
	 * Nothing is read on a board with no socket open.
	 */
	readonly #push = Effect.fn("Board.pushLive")({ self: this }, function* (this: Lives) {
		const now = yield* Clock.currentTimeMillis;

		for (const { socket, follow } of this.#follows()) {
			if (ranOut(follow, now)) {
				closing(socket, ENDED_CODE, RAN_OUT);
				continue;
			}

			if (!(yield* claimHolds(follow))) {
				closing(socket, ENDED_CODE, "The name's claim ended.");
				continue;
			}

			if (this.#draining.has(follow.id)) {
				continue;
			}

			const sent = yield* sendTo(socket, follow);

			if (sent.sent !== follow.sent) {
				socket.serializeAttachment(sent);
			}
		}
	});

	/**
	 * Every live socket open on the board, with what it follows. One closing, or whose attachment isn't
	 * a socket's the board accepted, follows nothing.
	 */
	#follows() {
		return this.#ctx
			.getWebSockets(LIVE_TAG)
			.filter((socket) => socket.readyState === WebSocket.READY_STATE_OPEN)
			.flatMap((socket) =>
				Option.match(Schema.decodeUnknownOption(Follow)(socket.deserializeAttachment()), {
					onNone: () => [],
					onSome: (follow) => [{ socket, follow }],
				}),
			);
	}
}
