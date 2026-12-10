import {
	Cause,
	Context,
	Effect,
	Exit,
	Fiber,
	Layer,
	Option,
	Predicate,
	Queue,
	Schema,
	Stream,
	SubscriptionRef,
} from "effect";
import {
	API_PATH,
	FOR_HEADER,
	LABEL_HEADER,
	readRevision,
	RELOAD_CODE,
	REVISION_HEADER,
	writeRevision,
} from "../contract/index.ts";
import {
	Boards,
	Claimed,
	LiveFrame,
	Page,
	Posted,
	Problem,
	Released,
	REVISION,
	ThreadClaimed,
} from "../contract/schema.ts";
import type { ClaimInput, PostInput, ReleaseInput, WaitInput } from "../contract/schema.ts";

/**
 * Messages' client (`@loopbacktools/messages/client`): the HTTP API and the live socket of a
 * deployment that mounts Messages, as an Effect service, `Messages`, and for code that doesn't use
 * Effect, as promises, `MessagesClient`, shaped as Loopback's own client is
 * (packages/client/src/client.ts and packages/client/src/promise.ts). Every answer is decoded by
 * the contract's schemas, never cast, so an entry of a kind, or a frame of a type, from a later
 * revision comes as its `unknown` member. Every refusal is a `MessagesRefused` with its code and
 * message. It imports the contract and Effect alone, so it loads in any runtime; its live socket
 * opens as a Worker opens one (`live`).
 */

export type {
	BoardListing,
	Boards,
	ClaimInput,
	Claimed,
	EntriesFrame,
	Entry,
	LiveFrame,
	Page,
	PostInput,
	Posted,
	ReleaseInput,
	Thread,
	ThreadClaimed,
	UnknownEntry,
	UnknownFrame,
	WaitInput,
} from "../contract/schema.ts";

/**
 * Where a deployment serves Messages' HTTP API, under its own origin: the contract's server
 * (spec/main.tsp).
 */
const API = API_PATH;

/** `Retry-After` in delta-seconds, the form Messages sends it in (RFC 9110 §10.2.3). */
const DELTA_SECONDS = /^\d+$/u;

/** The close code a client closes its live socket with: done with it (RFC 6455 §7.4.1). */
const NORMAL_CLOSURE = 1000;

/**
 * What a `MessagesRefused` says when no refusal said anything: a request that never reached
 * Messages, or an answer that is no refusal the contract describes. Which it was is its code.
 */
const REFUSED =
	"Loopback Messages refused the request, or it never reached Messages. Its code says which.";

/**
 * A request Messages refused, with its status, the code it refused it with and its message, as
 * the refusal said it, as Loopback's client keeps a refusal's. The code is one of the contract's
 * `CODES` (`@loopbacktools/messages/contract`), or one of a deployment's own, as its gate's. The
 * edge's messages are fixed text that names only what the refusal table says it names, such as
 * the board's head for `cursor.ahead`, so a caller can go on from there, and never what an agent
 * wrote.
 *
 * Where no refusal said anything, the message is fixed text (`REFUSED`): a request that never
 * reached Messages is status 0, `network`; an answer whose body is no refusal, such as a proxy's
 * error page, is `unknown`; and one whose body the contract doesn't describe is `invalid_body`.
 * `retryAfterSeconds` is how long its `Retry-After` asked the caller to wait, as a refusal of too
 * many writes from one name (`rate.limited`) sends it.
 */
export class MessagesRefused extends Schema.TaggedError<MessagesRefused>()("MessagesRefused", {
	status: Schema.Number,
	code: Schema.String,
	message: Schema.String,
	retryAfterSeconds: Schema.optionalKey(Schema.Number),
}) {}

export interface MessagesOptions {
	/**
	 * Where the deployment that mounts Messages is served, such as
	 * `https://loopback.example.workers.dev`: its API is under it, at `/messages/v1`.
	 */
	readonly baseUrl: string;
	/**
	 * The credential the deployment's gate takes: a person's own, which reads and watches, or their
	 * agents', which also takes names and writes under them.
	 */
	readonly token: string;
	/**
	 * A `fetch` to use instead of the global one. The live socket is opened through it too, as a
	 * WebSocket upgrade, so it must be a `fetch` that answers one with its socket, as a Worker's
	 * does.
	 */
	readonly fetch?: typeof fetch;
}

