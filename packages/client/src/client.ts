import {
	BUILD_HEADER,
	type Problem,
	RELOAD_CODE,
	type Reply as ReplyBody,
	REVISION_HEADER,
} from "@loopbacktools/contract";
import {
	Ask,
	AskPage,
	EventTicket,
	type Feed,
	Group,
	GroupList,
	PeopleList,
	REVISION,
	ServerEvent,
	Snapshot,
	Whoami,
} from "@loopbacktools/contract/schema";
import {
	Context,
	Deferred,
	Effect,
	Exit,
	Layer,
	Option,
	PubSub,
	Queue,
	Schedule,
	Schema,
	Stream,
	SubscriptionRef,
} from "effect";
import {
	applyEvent,
	type FeedEvent,
	type InboxState,
	initialInbox,
	mergeInboxes,
	type PagedAsks,
} from "./inbox.ts";

/** A request Loopback refused, or one that never reached it (`status` 0). */
export class ApiError extends Schema.TaggedError<ApiError>()("ApiError", {
	status: Schema.Number,
	code: Schema.String,
	message: Schema.String,
}) {}

export interface LoopbackConfig {
	/** Where Loopback is served, such as `https://loopback.example.workers.dev`. */
	readonly baseUrl: string;
	/**
	 * The credential the deployment's gate accepts, or a function that fetches a fresh one. Leave it
	 * out where something in front of Loopback already signs requests in, as a Worker that vouches
	 * for its callers does: requests then carry no credential of their own.
	 */
	readonly token?: string | (() => string | Promise<string>);
	/** A `fetch` to use instead of the global one. */
	readonly fetch?: typeof globalThis.fetch;
	/** A `WebSocket` constructor to use instead of the global one. */
	readonly WebSocket?: typeof globalThis.WebSocket;
}

/** The subprotocol the event socket speaks. */
export const EVENTS_PROTOCOL = "loopback.v1";

/**
 * The prefix under which the socket offers its one-time ticket, since a browser cannot set headers
 * there. The token itself only ever travels in `Authorization`, which Cloudflare keeps out of logs.
 */
export const TICKET_PROTOCOL_PREFIX = "loopback.ticket.";

/** How often the socket sends a keep-alive ping. */
const PING_MS = 25_000;

/** Reconnects back off from half a second to ten, with jitter. */
const RECONNECT = Schedule.min([
	Schedule.exponential("500 millis"),
	Schedule.spaced("10 seconds"),
]).pipe(Schedule.jittered);

/**
 * Whether Loopback has been updated under this client, so that reloading the page would bring its
 * code level with the server's. `available` once a later build of the same revision of the contract
 * answers: a reload is worth offering. `required` once the server writes a later revision than this
 * client reads, or refuses this client as from a newer one, as it does after a rollback: what it
 * sends may no longer be read, nor what it hears drawn. It never goes back.
 */
export type Update = "none" | "available" | "required";

const urgency: Readonly<Record<Update, number>> = { none: 0, available: 1, required: 2 };

