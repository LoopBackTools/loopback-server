/**
 * COPIED from @loopbacktools/server 0.8.7: the wait sockets of packages/server/src/core/space/waits.ts
 * and the waiter of packages/server/src/core/spaces.ts. It stays a copy until the plumbing both products
 * share is extracted (docs/messages.md, "The order", step 4), which merges it back. Since 0.10.0 the
 * copy diverges on purpose: no take-back of a cancelled call, held waits timed from the call's arrival
 * and held at most 50 s, and a held wait returning on a page that is replaced or reports.
 */
import { openSocket } from "@loopbacktools/server/restart";
import { waitUntil } from "cloudflare:workers";
import { Context, Data, Effect, Exit, Layer, Option, Queue, Schema, Scope } from "effect";
import type { Page } from "../contract/schema.ts";
import type { Refusal } from "../domain/errors.ts";
import { EVENTS } from "../log/index.ts";
import { DEPARTURES, ENDED_CODE } from "../rpc/types.ts";
import type { Departed, Wait } from "../rpc/types.ts";

/**
 * How an agent waits on a board (docs/messages.md, "Waking"). The board's side: each wait is a
 * socket the board accepts, tagged by the name it waits as, which keeps what it waits for in its
 * attachment, so the board can hibernate while it waits and still know, as it wakes for a write,
 * whom the write wakes. The core's side: the socket it opens to the board for a waiting agent, and
 * the loops that hold it, as a blocking call (`holdWait`) or as one check of a task (`holdCheck`).
 *
 * The loops are copied too, from the same commit: `holdWait` from `replyTo`, and `holdCheck` from
 * `heldTask`, of packages/server/src/core/agent.ts. Adapted from the server's: a board wakes a wait
 * with `WAKE_FRAME`, where a store sends its reply frame, and ends the waits of a claim that has
 * ended, or of a person removed, by closing them with `ENDED_CODE`, which no wait opened again for
 * it gets past. A check held on a task its caller cancels is woken by its wait tag
 * (`Waiting.wakeAs`), as the server's store wakes a cancelled task's check. A check's socket kept
 * open past its answer isn't copied yet.
 */

/**
 * What a wait waits for, as its board keeps it in the socket's attachment and the core names it in
 * the socket's request (`waitRequest`): the name it waits as, at its claim's epoch, or none for a
 * wait on everything, which no claim holds; the person whose wait it is; the cursor after which an
 * entry wakes it; whether anything written to the board does, or only what reaches the name; and the
 * label the entry's thread must carry, if any: `key`, or `key=` and the index of the value, as the
 * board keeps a label's value (`keptLabel` in src/core/board/keys.ts), never the value itself.
 */
export const WaitFor = Schema.Struct({
	name: Schema.NullOr(Schema.String),
	epoch: Schema.Number,
	person: Schema.String,
	after: Schema.Number,
	everything: Schema.Boolean,
	label: Schema.NullOr(Schema.String),
	/** The id of the r2 wait this is, held or a task, which a newer wait of its holder replaces. */
	openCall: Schema.optionalKey(Schema.String),
	/** Whether it passed `ack`, and whether the board knew it: its form. Absent when it passed none. */
	passedAck: Schema.optionalKey(Schema.Literals(["known", "unknown"])),
	/** The revision of the contract its caller reads, as `BoardEnvelope.reads`: absent, it is 1. */
	reads: Schema.optionalKey(Schema.Number),
});

export type WaitFor = typeof WaitFor.Type;

/** Where a board takes a wait: `/wait`, with what it waits for in the query (`waitRequest`). */
export const WAIT_PATH = "/wait";

/** What a board sends a wait something it waits for was written. */
export const WAKE_FRAME = "wake";

/** The tag every wait socket is accepted under. */
const WAIT_TAG = "wait";

/** The tag a wait socket is also accepted under: its name's, or `wait:*` for a wait as no name. */
const waitTag = (name: string | null) => `wait:${name ?? "*"}`;

/**
 * The upgrade that opens a wait on a board, its query naming what it waits for, as the board reads
 * it back (`waitForOf`): `name` and `epoch` for a wait as a name, `person`, `after`, `everything`,
 * `0` or `1`, and `label`, if any.
 */
