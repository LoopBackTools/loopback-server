import {
	askKey,
	BUILD_HEADER,
	EDGE_ROUTES,
	EVENTS_PROTOCOL,
	RECONNECT_ONTO_NEW_CODE,
	PAGE_SIZE,
	readRevision,
	RELOAD_CODE,
	REVISION_HEADER,
	SOCKET_LASTS_HEADER,
	TICKET_PROTOCOL_PREFIX,
	writeRevision,
} from "@loopbacktools/contract";
import type {
	AgentSignIn,
	AskRef,
	Audience,
	List,
	Problem,
	Reply as ReplyBody,
	SettingsChange,
} from "@loopbacktools/contract";
import {
	Ask,
	AskPage,
	EventTicket,
	Group,
	GroupList,
	PeopleList,
	PersonSettings,
	REVISION,
	ServerEvent,
	ServerVersion,
	Snapshot,
	Whoami,
} from "@loopbacktools/contract/schema";
import type { Feed } from "@loopbacktools/contract/schema";
import {
	Clock,
	Context,
	Deferred,
	Effect,
	Exit,
	Layer,
	Option,
	Predicate,
	PubSub,
	Queue,
	Schema,
	Stream,
	SubscriptionRef,
} from "effect";
import { applyEvent, initialInbox, mergeInboxes } from "./inbox.ts";
import { ApiError } from "./errors.ts";
import { roomOver } from "./room.ts";
import type { RoomConnection, RoomOptions } from "./room.ts";
import {
	ABNORMAL_CLOSURE,
	followed as followedSocket,
	reconnecting,
	SocketClosed,
} from "./socket.ts";
import type { Opens, OpenSocket } from "./socket.ts";
import type { FeedEvent, InboxState, PagedAsks } from "./inbox.ts";
import type { Types } from "effect";

/** The longest a `Retry-After` is taken to ask for, so a bad one can't stall a page. */
const RETRY_AFTER_MAX_MS = 60_000;

/** `Retry-After` in delta-seconds: one or more digits (RFC 9110 §10.2.3). */
const DELTA_SECONDS = /^\d+$/u;

const DAY_NAME = "(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)";
const LONG_DAY_NAME = "(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH = `(?<month>${MONTHS.join("|")})`;
const TIME = String.raw`(?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2})`;

/**
 * An HTTP-date in each of the three forms RFC 9110 §5.6.7 has a recipient take: IMF-fixdate
 * (`Sun, 06 Nov 1994 08:49:37 GMT`), then the obsolete RFC 850 (`Sunday, 06-Nov-94 08:49:37 GMT`)
 * and asctime (`Sun Nov  6 08:49:37 1994`) forms.
 */
const HTTP_DATES = [
	String.raw`^${DAY_NAME}, (?<day>\d{2}) ${MONTH} (?<year>\d{4}) ${TIME} GMT$`,
	String.raw`^${LONG_DAY_NAME}, (?<day>\d{2})-${MONTH}-(?<year>\d{2}) ${TIME} GMT$`,
	String.raw`^${DAY_NAME} ${MONTH} (?<day>\d{2}| \d) ${TIME} (?<year>\d{4})$`,
].map((form) => new RegExp(form, "u"));

/**
 * An RFC 850 date's two-digit year: the one in the century of `now`, unless that is more than 50
 * years after it, as RFC 9110 has a recipient read it.
 */
const fullYear = (twoDigits: number, now: number) => {
	const thisYear = new Date(now).getUTCFullYear();
	const year = thisYear - (thisYear % 100) + twoDigits;

	return year > thisYear + 50 ? year - 100 : year;
};

/**
 * The time an HTTP-date names, in milliseconds since the epoch, or none for a value that isn't one,
 * or that names a day or a time of day that doesn't exist.
 */
const httpDate = (value: string, now: number): number | undefined => {
	const fields = HTTP_DATES.map((form) => form.exec(value)?.groups).find(Predicate.isNotUndefined);

	if (fields === undefined) {
		return undefined;
	}

	// Each form has every field, in digits: the month's name is read by its place in the year.
	const field = (name: string) => Number(fields[name]);
	const month = MONTHS.indexOf(fields.month ?? "");
	const year = fields.year?.length === 2 ? fullYear(field("year"), now) : field("year");

	const [day, hour, minute, second] = [
		field("day"),
		field("hour"),
		field("minute"),
		field("second"),
	];

	// A day the month doesn't have, as 31 Feb, is no date: `Date.UTC` would roll it into the next.
	if (
		hour > 23 ||
		minute > 59 ||
		second > 60 ||
		new Date(Date.UTC(year, month, day)).getUTCDate() !== day
	) {
		return undefined;
	}

	return Date.UTC(year, month, day, hour, minute, second);
};

