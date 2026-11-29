import { Data, Effect, Predicate, Schedule, Schema } from "effect";
import type { Exit } from "effect";
import {
	AskChanged,
	AskClosed,
	AskDenied,
	AskNotFound,
	AskOpen,
	ContentInvalid,
	NotOpened,
	NotYourTurn,
	ReplyInvalid,
	ReplyTooLarge,
	SnoozeInvalid,
	SpaceErasing,
	SpacePaused,
	TicketInvalid,
	TooManyGroups,
	WorkspaceGroupsFull,
	HookUndecidable,
	SignInStale,
	UploadExpired,
	UploadNotFound,
	UploadRejected,
} from "../domain/errors.ts";
import type { Reading } from "../domain/reader.ts";
import type { StoreName } from "./names.ts";
import { SpaceUnreachable } from "./services.ts";
import { ThreadUnreadable } from "./store.ts";
import { personOperations, spaceOperations } from "./tables.ts";
import type { askOperations, OperationName } from "./tables.ts";

export type { OperationName };

/**
 * The version of the code making a call: the contract revision it writes, and the deploy it is part
 * of. A store compares them with its own, since for a while after a deploy the Worker and a store
 * can run different code. `build` is the version's creation time, from Cloudflare's version
 * metadata, and absent where there is none (local tests): then nothing is compared.
 *
 * `edgeBuild` is the build of the edge whose call the core is running, when it named one: never
 * compared with the store's own, it only tells the store's inbox sockets which code serves them when
 * it is later than any edge the store has met (`Inboxes.meet`).
 */
export interface Caller {
	readonly revision: number;
	readonly build?: string | undefined;
	readonly edgeBuild?: string | undefined;
}

/**
 * What every call to a store carries beside its arguments: the code's version, who is reading, and
 * the store the caller meant. A person's store learns from it whose store it is, on its first call,
 * and refuses as a defect a call meant for anyone else's. A call by ref, which knows no name, says
 * none. The workspace's store reaching an owner's store for a sharee says too how many times they
 * have left the workspace (`Reading.epoch`).
 */
export interface CallEnvelope extends Caller {
	readonly reader: Reading;
	readonly store?: StoreName;
	/**
	 * `false` when the call may not make a person's store learn whose it is, as the workspace's store
	 * reaching an owner's store says: it reaches a store that holds asks, which only a store that
	 * knows whose it is does, so one that doesn't, erased with its person or its workspace, refuses
	 * the call as `SpaceErasing`, and registers no one. Only a person's own call, which their
	 * credential let in, makes their store learn.
	 */
	readonly learns?: false;
}

/** The name a person's store goes by in its namespace: the workspace and the person. */
export const personName = (space: string, person: string) => JSON.stringify([space, person]);

/**
 * A person's store's ref, as upload addresses, file keys and event tickets carry it: `p` and its
 * object id. The workspace's store's ref is its object id alone.
 */
export const personRef = (objectId: string) => `p${objectId}`;

/**
 * Every place a store can be asked to be made near, as a deployment names one in its
 * `LOOPBACK_STORE_LOCATION`: the core refuses any other, which stops every store. Published, so a
 * deployment that chooses where each workspace's stores go offers only these.
 */
export const STORE_LOCATIONS = [
	"wnam",
	"enam",
	"sam",
	"weur",
	"eeur",
	"apac",
	"apac-ne",
	"apac-se",
	"oc",
	"afr",
	"me",
] as const satisfies ReadonlyArray<DurableObjectLocationHint>;

/** A place a store can be made near: one of `STORE_LOCATIONS`. */
export type StoreLocation = (typeof STORE_LOCATIONS)[number];

/** Whether a value is a place a store can be made near, exactly as `STORE_LOCATIONS` names it. */
export const isStoreLocation = (value: unknown): value is StoreLocation =>
	STORE_LOCATIONS.some((location) => location === value);