export const waitRequest = (waitFor: WaitFor): Request => {
	const url = new URL(WAIT_PATH, "http://board");

	if (waitFor.name !== null) {
		url.searchParams.set("name", waitFor.name);
		url.searchParams.set("epoch", String(waitFor.epoch));
	}

	url.searchParams.set("person", waitFor.person);
	url.searchParams.set("after", String(waitFor.after));
	url.searchParams.set("everything", waitFor.everything ? "1" : "0");

	if (waitFor.label !== null) {
		url.searchParams.set("label", waitFor.label);
	}

	if (waitFor.openCall !== undefined) {
		url.searchParams.set("openCall", waitFor.openCall);
	}

	if (waitFor.passedAck !== undefined) {
		url.searchParams.set("passedAck", waitFor.passedAck);
	}

	if (waitFor.reads !== undefined) {
		url.searchParams.set("reads", String(waitFor.reads));
	}

	return new Request(url, { headers: { Upgrade: "websocket" } });
};

/** A count in a wait's query: a whole number, written as digits alone. */
const Count = Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));

/** A wait's query, as `waitRequest` writes it. */
const WaitQuery = Schema.Struct({
	name: Schema.optionalKey(Schema.String),
	epoch: Schema.optionalKey(Count),
	person: Schema.String,
	after: Count,
	everything: Schema.Literals(["0", "1"]),
	label: Schema.optionalKey(Schema.String),
	openCall: Schema.optionalKey(Schema.String),
	passedAck: Schema.optionalKey(Schema.Literals(["known", "unknown"])),
	reads: Schema.optionalKey(Count),
});

/**
 * What the wait a board is asked for waits for, read from its request's query; none for a query
 * `waitRequest` wouldn't write, as one naming a name without its epoch.
 */
export const waitForOf = (url: URL): Option.Option<WaitFor> =>
	Option.flatMap(
		Schema.decodeUnknownOption(WaitQuery)(Object.fromEntries(url.searchParams)),
		({ name, epoch, person, after, everything, label, openCall, passedAck, reads }) => {
			if ((name === undefined) !== (epoch === undefined)) {
				return Option.none();
			}

			const waits: WaitFor = {
				name: name ?? null,
				epoch: epoch ?? 0,
				person,
				after,
				everything: everything === "1",
				label: label ?? null,
			};

			const opened: WaitFor = openCall === undefined ? waits : { ...waits, openCall };
			const passed: WaitFor = passedAck === undefined ? opened : { ...opened, passedAck };

			return Option.some(reads === undefined ? passed : { ...passed, reads });
		},
	);

/**
 * A board's waits as its operations reach them: what wakes them, what ends them, and whether a name
 * has one open, as the server's stores' `Waiting` gives theirs
 * (packages/server/src/core/space/services.ts).
 */
export class Waiting extends Context.Service<
	Waiting,
	{
		/**
		 * Wakes every open wait that `matches` holds of: something it waits for was written. Nothing is
		 * asked of a board with no wait open.
		 */
		readonly wake: <R>(
			matches: (waitFor: WaitFor) => Effect.Effect<boolean, never, R>,
		) => Effect.Effect<void, never, R>;
		/**
		 * Wakes every wait open as the name `name`, or as none for `null`, by its tag, asking nothing of
		 * what it waits for: each looks again, as a check of a task its caller just cancelled must, to
		 * answer it cancelled. A wait that finds nothing new waits on.
		 */
		readonly wakeAs: (name: string | null) => Effect.Effect<void>;
		/** Ends every wait open as the name `name`: its holder's claim ended. */
		readonly end: (name: string) => Effect.Effect<void>;
		/** Ends every wait the person `person` opened, as a name or as none: they were removed. */
		readonly leave: (person: string) => Effect.Effect<void>;
		/** Whether a wait is open as the name `name`, which keeps the name heard from. */
		readonly waiting: (name: string) => Effect.Effect<boolean>;
	}
>()("loopback/messages/Waiting") {}

/** What a wait's opening found: its claim ended, something it waits for there already, or neither. */
export type Opening = "ended" | "matched" | "waiting";

/**
 * Closes a socket. One closing or closed already, as the board's erasure closes every socket, is left
 * as it is, as `close` leaves it.
 */
const closing = (socket: WebSocket, code: number, reason: string) => {
	socket.close(code, reason);
};

