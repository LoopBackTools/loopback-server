import { SafeMessage } from "@loopbacktools/server/log";
import { Option, Predicate, Result, Schema } from "effect";
import type { Exit } from "effect";
import { readRevision, REVISION_HEADER, writeRevision } from "./contract/index.ts";
import type {
	ClaimInput,
	Person,
	PostInput,
	ReadInput,
	ReleaseInput,
	WaitInput,
} from "./contract/index.ts";
import { Person as PersonSchema } from "./contract/schema.ts";
import type { Boards, Claimed, Page, Posted, Released, ThreadClaimed } from "./contract/schema.ts";
import {
	BoardInvalid,
	ClaimLost,
	CursorAhead,
	EntryNotRemovable,
	LabelInvalid,
	NameHeld,
	NameInvalid,
	NameNotHeld,
	NameOwned,
	PostEmpty,
	PostTooLarge,
	RateLimited,
	ThreadHeld,
	ThreadNotFound,
	TooManyAddressees,
	TooManyLabels,
	WatchOnly,
} from "./domain/errors.ts";
import type { Refusal as DomainRefusal } from "./domain/errors.ts";
import type { RefusalProblem, RefusalStatus } from "./domain/refusals.ts";

/**
 * What Messages' core and its edge share: how a call reaches a board, what it answers with, and how
 * long a waiting agent may be held. The edge reaches the core only through this, as an edge Worker
 * reaches a core Worker, so it knows the contract, the domain's refusals, Effect, and the server's
 * `SafeMessage`, which its errors declare their fixed text with, and nothing of the core or the edge.
 * The server's own (packages/server/src/rpc.ts and packages/server/src/core/space/rpc.ts) is the
 * model.
 */

/**
 * What every call to a board carries beside its arguments: the workspace and the board it is for,
 * which name the board's object, and who is calling, as the gate let them in. The core has
 * established all of it. A board refuses as a defect, running nothing, a call meant for another.
 *
 * Never whether the call came through the person's own credential or one of their agents': the edge
 * decides what that allows, before the core (docs/architecture.md, "The ports"), so the core and its
 * boards never see it.
 */
export interface BoardEnvelope {
	readonly space: string;
	readonly board: string;
	/** The person calling, or whose agent is. */
	readonly person: Person;
	/**
	 * The revision of Messages' contract the calling code writes (`REVISION`), and the deploy it is
	 * part of (`buildOf`), absent where there is none, as in local tests: a board on older code than
	 * either refuses the call as `Outdated`, running nothing, and restarts onto the new code, as the
	 * server's stores do (`Caller` in packages/server/src/core/space/rpc.ts).
	 */
	readonly revision: number;
	readonly build?: string | undefined;
}

/** A deployment's build, from its version metadata binding, if it has one. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the read of a setting from the env a published store takes as unknown: a schema in its place would refuse in other words, and a narrower type takes an assertion
export const buildOf = (env: unknown): string | undefined => {
	// SAFETY: the env is the one the platform hands a store's class or the core's entrypoint, an
	// object of the deployment's bindings, whose version metadata binding, when it has one, is an
	// object; its timestamp is read as unknown and checked below.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the env is read as the platform hands it: a check that it is an object would answer an env of null or undefined with no build, where reading it throws today
	const metadata = (env as { readonly CF_VERSION_METADATA?: { readonly timestamp?: unknown } })
		.CF_VERSION_METADATA;

	return Predicate.isString(metadata?.timestamp) ? metadata.timestamp : undefined;
};

/** Whether a build is from a later deploy than another; unknown when either is. */
export const isLater = (build: string | undefined, than: string | undefined): boolean =>
	build !== undefined && than !== undefined && Date.parse(build) > Date.parse(than);

/**
 * A board's refusal of a call from newer code than its own, a later build or a later revision: it ran
 * nothing, and restarts onto the new code a moment later. The core tries the call again, whatever it
 * is, and never hands this on. The server's own, by its name (`Outdated` in
 * packages/server/src/core/space/rpc.ts).
 */
export class Outdated extends Schema.TaggedError<Outdated>()("Outdated", {}) {}

