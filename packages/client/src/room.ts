import { decodeServerFrame } from "@loopbacktools/contract/room";
import type { ClientFrame, Hello, Peer, ServerFrame, SourceAt } from "@loopbacktools/contract/room";
import type { AskRef } from "@loopbacktools/contract";
import { Effect, Fiber, Predicate, Queue, Result, Stream } from "effect";
import type { Scope } from "effect";
import type { ApiError } from "./errors.ts";
import { reconnecting, SocketClosed } from "./socket.ts";

/** What a room asks of the caller's documents each time it connects. */
export interface RoomOptions {
	/**
	 * Each document the caller holds, at the revision it holds it at: read on every connect, and
	 * sent in `hello`, from which the room catches each document up. One that throws is reported as
	 * a watcher's throw is, and that hello names no document.
	 */
	readonly revs: () => ReadonlyArray<{ readonly at: SourceAt }>;
}

/**
 * Where a room connection stands. `connecting` until the room admits it, and again from when its
 * socket closes until the room admits it anew; `open` while it is admitted. `ended` for good:
 * `closed` by the caller, `finished` once the room closed it as its thread closed, or `refused`
 * with the `ApiError` a ticket was refused with that no wait would change: a 404 once the person
 * may no longer see the thread, a 409 for a thread closed, a 403 for a credential that isn't the
 * person's.
 */
export type RoomState =
	| { readonly status: "connecting" }
	| { readonly status: "open" }
	| { readonly status: "ended"; readonly reason: "closed" | "finished" }
	| { readonly status: "ended"; readonly reason: "refused"; readonly error: ApiError };

/** A connection to a thread's room. */
export interface RoomConnection {
	/**
	 * The id the room gave the socket it admitted this connection on, while it is admitted: each
	 * reconnect is given a new one, so every id this connection has held is its own.
	 */
	readonly client: () => string | undefined;
	/** Whom the room admitted this connection as, the person's id, once it has. */
	readonly you: () => string | undefined;
	/** Who is in the room, as the latest `admitted` or `peers` frame said. */
	readonly peers: () => ReadonlyArray<Peer>;
	/** Where the connection stands. */
	readonly state: () => RoomState;
	/**
	 * Calls `fn` with each frame of type `t` the room sends, until the function it answers is called.
	 */
	on<T extends ServerFrame["t"]>(
		t: T,
		fn: (frame: Extract<ServerFrame, { t: T }>) => void,
	): () => void;
	/**
	 * Calls `fn` with each state the connection moves to, until the function it answers is called.
	 */
	onState(fn: (state: RoomState) => void): () => void;
	/**
	 * Sends a frame to the room while it is admitted, and drops it otherwise: nothing is kept for a
	 * reconnect. An edit the room never heard is the caller's to send again, once it says `behind` or
	 * once a reconnect's `hello` has caught the document up.
	 */
	send(frame: ClientFrame): void;
	/** Leaves the room: closes the socket, and connects no more. */
	close(): void;
}

/** The close code of a socket closed as it should be: a room's once its thread has closed. */
const NORMAL_CLOSURE = 1000;

/**
 * The statuses a room's ticket is refused with that no wait would change: 403 for a credential
 * that isn't the person's, 404 for a thread they may not see, or no longer may, and 409 for a
 * thread that has closed, or a client the server no longer serves.
 */
const LASTING_REFUSALS: ReadonlySet<number> = new Set([403, 404, 409]);

/**
 * The platform's way to report an error no caller catches, where it has one: a page's and a
 * Worker's.
 */
const platform: { readonly reportError?: (cause: unknown) => void } = globalThis;

/**
 * Reports what a caller's function threw as the platform reports an uncaught error: through
 * `reportError` where it has one, and else thrown again from a microtask of its own.
 */
const reportUncaught = (cause: unknown) => {
	if (platform.reportError === undefined) {
		queueMicrotask(() => {
			throw cause;
		});

		return;
	}

	platform.reportError(cause);
};

/**
 * Calls a caller's function with `value`, reporting what it throws (`reportUncaught`), so a throw
 * never reaches the room's fiber, its socket's handler, or the callers after it.
 */
const tell = <A>(fn: (value: A) => void, value: A) => {
	try {
		fn(value);
	} catch (error) {
		reportUncaught(error);
	}
};

/** Whether a room's frame is of type `t`. */
const isFrameOf = <T extends ServerFrame["t"]>(
	frame: ServerFrame,
	t: T,
): frame is Extract<ServerFrame, { t: T }> => frame.t === t;