/**
 * Where a deployment has every store made: its `LOOPBACK_STORE_LOCATION` setting, a location hint,
 * which it may set per workspace. A store's place is chosen when it is made, and the core can't
 * learn where that was, so the hint is the deployment's. Unset or empty, no hint is given. A value
 * that is no location throws, saying what it must be.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the read of a setting from the env the published stores take as unknown: a schema in its place would refuse in other words, and a narrower type takes an assertion
export const locationOf = (env: unknown): StoreLocation | undefined => {
	// SAFETY: the env is the one the platform hands a store's class, an object of the deployment's
	// bindings and settings; the setting is read as unknown and checked below.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the env is read as the platform hands it: a check that it is an object would answer an env of null or undefined with no location, where reading it throws today
	const value = (env as { readonly LOOPBACK_STORE_LOCATION?: unknown }).LOOPBACK_STORE_LOCATION;

	if (value === undefined || value === "") {
		return undefined;
	}

	if (!isStoreLocation(value)) {
		throw new Error(
			`LOOPBACK_STORE_LOCATION must be one of ${STORE_LOCATIONS.join(", ")}, not ${JSON.stringify(value)}.`,
		);
	}

	return value;
};

/** A store reached by its name, made at the deployment's location when it is made. */
export const storeStub = <T extends Rpc.DurableObjectBranded | undefined>(
	namespace: DurableObjectNamespace<T>,
	name: string,
	location: DurableObjectLocationHint | undefined,
): DurableObjectStub<T> =>
	location === undefined
		? namespace.getByName(name)
		: namespace.getByName(name, { locationHint: location });

/**
 * The one frame a store sends an agent's wait socket (`/wait/<askId>`): a reply landed on the ask,
 * for the agent to take with `takeReply`. Anything else a wait socket hears is the auto-response to
 * its pings.
 */
export const REPLY_FRAME = "reply";

/**
 * The frame a space sends a wait socket whose blocking call its caller cancelled on another request:
 * the wait stops, and leaves any reply for the retry.
 */
export const LEFT_FRAME = "left";

/**
 * The header a Worker's wait names the person's store it is for with, as a call's envelope names
 * it (`CallEnvelope.store`, as JSON): a person's store admits a wait as it admits a call, so one
 * that must learn whose it is mid-removal refuses it as `SpaceErasing`.
 */
export const STORE_HEADER = "Loopback-Store";

/**
 * The header the core names the build of the edge that handed it an inbox's socket upgrade with, on
 * the upgrade it hands the store: the edge's own word, passed on as it came (`EDGE_BUILD_HEADER` of
 * the core's RPC, the same header, named here too as the store takes nothing from that module but
 * its types). The store meets it as it accepts the socket.
 */
export const STORE_EDGE_BUILD_HEADER = "Loopback-Edge-Build";

/**
 * The status a person's store answers a wait with when it refuses it as `SpaceErasing`: it can't
 * learn whose it is, as its person's removal, or its workspace's erasure, is under way.
 */
export const ERASING_STATUS = 410;

/**
 * Where a Worker opens an agent's wait for the reply to its turn `afterSeq` of an ask, for the
 * blocking call `call` names, when its edge named it: a hash of who called and that name.
 */
export const waitPath = (askId: string, afterSeq: number, call?: string) =>
	`/wait/${encodeURIComponent(askId)}/${afterSeq}${
		call === undefined ? "" : `?call=${encodeURIComponent(call)}`
	}`;

/** A deployment's build, from its version metadata binding, if it has one. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the read of a setting from the env the published stores take as unknown: a schema in its place would refuse in other words, and a narrower type takes an assertion
export const buildOf = (env: unknown): string | undefined => {
	// SAFETY: the env is the one the platform hands a store's class, an object of the deployment's
	// bindings, whose version metadata binding, when it has one, is an object; its timestamp is read
	// as unknown and checked below.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the env is read as the platform hands it: a check that it is an object would answer an env of null or undefined with no build, where reading it throws today
	const metadata = (env as { readonly CF_VERSION_METADATA?: { readonly timestamp?: unknown } })
		.CF_VERSION_METADATA;

	return Predicate.isString(metadata?.timestamp) ? metadata.timestamp : undefined;
};

/** Whether a build is from a later deploy than another; unknown when either is. */
export const isLater = (build: string | undefined, than: string | undefined): boolean =>
	build !== undefined && than !== undefined && Date.parse(build) > Date.parse(than);