/**
 * What a board that has refused newer code aborts with when it restarts onto it, and so the message
 * of the error a call that reaches it as it restarts is rejected with.
 */
export const RESTART_REASON = "Newer code called this board: restarting onto it.";

/**
 * The header a socket's upgrade names the build of the code that opened it in, from the core to a
 * board, beside the revision of Messages' contract it writes (`REVISION_HEADER`), as a call's envelope
 * names both. The server's stores read theirs the same way (`BUILD_HEADER` in
 * packages/contract/src/versions.ts).
 */
export const BUILD_HEADER = "Loopback-Messages-Build";

/** What a board is told of the code that calls it, or opens a socket on it. */
export interface Handing {
	readonly revision?: number | undefined;
	readonly build?: string | undefined;
}

/**
 * `request`, a socket's upgrade the core hands a board, naming the revision of Messages' contract
 * and the build of the code handing it on, as a call's envelope names them (`BoardEnvelope`), for
 * the board to refuse it while it is on older code (`handedBy`).
 */
export const handedOn = (request: Request, { revision, build }: Handing): Request => {
	const headers = new Headers(request.headers);
	headers.delete(REVISION_HEADER);
	headers.delete(BUILD_HEADER);

	if (revision !== undefined) {
		headers.set(REVISION_HEADER, writeRevision(revision));
	}

	if (build !== undefined) {
		headers.set(BUILD_HEADER, build);
	}

	return new Request(request.url, { headers });
};

/**
 * What a socket's upgrade names of the code that handed it to a board (`handedOn`): its revision, as
 * the contract reads one (`readRevision`), so one written as no code writes it is none, and never
 * taken for newer code; and its build.
 */
export const handedBy = (request: Request): Handing => ({
	revision: readRevision(request.headers.get(REVISION_HEADER)),
	build: request.headers.get(BUILD_HEADER) ?? undefined,
});

/**
 * What a board answers a socket's upgrade with while it restarts onto newer code: a 503, which the
 * core takes as a board it can't reach yet, and opens again (`boardSocket`).
 */
export const RESTARTING_STATUS = 503;

/** Everything a board serves through its `call`, by name. */
export type BoardOperation =
	| "claimName"
	| "claimThread"
	| "release"
	| "post"
	| "read"
	| "follow"
	| "head"
	| "waited"
	| "startWait"
	| "checkWait"
	| "waitResult"
	| "cancelWait"
	| "takeBack"
	| "removeEntry"
	| "removePerson";

/**
 * The name a board goes by in its namespace: the workspace and the board, so two workspaces' boards
 * of one name are two objects. The board reads its own back from its object's id.
 */
export const boardName = (space: string, board: string): string => JSON.stringify([space, board]);

/**
 * Who is calling Messages' core, as the edge's gate let them in: the workspace they are in, and the
 * person, calling themselves or through one of their agents. Which of the two the edge alone knows,
 * and what a person's own credential may not do, which is everything only a name does, it refuses
 * before the core is called (`asName` in src/edge/handlers.ts).
 */
export interface MessagesCaller {
	readonly space: string;
	readonly person: Person;
}

/** An answer the contract declares: its status and the body it carries. */
export interface Answer<Status extends number, Body> {
	readonly status: Status;
	readonly body: Body;
}

/** A refusal the contract declares, with its problem (`refusalOf` in src/domain/refusals.ts). */
export type Refusal<Status extends number> = Answer<Status, RefusalProblem>;

/**
 * What every person's or agent's call answers while the deployment can't run it: 500
 * `server.not_configured`, its message saying what the setting must be, never what it is
 * (`KEY_UNSET`). The edge answers it as it answers a deployment that isn't configured.
 */
export type NotConfigured = Answer<
	500,
	RefusalProblem & { readonly code: "server.not_configured" }
>;

/**
 * What a person's or an agent's call answers: `Body`, at 200, a refusal at its status, or that the
 * deployment isn't configured.
 */
export type CoreAnswer<Body> = Answer<200, Body> | Refusal<RefusalStatus> | NotConfigured;