/**
 * Whether Messages has been updated under this client: `required` once the server writes a later
 * revision of Messages' contract than this client reads, as every answer names it
 * (`REVISION_HEADER`), or refuses this client as from another (`reload`), as it does after a
 * rollback: what it sends may no longer be read. It never goes back.
 */
export type Update = "none" | "required";

/** Where a read of a board starts, and how much of it comes back. */
export interface ReadQuery {
	/** The `seq` of the last entry read: only what is newer comes back. */
	readonly after?: number;
	/** The most entries to answer with: 100 when left out, and at most 500. */
	readonly limit?: number;
}

/** What a live socket follows: `read_messages`' filters, applied as a read applies them. */
export interface LiveFilters {
	/** Only this thread's entries, such as `t17`. */
	readonly thread?: string;
	/** Only the entries of threads carrying this label: `key=value`, or `key` for any value. */
	readonly label?: string;
	/** Only what this name wrote. */
	readonly author?: string;
	/**
	 * An agent's holder token, to follow what reaches its name. Following shows what reached it; it
	 * acknowledges nothing and doesn't keep the name live. An agent's credential alone may follow one.
	 */
	readonly for?: string;
}

/** A name to take on a board, and whether to take it from another of the person's agents. */
export type NameClaim = Required<Pick<ClaimInput, "board" | "name">> & Pick<ClaimInput, "take">;

/** A thread to claim on the behalf of the name `as` holds. */
export type ThreadClaim = Required<Pick<ClaimInput, "as" | "thread">>;

/** Messages, as Effects that fail with the `MessagesRefused` they were refused with. */
export interface MessagesApi {
	/**
	 * Whether Messages has been updated under this client, as every answer says it (`Update`): the
	 * current value, then each change.
	 */
	readonly update: Stream.Stream<Update>;
	/** The workspace's boards, oldest first, each with when its first post opened it. */
	readonly boards: Effect.Effect<Boards, MessagesRefused>;
	/**
	 * A board's entries after `query.after`, oldest first, with the threads they are in and the
	 * board's head. An `after` beyond the head is refused `cursor.ahead`, never answered empty.
	 */
	readonly read: (board: string, query?: ReadQuery) => Effect.Effect<Page, MessagesRefused>;
	/**
	 * A board's live socket: the entries after `after` that `filters` keep, then what each write
	 * adds, as it is written, a frame at a time. A frame of a type this client doesn't know comes as
	 * `unknown`, for the caller to pass over, and anything that isn't a frame is dropped. It fails
	 * with the refusal its opening was refused with, and ends once the board closes it: as the
	 * credential it was opened with runs out, as the name it follows is no longer held, or as its
	 * person is removed (4001). Interrupting it closes it.
	 *
	 * The label filter and the holder token go in headers, so no address holds either, which a
	 * browser's `WebSocket` can't send: it opens as a WebSocket upgrade through `fetch`, as a Worker
	 * opens one, and takes the socket the response holds.
	 */
	readonly live: (
		board: string,
		after: number,
		filters?: LiveFilters,
	) => Stream.Stream<LiveFrame, MessagesRefused>;
	/**
	 * Takes a name on a board, and answers the holder token that is the agent's name from then on,
	 * with what waited for the name: pass it as `as` on every later call. It stays the agent's while
	 * it calls or waits at least every `leaseMs`.
	 */
	readonly claim: (input: NameClaim) => Effect.Effect<Claimed, MessagesRefused>;
	/** Claims a thread on the behalf of the name `as` holds, so others see it is on it. */
	readonly claimThread: (input: ThreadClaim) => Effect.Effect<ThreadClaimed, MessagesRefused>;
	/** Lets go of a thread, with a reply in it first when `text` says one, or of the name. */
	readonly release: (input: ReleaseInput) => Effect.Effect<void, MessagesRefused>;
	/** Starts a thread, or with `thread`, replies in one, setting or removing its labels. */
	readonly post: (input: PostInput) => Effect.Effect<Posted, MessagesRefused>;
	/**
	 * Waits until something reaches the name `as` holds, or with `everything`, anything is written
	 * to the board, for as long as the deployment lets a call wait: an empty page when nothing came.
	 */
	readonly wait: (input: WaitInput) => Effect.Effect<Page, MessagesRefused>;
}