export interface LoopbackApi {
	readonly whoami: Effect.Effect<Whoami, ApiError>;
	/** The newest open asks and the most recently closed, and where each list carries on. */
	readonly snapshot: Effect.Effect<Snapshot, ApiError>;
	/**
	 * One ask. Its owner, the person whose store holds it, is found from the asks the client has read
	 * or heard; pass `owner` for an ask it hasn't, as a link to one names it.
	 */
	readonly ask: (id: string, owner?: string) => Effect.Effect<Ask, ApiError>;
	/**
	 * With `query` or `project`, this person's own asks found by `query`, words each matched as a
	 * word, in what was asked and every reply and note, by `project`, and by whether they're `open`:
	 * those matching any of the words, the best matches first, or with no words, the newest first, by
	 * when each last changed. The same search an agent's `search_asks` makes. Otherwise a page of
	 * closed asks, most recently closed first, or with `open` of open asks, newest first. Either
	 * carries on after the cursor `before` when given (a snapshot's `nextOpen` or `nextRecent`, or a
	 * page's `nextBefore`). A `query` may be at most 500 characters.
	 */
	readonly list: (page?: {
		readonly query?: string;
		readonly project?: string;
		readonly open?: boolean;
		readonly before?: string;
		readonly limit?: number;
	}) => Effect.Effect<AskPage, ApiError>;
	/** A reply to an ask, addressed to its owner as `ask` is. */
	readonly reply: (id: string, reply: ReplyBody, owner?: string) => Effect.Effect<Ask, ApiError>;
	/**
	 * Snoozes an open ask until `until`, an ISO 8601 time in the future, for this person alone: the
	 * inbox hides it until then, and the agent still waits. Snoozing it again moves the time.
	 * Addressed to its owner as `ask` is, as are `wake`, `archive` and `unarchive`.
	 */
	readonly snooze: (id: string, until: string, owner?: string) => Effect.Effect<Ask, ApiError>;
	/** Wakes an ask this person snoozed. One they haven't is answered as it is. */
	readonly wake: (id: string, owner?: string) => Effect.Effect<Ask, ApiError>;
	/**
	 * Archives a closed ask for this person alone: it is left out of their recent asks, and can still
	 * be read. Archiving it again keeps the first time.
	 */
	readonly archive: (id: string, owner?: string) => Effect.Effect<Ask, ApiError>;
	/** Unarchives an ask this person archived. One they haven't is answered as it is. */
	readonly unarchive: (id: string, owner?: string) => Effect.Effect<Ask, ApiError>;
	/**
	 * An uploaded image, for showing in a review: addressed to the owner of an ask the client has
	 * read or heard that shows it, or to `owner` when given.
	 */
	readonly file: (uploadId: string, owner?: string) => Effect.Effect<Blob, ApiError>;
	/**
	 * How an agent signs in to this deployment's MCP endpoint, `/mcp`: with OAuth, as behind a login,
	 * or with the deployment's token. The server says which by serving the endpoint's protected
	 * resource metadata only when it is OAuth.
	 */
	readonly agentSignIn: Effect.Effect<"oauth" | "token", ApiError>;
	/**
	 * The frames of both of the inbox's feeds, each from a socket of its own and named with its
	 * feed, each socket reconnecting for as long as the stream runs.
	 */
	readonly events: Stream.Stream<FeedEvent>;
	/**
	 * The inbox, kept current from both feeds of `events`, merged (`mergeInboxes`), and from the
	 * pages `more` loads: one state per change.
	 */
	readonly inbox: Stream.Stream<InboxState>;
	/**
	 * Whether Loopback has been updated under this client, as every response says, the one each
	 * connection of `events` begins with included: the current value, then each change.
	 */
	readonly update: Stream.Stream<Update>;
}

/** What revision 4 adds to the client, beside `LoopbackApi`, whose members stay as they were. */
export interface AudienceApi {
	/**
	 * Loads the next page of one of the inbox's lists, from where its `more` says it carries on, and
	 * folds it into `inbox`, which then carries on from the page's end. A page that comes back short
	 * with more to come is followed by the next, until a page's worth has come or the list ends.
	 * Nothing is loaded for a list with no more, and a page loaded while nothing follows `inbox` is
	 * let go. A snapshot on either
	 * feed starts the lists afresh, letting go of the pages loaded before it, and a page that lands
	 * once its list carries on from elsewhere is let go too.
	 */
	readonly more: (list: "open" | "recent") => Effect.Effect<void, ApiError>;
	/** The workspace's groups, by name, with the people in each. Anyone in it may list them. */
	readonly groups: Effect.Effect<GroupList, ApiError>;
	/**
	 * Makes a group with no one in it. Only the workspace's owners and admins change its groups,
	 * and only with the person's own credential: anyone else is refused with 403, here and in the
	 * three below.
	 */
	readonly createGroup: (name: string) => Effect.Effect<Group, ApiError>;
	readonly renameGroup: (id: string, name: string) => Effect.Effect<Group, ApiError>;
	readonly removeGroup: (id: string) => Effect.Effect<void, ApiError>;
	/**
	 * Sets who is in a group: the people named, each once, and no one else. Refused with 422
	 * `groups.too_many`, changing nothing, when it would put anyone in more than a hundred groups.
	 */
	readonly setMembers: (id: string, members: readonly string[]) => Effect.Effect<Group, ApiError>;
	/** Everyone a group can hold, each once, as the deployment knows them. */
	readonly people: Effect.Effect<PeopleList, ApiError>;
}