/**
 * How long, in milliseconds, a `Retry-After` header asks a caller to wait at `now`: its
 * delta-seconds, or the time to its HTTP-date, 0 for a date already past. At most a minute
 * (`RETRY_AFTER_MAX_MS`), and none for a header that is absent or doesn't parse.
 */
const retryAfterOf = (header: string | null, now: number): number | undefined => {
	if (header === null) {
		return undefined;
	}

	const until = DELTA_SECONDS.test(header) ? now + Number(header) * 1000 : httpDate(header, now);

	return until === undefined ? undefined : Math.min(Math.max(until - now, 0), RETRY_AFTER_MAX_MS);
};

/**
 * The `ApiError` for a response Loopback answered, with `code` and `message`: with how long its
 * `Retry-After` asks to wait, read against the clock. Every error the client builds from a response
 * is built here.
 */
const answeredWith = (response: Response, code: string, message: string) =>
	Effect.flatMap(Clock.currentTimeMillis, (now) => {
		const fields = { status: response.status, code, message };
		const retryAfter = retryAfterOf(response.headers.get("Retry-After"), now);

		return Effect.fail(
			retryAfter === undefined ? new ApiError(fields) : new ApiError({ ...fields, retryAfter }),
		);
	});

export interface LoopbackConfig {
	/** Where Loopback is served, such as `https://loopback.example.workers.dev`. */
	readonly baseUrl: string;
	/**
	 * The credential the deployment's gate accepts, or a function that fetches a fresh one. Leave it
	 * out where something in front of Loopback already signs requests in, as a Worker that vouches
	 * for its callers does: requests then carry no credential of their own. A function whose service
	 * refuses it should throw an error carrying the refusal's HTTP status as `status`, and its code
	 * as `code` where it has one: a refusal no wait would change, as 403, stops the feeds' sockets
	 * reconnecting, and so does the sixth 401 in a row, where any other error is retried.
	 */
	readonly token?: string | (() => string | Promise<string>);
	/** A `fetch` to use instead of the global one. */
	readonly fetch?: typeof globalThis.fetch;
	/** A `WebSocket` constructor to use instead of the global one. */
	readonly WebSocket?: typeof globalThis.WebSocket;
}

/** How often the socket sends a keep-alive ping. */
const PING_MS = 25_000;

/**
 * How many pings in a row may go without an answer before a socket has gone silent. The platform
 * answers each at once, so two is most of a minute on a line that brings nothing. They are counted
 * and not timed: a browser slows a hidden page's timers to one a minute, and a computer that slept
 * wakes to a clock hours on. One that hasn't opened by then can't be sent any, and counts the same.
 */
const UNANSWERED_AT_MOST = 2;

/**
 * How many may go without an answer while a socket's first frame is on its way. A feed's holds its
 * whole page, megabytes of it at most, is heard only once all of it is here, and keeps the answers
 * waiting behind it: on a slow line that is no silence.
 */
const UNANSWERED_BEFORE_FIRST = 10;

/**
 * How long a ticket may take to come, its credential included, before it is asked for again: a
 * request over a connection that died may never be answered, and never fails either.
 */
const TICKET_WITHIN_MS = 30_000;

/**
 * How long a ticket's socket lasts, in ms, from what its answer's `SOCKET_LASTS_HEADER` says: none
 * for one that names no end, or not as a number of whole seconds.
 */
const lastsOf = (header: string | null): number | undefined =>
	header !== null && /^\d+$/.test(header) ? Number(header) * 1000 : undefined;

/**
 * Whether Loopback has been updated under this client, so that reloading the page would bring its
 * code level with the server's. `available` once a later build answers this client in its own
 * revision of the contract, as a server on a later one does while it serves this one: a reload is
 * worth offering. `required` once the server refuses this client's revision, as one that no longer
 * serves it does, or one rolled back to before it; or answers in a later one, as only a server that
 * doesn't serve this client's does: what this client sends may no longer be read, nor what it hears
 * drawn. It never goes back.
 */
export type Update = "none" | "available" | "required";

const urgency: Readonly<Record<Update, number>> = { none: 0, available: 1, required: 2 };

/**
 * The build that answered first in this page, which the page is taken to be from: the first any
 * client made in it heard, from an answer or a version frame. One for the page, not one for each
 * client, as a host makes a client for each workspace, and one made after a deploy has landed would
 * otherwise take the later build for the page's own and never offer it.
 */
let pageBuild: string | undefined;

/**
 * What the code that serves Loopback says of itself, measured against this page's: the revision it
 * writes, as read by the contract's rule from an answer, and its build, as an answer's headers or a
 * version frame say it. A version frame's revision is its store's, not the page's server's, so it is
 * never measured here. A revision written as no server writes it is none, so never taken for a later
 * one; a build is the time its deploy was made, compared as one.
 */
const measured = (revision: number | undefined, build: string | null | undefined): Update => {
	if ((revision ?? REVISION) > REVISION) {
		return "required";
	}

	if (build === null || build === undefined) {
		return "none";
	}

	pageBuild ??= build;

	return Date.parse(build) > Date.parse(pageBuild) ? "available" : "none";
};

