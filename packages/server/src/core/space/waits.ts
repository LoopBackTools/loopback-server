import { REVISION } from "@loopbacktools/contract/schema";
import { Effect, Layer } from "effect";
import { callCancelled, startWaiting, stopWaiting } from "./operations.ts";
import { LEFT_FRAME, REPLY_FRAME } from "./rpc.ts";
import { noLeases, Waiting } from "./services.ts";
import type { Accepted } from "./sockets.ts";

/**
 * The agents waiting on a person's store's asks, which only a person's store holds: each blocked
 * agent's wait on one turn of an ask is a socket the store accepts, which hears only the reply
 * frame, and each agent polling an ask as a task holds a lease (`Leases`).
 */

/** Where a Worker opens a wait on an ask: `/wait/<askId>/<afterSeq>`. */
export const WAIT_PATH = /^\/wait\/([^/]+)\/(\d+)$/;

/** The tag a wait socket is accepted under, so a reply wakes only the agents waiting on its ask. */
const waitTag = (askId: string) => `wait:${askId}`;

/**
 * The tag a wait socket of a named blocking call is also accepted under, so the call's cancel
 * reaches only its waits: `call` is a hash of who called and the call's name, 64 hex characters.
 */
const callTag = (call: string) => `call:${call}`;

/**
 * A person's store's waits: the sockets of the agents blocked on its asks, and the leases of those
 * polling them. While the store holds nothing but wait sockets it can hibernate: a reply wakes it,
 * and it wakes the waiters.
 */
export class Waits {
	readonly #ctx: DurableObjectState;
	/** The deploy this object's code is from, which every wait socket it accepts keeps. */
	readonly #build: string | null;
	/**
	 * The waits as the store's operations reach them (`Waiting`), with no lease taken: built with
	 * each of the store's runtimes, so its erasure, which builds the runtime afresh, ends every
	 * lease.
	 */
	readonly layer: Layer.Layer<Waiting>;

	constructor(ctx: DurableObjectState, build: string | undefined) {
		this.#ctx = ctx;
		this.#build = build ?? null;

		this.layer = Layer.sync(Waiting, () =>
			Waiting.of({
				wake: (askId) => this.#wake(this.#waiters(askId)),
				wakeEvery: Effect.suspend(() => this.#wake(this.#everyWaiter())),
				leave: (call) => this.#leave(call),
				waiters: (askId) => this.#waiters(askId).length,
				leases: noLeases(),
			}),
		);
	}

	/**
	 * Accepts an agent's wait on an ask, counted from then on as an agent waiting on it. A wait whose
	 * reply is already there is woken at once.
	 *
	 * A wait for a named blocking call, `call` (a hash of who called and the name), is also tagged
	 * with it, so the call's cancel reaches it. One whose call was cancelled already, before its wait
	 * opened, is told so at once. It is tagged before it is checked, so a cancel that lands meanwhile
	 * finds it either way. The core opens a wait for the person whose store it is, as whom it runs.
	 */
	accept(askId: string, afterSeq: number, call: string | undefined) {
		return Effect.gen({ self: this }, function* () {
			const { 0: client, 1: server } = new WebSocketPair();
			this.#ctx.acceptWebSocket(server, [
				waitTag(askId),
				...(call === undefined ? [] : [callTag(call)]),
			]);

			const accepted: Accepted = {
				kind: "wait",
				askId,
				revision: REVISION,
				build: this.#build,
			};

			server.serializeAttachment(accepted);

			// Never handed over, so never counted as an agent waiting.
			// One closing already, as the store's erasure closes every socket, is left as it is, as `close`
			// leaves it.
			const unstarted = Effect.sync(() => {
				server.close(1000, "No wait was started.");
			});

			const started = yield* startWaiting(askId, afterSeq).pipe(
				Effect.catchTag("AskNotFound", () => Effect.succeed("missing" as const)),
				Effect.onError(() => unstarted),
			);

			if (started === "missing") {
				yield* unstarted;

				return new Response("No such ask.", { status: 404 });
			}

			if (call !== undefined && (yield* callCancelled(call))) {
				server.send(LEFT_FRAME);
			} else if (started) {
				server.send(REPLY_FRAME);
			}

			return new Response(null, { status: 101, webSocket: client });
		});
	}

	/** An agent's wait on the ask closed: it tells the store's inboxes once no agent is waiting. */
	closed(askId: string) {
		return stopWaiting(askId);
	}

	/** The wait sockets open on an ask. One closing is no longer counted. */
	#waiters(askId: string): Array<WebSocket> {
		return this.#ctx
			.getWebSockets(waitTag(askId))
			.filter((socket) => socket.readyState === WebSocket.READY_STATE_OPEN);
	}

	/** The wait sockets open on every ask. One closing is no longer counted. */
	#everyWaiter(): Array<WebSocket> {
		return this.#ctx
			.getWebSockets()
			.filter(
				(socket) =>
					socket.readyState === WebSocket.READY_STATE_OPEN &&
					this.#ctx.getTags(socket).some((tag) => tag.startsWith(waitTag(""))),
			);
	}

	/**
	 * Sends each of these waits the reply frame: its call takes its reply, or learns why it can't. One
	 * that is no longer open misses it, and its agent's next wait finds the reply.
	 */
	#wake(waiters: ReadonlyArray<WebSocket>): Effect.Effect<void> {
		return Effect.sync(() => {
			for (const socket of waiters) {
				if (socket.readyState === WebSocket.READY_STATE_OPEN) {
					socket.send(REPLY_FRAME);
				}
			}
		});
	}

	/**
	 * Tells every wait of the named blocking call `call` that its caller cancelled it. One that is no
	 * longer open has stopped waiting already.
	 */
	#leave(call: string): Effect.Effect<void> {
		return Effect.sync(() => {
			for (const socket of this.#ctx.getWebSockets(callTag(call))) {
				if (socket.readyState === WebSocket.READY_STATE_OPEN) {
					socket.send(LEFT_FRAME);
				}
			}
		});
	}
}