class SocketClosed extends Schema.TaggedError<SocketClosed>()("SocketClosed", {}) {}

/** How many asks `more` loads at a time: a page, as the server serves one. */
const PAGE = 50;

/** A page `more` loaded, and the cursor it was loaded from. */
interface LoadedPage {
	readonly list: "open" | "recent";
	readonly before: string;
	readonly page: AskPage;
}

/** What the inbox is made from: each feed's state, and the pages loaded past them. */
interface Followed {
	readonly own: InboxState;
	readonly workspace: InboxState;
	readonly paged: PagedAsks;
}

const unfollowed: Followed = { own: initialInbox, workspace: initialInbox, paged: {} };

/**
 * What the inbox is made from after a feed's event or a loaded page. A snapshot on either feed lets
 * go of every loaded page, as the lists start afresh from it. A page is kept only when it carries on
 * from where its list does now: one loaded before a snapshot, or twice, is let go. An ask the person
 * archived leaves the loaded pages of `recent` as it leaves the feeds', since archiving leaves its
 * `updatedAt` as it was and the page's copy would otherwise still show; once unarchived, the feed
 * that heard it shows it again.
 */
const follow = (followed: Followed, next: FeedEvent | LoadedPage): Followed => {
	if ("page" in next) {
		const merged = mergeInboxes(followed.own, followed.workspace, followed.paged);
		if (merged.more?.[next.list] !== next.before) return followed;
		const loaded = followed.paged[next.list];
		const { nextBefore } = next.page;
		const page: AskPage = {
			items: [...(loaded?.items ?? []), ...next.page.items],
			...(nextBefore === undefined ? {} : { nextBefore }),
		};
		return { ...followed, paged: { ...followed.paged, [next.list]: page } };
	}
	return {
		...followed,
		[next.feed]: applyEvent(followed[next.feed], next),
		paged:
			next.type === "snapshot"
				? {}
				: next.type === "ask.updated" && next.ask.archivedAt !== undefined
					? withoutRecent(followed.paged, next.ask.id)
					: followed.paged,
	};
};

/** The loaded pages without one ask among those of `recent`. */
const withoutRecent = (paged: PagedAsks, id: string): PagedAsks => {
	const recent = paged.recent;
	if (recent === undefined || !recent.items.some((ask) => ask.id === id)) return paged;
	return { ...paged, recent: { ...recent, items: recent.items.filter((ask) => ask.id !== id) } };
};

/** A frame as the contract says it is, or none for one that isn't a frame at all. */
const decodeFrame = Schema.decodeUnknownOption(ServerEvent);

/** The uploads an ask shows: every image block in it, wherever it sits. */
const imagesIn = (value: unknown, found: string[] = []): string[] => {
	if (Array.isArray(value)) {
		for (const item of value) imagesIn(item, found);
	} else if (typeof value === "object" && value !== null) {
		const record = value as Readonly<Record<string, unknown>>;
		if (record["type"] === "image" && typeof record["uploadId"] === "string") {
			found.push(record["uploadId"]);
		}
		for (const inner of Object.values(record)) imagesIn(inner, found);
	}
	return found;
};

/** `?owner=` for a call naming an ask's owner, or nothing for an ask from before owners. */
const ownerQuery = (owner: string | undefined) =>
	owner === undefined ? "" : `?${new URLSearchParams({ owner }).toString()}`;

