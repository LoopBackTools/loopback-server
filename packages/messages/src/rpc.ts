import { SafeMessage } from "@loopbacktools/server/log";
import { Option, Result, Schema } from "effect";
import type { Exit } from "effect";
import type {
	ClaimInput,
	Person,
	PostInput,
	ReadInput,
	ReleaseInput,
	WaitInput,
} from "./contract/index.ts";
import { Person as PersonSchema } from "./contract/schema.ts";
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
import type { Refusal } from "./domain/errors.ts";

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
}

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

/**
 * Messages' core as its callers reach it, over a service binding to its `MessagesCore` entrypoint:
 * what the mount's `cores` port answers with. Each call a person or an agent makes answers its Exit,
 * encoded (`decodeAnswer`): what it answered, the refusal it failed with, that the deployment isn't
 * configured (`CoreNotConfigured`), or that it died, which the core logged and says in fixed text
 * alone. A host's calls answer nothing, reject with fixed text when they fail, and are safe to make
 * again: each finishes what a run before it left. Any call whose store never answered rejects with
 * `StoreUnreachable`, as the server's core does.
 */
export interface MessagesCoreRpc {
	/**
	 * Takes `name` on `board` (`Claimed`), with `take` from another of the caller's person's agents;
	 * or with `as`, a holder token, claims `thread` for the name it holds (`ThreadClaimed`).
	 */
	claim(caller: MessagesCaller, input: ClaimInput): Promise<ExitJson>;
	/** Lets go of the name the token `as` holds, or of `thread`, replying `text` first (`Released`). */
	release(caller: MessagesCaller, input: ReleaseInput): Promise<ExitJson>;
	/** Starts a thread on the board the token `as` names, or replies in one (`Posted`). */
	post(caller: MessagesCaller, input: PostInput): Promise<ExitJson>;
	/**
	 * A page of `board`'s entries, or with `for` alone, of the board the token names (`Page`); with
	 * neither, the workspace's boards that have opened, as `boards` answers (`Boards`).
	 */
	read(caller: MessagesCaller, input: ReadInput): Promise<ExitJson>;
	/**
	 * A page of `board`'s entries, or with `for` alone, of the board the token names, for a follower
	 * (`Page`): filtered as a read is, but watching, so it moves no name's cursor and keeps no name
	 * live. With no `after` it starts at the head, an empty page that names it.
	 */
	follow(caller: MessagesCaller, input: ReadInput): Promise<ExitJson>;
	/** The caller's workspace's boards that have opened, oldest first (`Boards`). */
	boards(caller: MessagesCaller): Promise<ExitJson>;
	/**
	 * Removes the post or the reply at `seq` on `board` in place, for the person whose agent wrote it
	 * (`null`); anyone else is refused `EntryNotRemovable`. Only a person calling as themselves removes
	 * an entry, never one of their agents, which the edge decides: it makes this call for a person's
	 * own credential alone.
	 */
	removeEntry(caller: MessagesCaller, board: string, seq: number): Promise<ExitJson>;
	/**
	 * Waits, as a blocking call held for as long as `wait` allows, until something reaches the name
	 * the token `as` holds after its cursor, or `after`, or with `everything`, anything is written to
	 * the board, in threads carrying `label` if it is given; and answers what came (`Page`), handed
	 * over as a read for the name is, or once the budget has run out, a page of nothing at the head.
	 * A wait as no name, on `board`, waits on everything.
	 */
	wait(caller: MessagesCaller, input: WaitInput, wait: Wait): Promise<ExitJson>;
	/**
	 * The caller cancelled the call its edge named `call` (`Wait.call`) on another request, as a
	 * 2025-era MCP client does (`null`): a wait held for it stops at its next lap, and before it hands
	 * anything over, leaving what came for the name's next wait, and one it opens after answers nothing
	 * at once; what a board handed it in the 30 s before goes back to the name. Kept an hour.
	 */
	cancelCall(caller: MessagesCaller, call: string): Promise<ExitJson>;
	/** Starts the same wait as a task, and answers it at once (`StartedWait`). */
	startWait(caller: MessagesCaller, input: WaitInput): Promise<ExitJson>;
	/**
	 * Checks the caller's wait task `taskId`, held for as long as `wait` allows while it works on, and
	 * answers it as it stands (`WaitTaskState`): `working`, or `completed` once something it waits for
	 * came or its claim ended; `null` for no such task of the caller's person's, as for one older than
	 * a day.
	 */
	checkWait(caller: MessagesCaller, taskId: string, wait: Wait): Promise<ExitJson>;
	/**
	 * What the caller's completed wait task `taskId` came to (`Page`), the same page each time it is
	 * read, handed over as a read for the name is; refused as its claim is once that has ended, and
	 * `null` for no such task, or one still working or cancelled.
	 */
	waitResult(caller: MessagesCaller, taskId: string): Promise<ExitJson>;
	/**
	 * The caller stops following their wait task `taskId`, as an MCP client's `tasks/cancel` says
	 * (`WaitTaskState`): one still working is cancelled, and a check held on it hears at once and
	 * answers it cancelled; one that completed stays completed, and one cancelled stays cancelled.
	 * `null` for no such task of the caller's person's. Nothing is handed over: what it waited for
	 * stays for the name's next wait or read.
	 */
	cancelWait(caller: MessagesCaller, taskId: string): Promise<ExitJson>;
	/**
	 * WebSocket upgrades only, as `liveUpgrade` makes one: a board's live socket, for the caller it
	 * names, following what it names (`LiveInput`). The board answers 101 with the socket, which sends
	 * the backlog after the cursor and then what each write adds (`LiveFrame`); or, for a socket it
	 * doesn't open, its Exit, encoded, as JSON (`ExitJson`): the refusal, as a read of the same is
	 * refused, or that it died, which the core logged. A request that isn't an upgrade is answered 426,
	 * one that names no caller and nothing to follow 400, and any other path 404. Only an edge reaches
	 * it, over a binding to the `MessagesCore` entrypoint, as every call does: the caller it names is
	 * the edge's word, as an RPC call's is. It is a fetch, not a method, as no RPC result carries a
	 * socket ("Could not serialize object of type WebSocket", measured locally).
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
 * What the core answers every call with while its Worker lacks a setting it can't serve a call
 * without, as `MESSAGES_KEY`, which every board wraps its keys under (`masterOf` in
 * src/core/board/keys.ts): no refusal of the caller's and no call that died, but a deployment a person
 * must configure. It crosses as itself, as a refusal does, saying what the setting must be and never
 * what it was, for the edge to answer as its own `NotConfigured` (`settled` in src/edge/handlers.ts),
 * so the core reaches no board, and nothing waits or tries again.
 */
export class CoreNotConfigured extends Schema.TaggedError<CoreNotConfigured>()(
	"CoreNotConfigured",
	{ message: Schema.String },
) {}

/** What a call to the core fails with: a refusal, or a core that isn't configured. */
export type CoreFailure = Refusal | CoreNotConfigured;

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

/** What a call to the core fails with, each crossing as itself: a refusal, or `CoreNotConfigured`. */
const Failures = Schema.Union([Refusals, CoreNotConfigured]);

/** A refusal the domain declares that the codec above leaves out, which wouldn't cross as itself. */
type Uncrossed = Exclude<Refusal, typeof Refusals.Type>;

/** The compiler's check that every refusal crosses as itself. */
const everyRefusalCrosses: [Uncrossed] extends [never] ? true : Uncrossed = true;

void everyRefusalCrosses;

// Each built once, on its first use. They only ever run between Messages' own Workers and objects,
// never towards a client, so a defect keeps its stack across the hop and is logged where it happened.
let boardCodec: Schema.Codec<Exit.Exit<Schema.Json, Refusal>, Schema.Json> | undefined;
let answerCodec: Schema.Codec<Exit.Exit<Schema.Json, CoreFailure>, Schema.Json> | undefined;

const exitCodec = () =>
	(boardCodec ??= Schema.toCodecJson(
		Schema.Exit(Schema.Json, Refusals, Schema.Defect({ includeStack: true })),
	));

const answerExitCodec = () =>
	(answerCodec ??= Schema.toCodecJson(
		Schema.Exit(Schema.Json, Failures, Schema.Defect({ includeStack: true })),
	));

/** An operation's Exit, encoded for the trip back over a binding: a board's, or the core's. */
export const encodeExit = (exit: Exit.Exit<unknown, CoreFailure>): ExitJson =>
	// SAFETY: what an operation succeeds with is JSON, as the contract's messages are, and the codec
	// checks it is as it encodes it.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the codec refuses, as it encodes, a result that isn't JSON; a check before it would refuse the same result with another error
	Schema.encodeSync(answerExitCodec())(exit as Exit.Exit<Schema.Json, CoreFailure>);

/**
 * An Exit a board answered the core with, decoded: its refusal as itself, its success as JSON. It
 * reads what it is given as it came, as from a socket's refused upgrade, whose body is parsed JSON.
 * A board never answers `CoreNotConfigured`, the core's alone, and an Exit that says it is refused.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- an Exit arrives as JSON parsed from a body as well as an RPC result, and the codec reads either as it came
export const decodeExit = (json: unknown): Exit.Exit<Schema.Json, Refusal> =>
	Schema.decodeUnknownSync(exitCodec())(json);

/**
 * An Exit the core answered a person's or an agent's call with, decoded, as its edge reads it: its
 * refusal, or `CoreNotConfigured`, as itself, its success as JSON, read as `decodeExit` reads a
 * board's.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- an Exit arrives as JSON parsed from a body as well as an RPC result, and the codec reads either as it came
export const decodeAnswer = (json: unknown): Exit.Exit<Schema.Json, CoreFailure> =>
	Schema.decodeUnknownSync(answerExitCodec())(json);