/**
 * A board's waits: the sockets of the agents waiting on it. While it holds nothing but wait sockets it
 * can hibernate: a write wakes it, and it wakes the waits the write matches.
 */
export class Waits {
	readonly #ctx: DurableObjectState;
	/** The waits as the board's operations reach them (`Waiting`). */
	readonly layer: Layer.Layer<Waiting>;

	constructor(ctx: DurableObjectState) {
		this.#ctx = ctx;

		this.layer = Layer.succeed(
			Waiting,
			Waiting.of({
				wake: (matches) => this.#wake(matches),
				wakeAs: (name) =>
					Effect.sync(() => {
						// One no longer open misses the frame; its check finds the task as it stands.
						for (const socket of this.#open(waitTag(name))) {
							if (socket.readyState === WebSocket.READY_STATE_OPEN) {
								socket.send(WAKE_FRAME);
							}
						}
					}),
				end: (name) =>
					Effect.sync(() => {
						for (const socket of this.#open(waitTag(name))) {
							closing(socket, ENDED_CODE, "The name's claim ended.");
						}
					}),
				leave: (person) =>
					Effect.sync(() => {
						for (const { socket, waitFor } of this.#waits()) {
							if (waitFor.person === person) {
								closing(socket, ENDED_CODE, "The person was removed.");
							}
						}
					}),
				waiting: (name) => Effect.sync(() => this.#open(waitTag(name)).length > 0),
			}),
		);
	}

	/**
	 * Accepts an agent's wait, tagged with its name before it is checked, so a claim that ends
	 * meanwhile ends it either way. `opening` checks it: one whose claim has ended already is closed
	 * as ended, and refused 409, and one whose match is already there is woken at once.
	 */
	accept<E, R>(waitFor: WaitFor, opening: Effect.Effect<Opening, E, R>) {
		return Effect.gen({ self: this }, function* () {
			const { 0: client, 1: server } = new WebSocketPair();
			this.#ctx.acceptWebSocket(server, [WAIT_TAG, waitTag(waitFor.name)]);
			server.serializeAttachment(waitFor);

			const opened = yield* opening.pipe(
				Effect.onError(() => Effect.sync(() => closing(server, 1011, "No wait was started."))),
			);

			if (opened === "ended") {
				closing(server, ENDED_CODE, "The wait's claim has ended.");

				return new Response("The wait's claim has ended.", { status: 409 });
			}

			if (opened === "matched") {
				server.send(WAKE_FRAME);
			}

			return new Response(null, { status: 101, webSocket: client });
		});
	}

	/** The sockets open under `tag`. One closing is no longer counted. */
	#open(tag: string): Array<WebSocket> {
		return this.#ctx
			.getWebSockets(tag)
			.filter((socket) => socket.readyState === WebSocket.READY_STATE_OPEN);
	}

	/**
	 * Every wait open on the board, with what it waits for. A socket whose attachment isn't a wait's,
	 * as none a board accepted, waits for nothing.
	 */
	#waits() {
		return this.#open(WAIT_TAG).flatMap((socket) =>
			Option.match(Schema.decodeUnknownOption(WaitFor)(socket.deserializeAttachment()), {
				// One that doesn't decode is closed so its core opens it again, on this board's terms.
				onNone: () => {
					closing(socket, 1012, "The wait's attachment can't be read.");

					return [];
				},
				onSome: (waitFor) => [{ socket, waitFor }],
			}),
		);
	}

	/** Sends each open wait `matches` holds of the wake frame: its call looks, and takes what came. */
	#wake<R>(matches: (waitFor: WaitFor) => Effect.Effect<boolean, never, R>) {
		return Effect.gen({ self: this }, function* () {
			for (const { socket, waitFor } of this.#waits()) {
				// One no longer open misses the frame; its agent's next wait finds what came.
				if ((yield* matches(waitFor)) && socket.readyState === WebSocket.READY_STATE_OPEN) {
					socket.send(WAKE_FRAME);
				}
			}
		});
	}
}

/** A board that could not take a wait just now: restarting onto new code, or unreachable. */
export class WaitUnavailable extends Data.TaggedError("WaitUnavailable")<{
	readonly cause: unknown;
}> {}