/**
 * A space's refusal of a call from newer code than its own: it ran nothing, and restarts onto the new
 * code a moment later. The client tries the call again, whatever it is, and never hands this on.
 */
export class Outdated extends Schema.TaggedError<Outdated>()("Outdated", {}) {}

/**
 * What a space that has refused newer code aborts with when it restarts onto it, and so the message
 * of the error a call that reaches it as it restarts is rejected with.
 */
export const RESTART_REASON = "Newer code called this space: restarting onto it.";

/** Every error a space operation fails with. */
export const SpaceFailure = Schema.Union([
	AskNotFound,
	AskClosed,
	AskOpen,
	AskChanged,
	NotYourTurn,
	NotOpened,
	ReplyInvalid,
	ReplyTooLarge,
	AskDenied,
	SnoozeInvalid,
	ContentInvalid,
	TicketInvalid,
	UploadNotFound,
	UploadExpired,
	UploadRejected,
	SpaceErasing,
	SpacePaused,
	TooManyGroups,
	WorkspaceGroupsFull,
	HookUndecidable,
	SignInStale,
]);

export type SpaceFailure = typeof SpaceFailure.Type;

/**
 * An operation's outcome as it crosses the RPC boundary. Errors do not survive structured clone
 * with their tags, so every answer is its Exit encoded as JSON: a failure as itself, and a defect
 * as itself when it is one of ours that dies in a store and crosses it, and otherwise as its name,
 * message and stack. Success values are the contract's own JSON shapes and pass through unchanged.
 */
export type ExitJson = Schema.Json;

/** What a call can fail with across the boundary: an operation's errors, or the space's refusal. */
const CallFailure = Schema.Union([...SpaceFailure.members, Outdated]);

type CallFailure = typeof CallFailure.Type;

// This codec only ever runs between the Worker and its own Durable Objects, or between two of them,
// never towards a client. Our errors that die inside one store and cross it cross as themselves, so
// a caller a store away tells them by their class, as the core's `unreachable` does: a store that
// never answered the one calling it (`SpaceUnreachable`), and a thread it can't read
// (`ThreadUnreadable`). Any other defect keeps its stack across the hop, so it is logged where it
// happened.
let codec: Schema.Codec<Exit.Exit<Schema.Json, CallFailure>, Schema.Json> | undefined;

const exitCodec = () =>
	(codec ??= Schema.toCodecJson(
		Schema.Exit(
			Schema.Json,
			CallFailure,
			Schema.Union([SpaceUnreachable, ThreadUnreadable, Schema.Defect({ includeStack: true })]),
		),
	));

export const encodeExit = (exit: Exit.Exit<unknown, CallFailure>): ExitJson =>
	// SAFETY: what an operation succeeds with is JSON, as the contract's messages and the store's
	// records are, and the codec checks it is as it encodes it.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the codec refuses, as it encodes, a result that isn't JSON; a check before it would refuse the same result with another error
	Schema.encodeSync(exitCodec())(exit as Exit.Exit<Schema.Json, CallFailure>);

const decodeExit = (json: ExitJson) => Schema.decodeUnknownSync(exitCodec())(json);

/** What the Worker holds to reach a store: its object's single RPC entry point. */
export interface StoreStub {
	call(
		method: OperationName,
		args: ReadonlyArray<unknown>,
		envelope: CallEnvelope,
	): Promise<ExitJson>;
}

/**
 * What a store serves over RPC, all of it: its single entry point, `call`, and `erase`, each a call
 * the core makes of it. Its `fetch` takes a WebSocket, never a call, and its hooks are named by
 * symbols, which no binding can name (SC-RPC-4).
 */
export interface StoreRpc extends StoreStub {
	erase(): Promise<void>;
}

/** A table of operations, each an Effect a store runs. */
type Table = Readonly<
	Record<string, (...args: Array<never>) => Effect.Effect<unknown, unknown, unknown>>
>;