/**
 * Messages' core as its callers reach it, over a service binding to its `MessagesCore` entrypoint:
 * what the mount's `cores` port answers with, typed as the server's core is (`CoreRpc` in
 * packages/server/src/rpc.ts). Each call a person or an agent makes answers what it came to
 * (`CoreAnswer`): its body at 200, the refusal the contract declares for it, at its status, or that
 * the deployment isn't configured (`NotConfigured`). A task's check and cancel, and a call's cancel,
 * refuse nothing: a task's state, or `null` for no such task. A call that died rejects with fixed
 * text, which the core logged. A host's calls answer nothing, reject with fixed text when they fail,
 * and are safe to make again: each finishes what a run before it left. Any call whose store never
 * answered rejects with `StoreUnreachable`, as the server's core does.
 */
export interface MessagesCoreRpc {
	/**
	 * Takes `name` on `board` (`Claimed`), with `take` from another of the caller's person's agents;
	 * or with `as`, a holder token, claims `thread` for the name it holds (`ThreadClaimed`).
	 */
	claim(caller: MessagesCaller, input: ClaimInput): Promise<CoreAnswer<Claimed | ThreadClaimed>>;
	/** Lets go of the name the token `as` holds, or of `thread`, replying `text` first (`Released`). */
	release(caller: MessagesCaller, input: ReleaseInput): Promise<CoreAnswer<Released>>;
	/** Starts a thread on the board the token `as` names, or replies in one (`Posted`). */
	post(caller: MessagesCaller, input: PostInput): Promise<CoreAnswer<Posted>>;
	/**
	 * A page of `board`'s entries, or with `for` alone, of the board the token names (`Page`); with
	 * neither, the workspace's boards that have opened, as `boards` answers (`Boards`).
	 */
	read(caller: MessagesCaller, input: ReadInput): Promise<CoreAnswer<Page | Boards>>;
	/**
	 * A page of `board`'s entries, or with `for` alone, of the board the token names, for a follower
	 * (`Page`): filtered as a read is, but watching, so it moves no name's cursor and keeps no name
	 * live. With no `after` it starts at the head, an empty page that names it.
	 */
	follow(caller: MessagesCaller, input: ReadInput): Promise<CoreAnswer<Page>>;
	/** The caller's workspace's boards that have opened, oldest first (`Boards`). */
	boards(caller: MessagesCaller): Promise<CoreAnswer<Boards>>;
	/**
	 * Removes the post or the reply at `seq` on `board` in place, for the person whose agent wrote it
	 * (`null`); anyone else is refused `EntryNotRemovable`. Only a person calling as themselves removes
	 * an entry, never one of their agents, which the edge decides: it makes this call for a person's
	 * own credential alone.
	 */
	removeEntry(caller: MessagesCaller, board: string, seq: number): Promise<CoreAnswer<null>>;
	/**
	 * Waits, as a blocking call held for as long as `wait` allows, until something reaches the name
	 * the token `as` holds after its cursor, or `after`, or with `everything`, anything is written to
	 * the board, in threads carrying `label` if it is given; and answers what came (`Page`), handed
	 * over as a read for the name is, or once the budget has run out, a page of nothing at the head.
	 * A wait as no name, on `board`, waits on everything.
	 */
	wait(caller: MessagesCaller, input: WaitInput, wait: Wait): Promise<CoreAnswer<Page>>;
	/**
	 * The caller cancelled the call its edge named `call` (`Wait.call`) on another request, as a
	 * 2025-era MCP client does (`null`): a wait held for it stops at its next lap, and before it hands
	 * anything over, leaving what came for the name's next wait, and one it opens after answers nothing
	 * at once; what a board handed it in the 30 s before goes back to the name. Kept an hour.
	 */
	cancelCall(caller: MessagesCaller, call: string): Promise<Answer<200, null> | NotConfigured>;
	/** Starts the same wait as a task, and answers it at once (`StartedWait`). */
	startWait(caller: MessagesCaller, input: WaitInput): Promise<CoreAnswer<StartedWait>>;
	/**
	 * Checks the caller's wait task `taskId`, held for as long as `wait` allows while it works on, and
	 * answers it as it stands (`WaitTaskState`): `working`, or `completed` once something it waits for
	 * came or its claim ended; `null` for no such task of the caller's person's, as for one older than
	 * a day.
	 */
	checkWait(
		caller: MessagesCaller,
		taskId: string,
		wait: Wait,
	): Promise<Answer<200, WaitTaskState | null> | NotConfigured>;
	/**
	 * What the caller's completed wait task `taskId` came to (`Page`), the same page each time it is
	 * read, handed over as a read for the name is; refused as its claim is once that has ended, and
	 * `null` for no such task, or one still working or cancelled.
	 */
	waitResult(caller: MessagesCaller, taskId: string): Promise<CoreAnswer<Page | null>>;
	/**
	 * The caller stops following their wait task `taskId`, as an MCP client's `tasks/cancel` says
	 * (`WaitTaskState`): one still working is cancelled, and a check held on it hears at once and
	 * answers it cancelled; one that completed stays completed, and one cancelled stays cancelled.
	 * `null` for no such task of the caller's person's. Nothing is handed over: what it waited for
	 * stays for the name's next wait or read.
	 */
	cancelWait(
		caller: MessagesCaller,
		taskId: string,
	): Promise<Answer<200, WaitTaskState | null> | NotConfigured>;
	/**
	 * WebSocket upgrades only, as `liveUpgrade` makes one: a board's live socket, for the caller it
	 * names, following what it names (`LiveInput`). The board answers 101 with the socket, which sends
	 * the backlog after the cursor and then what each write adds (`LiveFrame`); or, for a socket it
	 * doesn't open, its refusal, as a read of the same is refused, at its status, with its problem as
	 * JSON, or that the deployment isn't configured, as every call answers it (`NotConfigured`). One
	 * that died rejects with fixed text, which the core logged. A request that isn't an upgrade is
	 * answered 426, one that names no caller and nothing to follow 400, and any other path 404. Only
	 * an edge reaches it, over a binding to the `MessagesCore` entrypoint, as every call does: the
	 * caller it names is the edge's word, as an RPC call's is. It is a fetch, not a method, as no RPC
	 * result carries a socket ("Could not serialize object of type WebSocket", measured locally).
	 */
	fetch(request: Request): Promise<Response>;
	/**
	 * A host's call: deletes every board of the workspace `space`, and its directory. Call it once no
	 * credential of the workspace lets anyone in, as `removePerson` asks of a person's: a call made
	 * meanwhile, such as a claim or a first post, can make a board the erasure has passed, or tell the
	 * directory of one after the directory is gone, and that board is left behind.
	 */
	erase(space: string): Promise<void>;
	/**
	 * A host's call: removes `person` from the workspace `space`'s boards, erasing what their agents
	 * wrote in place, freeing every name they own, and closing their live sockets. Call it once the
	 * person's credentials no longer let them in, as the server's own removal asks
	 * (`CoreRpc.removePerson` in packages/server/src/rpc.ts). Each board refuses their claims and
	 * wait tasks for `REMOVED_KEEP_MS` after it removed them, so a call already on its way when the
	 * removal ran lands nothing after it; one they make later than that, with a credential still let
	 * in, can.
	 */
	removePerson(space: string, person: string): Promise<void>;
	/**
	 * The revision of Messages' contract this core speaks (`REVISION`). An edge newer than its core is
	 * refused until the core catches up, so a core is deployed before its edge.
	 */
	revision(): Promise<number>;
	/**
	 * Answers once the workspace `space`'s directory answers and the core can reach its boards: what a
	 * host that makes a core per workspace waits on before the workspace's first call, as a new core's
	 * stores can't be reached for its first seconds. It makes no board and records no one, so it may
	 * be called for a workspace no one has opened, as often as a host likes, and leaves its erasure
	 * nothing to erase. Until then it fails with `StoreUnreachable`, and the host calls it again.
	 */
	ready(space: string): Promise<void>;
}

