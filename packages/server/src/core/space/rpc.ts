import { Data, Effect, type Exit, Schedule, Schema } from "effect";
import {
	AskClosed,
	AskNotFound,
	ContentInvalid,
	NotOpened,
	NotYourTurn,
	ReplyInvalid,
	TicketInvalid,
	UploadExpired,
	UploadNotFound,
	UploadRejected,
} from "../domain/errors.ts";
import { type Operations, operations } from "./operations.ts";

/**
 * The version of the code making a call: the contract revision it writes, and the deploy it is part
 * of. A space compares them with its own, since for a while after a deploy the Worker and a space can
 * run different code. `build` is the version's creation time, from Cloudflare's version metadata, and
 * absent where there is none (local tests): then nothing is compared.
 */
export interface Caller {
	readonly revision: number;
	readonly build?: string | undefined;
}

/**
 * The one frame a space sends an agent's wait socket (`/wait/<askId>`): a reply landed on the ask,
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
 * Where a Worker opens an agent's wait for the reply to its turn `afterSeq` of an ask, for the
 * blocking call `call` names, when its edge named it: a hash of who called and that name.
 */
export const waitPath = (askId: string, afterSeq: number, call?: string) =>
	`/wait/${encodeURIComponent(askId)}/${afterSeq}${
		call === undefined ? "" : `?call=${encodeURIComponent(call)}`
	}`;

/** A deployment's build, from its version metadata binding, if it has one. */
export const buildOf = (env: unknown): string | undefined => {
	const metadata = (env as { readonly CF_VERSION_METADATA?: { readonly timestamp?: unknown } })
		.CF_VERSION_METADATA;
	return typeof metadata?.timestamp === "string" ? metadata.timestamp : undefined;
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
	NotYourTurn,
	NotOpened,
	ReplyInvalid,
	ContentInvalid,
	TicketInvalid,
	UploadNotFound,
	UploadExpired,
	UploadRejected,
]);
export type SpaceFailure = typeof SpaceFailure.Type;

/**
 * An operation's outcome as it crosses the RPC boundary. Errors do not survive structured clone
 * with their tags, so every answer is its Exit encoded as JSON; a defect crosses as its name and
 * message. Success values are the contract's own JSON shapes and pass through unchanged.
 */
export type ExitJson = Schema.Json;

/** What a call can fail with across the boundary: an operation's errors, or the space's refusal. */
const CallFailure = Schema.Union([...SpaceFailure.members, Outdated]);
type CallFailure = typeof CallFailure.Type;

// A defect keeps its stack across the hop, so it is logged where it happened: this codec only ever
// runs between the Worker and its own Durable Object, never towards a client.
let codec: Schema.Codec<Exit.Exit<Schema.Json, CallFailure>, Schema.Json> | undefined;
const exitCodec = () =>
	(codec ??= Schema.toCodecJson(
		Schema.Exit(Schema.Json, CallFailure, Schema.Defect({ includeStack: true })),
	));

export const encodeExit = (exit: Exit.Exit<unknown, CallFailure>): ExitJson =>
	Schema.encodeSync(exitCodec())(exit as Exit.Exit<Schema.Json, CallFailure>);

const decodeExit = (json: unknown) => Schema.decodeUnknownSync(exitCodec())(json);

/** A space operation by name, as the object serves it. */
export type OperationName = keyof Operations;

/** What the Worker holds to reach a space: its object's single RPC entry point. */
export interface SpaceStub {
	call(method: OperationName, args: readonly unknown[], caller: Caller): Promise<ExitJson>;
}

/** A space's operations as seen from the core Worker: the same signatures, with no services required. */
export type SpaceClient = {
	readonly [K in OperationName]: (
		...args: Parameters<Operations[K]>
	) => Effect.Effect<
		Effect.Success<ReturnType<Operations[K]>>,
		Effect.Error<ReturnType<Operations[K]>>
	>;
};

/**
 * Operations that are safe to run twice: reads, and writes that leave the space as the first run
 * did. Only these are retried. A reply, an upload ticket, or an upload claim is not: a second run
 * is refused, or issues another.
 */