/** A board that refused a wait as it opened: its claim had ended (`ENDED_CODE`). */
export class WaitEnded extends Data.TaggedError("WaitEnded") {}

/** An agent's wait, open on its board. */
export interface Waiter {
	/**
	 * What the board says next: something the wait waits for was written, the board ended the wait,
	 * or its socket closed under it.
	 */
	readonly next: Effect.Effect<"wake" | "ended" | "closed">;
	/** Keeps the connection alive. The board's auto-response answers it without waking the board. */
	readonly ping: Effect.Effect<void>;
}

/**
 * Opens an agent's wait on its board, `fetch` being the board's, closed when its scope closes.
 * Opening is given up as `openSocket` gives it up, after `within` ms at the latest. The board can
 * hibernate while the wait is open, and wakes it when something it waits for is written. A board that
 * refuses it as ended fails it `WaitEnded`, one that can't take it now `WaitUnavailable`, and one that
 * refuses it for any other reason, a fault in the request, dies, saying its status alone. A refusal's
 * body is read, so its response is done with.
 */
export const openWait = Effect.fn("Waiting.openWait")(function* (
	fetch: (request: Request) => Promise<Response>,
	waitFor: WaitFor,
	within: number,
) {
	const opened = yield* Effect.acquireRelease(
		Effect.gen(function* () {
			const response = yield* openSocket(
				() => fetch(waitRequest(waitFor)),
				(cause) => new WaitUnavailable({ cause }),
				waitUntil,
				within,
			);

			const socket = response.webSocket;

			if (response.status !== 101 || socket === null) {
				yield* Effect.tryPromise(() => response.text()).pipe(Effect.ignore);

				if (response.status === 409) {
					return yield* new WaitEnded();
				}

				if (response.status >= 500 || response.status === 101) {
					return yield* new WaitUnavailable({ cause: `HTTP ${response.status}` });
				}

				return yield* Effect.die(new Error(`A board refused a wait: HTTP ${response.status}.`));
			}

			// Listening before accepting, so a wake frame sent at once is not missed.
			const said = yield* Queue.unbounded<"wake" | "ended" | "closed">();
			socket.addEventListener("message", (event) => {
				if (event.data === WAKE_FRAME) {
					Queue.offerUnsafe(said, "wake");
				}
			});
			socket.addEventListener("close", (event) =>
				Queue.offerUnsafe(said, event.code === ENDED_CODE ? "ended" : "closed"),
			);
			socket.addEventListener("error", () => Queue.offerUnsafe(said, "closed"));
			socket.accept();

			return { socket, said };
		}),
		({ socket }) => Effect.sync(() => closing(socket, 1000, "The agent stopped waiting.")),
	);

	const waiter: Waiter = {
		next: Queue.take(opened.said),
		// One no longer open isn't pinged: `next` says it closed.
		ping: Effect.sync(() => {
			if (opened.socket.readyState === WebSocket.READY_STATE_OPEN) {
				opened.socket.send("ping");
			}
		}),
	};

	return waiter;
});

/**
 * The caller's progress callback rejected: its client has gone, and no one is waiting any more. It
 * says at which lap, whether what came was about to be handed over, and what the callback said.
 */
class CallerLeft extends Data.TaggedError("CallerLeft")<{
	readonly cause: unknown;
	readonly lap: number;
	readonly handingOver: boolean;
}> {}

/** Whether a key is one of the departures' own. */
const isDeparted = (key: string): key is Departed => Object.hasOwn(DEPARTURES, key);

/**
 * What told the core its caller had gone: the edge's departure that its callback's rejection names
 * (`DEPARTURES`), or else a callback that refused for some other reason. A rejection's message is
 * compared with the departures' fixed texts, and never written.
 */
const departureOf = (cause: unknown): Departed | "refused" => {
	const said = cause instanceof Error ? cause.message : undefined;

	const named = Object.keys(DEPARTURES).find(
		(key): key is Departed => isDeparted(key) && DEPARTURES[key] === said,
	);

	return named ?? "refused";
};

/**
 * Notes that the caller of a wait left, once, as a fact: a departure, not a fault. It names the lap,
 * whether what came was about to be handed over, and what told the core the caller had gone, which
 * says all the callback's rejection would: it holds no failure. Nothing of the person or what their
 * agents wrote, nor what the callback said.
 */