export const make = (config: LoopbackConfig): LoopbackApi & AudienceApi => {
	const base = config.baseUrl.replace(/\/+$/, "");
	// The globals are looked up per call, so a polyfill or stub installed after this runs is used.
	const fetcher: typeof globalThis.fetch =
		config.fetch ?? ((input, init) => globalThis.fetch(input, init));
	const socketClass = () => config.WebSocket ?? globalThis.WebSocket;
	const { token: source } = config;
	const token = Effect.tryPromise({
		try: async () => (source === undefined || typeof source === "string" ? source : source()),
		catch: (error) =>
			new ApiError({
				status: 0,
				code: "token",
				message: error instanceof Error ? error.message : String(error),
			}),
	});

	const updates = Effect.runSync(SubscriptionRef.make<Update>("none"));
	const raise = (to: Update) =>
		SubscriptionRef.update(updates, (now) => (urgency[to] > urgency[now] ? to : now));
	/** The build that answered first, which the page is taken to be from. */
	let firstBuild: string | undefined;
	/** What a response says of the code that sent it, measured against this client's. */
	const heard = (response: Response): Update => {
		if (Number(response.headers.get(REVISION_HEADER)) > REVISION) return "required";
		const build = response.headers.get(BUILD_HEADER);
		if (build === null) return "none";
		firstBuild ??= build;
		return Date.parse(build) > Date.parse(firstBuild) ? "available" : "none";
	};

	/**
	 * Whose store holds each ask the client has read or heard of, and whose ask shows each image:
	 * what a call on one ask, or a file, is addressed to. An ask from before owners names none, and
	 * is addressed by its id alone.
	 */
	const owners = new Map<string, string>();
	const imageOwners = new Map<string, string>();
	const learn = (asks: readonly Ask[]) => {
		for (const ask of asks) {
			if (ask.owner === undefined) continue;
			owners.set(ask.id, ask.owner);
			for (const uploadId of imagesIn(ask)) imageOwners.set(uploadId, ask.owner);
		}
	};
	/** `effect`, learning the owners of the asks it reads. */
	const learning = <A, E>(effect: Effect.Effect<A, E>, asksOf: (value: A) => readonly Ask[]) =>
		Effect.tap(effect, (value) => Effect.sync(() => learn(asksOf(value))));

	/** A response body that is not what the contract says it is. */
	const unreadable = (response: Response) => () =>
		new ApiError({
			status: response.status,
			code: "invalid_body",
			message: `Loopback answered ${response.status} with a body that could not be read.`,
		});

	const request = (path: string, init: RequestInit = {}) =>
		Effect.gen(function* () {
			const headers = new Headers(init.headers);
			headers.set(REVISION_HEADER, String(REVISION));
			const credential = yield* token;
			if (credential !== undefined) headers.set("Authorization", `Bearer ${credential}`);
			const response = yield* Effect.tryPromise({
				try: (signal) => fetcher(`${base}/api/v1${path}`, { ...init, headers, signal }),
				catch: (error) =>
					new ApiError({
						status: 0,
						code: "network",
						message: error instanceof Error ? error.message : String(error),
					}),
			});
			yield* raise(heard(response));
			if (response.ok) return response;
			const problem = (yield* Effect.promise(() =>
				response.json().catch(() => ({})),
			)) as Partial<Problem>;
			if (response.status === 409 && problem.code === RELOAD_CODE) yield* raise("required");
			return yield* new ApiError({
				status: response.status,
				code: problem.code ?? "unknown",
				message: problem.message ?? response.statusText,
			});
		});

	/**
	 * A response body, decoded as the contract says it is rather than cast to it. A message from a
	 * newer revision decodes to the `unknown` member of its union; a body that isn't the contract at
	 * all is refused as `invalid_body`.
	 */
	const read =
		<A, I>(schema: Schema.Codec<A, I>) =>
		(path: string, init?: RequestInit) =>
			Effect.flatMap(request(path, init), (response) =>
				Effect.tryPromise({
					try: (): Promise<unknown> => response.json(),
					catch: unreadable(response),
				}).pipe(
					Effect.flatMap((body) =>
						Effect.mapError(Schema.decodeUnknownEffect(schema)(body), unreadable(response)),
					),
				),
			);

	/**
	 * One connection to a feed: its frames, then a failure when it closes. Only a connection that was
	 * live reports the drop: the retry's backoff starts over whenever the stream emits, so one that
	 * never connected must emit nothing for the next attempt to wait longer.
	 */
	const connection = (feed: Feed) =>
		Stream.callback<FeedEvent, SocketClosed>((queue) =>
			Effect.gen(function* () {
				const Socket = socketClass();
				const { ticket } = yield* Effect.mapError(
					read(EventTicket)(`/events/tickets?${new URLSearchParams({ feed }).toString()}`, {
						method: "POST",
					}),
					() => new SocketClosed(),
				);
				const url = `${base.replace(/^http/, "ws")}/api/v1/events`;
				const closed = yield* Deferred.make<void>();
				const socket = yield* Effect.acquireRelease(
					Effect.try({
						try: () => new Socket(url, [EVENTS_PROTOCOL, `${TICKET_PROTOCOL_PREFIX}${ticket}`]),
						catch: () => new SocketClosed(),
					}),
					(open) => Effect.sync(() => open.close()),
				);
				let live = false;
				socket.addEventListener("message", (message) => {
					if (typeof message.data !== "string" || message.data === "pong") return;
					let frame: unknown;
					try {
						frame = JSON.parse(message.data);
					} catch {
						return;
					}
					// A frame of a type this client doesn't know, from a newer revision, is skipped.
					const event = decodeFrame(frame);
					if (Option.isNone(event) || event.value.type === "unknown") return;
					learn(
						event.value.type === "snapshot"
							? [...event.value.snapshot.open, ...event.value.snapshot.recent]
							: [event.value.ask],
					);
					live = true;
					Queue.offerUnsafe(queue, { ...event.value, feed });
				});
				const close = () => Deferred.doneUnsafe(closed, Exit.void);
				socket.addEventListener("close", close);
				socket.addEventListener("error", close);
				const ping = setInterval(() => {
					if (socket.readyState === Socket.OPEN) socket.send("ping");
				}, PING_MS);
				yield* Effect.addFinalizer(() => Effect.sync(() => clearInterval(ping)));
				yield* Deferred.await(closed);
				if (live) Queue.offerUnsafe(queue, { type: "disconnected", feed });
				return yield* new SocketClosed();
			}),
		);

	/** A feed's frames, reconnecting for as long as the stream runs. */
	const followFeed = (feed: Feed) =>
		connection(feed).pipe(
			Stream.retry(RECONNECT),
			Stream.catch(() => Stream.empty),
		);

	const events = Stream.merge(followFeed("own"), followFeed("workspace"));

	/** The pages `more` loads, for every inbox being followed to fold in. */
	const loaded = Effect.runSync(PubSub.unbounded<LoadedPage>());
	/**
	 * The inbox as it last stood, which `more` carries on from. It is kept when the inbox stops being
	 * followed, so a follower that stops just after another starts never resets the newer one's.
	 */
	let latest = initialInbox;

	const inbox = Stream.merge(events, Stream.fromPubSub(loaded)).pipe(
		Stream.scan(() => unfollowed, follow),
		Stream.map(({ own, workspace, paged }) => mergeInboxes(own, workspace, paged)),
		Stream.tap((state) =>
			Effect.sync(() => {
				latest = state;
			}),
		),
	);

	const list: LoopbackApi["list"] = (page = {}) => {
		const query = new URLSearchParams();
		if (page.query !== undefined) query.set("query", page.query);
		if (page.project !== undefined) query.set("project", page.project);
		if (page.open !== undefined) query.set("open", String(page.open));
		if (page.before !== undefined) query.set("before", page.before);
		if (page.limit !== undefined) query.set("limit", String(page.limit));
		const search = query.size === 0 ? "" : `?${query}`;
		return learning(read(AskPage)(`/asks${search}`), (asks) => asks.items);
	};

	/**
	 * Loads a list's pages from `before`, folding each into `inbox`, until a page's worth of asks has
	 * come (`PAGE`) or the list ends. A page that comes back short with more to come stopped looking
	 * on the server, past asks it left out, such as those the person archived, so it asks on from
	 * where that page stopped.
	 */
	const loadFrom = (
		which: "open" | "recent",
		before: string,
		gathered: number,
	): Effect.Effect<void, ApiError> =>
		list({ ...(which === "open" ? { open: true } : {}), before, limit: PAGE }).pipe(
			Effect.tap((page) => PubSub.publish(loaded, { list: which, before, page })),
			Effect.flatMap((page) => {
				const count = gathered + page.items.length;
				return page.nextBefore === undefined || count >= PAGE
					? Effect.void
					: loadFrom(which, page.nextBefore, count);
			}),
		);

	return {
		whoami: read(Whoami)("/whoami"),
		snapshot: learning(read(Snapshot)("/snapshot"), (snapshot) => [
			...snapshot.open,
			...snapshot.recent,
		]),
		ask: (id, owner) =>
			learning(
				read(Ask)(`/asks/${encodeURIComponent(id)}${ownerQuery(owner ?? owners.get(id))}`),
				(ask) => [ask],
			),
		list,
		reply: (id, reply, owner) =>
			learning(
				read(Ask)(`/asks/${encodeURIComponent(id)}/reply${ownerQuery(owner ?? owners.get(id))}`, {
					method: "POST",
					body: JSON.stringify(reply),
					headers: { "Content-Type": "application/json" },
				}),
				(ask) => [ask],
			),
		snooze: (id, until, owner) =>
			learning(
				read(Ask)(`/asks/${encodeURIComponent(id)}/snooze${ownerQuery(owner ?? owners.get(id))}`, {
					method: "POST",
					body: JSON.stringify({ until }),
					headers: { "Content-Type": "application/json" },
				}),
				(ask) => [ask],
			),
		wake: (id, owner) =>
			learning(
				read(Ask)(`/asks/${encodeURIComponent(id)}/snooze${ownerQuery(owner ?? owners.get(id))}`, {
					method: "DELETE",
				}),
				(ask) => [ask],
			),
		archive: (id, owner) =>
			learning(
				read(Ask)(`/asks/${encodeURIComponent(id)}/archive${ownerQuery(owner ?? owners.get(id))}`, {
					method: "POST",
				}),
				(ask) => [ask],
			),
		unarchive: (id, owner) =>
			learning(
				read(Ask)(`/asks/${encodeURIComponent(id)}/archive${ownerQuery(owner ?? owners.get(id))}`, {
					method: "DELETE",
				}),
				(ask) => [ask],
			),
		file: (uploadId, owner) =>
			Effect.flatMap(
				request(
					`/files/${encodeURIComponent(uploadId)}${ownerQuery(owner ?? imageOwners.get(uploadId))}`,
				),
				(response) =>
					Effect.tryPromise({ try: () => response.blob(), catch: unreadable(response) }),
			),
		agentSignIn: Effect.tryPromise({
			try: (signal) => fetcher(`${base}/.well-known/oauth-protected-resource/mcp`, { signal }),
			catch: (error) =>
				new ApiError({
					status: 0,
					code: "network",
					message: error instanceof Error ? error.message : String(error),
				}),
		}).pipe(
			Effect.flatMap((response) =>
				response.ok
					? Effect.succeed("oauth" as const)
					: response.status === 404
						? Effect.succeed("token" as const)
						: Effect.fail(
								new ApiError({
									status: response.status,
									code: "unknown",
									message: `Loopback answered ${response.status} asked how agents sign in.`,
								}),
							),
			),
		),
		events,
		inbox,
		update: SubscriptionRef.changes(updates).pipe(Stream.changes),
		more: (which) =>
			Effect.suspend(() => {
				const before = latest.more?.[which];
				return before === undefined ? Effect.void : loadFrom(which, before, 0);
			}),
		groups: read(GroupList)("/groups"),
		createGroup: (name) => read(Group)("/groups", sending("POST", { name })),
		renameGroup: (id, name) =>
			read(Group)(`/groups/${encodeURIComponent(id)}`, sending("PUT", { name })),
		removeGroup: (id) =>
			Effect.asVoid(request(`/groups/${encodeURIComponent(id)}`, { method: "DELETE" })),
		setMembers: (id, members) =>
			read(Group)(`/groups/${encodeURIComponent(id)}/members`, sending("PUT", { members })),
		people: read(PeopleList)("/people"),
	};
};

/** A request carrying `body` as JSON. */
const sending = (method: string, body: unknown): RequestInit => ({
	method,
	body: JSON.stringify(body),
	headers: { "Content-Type": "application/json" },
});

/** The Loopback client as an Effect service. */
export class LoopbackClient extends Context.Service<LoopbackClient, LoopbackApi & AudienceApi>()(
	"@loopbacktools/client/LoopbackClient",
) {
	static readonly layer = (config: LoopbackConfig) => Layer.succeed(LoopbackClient, make(config));
}