/** What a client POSTs: one of the agent's inputs. */
type Sent = NameClaim | ThreadClaim | ReleaseInput | PostInput | WaitInput;

/** A request POSTing `body` as JSON. */
const sending = (body: Sent): RequestInit => ({
	method: "POST",
	body: JSON.stringify(body),
	headers: { "Content-Type": "application/json" },
});

/**
 * How long, in seconds, a `Retry-After` asks a caller to wait: none for one absent or not in
 * delta-seconds.
 */
const retryAfterOf = (header: string | null): number | undefined =>
	header !== null && DELTA_SECONDS.test(header) ? Number(header) : undefined;

/**
 * The refusal of `response`, with its code and message, and how long its `Retry-After` asks to
 * wait.
 */
const refusal = (response: Response, { code, message }: Pick<Problem, "code" | "message">) => {
	const fields = { status: response.status, code, message };
	const retryAfterSeconds = retryAfterOf(response.headers.get("Retry-After"));

	return Effect.fail(
		retryAfterSeconds === undefined
			? new MessagesRefused(fields)
			: new MessagesRefused({ ...fields, retryAfterSeconds }),
	);
};

/** A refusal's body, as the contract's `Problem` describes it, or none for a body that isn't. */
const decodeRefusal = Schema.decodeUnknownOption(Schema.fromJsonString(Problem));

/**
 * The refusal `response` answered with, its body read whole: its code and message, or `unknown`
 * and `REFUSED` for a body that is no refusal.
 */
const refusedBy = Effect.fn("Messages.refusedBy")(function* (response: Response) {
	const body = yield* Effect.promise(async () => response.text().catch(() => ""));

	return yield* refusal(
		response,
		Option.getOrElse(decodeRefusal(body), () => ({ code: "unknown", message: REFUSED })),
	);
});

/** A frame as the contract says it is, or none for what isn't a frame at all. */
const decodeFrame = Schema.decodeUnknownOption(Schema.fromJsonString(LiveFrame));

/** `?after=…&limit=…`, for what `query` names, or nothing when it names neither. */
const searchOf = ({ after, limit }: ReadQuery) => {
	const search = new URLSearchParams();

	if (after !== undefined) {
		search.set("after", String(after));
	}

	if (limit !== undefined) {
		search.set("limit", String(limit));
	}

	return search.size === 0 ? "" : `?${search.toString()}`;
};

/** Closes a live socket the client opened, unless it has closed already. */
const closing = (socket: WebSocket) =>
	Effect.sync(() => {
		if (socket.readyState === WebSocket.OPEN) {
			socket.close(NORMAL_CLOSURE, "The client is done with it.");
		}
	});