/**
 * A store's operations as the core Worker sees them: the same signatures, needing no services, and
 * failing as well with `Refusal`, what the store may answer any call with.
 */
export type StoreClient<Ops extends Table, Refusal = never> = {
	readonly [K in keyof Ops]: (
		...args: Parameters<Ops[K]>
	) => Effect.Effect<
		Effect.Success<ReturnType<Ops[K]>>,
		Effect.Error<ReturnType<Ops[K]>> | Refusal
	>;
};

/** What either store's client does: read and reply to the asks it holds, and serve their images. */
export type AskClient = StoreClient<typeof askOperations, SpaceErasing>;

export type PersonClient = StoreClient<typeof personOperations, SpaceErasing>;

export type PersonByRefClient = StoreClient<typeof personOperations, UploadNotFound>;

export type SpaceClient = StoreClient<typeof spaceOperations>;

/** What the platform marks a failure of a Durable Object's call or storage with. */
type PlatformMarks =
	| {
			readonly retryable?: unknown;
			readonly overloaded?: unknown;
			readonly durableObjectReset?: unknown;
			readonly message?: unknown;
	  }
	| null
	| undefined;

/**
 * What the platform marked a failure with: its own properties and its class's, when it is an object or
 * a function. Anything else holds no marks, as a string's or a number's properties are none of them.
 */
const marksOf = (cause: unknown): PlatformMarks =>
	Predicate.isObjectKeyword(cause) ? cause : undefined;

/**
 * Whether the platform says what failed may be tried again: never when the object is overloaded;
 * otherwise when Cloudflare marks it retryable, or the object was reset. Cloudflare marks any reset
 * of the object `durableObjectReset`: an abort, as a space's own restart onto newer code is, but also
 * a storage operation that ran past its timeout, an internal storage error, or the storage cache
 * overflowing the isolate's memory. It reads a call's rejection and a failure inside a store alike.
 */
export const platformRetryable = (cause: unknown): boolean => {
	const marks = marksOf(cause);

	return (
		marks?.overloaded !== true && (marks?.retryable === true || marks?.durableObjectReset === true)
	);
};

/**
 * One try at a call that the object never answered: it was reset (by a deploy, or by the space
 * restarting itself onto newer code), was overloaded, or the transport failed.
 */
class Refused extends Data.TaggedError("Refused")<{ readonly cause: unknown }> {
	/**
	 * Whether it is safe to try again, for a call that is safe to run twice: when the platform says so
	 * (`platformRetryable`), or the call met a space's own restart, which rejects it with
	 * `RESTART_REASON` as its message and Cloudflare does not mark retryable; never when the object is
	 * overloaded. A reset the call itself causes, such as a read that overflows the cache, comes back
	 * with every try, so no refusal is tried again more than `RETRY.times` times.
	 */
	get retryable(): boolean {
		const marks = marksOf(this.cause);

		return (
			platformRetryable(marks) || (marks?.overloaded !== true && marks?.message === RESTART_REASON)
		);
	}
}

/**
 * A deploy resets every space, and a space restarts itself once newer code calls it; either way its
 * new instance is up within moments, and a retry on a fresh stub reaches it.
 */
const RETRY = {
	schedule: Schedule.exponential("100 millis").pipe(Schedule.jittered),
	times: 5,
	while: (refused: Refused) => refused.retryable,
};

/**
 * Sends one call to a space. `send` must reach it on a fresh stub each time it runs, since a stub is
 * no use once its object has reset. A call the object never answered is a defect, `SpaceUnreachable`
 * carrying what the platform last rejected it with, unless `safeTwice` says running it again is
 * safe: then it is tried again while the refusal is retryable, at most `RETRY.times` times, and is
 * that defect once the tries are spent. Every call sent through this retries the same refusals,
 * within the same bound.
 */
export const callSpace = <A>(send: () => Promise<A>, safeTwice: boolean): Effect.Effect<A> => {
	const once = Effect.tryPromise({ try: send, catch: (cause) => new Refused({ cause }) });

	return (safeTwice ? Effect.retry(once, RETRY) : once).pipe(
		Effect.catchTag("Refused", ({ cause }) => Effect.die(new SpaceUnreachable({ cause }))),
	);
};

