import type { Answer, Pause, PauseWord, PersonPause, Removal } from "@loopbacktools/server/rpc";
import { Option, Result, Schema } from "effect";
import type {
	ClaimInput,
	Person,
	PostInput,
	ReadInput,
	ReleaseInput,
	WaitInput,
} from "../contract/index.ts";
import { Person as PersonSchema } from "../contract/schema.ts";
import type { Boards, Claimed, Page, Posted, Released, ThreadClaimed } from "../contract/schema.ts";
import type { PauseAnswer, RefusalProblem, RefusalStatus } from "../domain/refusals.ts";

/**
 * What Messages' core and whatever calls it share: the core's calls as a caller reads them, what each
 * answers with, which are safe to make again, and how long a waiting agent may be held. Messages' own
 * edge reaches the core only through its adapter (`messagesCalls`, ./calls.ts), as an edge Worker
 * reaches a core Worker, and so does a host that mounts Messages beside its own edge, which imports
 * it as `@loopbacktools/messages/rpc`. It knows the contract, the domain's refusals, Effect and the
 * server's RPC, whose answers' shape, wait departures and pauses it publishes as its own, and nothing of the
 * core or the edge. What crosses the binding, each answer carried as a `ServiceResult` naming its
 * revision, is `MessagesCoreRpc` (./wire.ts). How the core calls its own stores is the core's
 * (src/core/rpc.ts). The server's own RPC (packages/server/src/rpc/) is the model.
 */

/**
 * Who is calling Messages' core, as the edge's gate let them in: the workspace they are in, and the
 * person, calling themselves or through one of their agents. Which of the two the edge alone knows,
 * and what a person's own credential may not do, which is everything only a name does, it refuses
 * before the core is called (`asName` in src/edge/handlers.ts).
 */
export interface MessagesCaller {
	readonly space: string;
	readonly person: Person;
	/**
	 * The revision of Messages' contract the caller reads, which the core answers at: Messages' own edge
	 * names 2, and a host that leaves it out is read as 1. A core older than it answers `CoreBehind`.
	 */
	readonly revision?: number;
}

/**
 * An answer the contract declares: its status and the body it carries. The server's own (`Answer`
 * in packages/server/src/rpc.ts), so an answer of either product's core has the one shape.
 */
export type { Answer };

/** A refusal the contract declares, with its problem (`refusalOf` in src/domain/refusals.ts). */
export type Refusal<Status extends number> = Answer<Status, RefusalProblem>;

/**
 * Any refusal the core answers a call with: one the contract declares, or a paused person's agent
 * refused a new thread, in the host's own code and words (`answerTo` in src/domain/refusals.ts).
 */
export type Refused = Refusal<RefusalStatus> | PauseAnswer;

/**
 * What a person's or an agent's call answers: `Body`, at 200, or a refusal at its status. A call the
 * core can't run, because the deployment isn't configured (`NotConfigured`) or the core reads an older
 * revision of Messages' contract than the caller (`CoreBehind`), came to no answer of its own: it
 * fails with `CallFailed` of that code, as a store that didn't answer and a defect do.
 */
export type CoreAnswer<Body> = Answer<200, Body> | Refused;

/**
 * What a board knew of a name's lapse as it wrote it: how many messages were waiting for the name, and
 * the lease nothing was heard from its agent for, in ms.
 */
export const Lapse = Schema.Struct({ waiting: Schema.Number, leaseMs: Schema.Number });

export type Lapse = typeof Lapse.Type;

/** What a board knew of each lapse on a page, by the lapsed entry's `seq`. */
export const Lapses = Schema.Record(Schema.String, Lapse);

export type Lapses = typeof Lapses.Type;

/**
 * What the board knew beside an answer, for the edge's words alone: of each lapse on a page, and of a
 * claimed name, whether it wrote anything a read of the board still shows.
 */
export const Beside = Schema.Struct({
	lapses: Schema.optionalKey(Lapses),
	wrote: Schema.optionalKey(Schema.Boolean),
});

/**
 * What a claim or a call that reads a board's entries answers: a `CoreAnswer`, and beside its body,
 * what the board knew (`Beside`). It is no part of the contract's answer, whose schemas are strict, so
 * an edge before 0.12.0 passes it over, and a core before it leaves it out.
 */
export type ToldAnswer<Body> = (Answer<200, Body> & typeof Beside.Type) | Refused;

/**
 * A person's pause and a host's words, the server's own types, as one host says every product the same
 * words (`corePauseHook` in `@loopbacktools/server/core`). Messages reads those on people, and passes one
 * on a kind of work over, as it has none.
 */
export type { Pause, PauseWord, PersonPause };