/**
 * Every call the `MessagesCore` entrypoint serves, in `MessagesCoreRpc`'s order. A binding's stub
 * answers to every name, so a deployment that wraps its core call by call, as a router or a meter
 * does, builds the wrapper from this list, and a new call reaches it here, as the server's
 * `CORE_CALLS` lists its core's.
 */
export const MESSAGES_CORE_CALLS = [
	"claim",
	"release",
	"post",
	"read",
	"follow",
	"boards",
	"removeEntry",
	"wait",
	"cancelCall",
	"startWait",
	"checkWait",
	"waitResult",
	"cancelWait",
	"fetch",
	"erase",
	"removePerson",
	"revision",
	"ready",
] as const satisfies ReadonlyArray<keyof MessagesCoreRpc>;

/** One of the calls `MESSAGES_CORE_CALLS` lists. */
type MessagesCoreCall = (typeof MESSAGES_CORE_CALLS)[number];

/** The compiler's check that `MESSAGES_CORE_CALLS` lists every call. */
const everyCallListed: [Exclude<keyof MessagesCoreRpc, MessagesCoreCall>] extends [never]
	? true
	: Exclude<keyof MessagesCoreRpc, MessagesCoreCall> = true;

void everyCallListed;

/**
 * The calls whose second run, with the same arguments, changes nothing the first left and answers as
 * the first did, so a caller that never heard a call's answer, as from a store that never answered
 * (`StoreUnreachable`), may make it again, as the server's `REPEATABLE_CALLS` are its core's. They
 * are the reads that move nothing: a follower's read, which moves no name's cursor and keeps no name
 * live, the workspace's boards, and a completed wait task's page, the same each time it is read; the
 * host's erasure and removal of a person, which a second run finds done; and the revision and
 * readiness.
 *
 * Every other call may change something the second time, or answer otherwise: a read or a wait for
 * a name, which hands over what reached it and moves its cursor; a claim, a release, a post and an
 * entry's removal, which the second finds made; a wait task started, which the second starts again;
 * a task's check and cancel, and a call's cancel, which write as they run; and a socket's upgrade.
 */