const noteLeft = (left: CallerLeft) =>
	Effect.logInfo("A caller left its wait").pipe(
		Effect.annotateLogs({
			event: EVENTS.callerLeft,
			"loopback.lap": left.lap,
			"loopback.handing_over": left.handingOver,
			"loopback.departure": departureOf(left.cause),
		}),
	);

/**
 * The longest pause between two tries at opening a wait's socket again, in ms, before its jitter makes
 * it up to half as long again. The caller is told before each that the call is alive.
 */
const PAUSE_AT_MOST_MS = 5000;

/**
 * The longest a held wait or a check is held, whatever its wait allows: a client gives up on a
 * request after 60 s without its answer's first byte, so an edge that passed a longer budget is held
 * to this.
 */
export const HOLD_AT_MOST_MS = 50_000;

/**
 * What a held wait keeps back from its hold for its last look and its answer's way back to the edge,
 * so a wait timed from the call's arrival is answered before its end, not just after it.
 */
const LAST_LOOK_MS = 1000;

/**
 * What a held wait looks at and how it waits, given by the core for one wait: `open` opens its
 * socket on the board, within the ms it is given, `look` asks the board what the wait has now, handing
 * it over, and `ended` is what a wait the board ended answers.
 */
export interface Holding<R> {
	readonly open: (
		within: number,
	) => Effect.Effect<Waiter, WaitUnavailable | WaitEnded, Scope.Scope>;
	readonly look: Effect.Effect<Page, Refusal, R>;
	readonly ended: Effect.Effect<Page, Refusal, R>;
	/** The cursor the wait waits after: the head of an answer the board wasn't asked for. */
	readonly after: number;
}

/** Whether a held wait answers a page now: one that shows entries, was replaced, or reports. */
export const answers = (page: Page): boolean =>
	page.entries.length > 0 || page.replaced === true || (page.reported ?? 0) > 0;

/**
 * What a wait is answered whose caller has gone, or whose board is away as its time runs out: nothing,
 * at the cursor it waited after.
 */
const nothingAfter = (after: number): Page => ({
	entries: [],
	threads: [],
	head: after,
	more: false,
});

/**
 * Waits until something the wait waits for is written, and takes it. The wait is a socket to the
 * board, which can sleep meanwhile: it wakes the socket when something the wait waits for is
 * written. Every lap the wait pings the socket and tells the caller it is alive. A socket dropped
 * under the wait, by a restart or by the board moving onto new code, is opened again, after a backoff
 * that grows while it keeps dropping, for as long as the call is held. Before each try the caller is
 * told that the call is alive, so one that has gone ends it there too. A call whose time runs out while
 * its board is away answers nothing, without a last look, which would wait for that board past the
 * call's end: what came stays owed, and the agent's next call looks for it at once. When the board
 * wakes it, the caller is asked once more whether it is still there before the board is asked for
 * what came, which the board hands over, and a caller that has gone, at that or at any lap, stops the
 * wait and leaves what came for the next, noted in one INFO line. A call still waiting once its
 * budget, from when the wait began, has run out
 * looks once more, and answers what it finds, which is nothing unless a wake was missed. A wait the
 * board ended, as its claim did, answers `ended`, which says why.
 */