const idempotent: ReadonlySet<OperationName> = new Set<OperationName>([
	"open",
	"answerFollowUp",
	"answerBriefing",
	"takeReply",
	"markDelivered",
	"cancelCall",
	"followTask",
	"cancelTask",
	"get",
	"snapshot",
	"history",
	"findUpload",
]);

/**
 * A call the object never answered: it was reset (by a deploy, or by the space restarting itself onto
 * newer code), or the transport failed.
 */
class Refused extends Data.TaggedError("Refused")<{ readonly cause: unknown }> {
	/**
	 * Whether it is safe to try again, for a call that is safe to run twice: never when the object is
	 * overloaded; otherwise when Cloudflare marks it retryable, or when the object was reset. Cloudflare
	 * marks any reset of the object `durableObjectReset`: an abort, as a space's own restart onto newer
	 * code is, but also a storage operation that ran past its timeout, an internal storage error, or
	 * the storage cache overflowing the isolate's memory. A call that meets a space's own restart is
	 * rejected with `RESTART_REASON` as its message, which Cloudflare does not mark retryable. A reset
	 * the call itself causes, such as a read that overflows the cache, comes back with every try, so
	 * no refusal is tried again more than `RETRY.times` times.
	 */
	get retryable(): boolean {
		const cause = this.cause as
			| {
					readonly retryable?: unknown;
					readonly overloaded?: unknown;
					readonly durableObjectReset?: unknown;
					readonly message?: unknown;
			  }
			| null
			| undefined;
		if (cause?.overloaded === true) return false;
		return (
			cause?.retryable === true ||
			cause?.durableObjectReset === true ||
			cause?.message === RESTART_REASON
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
 * no use once its object has reset. A call the object never answered is a defect, unless `safeTwice`
 * says running it again is safe: then it is tried again while the refusal is retryable, at most
 * `RETRY.times` times. Every call sent through this retries the same refusals, within the same bound.
 */
export const callSpace = <A>(send: () => Promise<A>, safeTwice: boolean): Effect.Effect<A> => {
	const once = Effect.tryPromise({ try: send, catch: (cause) => new Refused({ cause }) });
	return (safeTwice ? Effect.retry(once, RETRY) : once).pipe(
		Effect.catchTag("Refused", (refused) => Effect.die(refused.cause)),
	);
};

/**
 * A space restarting onto new code takes a moment, and refuses as `Outdated` until it has; the
 * retries outlast that.
 */
const OUTDATED_RETRY = {
	schedule: Schedule.exponential("50 millis").pipe(Schedule.jittered),
	times: 6,
	while: (failure: unknown) => failure instanceof Outdated,
};

/**
 * The typed client for one space, for code of the version `caller` names. Each call is decoded back
 * into the operation's own success value or tagged error. A call the object never answered is tried
 * again on a fresh stub when the operation is safe to run twice and the refusal is retryable: marked
 * so by Cloudflare, as it advises, or a reset, by a deploy or by the space's own restart onto newer
 * code. Otherwise, and always when the object is overloaded, it is a defect. A call a space refused
 * as `Outdated` ran nothing, so it is tried again whatever it is, until the space is on the new code.
 */
export const spaceClient = (stub: () => SpaceStub, caller: Caller): SpaceClient =>
	Object.fromEntries(
		(Object.keys(operations) as OperationName[]).map((method) => {
			// Only an operation that is safe to run twice is tried again, even after a reset: a reset can
			// land after the space ran the call and before its answer left, so a reply, say, may already
			// be recorded, and running it again could apply it twice.
			const attempt = (args: readonly unknown[]) =>
				callSpace(() => stub().call(method, args, caller), idempotent.has(method)).pipe(
					Effect.flatMap((json) => decodeExit(json)),
				);
			return [
				method,
				(...args: unknown[]) =>
					attempt(args).pipe(
						Effect.retry(OUTDATED_RETRY),
						Effect.catchIf(
							(failure) => failure instanceof Outdated,
							() => Effect.die(new Error("The space did not move onto this code in time.")),
						),
					),
			];
		}),
	) as unknown as SpaceClient;