/** Messages as Effects, for `options`: what the `Messages` service holds. */
export const make = (options: MessagesOptions): MessagesApi => {
	const base = `${options.baseUrl.replace(/\/+$/u, "")}${API}`;

	// The global is looked up per call, so a polyfill or stub installed after this runs is used.
	const fetcher: typeof fetch = options.fetch ?? (async (input, init) => fetch(input, init));

	const updates = Effect.runSync(SubscriptionRef.make<Update>("none"));

	/**
	 * What an answer says of the code that serves Messages, folded into `update`: a later revision
	 * than this client's, as the contract reads one (`readRevision`). One written as no server writes
	 * it is none, so never taken for a later one.
	 */
	const heard = (response: Response) =>
		(readRevision(response.headers.get(REVISION_HEADER)) ?? REVISION) > REVISION
			? SubscriptionRef.set(updates, "required")
			: Effect.void;

	/** A refusal of this client as from other code than the server's, which only a reload mends. */
	const reloading = (refused: MessagesRefused) =>
		refused.status === 409 && refused.code === RELOAD_CODE
			? SubscriptionRef.set(updates, "required")
			: Effect.void;

	/**
	 * A request, and the response Messages answered it with. It lives in the scope it runs in, which
	 * its caller closes once it has read the body: closed by an interruption before then, it aborts
	 * the request, so a body still coming stops downloading.
	 */
	const answered = Effect.fn("Messages.answered")(function* (path: string, init: RequestInit) {
		const headers = new Headers(init.headers);
		headers.set("Authorization", `Bearer ${options.token}`);
		headers.set(REVISION_HEADER, writeRevision(REVISION));

		const { signal } = yield* Effect.acquireRelease(
			Effect.sync(() => new AbortController()),
			(controller, exit) =>
				Exit.hasInterrupts(exit) ? Effect.sync(() => controller.abort()) : Effect.void,
		);

		const response = yield* Effect.tryPromise({
			try: async () => fetcher(`${base}${path}`, { ...init, headers, signal }),
			catch: () => new MessagesRefused({ status: 0, code: "network", message: REFUSED }),
		});

		yield* heard(response);

		return response;
	});

	/**
	 * What `path` answers, decoded by `schema` rather than cast to it, or the refusal it was refused
	 * with. A body that isn't what the contract says it is is refused as `invalid_body`.
	 */
	const answer =
		<A, I>(schema: Schema.Codec<A, I>) =>
		(path: string, init: RequestInit = {}) => {
			// An agent's operations answer an MCP client in text, and this client in JSON.
			const headers = new Headers(init.headers);
			headers.set("Accept", "application/json");

			return answered(path, { ...init, headers }).pipe(
				Effect.flatMap((response) =>
					response.ok
						? Effect.tryPromise(async (): Promise<Schema.Json> => response.json()).pipe(
								Effect.flatMap(Schema.decodeUnknownEffect(schema)),
								Effect.catch(() =>
									Effect.fail(
										new MessagesRefused({
											status: response.status,
											code: "invalid_body",
											message: REFUSED,
										}),
									),
								),
							)
						: refusedBy(response).pipe(Effect.tapError(reloading)),
				),
				Effect.scoped,
			);
		};

	/**
	 * Opens a board's live socket, with its filters, as a WebSocket upgrade through `fetch`, and
	 * answers the socket its response holds, or the refusal it answered instead.
	 */
	const upgrade = Effect.fn("Messages.upgrade")(function* (
		board: string,
		after: number,
		{ thread, label, author, for: holder }: LiveFilters,
	) {
		const search = new URLSearchParams({ after: String(after) });
		const headers = new Headers({ Upgrade: "websocket" });

		if (thread !== undefined) {
			search.set("thread", thread);
		}

		if (author !== undefined) {
			search.set("author", author);
		}

		// A label's value may be any text, and a header carries bytes, so it goes percent-encoded.
		if (label !== undefined) {
			headers.set(LABEL_HEADER, encodeURIComponent(label));
		}

		if (holder !== undefined) {
			headers.set(FOR_HEADER, holder);
		}

		const path = `/boards/${encodeURIComponent(board)}/live?${search.toString()}`;
		const response = yield* Effect.scoped(answered(path, { headers }));
		const socket = response.webSocket;

		// A runtime whose `fetch` can't upgrade leaves no socket, and neither does a refusal.
		if (Predicate.isNullish(socket)) {
			return yield* refusedBy(response).pipe(Effect.tapError(reloading));
		}

		return socket;
	});

	const live: MessagesApi["live"] = (board, after, filters = {}) =>
		Stream.callback<LiveFrame, MessagesRefused>(
			Effect.fn("Messages.live")(function* (
				queue: Queue.Queue<LiveFrame, MessagesRefused | Cause.Done>,
			) {
				// Only the upgrade is interruptible: a socket it opened is always closed with the stream.
				const socket = yield* Effect.acquireRelease(
					Effect.interruptible(upgrade(board, after, filters)),
					closing,
				);

				socket.addEventListener("message", ({ data }) => {
					const frame = decodeFrame(data);

					if (Option.isSome(frame)) {
						Queue.offerUnsafe(queue, frame.value);
					}
				});
				socket.addEventListener("close", () => Queue.endUnsafe(queue));
				socket.addEventListener("error", () => Queue.endUnsafe(queue));
				socket.accept();
			}),
		);

	return {
		update: SubscriptionRef.changes(updates).pipe(Stream.changes),
		boards: answer(Boards)("/boards"),
		read: (board, query = {}) =>
			answer(Page)(`/boards/${encodeURIComponent(board)}/entries${searchOf(query)}`),
		live,
		claim: (input) => answer(Claimed)("/claim", sending(input)),
		claimThread: (input) => answer(ThreadClaimed)("/claim", sending(input)),
		release: (input) => answer(Released)("/release", sending(input)).pipe(Effect.asVoid),
		post: (input) => answer(Posted)("/post", sending(input)),
		wait: (input) => answer(Page)("/wait", sending(input)),
	};
};