export const MESSAGES_REPEATABLE_CALLS: ReadonlySet<keyof MessagesCoreRpc> = new Set<
	keyof MessagesCoreRpc
>(["follow", "boards", "waitResult", "erase", "removePerson", "revision", "ready"]);

/**
 * What a board's live socket follows: the board, the cursor after which it sends what is there, and
 * `read`'s filters, applied as a read applies them (docs/messages.md, "Following a board over MCP
 * Events"). With `for`, a holder token, it follows what reaches the name, from the name's cursor
 * unless `after` says otherwise.
 */
export const LiveInput = Schema.Struct({
	board: Schema.String,
	after: Schema.optionalKey(Schema.Number),
	thread: Schema.optionalKey(Schema.String),
	label: Schema.optionalKey(Schema.String),
	author: Schema.optionalKey(Schema.String),
	for: Schema.optionalKey(Schema.String),
});

export type LiveInput = typeof LiveInput.Type;

/**
 * A wait task as it was started (`MessagesCoreRpc.startWait`): its id, the board's name, a dot and
 * 43 base64url characters, unguessable, as a holder token's; when it was started, as ISO 8601; and
 * how long its board keeps it from then, in ms.
 */
export const StartedWait = Schema.Struct({
	taskId: Schema.String,
	createdAt: Schema.String,
	ttlMs: Schema.Number,
});

export type StartedWait = typeof StartedWait.Type;

/**
 * A wait task as it stands (`MessagesCoreRpc.checkWait`): working on, completed, or cancelled by its
 * caller (`MessagesCoreRpc.cancelWait`); when it was started, and when it last changed, as ISO 8601:
 * as it was started while it works on, and once it has completed or been cancelled, when it was; and
 * how long its board keeps it from when it was started, in ms.
 */
export const WaitTaskState = Schema.Struct({
	status: Schema.Literals(["working", "completed", "cancelled"]),
	createdAt: Schema.String,
	lastUpdatedAt: Schema.String,
	ttlMs: Schema.Number,
});

export type WaitTaskState = typeof WaitTaskState.Type;

/**
 * Who opens a live socket, what it follows, and when the credential it is opened with runs out, in
 * epoch milliseconds, which it closes by; none for a credential that doesn't. Its upgrade carries
 * them (`liveUpgrade`).
 */