/** The fields of `Said`, each read by a schema of its own type: one missing or over is refused. */
type FieldsOf<Said> = { readonly [Field in keyof Required<Said>]: Schema.Codec<Said[Field]> };

/** The last moment a pause may end at, in ms since the epoch, as the server's: 2100-01-01. */
const LAST_MOMENT = Date.UTC(2100, 0, 1);

/**
 * Reads a pause, as the core hands one to its stores: each field of the server's `Pause`, and no
 * other, by the server's own rules (packages/server/src/core/domain/pause.ts), which it doesn't
 * publish, so a word one core refuses the other does too. A test holds the two equal.
 */
const PauseRead = Schema.Struct({
	until: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: LAST_MOMENT })),
	status: Schema.Int.check(Schema.isBetween({ minimum: 400, maximum: 599 })),
	code: Schema.String,
	message: Schema.String,
} satisfies FieldsOf<Pause>);

/** Reads a host's word on one person, as `PauseRead` reads a pause. */
export const PauseWordRead = Schema.Struct({
	person: Schema.String,
	pause: Schema.NullOr(PauseRead),
} satisfies FieldsOf<PersonPause>);

/**
 * Messages' core as its callers read it, through its adapter (`messagesCalls`) over a service binding
 * to its `MessagesCore` entrypoint, typed as the server's core is (`CoreCalls` in
 * packages/server/src/rpc/types.ts). Each call a person or an agent makes answers what it came to
 * (`CoreAnswer`): its body at 200, or the refusal the contract declares for it, at its status. A
 * task's check and cancel refuse nothing: a task's state, or `null` for no such task. A host's calls
 * answer nothing, and are safe to make again: each finishes what a run before it left. A call that
 * came to no answer of its own fails with `CallFailed` (`@loopbacktools/server/rpc`), raised in the
 * caller from the value the core answered: `StoreUnreachable` for a store that never answered,
 * `CallDied` for a defect the core logged, `NotConfigured` for a deployment that can't run it, and
 * `CoreBehind` for a core older than its caller. A platform fault rejects as it came. What crosses
 * the binding is `MessagesCoreRpc` (./wire.ts).
 */
export interface MessagesCoreCalls {
	/**
	 * Takes `name` on `board` (`Claimed`), with `take` from another of the caller's person's agents;
	 * or with `as`, a holder token, claims `thread` for the name it holds (`ThreadClaimed`).
	 */
	claim(caller: MessagesCaller, input: ClaimInput): Promise<ToldAnswer<Claimed | ThreadClaimed>>;
	/** Lets go of the name the token `as` holds, or of `thread`, replying `text` first (`Released`). */
	release(caller: MessagesCaller, input: ReleaseInput): Promise<CoreAnswer<Released>>;
	/** Starts a thread on the board the token `as` names, or replies in one (`Posted`). */
	post(caller: MessagesCaller, input: PostInput): Promise<CoreAnswer<Posted>>;
	/**
	 * A page of `board`'s entries, or with `for` alone, of the board the token names (`Page`); with
	 * neither, the workspace's boards that have opened, as `boards` answers (`Boards`).
	 */
	read(caller: MessagesCaller, input: ReadInput): Promise<ToldAnswer<Page | Boards>>;
	/**
	 * A page of `board`'s entries, or with `for` alone, of the board the token names, for a follower
	 * (`Page`): filtered as a read is, but watching, so it moves no name's cursor and keeps no name
	 * live. With no `after` it starts at the head, an empty page that names it.
	 */
	follow(caller: MessagesCaller, input: ReadInput): Promise<ToldAnswer<Page>>;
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
	wait(caller: MessagesCaller, input: WaitInput, wait: Wait): Promise<ToldAnswer<Page>>;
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
	): Promise<Answer<200, WaitTaskState | null>>;
	/**
	 * What the caller's completed wait task `taskId` came to (`Page`), the same page each time it is
	 * read, handed over as a read for the name is; refused as its claim is once that has ended, and
	 * `null` for no such task, or one still working or cancelled.
	 */
	waitResult(caller: MessagesCaller, taskId: string): Promise<ToldAnswer<Page | null>>;
	/**
	 * The caller stops following their wait task `taskId`, as an MCP client's `tasks/cancel` says
	 * (`WaitTaskState`): one still working is cancelled, and a check held on it hears at once and
	 * answers it cancelled; one that completed stays completed, and one cancelled stays cancelled.
	 * `null` for no such task of the caller's person's. Nothing is handed over: what it waited for
	 * stays for the name's next wait or read.
	 */
	cancelWait(caller: MessagesCaller, taskId: string): Promise<Answer<200, WaitTaskState | null>>;
	/**
	 * WebSocket upgrades only, as `liveUpgrade` makes one: a board's live socket, for the caller it
	 * names, following what it names (`LiveInput`). The board answers 101 with the socket, which sends
	 * the backlog after the cursor and then what each write adds (`LiveFrame`); or, for a socket it
	 * doesn't open, its refusal, as a read of the same is refused, at its status, with its problem as
	 * JSON. A socket it can't open for want of a store's answer is 503 `core.retry_later`, a deployment
	 * that can't run it 500 `server.not_configured`, and one that died 500 `server.defect`, which the
	 * core logged: a raw call, answered as a `Response` to every caller. A request that isn't an
	 * upgrade is answered 426, one that names no caller and nothing to follow 400, and any other path
	 * 404. Only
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
	 * (`CoreRpc.removePerson` in packages/server/src/rpc/types.ts), looking right before the call: a claim
	 * or a wait task already on its way when the removal ran lands nothing after it, and one they make
	 * once it is done, with a credential still let in, can.
	 *
	 * It goes by a number as the server's does, and `removal` names it as there: whatever they do on a
	 * board notes the number of their last removal, and a removal takes only what noted a lower one than
	 * its own, so a run that hangs and goes on once they are back takes nothing of theirs since. A host
	 * that counts its removals gives both calls the same number. With none named, the workspace's
	 * directory gives one of its own, and one that comes while another of the same person is under way
	 * joins it. A call that came late fails with `RemovalLate`.
	 */
	removePerson(space: string, person: string, removal?: Removal): Promise<void>;
	/**
	 * A host's call: keeps its words on the workspace `space`'s people, paused or carrying on, of the
	 * revision `revision`, which rises with each change the host makes. A paused person's agents open no
	 * new thread on any board, and are refused with the pause's own code and words; everything else on a
	 * board carries on. An earlier revision never lands over a later, and the same one again changes
	 * nothing, so a call that failed is made again as it was. A word on a kind of work is passed over, as
	 * the server's core passes it over: Messages has none to stop.
	 */
	pause(space: string, said: ReadonlyArray<PauseWord>, revision: number): Promise<void>;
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
 * Every call the `MessagesCore` entrypoint serves, in `MessagesCoreCalls`'s order. A binding's stub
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
	"startWait",
	"checkWait",
	"waitResult",
	"cancelWait",
	"fetch",
	"erase",
	"removePerson",
	"pause",
	"revision",
	"ready",
] as const satisfies ReadonlyArray<keyof MessagesCoreCalls>;