/** Messages as an Effect service, for a deployment that mounts it (`MessagesOptions`). */
export class Messages extends Context.Service<Messages, MessagesApi>()("loopback/Messages") {
	static readonly layer = (options: MessagesOptions) => Layer.succeed(Messages, make(options));
}

/** Runs a call, rejecting with the `MessagesRefused` itself so callers can match on it. */
const settle = async <A>(effect: Effect.Effect<A, MessagesRefused>): Promise<A> => {
	const exit = await Effect.runPromiseExit(effect);

	if (Exit.isSuccess(exit)) {
		return exit.value;
	}

	throw Cause.squash(exit.cause);
};

/** A board followed live through the promise client (`MessagesClient.live`). */
export interface LiveSocket {
	/** Closes the socket. */
	readonly close: () => void;
	/**
	 * Resolves once the socket has closed, by `close` or by the board, as at the end of the
	 * credential it was opened with (4001). Rejects with the `MessagesRefused` its opening was
	 * refused with, or with what `onFrame` threw, which closes it. A caller that never reads it isn't
	 * told of either as an unhandled rejection.
	 */
	readonly closed: Promise<void>;
}

/** How a live socket's following ended: closed, refused, or ended by what its `onFrame` threw. */
const ended = async (following: Fiber.Fiber<void, MessagesRefused>): Promise<void> => {
	const exit = await Effect.runPromise(Fiber.await(following));

	if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
		throw Cause.squash(exit.cause);
	}
};

/**
 * Messages for code that doesn't use Effect: every call is a promise, rejecting with the
 * `MessagesRefused` it was refused with.
 */
export class MessagesClient {
	readonly #messages: MessagesApi;

	constructor(options: MessagesOptions) {
		this.#messages = make(options);
	}

	/**
	 * Calls `onUpdate` with whether Messages has been updated under this client (`Update`), at once and
	 * on each change, until the function it answers is called.
	 */
	onUpdate(onUpdate: (update: Update) => void): () => void {
		const watching = Effect.runFork(
			Stream.runForEach(this.#messages.update, (update) => Effect.sync(() => onUpdate(update))),
		);

		return () => {
			Effect.runFork(Fiber.interrupt(watching));
		};
	}

	/** The workspace's boards: see `MessagesApi.boards`. */
	async boards(): Promise<Boards> {
		return settle(this.#messages.boards);
	}

	/** A board's entries after a cursor: see `MessagesApi.read`. */
	async read(board: string, query?: ReadQuery): Promise<Page> {
		return settle(this.#messages.read(board, query));
	}

	/**
	 * Follows a board live, handing `onFrame` each frame as it comes: see `MessagesApi.live`. Close
	 * it with `close`; `closed` says how it ended.
	 */
	live(
		board: string,
		after: number,
		onFrame: (frame: LiveFrame) => void,
		filters?: LiveFilters,
	): LiveSocket {
		const following = Effect.runFork(
			Stream.runForEach(this.#messages.live(board, after, filters), (frame) =>
				Effect.sync(() => onFrame(frame)),
			),
		);

		const closed = ended(following);
		// Marked handled, so a refusal no caller reads is no unhandled rejection; it still rejects.
		closed.catch(() => undefined);

		return {
			close: () => {
				Effect.runFork(Fiber.interrupt(following));
			},
			closed,
		};
	}

	/** Takes a name on a board: see `MessagesApi.claim`. */
	async claim(input: NameClaim): Promise<Claimed> {
		return settle(this.#messages.claim(input));
	}

	/** Claims a thread on the behalf of a name: see `MessagesApi.claimThread`. */
	async claimThread(input: ThreadClaim): Promise<ThreadClaimed> {
		return settle(this.#messages.claimThread(input));
	}

	/** Lets go of a thread or a name: see `MessagesApi.release`. */
	async release(input: ReleaseInput): Promise<void> {
		return settle(this.#messages.release(input));
	}

	/** Starts a thread or replies in one: see `MessagesApi.post`. */
	async post(input: PostInput): Promise<Posted> {
		return settle(this.#messages.post(input));
	}

	/** Waits for what reaches a name: see `MessagesApi.wait`. */
	async wait(input: WaitInput): Promise<Page> {
		return settle(this.#messages.wait(input));
	}
}