const LiveOpening = Schema.Struct({
	caller: Schema.Struct({ space: Schema.String, person: PersonSchema }),
	input: LiveInput,
	until: Schema.optionalKey(Schema.Number),
});

export type LiveOpening = typeof LiveOpening.Type;

/** Where the core, and a board after it, take a live socket: `MessagesCoreRpc.fetch` at this path. */
export const LIVE_PATH = "/live";

/**
 * The header a live socket's upgrade carries its opening in, as JSON (`LiveOpening`), percent-encoded:
 * its caller and what it follows, never in its address, as a holder token and a label's value are no
 * address's to hold.
 */
export const LIVE_HEADER = "Loopback-Messages-Live";

/**
 * The request that opens a board's live socket through `MessagesCoreRpc.fetch`: an upgrade carrying
 * who opens it, `caller`, what it follows, `input`, and when the caller's credential runs out,
 * `until`, in epoch milliseconds, or `Infinity` for one that doesn't; and `headers`, which should be
 * the upgrade's own, `Upgrade`, `Connection` and `Sec-WebSocket-*`, never a credential.
 */
export const liveUpgrade = (
	{
		caller,
		input,
		until,
	}: { readonly caller: MessagesCaller; readonly input: LiveInput; readonly until: number },
	headers: Headers | Readonly<Record<string, string>>,
): Request => {
	const opening: LiveOpening = Number.isFinite(until)
		? { caller, input, until }
		: { caller, input };

	const request = new Request(new URL(LIVE_PATH, "https://core"), { headers });

	// Percent-encoded, as a header's value is bytes, and the opening holds text of any kind: a
	// person's name, a label's value.
	request.headers.set(LIVE_HEADER, encodeURIComponent(JSON.stringify(opening)));

	return request;
};

/**
 * What the percent-encoding `encoded` stands for, as `decodeURIComponent` reads it, or none when it
 * is no percent-encoding of UTF-8: a `%` without two hex digits after it, or bytes that aren't UTF-8.
 */
export const percentDecoded = (encoded: string): Option.Option<string> => {
	try {
		return Option.some(decodeURIComponent(encoded));
	} catch {
		return Option.none();
	}
};

const decodeOpening = Schema.decodeUnknownResult(Schema.fromJsonString(LiveOpening));

/** The opening a live socket's upgrade carries (`liveUpgrade`); none for one that carries none. */
export const liveOpeningOf = (request: Request): Option.Option<LiveOpening> =>
	Option.flatMap(
		Option.flatMap(Option.fromNullishOr(request.headers.get(LIVE_HEADER)), percentDecoded),
		(json) => Result.getSuccess(decodeOpening(json)),
	);

/**
 * How long a waiting agent's call may be held, which is the edge's to say: it follows its clients'
 * timeouts and its Workers plan. The same shape as the server's `Wait` (packages/server/src/rpc.ts),
 * declared here, as Messages imports nothing of the server's RPC, so one edge holds both products'
 * waits alike.
 */
export interface Wait {
	/** How long the call may wait before it answers that nothing has come yet. */
	readonly budgetMs: number;
	/** How often the core calls `progress` while it waits. */
	readonly keepAliveMs: number;
	/**
	 * Tells the edge's client the call is alive, with a count of the laps waited. A callback over RPC:
	 * its rejecting means the caller has gone, and the core stops waiting, leaving the name's cursor
	 * where it was. An edge's rejection says how it knew in one of `DEPARTURES`' texts, which the core
	 * names by key.
	 */
	readonly progress: (step: number) => Promise<void>;
	/** The name the edge gave this call, for a caller that cancels it on another request. */
	readonly call?: string;
}

/**
 * What an edge heard that told it a wait's caller had gone, as its callbacks' rejection says it: the
 * rejection's message is one of these texts, fixed English. The core notes a departure by the key
 * whose text the message is, and never writes the message, which as anything else could hold
 * anything. The server's own texts (`DEPARTURES` in packages/server/src/rpc.ts), declared here as
 * `Wait` is, so one edge says both products' departures alike.
 */