/**
 * A space restarting onto new code takes a moment, and refuses as `Outdated` until it has; the
 * retries outlast that.
 */
const OUTDATED_RETRY = {
	schedule: Schedule.exponential("50 millis").pipe(Schedule.jittered),
	times: 6,
	// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
	while: (failure: unknown): failure is Outdated => failure instanceof Outdated,
};

/**
 * A typed client builder for one kind of store, over its operations table: `idempotent` names the
 * operations that are safe to run twice. Each client is for one store, reached through `stub`, and
 * every call carries `envelope`. Each call is decoded back into the operation's own success value
 * or tagged error. A call the object never answered is tried again on a fresh stub when the operation
 * is safe to run twice and the refusal is retryable: marked so by Cloudflare, as it advises, or a
 * reset, by a deploy or by the store's own restart onto newer code. Otherwise, and always when the
 * object is overloaded, it is a defect, `SpaceUnreachable`. A call a store refused as `Outdated` ran
 * nothing, so it is tried again whatever it is, until the store is on the new code; one it still
 * refuses so once the tries are spent was never answered on its merits, and is `SpaceUnreachable`
 * too. `Refusal` is a failure the store may answer any call with, beyond the operation's own: a
 * person's store refuses every call as `SpaceErasing` while it can't learn whose it is.
 */
export const storeClient =
	<Ops extends Table, Refusal = never>(operations: Ops, idempotent: ReadonlySet<keyof Ops>) =>
	(stub: () => StoreStub, envelope: CallEnvelope): StoreClient<Ops, Refusal> =>
		// SAFETY: the client holds one entry for each operation of the table, by its name, which calls
		// that operation in the store and answers as it does, failing as well with the store's Refusal.
		// oxlint-disable-next-line anti-slop/no-chained-type-assertions, quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- the client is built from its table at run time, an object TypeScript types by a string index, which it relates to no type mapped over a generic table's names, so no single assertion reaches the client's type, and no check could tell its functions' types
		Object.fromEntries(
			// SAFETY: a store's table is one of the tables of operations, whose names are the
			// operations' names, so each of its own keys is an OperationName.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a check of each name against the operations' would add a refusal of a table's name that isn't one, which the store refuses today when the call reaches it
			(Object.keys(operations) as Array<keyof Ops & OperationName>).map((method) => {
				// Only an operation that is safe to run twice is tried again, even after a reset: a reset
				// can land after the store ran the call and before its answer left, so a reply, say, may
				// already be recorded, and running it again could apply it twice.
				const attempt = (args: ReadonlyArray<unknown>) =>
					callSpace(() => stub().call(method, args, envelope), idempotent.has(method)).pipe(
						Effect.flatMap((json) => decodeExit(json)),
					);

				return [
					method,
					(...args: Array<unknown>) =>
						attempt(args).pipe(
							Effect.retry(OUTDATED_RETRY),
							Effect.catchIf(
								// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
								(failure) => failure instanceof Outdated,
								(outdated) => Effect.die(new SpaceUnreachable({ cause: outdated })),
							),
						),
				];
			}),
		) as unknown as StoreClient<Ops, Refusal>;

/**
 * Reads, and writes that leave a store as the first run did, a person's marks among them, which a
 * person's store serves; the workspace's serves only `page` of them. A reply or an event ticket is
 * not: a second run is refused, or issues another.
 */
const SAFE_TWICE = ["get", "page", "snooze", "wake", "archive", "unarchive", "findUpload"] as const;

/**
 * What a person's store serves that is safe to run twice. An agent's moves are too, as a retried
 * move rejoins the one it repeats, and so is closing what the terminal answered, which finds it
 * closed the second time, keeping a session's project, which a second run keeps the same, reading
 * several asks for the workspace's store, and recording an upload's bytes, which answers the same
 * receipt again; an upload ticket or its claim is not. So is taking a permission prompt's decision
 * at once (`decision`): a second run finds an Allow the first took spent, and its call is put to the
 * person afresh, so an Allow is never handed over twice. So is taking someone who leaves out of the
 * asks' audiences (`removeSharee`), which finds them gone, and closing the room sockets of those whose
 * access changed (`leaveRooms`), which finds none. A pass onto a thread's room is not: a second run
 * issues another.
 */