/**
 * What a response says of the code that sent it, measured against this page's. Its revision is read
 * as the contract reads one (`readRevision`): one written as no server writes it, as `05`, `5.0` or
 * `0x5`, is none, so never taken for a later revision.
 */
const heard = (response: Response): Update =>
	measured(readRevision(response.headers.get(REVISION_HEADER)), response.headers.get(BUILD_HEADER));

export interface LoopbackApi {
	/**
	 * Where Loopback is served, as the config names it, without a trailing slash: where its API is,
	 * under `/api/v1`, and its MCP server and `llms.txt`, which a page on connecting an agent names
	 * from here (`connectCommands`), wherever the page itself is served.
	 */
	readonly baseUrl: string;
	readonly whoami: Effect.Effect<Whoami, ApiError>;
	/** The newest open asks and the most recently closed, and where each list carries on. */
	readonly snapshot: Effect.Effect<Snapshot, ApiError>;
	/**
	 * One ask, named by its id and its owner, the person whose store holds it: pass the ask itself,
	 * which is its own ref, or the owner and id a link to one names. Every call on one ask takes it
	 * so, as ids are unique only within their owner's store.
	 */
	readonly ask: (ref: AskRef) => Effect.Effect<Ask, ApiError>;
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
	/** A reply to an ask, named as `ask` names it. */
	readonly reply: (ref: AskRef, reply: ReplyBody) => Effect.Effect<Ask, ApiError>;
	/**
	 * Snoozes an open ask until `until`, an ISO 8601 time in the future, for this person alone: the
	 * inbox hides it until then, and the agent still waits. Snoozing it again moves the time. Named
	 * as `ask` names it, as are `wake`, `archive` and `unarchive`. A snooze or an archive of an ask
	 * someone else shares is kept in the workspace, and is this person's alone, as their own are.
	 */
	readonly snooze: (ref: AskRef, until: string) => Effect.Effect<Ask, ApiError>;
	/** Wakes an ask this person snoozed. One they haven't is answered as it is. */
	readonly wake: (ref: AskRef) => Effect.Effect<Ask, ApiError>;
	/**
	 * Archives a closed ask for this person alone: it is left out of their recent asks, and can still
	 * be read. Archiving it again keeps the first time.
	 */
	readonly archive: (ref: AskRef) => Effect.Effect<Ask, ApiError>;
	/** Unarchives an ask this person archived. One they haven't is answered as it is. */
	readonly unarchive: (ref: AskRef) => Effect.Effect<Ask, ApiError>;
	/**
	 * An uploaded image or video, for showing in an ask: read from the store of `shownBy`, an ask
	 * that shows it, named as `ask` names it.
	 */
	readonly file: (uploadId: string, shownBy: AskRef) => Effect.Effect<Blob, ApiError>;
	/**
	 * How an agent signs in to this deployment's MCP endpoint, `/mcp`: with OAuth, as behind a login,
	 * or with the deployment's token. The server says which by serving the endpoint's protected
	 * resource metadata only when it is OAuth.
	 */
	readonly agentSignIn: Effect.Effect<AgentSignIn, ApiError>;
	/**
	 * The frames of both of the inbox's feeds, each from a socket of its own and named with its
	 * feed, each socket reconnecting for as long as the stream runs: backing off, and never sooner
	 * than the `retryAfter` of a refused ticket. A version frame is `update`'s, and isn't among them.
	 * A refusal no wait would change, of a ticket or of the token one is asked for with, as a 403
	 * for a person no longer in the workspace, or a 401 once six in a row say no fresh credential
	 * will do, ends the reconnects: the stream says so (`stopped`), and fails with it.
	 */
	readonly events: Stream.Stream<FeedEvent, ApiError>;
	/**
	 * The inbox, kept current from both feeds of `events`, merged (`mergeInboxes`), and from the
	 * pages `more` loads: one state per change. It fails as `events` does, with a refusal no wait
	 * would change, its last state `stopped`, with why.
	 */
	readonly inbox: Stream.Stream<InboxState, ApiError>;
	/**
	 * Whether Loopback has been updated under this client, as every response says, the one each
	 * connection of `events` begins with included, and the build in every version frame a feed's
	 * socket hears: the current value, then each change. The frames are sent after each snapshot, and
	 * whenever the server in front of the socket is deployed anew, which leaves the socket open. A
	 * frame naming a later revision than the client's asks the server again (`recheck`), as only the
	 * server in front of the page says whether the page it serves is later: the frame's revision is
	 * its store's, which a release moves before that server.
	 */
	readonly update: Stream.Stream<Update>;
	/**
	 * Asks the server which code serves it, `GET /api/v1/version`, and folds what it answers into
	 * `update`, as every response is: one request, which needs no credential and reaches no store. For a
	 * page coming back into view, or online, as nothing else may have asked the server anything for a
	 * while: the server's frames say a deploy too, but a page asleep may have missed them.
	 */
	readonly recheck: Effect.Effect<void, ApiError>;
	/**
	 * Loads the next page of one of the inbox's lists, from where its `more` says it carries on, and
	 * folds it into `inbox`, which then carries on from the page's end. A page that comes back short
	 * with more to come is followed by the next, until a page's worth has come or the list ends.
	 * Nothing is loaded for a list with no more, and a page loaded while nothing follows `inbox` is
	 * let go. A snapshot on either feed starts the lists afresh, letting go of the pages loaded before
	 * it, and a page that lands once its list carries on from elsewhere is let go too.
	 */
	readonly more: (list: List) => Effect.Effect<void, ApiError>;
	/** The person's own settings (`PersonSettings`): each on unless they turned it off. */
	readonly settings: Effect.Effect<PersonSettings, ApiError>;
	/**
	 * Changes the person's own settings, each `change` names, and answers them as they now are. Only with
	 * the person's own credential: an agent's is refused with 403 `reply.not_a_person`, as an agent can't
	 * turn off its own approvals.
	 */
	readonly changeSettings: (change: SettingsChange) => Effect.Effect<PersonSettings, ApiError>;
	/** The workspace's groups, by name, with the people in each. Anyone in it may list them. */
	readonly groups: Effect.Effect<GroupList, ApiError>;
	/**
	 * Makes a group with no one in it. Only the workspace's owners and admins change its groups,
	 * and only with the person's own credential: anyone else is refused with 403, here and in the
	 * three below. A workspace holds at most a thousand groups: one more is refused with 422
	 * `groups.workspace_full`.
	 */
	readonly createGroup: (name: string) => Effect.Effect<Group, ApiError>;
	readonly renameGroup: (id: string, name: string) => Effect.Effect<Group, ApiError>;
	readonly removeGroup: (id: string) => Effect.Effect<void, ApiError>;
	/**
	 * Sets who is in a group: the people named, each once, and no one else. Refused with 422
	 * `groups.too_many`, changing nothing, when it would put anyone in more than a hundred groups.
	 */
	readonly setMembers: (
		id: string,
		members: ReadonlyArray<string>,
	) => Effect.Effect<Group, ApiError>;
	/**
	 * The workspace's people, each once, as the deployment knows them, with an email where it gives
	 * one: whom a group can hold and an ask can be shared with, as an inbox's group picker and Share
	 * menu list them.
	 */
	readonly people: Effect.Effect<PeopleList, ApiError>;
	/**
	 * Shares one of this person's own asks: who it is shared with beyond them, the whole workspace,
	 * some of its groups or some of its people, and whether they may give a final answer as well as
	 * ask back. `people` names at most a hundred, each 1 to 256 characters, is left out when it names
	 * no one, and never names the person, whom the server leaves out. Only the person shares, with
	 * their own credential, and only their own asks: another's is refused with 404, an agent's
	 * credential with 403, a group the workspace doesn't have with 422 `audience.unknown_group`,
	 * someone it doesn't list, or whose removal from it has begun, with 422
	 * `audience.unknown_person`, and more than a hundred people, or an id empty or longer than 256
	 * characters, with 400 `request.invalid`.
	 */
	readonly setAudience: (ref: AskRef, audience: Audience) => Effect.Effect<Ask, ApiError>;
	/**
	 * Joins a thread's room, named as `ask` names it: who else is reading it, and their pointers,
	 * selections and edits, as the room relays them. Only the person joins one, with their own
	 * credential. It connects at once, with a ticket from `POST /asks/{id}/room?owner=`, and once the
	 * room admits it, sends `hello` with what `revs` says then. Its socket reconnects as a feed's
	 * does, each time with a fresh ticket: backing off, never sooner than a refused ticket's
	 * `retryAfter`, after any close but the room's 1000 at the thread's close, as after the 4001 a
	 * change to the person's access closes it with, the 1012 a deploy does, and the 1008 the room
	 * closes a socket with whose pointers, selections and hellos come too fast (`admitted.hz`). It
	 * ends then, on `close`, and when a ticket is refused as no wait would change (`RoomState`). It
	 * knows nothing of the documents: the caller's own copy of each rebases on what it hears. An
	 * `edited` can come twice around a connect, as the room relays it and again in the replay
	 * `hello` asked for, so the caller applies one only when its `at.rev` is one past the revision
	 * it holds of that document (`at.rev === mine + 1`).
	 *
	 * What a function of the caller's throws, a watcher of `on` or `onState` or `revs`, never stops
	 * the connection or the other watchers: it is reported as the platform reports an uncaught
	 * error, through `reportError` where there is one, and else thrown again from a microtask of its
	 * own, which on Node ends the process, as an EventTarget listener's throw does. A `revs` that
	 * throws has that `hello` name no document.
	 */
	readonly room: (thread: AskRef, options: RoomOptions) => RoomConnection;
}