export const holdWait = <R>(wait: Wait, holding: Holding<R>): Effect.Effect<Page, Refusal, R> =>
	Effect.gen(function* () {
		// Held for its budget from here, but never past the edge's `until`, timed from the call's
		// arrival, nor 50 s from here: each of those less the time its last look takes, so the answer
		// leaves before then.
		const at = Date.now();

		const until = Math.min(
			at + wait.budgetMs,
			Math.min(at + HOLD_AT_MOST_MS, wait.until ?? Number.POSITIVE_INFINITY) - LAST_LOOK_MS,
		);

		let step = 0;
		let drops = 0;

		/**
		 * Tells the caller the call is alive, which fails `CallerLeft` once it has gone, or has
		 * cancelled the call: as a lap, or as the check before what came is handed over.
		 */
		const stillThere = (handingOver: boolean) => {
			const lap = step;
			step += 1;

			return Effect.tryPromise({
				try: () => wait.progress(lap),
				catch: (cause) => new CallerLeft({ cause, lap, handingOver }),
			});
		};

		/** What the board has for the wait now, once its caller has said it is still there. */
		const handOver = (what: Effect.Effect<Page, Refusal, R>) =>
			Effect.andThen(stillThere(true), what);

		for (;;) {
			const taken = yield* Effect.scoped(
				Effect.gen(function* () {
					// Up to the end of the call's own time: a board that hasn't opened by then gets no last look.
					const waiter = yield* holding.open(until + LAST_LOOK_MS - Date.now());

					for (;;) {
						const left = until - Date.now();

						if (left <= 0) {
							return yield* handOver(holding.look);
						}

						yield* stillThere(false);
						const said = yield* Effect.timeoutOption(waiter.next, Math.min(wait.keepAliveMs, left));

						if (Option.isNone(said)) {
							// A lap with the socket alive: the drops before it are behind us.
							drops = 0;
							yield* waiter.ping;
							continue;
						}

						if (said.value === "closed") {
							return null;
						}

						if (said.value === "ended") {
							return yield* handOver(holding.ended);
						}

						const page = yield* handOver(holding.look);

						if (answers(page)) {
							return page;
						}
					}
				}),
			).pipe(
				Effect.catchTag("WaitUnavailable", () => Effect.succeed(null)),
				// Refused as it opened, its claim ended meanwhile: what the board says now says why.
				Effect.catchTag("WaitEnded", () => handOver(holding.look)),
			);

			if (taken !== null) {
				return taken;
			}

			const pause = Math.min(100 * 2 ** drops, PAUSE_AT_MOST_MS) * (0.5 + Math.random());
			drops += 1;
			yield* Effect.sleep(Math.max(0, Math.min(pause, until - Date.now())));

			if (until - Date.now() <= 0) {
				return nothingAfter(holding.after);
			}

			yield* stillThere(false);
		}
	}).pipe(
		Effect.catchTag("CallerLeft", (left) => Effect.as(noteLeft(left), nothingAfter(holding.after))),
	);

/**
 * One check of a wait task, held on a wait socket to its board while the task works, for as long as
 * `wait` allows. `open` opens the socket, and `check` checks the task as it stands, answering it as
 * it works on or has completed, or none for a task no longer there; `working` is the task as it was
 * last found working. It waits on the socket, asking `wait.progress` each lap whether its caller is
 * still there. Anything the board says ends it at once, the task checked again and answered as it
 * stands: a wake has completed it, and an end or a socket that closed under it leave it for the
 * check to say. A caller that has gone, or a budget run out, ends it too, answered `working`, its
 * socket closed.
 */
export const holdCheck = <A, E, R>(
	wait: Wait,
	open: (within: number) => Effect.Effect<Waiter, WaitUnavailable | WaitEnded, Scope.Scope>,
	check: Effect.Effect<A, E, R>,
	working: A,
): Effect.Effect<A, E, R> =>
	Effect.gen(function* () {
		const budget = Math.min(wait.budgetMs, HOLD_AT_MOST_MS);

		// A wait with no time to hold, as an acknowledgement's, looked already and works on.
		if (budget <= 0) {
			return working;
		}

		const until = Date.now() + budget;
		const scope = yield* Scope.make();
		const close = Scope.close(scope, Exit.void);

		const opened = yield* open(budget).pipe(
			Effect.provideService(Scope.Scope, scope),
			Effect.option,
		);

		// A wait that can't open is checked again, as it stands now.
		if (Option.isNone(opened)) {
			yield* close;

			return yield* check;
		}

		const waiter = opened.value;
		let step = 0;

		/** Whether the caller is still there: its edge's `progress` rejects once it has gone. */
		const stillThere = Effect.suspend(() => {
			const lap = step;
			step += 1;

			return Effect.map(Effect.exit(Effect.tryPromise(() => wait.progress(lap))), Exit.isSuccess);
		});

		for (let left = until - Date.now(); left > 0; left = until - Date.now()) {
			const said = yield* Effect.timeoutOption(waiter.next, Math.min(wait.keepAliveMs, left));

			if (Option.isSome(said)) {
				yield* close;

				return yield* check;
			}

			if (!(yield* stillThere)) {
				yield* close;

				return working;
			}

			yield* waiter.ping;
		}

		yield* close;

		return working;
	});