/** What a room needs of the client it joins through. */
export interface RoomDeps {
	/**
	 * Opens a socket onto the event route with the one-time ticket `ticketPath` issues, and answers
	 * the close code it closes with, or fails with the `ApiError` its ticket was refused with.
	 */
	readonly ticketedSocket: (
		ticketPath: string,
		receive: (data: string, socket: WebSocket) => void,
	) => Effect.Effect<number, ApiError | SocketClosed, Scope.Scope>;
	/** Where one ask is served, and what follows: `/asks/<id>...`. */
	readonly askPath: (ref: AskRef, after?: string) => string;
	/** The WebSocket class the client opens its sockets with. */
	readonly socketClass: () => typeof WebSocket;
}

/** Joins a thread's room (`LoopbackApi.room`). */
export const roomOver =
	({ ticketedSocket, askPath, socketClass }: RoomDeps) =>
	(thread: AskRef, { revs }: RoomOptions): RoomConnection => {
		/**
		 * The documents the caller's `revs` says it holds now, by their place, as a hello names them:
		 * none when it throws, which is reported as a watcher's throw is (`reportUncaught`), so the
		 * connection is admitted all the same, and the caller can say its own hello once it can.
		 */
		const held = (): Hello["docs"] => {
			try {
				return revs().map(({ at }) => ({ at }));
			} catch (error) {
				reportUncaught(error);

				return [];
			}
		};

		const hearing = new Set<(frame: ServerFrame) => void>();
		const watching = new Set<(state: RoomState) => void>();
		let state: RoomState = { status: "connecting" };
		/**
		 * The socket the room admitted this connection on, and the id it gave it, while it is admitted.
		 */
		let admitted: { readonly socket: WebSocket; readonly client: string } | undefined;
		let you: string | undefined;
		let peers: ReadonlyArray<Peer> = [];

		/** Moves the connection to `next`, telling every watcher, unless it is there or has ended. */
		const become = (next: RoomState) => {
			if (state.status === "ended" || state.status === next.status) {
				return;
			}

			state = next;

			for (const watch of watching) {
				tell(watch, next);
			}
		};

		/**
		 * One connection to the room. It emits once each time the room admits it, so the backoff
		 * starts over (`Stream.retry`), and ends when the room closes it with 1000, its thread having
		 * closed, or when a ticket is refused as no wait would change. Any other close, or a refusal a
		 * wait may change, fails it, and it reconnects.
		 */
		const joining = Stream.callback<void, SocketClosed | ApiError>(
			Effect.fnUntraced(function* (queue) {
				const closed = yield* ticketedSocket(askPath(thread, "/room"), (data, socket) => {
					// A frame this client can't read, as one from a later room may be, is passed over.
					const frame = decodeServerFrame(data);

					if (frame === undefined || state.status === "ended") {
						return;
					}

					switch (frame.t) {
						case "admitted": {
							admitted = { socket, client: frame.client };
							you = frame.you;
							peers = frame.peers;
							const hello: Hello = { v: 1, t: "hello", docs: held() };
							socket.send(JSON.stringify(hello));
							Queue.offerUnsafe(queue, undefined);
							become({ status: "open" });

							break;
						}

						case "peers": {
							peers = frame.peers;

							break;
						}

						default:
					}

					for (const hear of hearing) {
						tell(hear, frame);
					}
				}).pipe(
					Effect.ensuring(
						Effect.sync(() => {
							admitted = undefined;
						}),
					),
					Effect.result,
				);

				if (Result.isFailure(closed)) {
					const { failure } = closed;

					if (!Predicate.isTagged(failure, "ApiError") || !LASTING_REFUSALS.has(failure.status)) {
						// Retried, and never sooner than the refusal's `retryAfter` (RECONNECT).
						return yield* Effect.fail(failure);
					}

					become({ status: "ended", reason: "refused", error: failure });
					Queue.endUnsafe(queue);

					return;
				}

				if (closed.success === NORMAL_CLOSURE) {
					become({ status: "ended", reason: "finished" });
					Queue.endUnsafe(queue);

					return;
				}

				become({ status: "connecting" });

				return yield* new SocketClosed();
			}),
		);

		const running = Effect.runFork(Stream.runDrain(reconnecting(joining)));

		return {
			client: () => admitted?.client,
			you: () => you,
			peers: () => peers,
			state: () => state,
			on: (t, fn) => {
				const hear = (frame: ServerFrame) => {
					if (isFrameOf(frame, t)) {
						fn(frame);
					}
				};

				hearing.add(hear);

				return () => {
					hearing.delete(hear);
				};
			},
			onState: (fn) => {
				watching.add(fn);

				return () => {
					watching.delete(fn);
				};
			},
			send: (frame) => {
				if (admitted?.socket.readyState === socketClass().OPEN) {
					admitted.socket.send(JSON.stringify(frame));
				}
			},
			// Closed before anyone is told, so nothing a watcher does keeps the socket up.
			close: () => {
				admitted = undefined;
				Effect.runFork(Fiber.interrupt(running));
				become({ status: "ended", reason: "closed" });
			},
		};
	};