/** One of the calls `MESSAGES_CORE_CALLS` lists. */
export type MessagesCoreCall = (typeof MESSAGES_CORE_CALLS)[number];

/** The compiler's check that `MESSAGES_CORE_CALLS` lists every call. */
const everyCallListed: [Exclude<keyof MessagesCoreCalls, MessagesCoreCall>] extends [never]
	? true
	: Exclude<keyof MessagesCoreCalls, MessagesCoreCall> = true;

void everyCallListed;

/**
 * The calls whose second run, with the same arguments, changes nothing the first left and answers as
 * the first did, so a caller that never heard a call's answer, as from a store that never answered
 * (`StoreUnreachable`), may make it again, as the server's `REPEATABLE_CALLS` are its core's. They
 * are the reads that move nothing: a follower's read, which moves no name's cursor and keeps no name
 * live, the workspace's boards, and a completed wait task's page, the same each time it is read; the
 * host's erasure and removal of a person, which a second run finds done: a removal that named its
 * number is then refused as late, taking nothing (`RemovalLate`), and one that named none takes the next
 * number and nothing else; its words on people,
 * which a second run says again; and the revision and readiness.
 *
 * Every other call may change something the second time, or answer otherwise: a read or a wait for
 * a name, which hands over what reached it and moves its cursor; a claim, a release, a post and an
 * entry's removal, which the second finds made; a wait task started, which the second starts again;
 * a task's check and cancel, which write as they run; and a socket's upgrade.
 */
export const MESSAGES_REPEATABLE_CALLS: ReadonlySet<keyof MessagesCoreCalls> = new Set<
	keyof MessagesCoreCalls
>(["follow", "boards", "waitResult", "erase", "removePerson", "pause", "revision", "ready"]);

/**
 * A new thread a board hands its host to count (`ThreadCounts` in src/core/thread-counts.ts): an id of
 * its own, so one handed over twice is counted once; the person whose agent opened it; and when, in
 * ms since the epoch.
 */