const PERSON_SAFE_TWICE = new Set<keyof typeof personOperations>([
	...SAFE_TWICE,
	"open",
	"plan",
	"permission",
	"decision",
	"hookOf",
	"workingOf",
	"pausedOn",
	"pausedNow",
	"setPause",
	"denied",
	"terminal",
	"sessionProject",
	"update",
	"close",
	"takeReply",
	"markDelivered",
	"cancelCall",
	"followTask",
	"cancelTask",
	"cancelledOf",
	"search",
	"findMany",
	"completeUpload",
	"removeSharee",
	"leaveRooms",
]);

/**
 * The client for a person's store, reached by its name. Every call may fail as `SpaceErasing`
 * besides: a person's store that must learn whose it is (`Person.admit`) while its workspace is
 * erased, or its person removed, can't join the registry, and refuses the call.
 */
export const personClient = storeClient<typeof personOperations, SpaceErasing>(
	personOperations,
	PERSON_SAFE_TWICE,
);

/** A person's store's client by ref, before its refusal is read as the upload's. */
const personClientOfRef = storeClient<typeof personOperations, SpaceErasing>(
	personOperations,
	PERSON_SAFE_TWICE,
);

/**
 * The client for a person's store reached by its ref, as an upload's address names it, which is
 * what every call by ref is. A call by ref names no store, so the store never learns whose it is
 * for one: one that doesn't know, as it was erased with its person or its workspace, refuses the
 * call as `SpaceErasing`, which this answers as the upload being gone (`UploadNotFound`), so its PUT
 * answers 404 "No such upload.".
 */
export const personClientByRef = (stub: () => StoreStub, envelope: CallEnvelope) =>
	// SAFETY: each entry is the person's client's own call by its name, answering as it does but
	// with SpaceErasing read as UploadNotFound, the PersonByRefClient's refusal in its place.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the client is built from the person's client at run time, an object TypeScript types by a string index, which it relates to no client's type, and no check could tell its functions' types
	Object.fromEntries(
		Object.entries(personClientOfRef(stub, envelope)).map(([method, call]) => [
			method,
			(...args: Array<unknown>) =>
				// SAFETY: `call` is one of the person's client's calls, each an Effect failing with a
				// tagged error, called with the arguments its caller gave it.
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a call found by its name is called with its own caller's arguments, a pairing Object.entries loses; no check could tell a function's type
				(call as (...args: Array<unknown>) => Effect.Effect<unknown, { readonly _tag: string }>)(
					...args,
				).pipe(Effect.catchTag("SpaceErasing", () => Effect.fail(new UploadNotFound()))),
		]),
	) as PersonByRefClient;

/**
 * The client for the workspace's store. Registering a person again changes nothing, and nor does
 * answering that it serves, meeting an edge's build again, which finds it met, beginning an erasure
 * already begun, either end of a person's removal again, reading who is being removed, renaming a
 * group again or setting its members again. Making a group again makes another, and removing one
 * again finds none. Of what it serves for a sharee, reading another person's ask or its file and
 * marking it are safe twice, and so is moving the pointers a relayed batch names, which are set as
 * the batch says, and so is asking whether a reader still stands; a reply to another person's ask is not, as a reply never is, nor is a pass onto
 * its room, as a second run issues another.
 */
export const spaceClient = storeClient(
	spaceOperations,
	new Set<keyof typeof spaceOperations>([
		"page",
		"register",
		"setPauses",
		"people",
		"ready",
		"edgeBuild",
		"beginErase",
		"beginRemoval",
		"endRemoval",
		"sharingWith",
		"listGroups",
		"renameGroup",
		"setMembers",
		"unknownGroups",
		"readTheirs",
		"fileTheirs",
		"markShared",
		"applyShares",
		"readerStands",
	]),
);