/** A page `more` loaded, and the cursor it was loaded from. */
interface LoadedPage {
	readonly list: List;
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
 * go of every loaded page, as the lists start afresh from it. A page is kept only when it carries
 * on from where its list does now: one loaded before a snapshot, or twice, is let go. An ask the
 * person archived leaves the loaded pages of `recent` as it leaves the feeds', since archiving
 * leaves its `updatedAt` as it was and the page's copy would otherwise still show; once unarchived,
 * the feed that heard it shows it again. An ask the server removed, one no longer shared with
 * them, leaves every loaded page as it leaves the feeds'. Asks are matched by their owner and id
 * (`askKey`).
 */
const follow = (followed: Followed, next: FeedEvent | LoadedPage): Followed => {
	if ("page" in next) {
		const merged = mergeInboxes(followed.own, followed.workspace, followed.paged);

		if (merged.more?.[next.list] !== next.before) {
			return followed;
		}

		const loaded = followed.paged[next.list];
		const { nextBefore } = next.page;

		const items = [...(loaded?.items ?? []), ...next.page.items];
		const page: AskPage = nextBefore === undefined ? { items } : { items, nextBefore };

		return { ...followed, paged: { ...followed.paged, [next.list]: page } };
	}

	return {
		...followed,
		[next.feed]: applyEvent(followed[next.feed], next),
		paged: pagedAfter(followed.paged, next),
	};
};

/** The loaded pages after a feed's event: none after a snapshot, and less an ask that left them. */
const pagedAfter = (paged: PagedAsks, event: FeedEvent): PagedAsks => {
	switch (event.type) {
		case "snapshot":
			return {};
		case "ask.updated":
			return event.ask.archivedAt === undefined ? paged : without(paged, event.ask, ["recent"]);
		case "ask.removed":
			return without(paged, { id: event.askId, owner: event.owner }, ["open", "recent"]);
		default:
			return paged;
	}
};

/** The loaded pages of `lists` without one ask, or as they were when none holds it. */
const without = (paged: PagedAsks, ref: AskRef, lists: ReadonlyArray<List>): PagedAsks => {
	const key = askKey(ref);
	const holding = lists.filter((list) => paged[list]?.items.some((ask) => askKey(ask) === key));

	if (holding.length === 0) {
		return paged;
	}

	const kept: Types.Mutable<PagedAsks> = { ...paged };

	for (const list of holding) {
		const page = paged[list];

		if (page !== undefined) {
			kept[list] = { ...page, items: page.items.filter((ask) => askKey(ask) !== key) };
		}
	}

	return kept;
};

const decodeFrame = Schema.decodeUnknownOption(Schema.fromJsonString(ServerEvent));

/**
 * A feed's frame as the contract says it is, or none for one that isn't a frame at all, and for one
 * of a type this client doesn't know, from a newer revision, which is skipped.
 */
const eventOf = (data: string) => {
	const event = Option.getOrUndefined(decodeFrame(data));

	return event?.type === "unknown" ? undefined : event;
};

/** `?owner=`, naming the ask's owner, which every call on one ask does. */
const ownerQuery = ({ owner }: AskRef) => `?${new URLSearchParams({ owner }).toString()}`;

/** Where one ask is served, named by its owner and id, and what follows: `/asks/<id>…`. */
const askPath = (ref: AskRef, after = "") =>
	`/asks/${encodeURIComponent(ref.id)}${after}${ownerQuery(ref)}`;

/** A response body that is not what the contract says it is. */
const unreadable = (response: Response) =>
	answeredWith(
		response,
		"invalid_body",
		`Loopback answered ${response.status} with a body that could not be read.`,
	);

/**
 * A response body, decoded as the contract says it is rather than cast to it. A message from a
 * newer revision decodes to the `unknown` member of its union; a body that isn't the contract at
 * all is refused as `invalid_body`.
 */
const decoded =
	<A, I>(schema: Schema.Codec<A, I>) =>
	(response: Response) =>
		Effect.tryPromise((): Promise<Schema.Json> => response.json()).pipe(
			Effect.flatMap(Schema.decodeUnknownEffect(schema)),
			Effect.catch(() => unreadable(response)),
		);

export const make = (config: LoopbackConfig): LoopbackApi => {
	const base = config.baseUrl.replace(/\/+$/, "");

	// The globals are looked up per call, so a polyfill or stub installed after this runs is used.
	const fetcher: typeof globalThis.fetch =
		config.fetch ?? ((input, init) => globalThis.fetch(input, init));

	const socketClass = () => config.WebSocket ?? globalThis.WebSocket;
	const { token: source } = config;

	const token = Effect.tryPromise({
		try: async () => (source === undefined || Predicate.isString(source) ? source : source()),
		// What the source threw, with the HTTP status its service refused it with and the code it gave,
		// where the error carries them as `status` and `code`, as a sign-in service's refusal does. One
		// with no status never reached a service as far as the client can tell, and is status 0, as is
		// one whose status isn't a number. The status decides whether a socket reconnects: a 403 for a
		// person no longer in the workspace is final, where a 503 passes.
		catch: (error) =>
			new ApiError({
				status:
					Predicate.hasProperty(error, "status") && Predicate.isNumber(error.status)
						? error.status
						: 0,
				code:
					Predicate.hasProperty(error, "code") && Predicate.isString(error.code)
						? error.code
						: "token",
				message: error instanceof Error ? error.message : String(error),
			}),
	});

	const updates = Effect.runSync(SubscriptionRef.make<Update>("none"));

	const raise = (to: Update) =>
		SubscriptionRef.update(updates, (now) => (urgency[to] > urgency[now] ? to : now));

	/**
	 * A request, and the response Loopback answered it with. It lives in the scope it runs in, which
	 * its caller closes once it has read the body: closed by an interruption before then, it aborts
	 * the request, so a body still coming stops downloading. The signal `tryPromise` hands a promise
	 * is aborted only while that promise is pending, which for a fetch is until its headers come.
	 */
	const request = Effect.fnUntraced(function* (path: string, init: RequestInit = {}) {
		const headers = new Headers(init.headers);
		headers.set(REVISION_HEADER, writeRevision(REVISION));
		const credential = yield* token;

		if (credential !== undefined) {
			headers.set("Authorization", `Bearer ${credential}`);
		}

		const { signal } = yield* Effect.acquireRelease(
			Effect.sync(() => new AbortController()),
			(controller, exit) =>
				Exit.hasInterrupts(exit) ? Effect.sync(() => controller.abort()) : Effect.void,
		);

		const response = yield* Effect.tryPromise({
			try: () => fetcher(`${base}${EDGE_ROUTES.api}${path}`, { ...init, headers, signal }),
			catch: (error) =>
				new ApiError({
					status: 0,
					code: "network",
					message: error instanceof Error ? error.message : String(error),
				}),
		});

		yield* raise(heard(response));

		if (response.ok) {
			return response;
		}

		// SAFETY: a refusal's body is the contract's Problem as the edge writes it, or `{}` when it
		// isn't JSON, and each of its fields is read below with a fallback for when it's missing.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the refusal's body is read as it came: decoding it would refuse, in words of its own, a body whose code or message ApiError's own fields refuse today
		const problem = (yield* Effect.promise(() =>
			response.json().catch(() => ({})),
		)) as Partial<Problem>;

		if (response.status === 409 && problem.code === RELOAD_CODE) {
			yield* raise("required");
		}

		return yield* answeredWith(
			response,
			problem.code ?? "unknown",
			problem.message ?? response.statusText,
		);
	});

	/** Asks for `path`, and reads what it answers as `schema` says it is. */
	const read =
		<A, I>(schema: Schema.Codec<A, I>) =>
		(path: string, init?: RequestInit) =>
			request(path, init).pipe(Effect.flatMap(decoded(schema)), Effect.scoped);

	/**
	 * A one-time ticket, read from `ticketPath`, and when the socket it opens ends, by this client's
	 * clock: counted from before it was asked for, so never later than the server ends it. One that
	 * doesn't come in time (`TICKET_WITHIN_MS`) is given up, as a socket that never opened.
	 */
	const ticketFrom = Effect.fnUntraced(
		function* (ticketPath: string) {
			const asked = yield* Clock.currentTimeMillis;
			const response = yield* request(ticketPath, { method: "POST" });
			const { ticket } = yield* decoded(EventTicket)(response);
			const lasts = lastsOf(response.headers.get(SOCKET_LASTS_HEADER));

			return { ticket, endsAt: lasts === undefined ? undefined : asked + lasts };
		},
		Effect.scoped,
		Effect.timeoutOrElse({ duration: TICKET_WITHIN_MS, orElse: () => new SocketClosed() }),
	);

	// Its headers are heard as every response's are, and what it answers as a version frame's build.
	const recheck = read(ServerVersion)("/version").pipe(
		Effect.flatMap(({ revision, build }) => raise(measured(revision, build))),
	);

	/**
	 * A socket onto the event socket's route, a feed's or a room's, opened with the one-time ticket
	 * read from `ticketPath`, which it closes with its scope: the socket, when it ends, the close code
	 * it closes with once it does, 1006 for an error as a browser reports one, and when it has gone
	 * silent; or the `ApiError` its ticket was refused with. `receive` is given each text frame it is
	 * sent but the answer to its keep-alive ping.
	 */
	const ticketedSocket = Effect.fnUntraced(function* (
		ticketPath: string,
		receive: (data: string, socket: WebSocket) => void,
	) {
		const Socket = socketClass();

		// A refused ticket fails as itself, so the reconnect waits as long as it asked (RECONNECT).
		const { ticket, endsAt } = yield* ticketFrom(ticketPath);

		const url = `${base.replace(/^http/, "ws")}${EDGE_ROUTES.events}`;
		const closed = yield* Deferred.make<number>();
		const silent = yield* Deferred.make<void>();

		const socket = yield* Effect.acquireRelease(
			Effect.try({
				try: () => new Socket(url, [EVENTS_PROTOCOL, `${TICKET_PROTOCOL_PREFIX}${ticket}`]),
				catch: () => new SocketClosed(),
			}),
			(open) => Effect.sync(() => open.close()),
		);

		let unanswered = 0;
		let begun = false;
		socket.addEventListener("message", (message) => {
			unanswered = 0;

			if (Predicate.isString(message.data) && message.data !== "pong") {
				begun = true;
				receive(message.data, socket);
			}
		});
		socket.addEventListener("close", (event) =>
			Deferred.doneUnsafe(closed, Exit.succeed(event.code)),
		);
		socket.addEventListener("error", () =>
			Deferred.doneUnsafe(closed, Exit.succeed(ABNORMAL_CLOSURE)),
		);

		const ping = setInterval(() => {
			const isOpen = socket.readyState === Socket.OPEN;

			if (unanswered >= (isOpen && !begun ? UNANSWERED_BEFORE_FIRST : UNANSWERED_AT_MOST)) {
				Deferred.doneUnsafe(silent, Exit.void);

				return;
			}

			unanswered += 1;

			if (isOpen) {
				socket.send("ping");
			}
		}, PING_MS);

		yield* Effect.addFinalizer(() => Effect.sync(() => clearInterval(ping)));

		const open: OpenSocket = {
			socket,
			endsAt,
			closed: Deferred.await(closed),
			silent: Deferred.await(silent),
		};

		return open;
	});

	/**
	 * A feed's socket, as `ticketedSocket` opens one. When the store closes it as it moved onto other
	 * code, "Loopback was updated.", the edge is asked at once, as for a frame naming a later
	 * revision, since a release rolls the stores before it deploys the edge. Its answer offers the
	 * reload only where the page it serves is later, before the reconnect would hear it.
	 */
	const feedSocket = (feed: Feed, receive: Parameters<Opens>[0]) =>
		ticketedSocket(`/events/tickets?${new URLSearchParams({ feed }).toString()}`, receive).pipe(
			Effect.map((opened): OpenSocket => ({
				...opened,
				closed: Effect.tap(opened.closed, (code) =>
					code === RECONNECT_ONTO_NEW_CODE
						? Effect.sync(() => Effect.runFork(Effect.ignore(recheck)))
						: Effect.void,
				),
			})),
		);

	/**
	 * One connection to a feed, over one socket after another, each opened before the one in use ends
	 * (`followed`): its frames, each change once, then a failure when it closes, or the `ApiError`
	 * its ticket was refused with. Only a connection that was live reports the drop: the retry's
	 * backoff starts over whenever the stream emits, so one that never connected must emit nothing
	 * for the next attempt to wait longer.
	 */
	const connection = (feed: Feed) =>
		Stream.callback<FeedEvent, SocketClosed | ApiError>(
			Effect.fnUntraced(function* (queue) {
				let live = false;

				yield* followedSocket((receive) => feedSocket(feed, receive), {
					receive: (data) => {
						const event = eventOf(data);

						if (event === undefined) {
							return;
						}

						// Which code serves the inbox is the update's. The frame's build is the edge's, as the
						// store met it, so it is heard as an answer's is. Its revision is the store's own, and a
						// release rolls the stores before the edge: a reload would load the edge's page again,
						// hear the frame again and reload again. So a later revision only asks the edge, whose
						// answer says whether the page it serves is later.
						if (event.type === "version") {
							Effect.runSync(raise(measured(undefined, event.build)));

							if ((event.revision ?? REVISION) > REVISION) {
								Effect.runFork(Effect.ignore(recheck));
							}

							return;
						}

						live = true;
						Queue.offerUnsafe(queue, { ...event, feed });
					},
					begins: (data) => eventOf(data)?.type === "snapshot",
					takes: "ended",
				});

				if (live) {
					Queue.offerUnsafe(queue, { type: "disconnected", feed });
				}

				return yield* new SocketClosed();
			}),
		);

	/**
	 * A feed's frames, reconnecting for as long as the stream runs and each failure passes. The
	 * refusal that ends it is the last thing it says, and what it then fails with.
	 */
	const followFeed = (feed: Feed) =>
		reconnecting(connection(feed)).pipe(
			Stream.catchTag("ApiError", (refusal) =>
				Stream.concat(
					Stream.succeed<FeedEvent>({ type: "stopped", refusal, feed }),
					Stream.fail(refusal),
				),
			),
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

		if (page.query !== undefined) {
			query.set("query", page.query);
		}

		if (page.project !== undefined) {
			query.set("project", page.project);
		}

		if (page.open !== undefined) {
			query.set("open", String(page.open));
		}

		if (page.before !== undefined) {
			query.set("before", page.before);
		}

		if (page.limit !== undefined) {
			query.set("limit", String(page.limit));
		}

		const search = query.size === 0 ? "" : `?${query}`;

		return read(AskPage)(`/asks${search}`);
	};

	/**
	 * Loads a list's pages from `before`, folding each into `inbox`, until a page's worth of asks has
	 * come (`PAGE_SIZE`) or the list ends. A page that comes back short with more to come stopped
	 * looking on the server, past asks it left out, such as those the person archived, so it asks on
	 * from where that page stopped.
	 */
	const loadFrom: (which: List, before: string, gathered: number) => Effect.Effect<void, ApiError> =
		Effect.fnUntraced(function* (which: List, before: string, gathered: number) {
			const page = yield* list(
				which === "open" ? { open: true, before, limit: PAGE_SIZE } : { before, limit: PAGE_SIZE },
			);

			yield* PubSub.publish(loaded, { list: which, before, page });
			const count = gathered + page.items.length;

			if (page.nextBefore !== undefined && count < PAGE_SIZE) {
				yield* loadFrom(which, page.nextBefore, count);
			}
		});

	const room = roomOver({ ticketedSocket, askPath, socketClass });

	return {
		baseUrl: base,
		whoami: read(Whoami)("/whoami"),
		snapshot: read(Snapshot)("/snapshot"),
		ask: (ref) => read(Ask)(askPath(ref)),
		list,
		reply: (ref, reply) => read(Ask)(askPath(ref, "/reply"), sending("POST", reply)),
		snooze: (ref, until) => read(Ask)(askPath(ref, "/snooze"), sending("POST", { until })),
		wake: (ref) => read(Ask)(askPath(ref, "/snooze"), { method: "DELETE" }),
		archive: (ref) => read(Ask)(askPath(ref, "/archive"), { method: "POST" }),
		unarchive: (ref) => read(Ask)(askPath(ref, "/archive"), { method: "DELETE" }),
		file: (uploadId, shownBy) =>
			request(`/files/${encodeURIComponent(uploadId)}${ownerQuery(shownBy)}`).pipe(
				Effect.flatMap((response) =>
					Effect.tryPromise(() => response.blob()).pipe(Effect.catch(() => unreadable(response))),
				),
				Effect.scoped,
			),
		agentSignIn: Effect.tryPromise({
			try: (signal) => fetcher(`${base}${EDGE_ROUTES.mcpResourceMetadata}`, { signal }),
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
						: answeredWith(
								response,
								"unknown",
								`Loopback answered ${response.status} asked how agents sign in.`,
							),
			),
		),
		events,
		inbox,
		update: SubscriptionRef.changes(updates).pipe(Stream.changes),
		recheck,
		more: (which) =>
			Effect.suspend(() => {
				const before = latest.more?.[which];

				return before === undefined ? Effect.void : loadFrom(which, before, 0);
			}),
		settings: read(PersonSettings)("/settings"),
		changeSettings: (change) => read(PersonSettings)("/settings", sending("PATCH", change)),
		groups: read(GroupList)("/groups"),
		createGroup: (name) => read(Group)("/groups", sending("POST", { name })),
		renameGroup: (id, name) =>
			read(Group)(`/groups/${encodeURIComponent(id)}`, sending("PUT", { name })),
		removeGroup: (id) =>
			request(`/groups/${encodeURIComponent(id)}`, { method: "DELETE" }).pipe(
				Effect.asVoid,
				Effect.scoped,
			),
		setMembers: (id, members) =>
			read(Group)(`/groups/${encodeURIComponent(id)}/members`, sending("PUT", { members })),
		people: read(PeopleList)("/people"),
		// Named by its owner, as every call on one ask is: only the person's own can be shared.
		setAudience: (ref, audience) => read(Ask)(askPath(ref, "/audience"), sending("PUT", audience)),
		room,
	};
};

/** A request carrying `body` as JSON. */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- conflict: no-unknown-parameters refuses unknown and no-object-parameters object for a value JSON.stringify takes as it comes, and no declared type takes every caller's
const sending = <A>(method: string, body: A): RequestInit => ({
	method,
	body: JSON.stringify(body),
	headers: { "Content-Type": "application/json" },
});

/** The Loopback client as an Effect service. */
export class LoopbackClient extends Context.Service<LoopbackClient, LoopbackApi>()(
	"@loopbacktools/client/LoopbackClient",
) {
	static readonly layer = (config: LoopbackConfig) => Layer.succeed(LoopbackClient, make(config));
}