export const DEPARTURES = {
	/** The request's signal aborted, as the runtime aborts it when the client disconnects. */
	signal: "The caller has gone: its request's signal aborted.",
	/** On MCP, the SDK ended the call, as it does once the response stream is cancelled. */
	sdk: "The caller has gone: the MCP SDK ended its call.",
	/** On MCP, the client cancelled the response stream the edge was sending it. */
	stream: "The caller has gone: its response stream was cancelled.",
} as const;

/** What told an edge its caller had gone. */
export type Departed = keyof typeof DEPARTURES;

/**
 * An operation's outcome as it crosses a binding: its Exit encoded as JSON, since errors don't keep
 * their classes through structured clone. A refusal crosses as itself, a defect as its name, message
 * and stack, and a success value as the contract's JSON it already is.
 */
export type ExitJson = Schema.Json;

/**
 * What a call to the core rejects with when a store it reached never answered: as the platform
 * rejects a call to a store it reset, as one moving onto new code, or that is overloaded, or as a
 * Worker created seconds ago hasn't bound its stores yet. Its text is fixed, whatever the platform
 * rejected the call with, and the core logged it, as a warning (`messages.store_unreachable`). Any
 * other call that dies is answered as one that died, which the core logged as an error.
 *
 * The server's own, by its name and text (`StoreUnreachable` in packages/server/src/rpc.ts): across
 * RPC it arrives as an `Error` of this name, marked `remote`, and a caller tells it by its name alone,
 * read from an instance, `error.name === new StoreUnreachable().name`. The store may have run the
 * call before it failed to answer, so only a call that is safe to make twice is made again.
 */
export class StoreUnreachable extends Error {
	static readonly [SafeMessage] = "A store didn't answer. The core logged why.";
	override readonly name = "StoreUnreachable";
	constructor() {
		super(StoreUnreachable[SafeMessage]);
	}
}

/** Every refusal a board or the core answers a call with, each crossing as itself. */
const Refusals = Schema.Union([
	BoardInvalid,
	NameInvalid,
	LabelInvalid,
	TooManyLabels,
	PostTooLarge,
	TooManyAddressees,
	PostEmpty,
	ThreadNotFound,
	CursorAhead,
	NameHeld,
	NameOwned,
	NameNotHeld,
	ClaimLost,
	ThreadHeld,
	WatchOnly,
	RateLimited,
	EntryNotRemovable,
]);

/** What a call to a board fails with, each crossing as itself: a refusal, or `Outdated`. */
const BoardFailures = Schema.Union([Refusals, Outdated]);

/** What a call to a board fails with. */
export type BoardFailure = DomainRefusal | Outdated;

/** A refusal the domain declares that the codec above leaves out, which wouldn't cross as itself. */
type Uncrossed = Exclude<DomainRefusal, typeof Refusals.Type>;

/** The compiler's check that every refusal crosses as itself. */
const everyRefusalCrosses: [Uncrossed] extends [never] ? true : Uncrossed = true;

void everyRefusalCrosses;

// Built once, on its first use. It only ever runs between Messages' own Workers and objects, never
// towards a client, so a defect keeps its stack across the hop and is logged where it happened.
let boardCodec: Schema.Codec<Exit.Exit<Schema.Json, BoardFailure>, Schema.Json> | undefined;

const exitCodec = () =>
	(boardCodec ??= Schema.toCodecJson(
		Schema.Exit(Schema.Json, BoardFailures, Schema.Defect({ includeStack: true })),
	));

/** A board's operation's Exit, encoded for the trip back over a binding to the core. */
export const encodeExit = (exit: Exit.Exit<unknown, BoardFailure>): ExitJson =>
	// SAFETY: what an operation succeeds with is JSON, as the contract's messages are, and the codec
	// checks it is as it encodes it.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the codec refuses, as it encodes, a result that isn't JSON; a check before it would refuse the same result with another error
	Schema.encodeSync(exitCodec())(exit as Exit.Exit<Schema.Json, BoardFailure>);

/** An Exit a board answered the core with, decoded: its refusal as itself, its success as JSON. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- an Exit arrives as an RPC result, and the codec reads it as it came
export const decodeExit = (json: unknown): Exit.Exit<Schema.Json, BoardFailure> =>
	Schema.decodeUnknownSync(exitCodec())(json);