export interface CountedThread {
	readonly id: string;
	readonly person: string;
	readonly at: number;
}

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
 * A wait task as it was started (`MessagesCoreCalls.startWait`): its id, the board's name, a dot and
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
 * A wait task as it stands (`MessagesCoreCalls.checkWait`): working on, completed, or cancelled by its
 * caller (`MessagesCoreCalls.cancelWait`); when it was started, and when it last changed, as ISO 8601:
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
	caller: Schema.Struct({
		space: Schema.String,
		person: PersonSchema,
		revision: Schema.optionalKey(Schema.Number),
	}),
	input: LiveInput,
	until: Schema.optionalKey(Schema.Number),
});

export type LiveOpening = typeof LiveOpening.Type;

/** Where the core, and a board after it, take a live socket: `MessagesCoreCalls.fetch` at this path. */
export const LIVE_PATH = "/live";

/**
 * The header a live socket's upgrade carries its opening in, as JSON (`LiveOpening`), percent-encoded:
 * its caller and what it follows, never in its address, as a holder token and a label's value are no
 * address's to hold.
 */
export const LIVE_HEADER = "Loopback-Messages-Live";

/**
 * The code a board closes a socket with once it has ended for good, which the core and the edge both
 * read: a wait whose holder's claim ended, taken over, released or lapsed, or whose person was
 * removed; a live socket whose credential ran out, whose name's claim ended, or whose person was
 * removed. A wait opened again for it gets no further, and the edge ends the stream relaying a live
 * socket closed so. One in the range applications define.
 */
export const ENDED_CODE = 4001;

/**
 * The request that opens a board's live socket through `MessagesCoreCalls.fetch`: an upgrade carrying
 * who opens it, `caller`, what it follows, `input`, and when the caller's credential runs out,
 * `until`, in epoch milliseconds, or `Infinity` for one that doesn't, where anything else that is no
 * time counts as run out; and `headers`, which should be the upgrade's own, `Upgrade`, `Connection`
 * and `Sec-WebSocket-*`, never a credential.
 */
export const liveUpgrade = (
	{
		caller,
		input,
		until,
	}: { readonly caller: MessagesCaller; readonly input: LiveInput; readonly until: number },
	headers: Headers | Readonly<Record<string, string>>,
): Request => {
	// The opening crosses as JSON, which has neither `Infinity` nor `NaN`: without an end it has none,
	// and an end that is no time goes as the first there is.
	const opening: LiveOpening =
		until === Number.POSITIVE_INFINITY
			? { caller, input }
			: { caller, input, until: Number.isFinite(until) ? until : 0 };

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
	/**
	 * When the call must be answered by, in epoch milliseconds: the edge sets it as the call arrives,
	 * to the earlier of its arrival plus 50 s and the credential's end, so a client that gives up after
	 * 60 s is answered first. An edge that names none is held to `budgetMs` and 50 s.
	 */
	readonly until?: number;
}

/**
 * What an edge heard that told it a wait's caller had gone, as its callbacks' rejection says it, and
 * the key each is noted by (`Departed`): the rejection's message is one of these texts, fixed
 * English. The core notes a departure by the key whose text the message is, and never writes the
 * message, which as anything else could hold anything. The server's own (`DEPARTURES` and
 * `Departed` in packages/server/src/rpc.ts), so one edge says both products' departures alike.
 */
export { DEPARTURES, type Departed } from "@loopbacktools/server/rpc";

/**
 * Which removal of a person a host's call is, and how a core reads it: the server's own, so a host names
 * one removal to both products in the same words.
 */
/** The words of a host on people among all it says. */
export { onPeople } from "@loopbacktools/server/rpc";

export { type Removal, removalBug, removalNamed } from "@loopbacktools/server/rpc";

/**
 * The calls that answer bare by construction, never as a `ServiceResult`, as the server's `RAW_CALLS`
 * are: `revision`, the version handshake, and `fetch`, a live socket's upgrade, which answers a
 * `Response`, the failures it meets among them.
 */
export const MESSAGES_RAW_CALLS = [
	"fetch",
	"revision",
] as const satisfies ReadonlyArray<MessagesCoreCall>;

/** One of the calls `MESSAGES_RAW_CALLS` lists. */
export type MessagesRawCall = (typeof MESSAGES_RAW_CALLS)[number];

/**
 * The host's calls, each naming the revision of the answer it reads as its last argument, after every
 * other at the method's full arity (`MessagesCoreRpc` in ./wire.ts): they take no caller, which
 * carries it on every other call.
 */
export const MESSAGES_HOST_CALLS = [
	"erase",
	"removePerson",
	"pause",
	"ready",
] as const satisfies ReadonlyArray<MessagesCoreCall>;

/** One of the calls `MESSAGES_HOST_CALLS` lists. */
export type MessagesHostCall = (typeof MESSAGES_HOST_CALLS)[number];
