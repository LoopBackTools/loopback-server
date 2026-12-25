import { Data, Effect, Predicate, Schedule, Schema } from "effect";
import type { Exit } from "effect";

/**
 * How a store meets newer code, for every product's stores: the inbox's spaces and people's stores,
 * and Messages' boards and directories (docs/versioned-messages.md, "1. Worker → space"). For a while
 * after a deploy, a Durable Object goes on running the code it started with while newer code calls
 * it. So every call, and every socket's upgrade, names the code making it: the revision of its
 * product's contract it writes, and the build of its deploy (`buildOf`). A store called by newer
 * code refuses, running nothing (`Outdated`), and restarts onto that code a moment later
 * (`restarter`); its caller makes the call again until it is answered (`OUTDATED_RETRY`), and tells
 * a call that met the restart itself by the reason the store aborted with (`isRestart`). A call a
 * store never answered, as one the platform reset, is made again where running it twice is safe, and
 * is otherwise a store that never answered (`storeCalls`). A store's alarm is set no later than the
 * platform takes (`alarmTime`).
 *
 * One implementation, which the server's core and edge import, and Messages' core: it knows Effect
 * and nothing else, so it loads in any of them.
 */

/** A deployment's build, from its version metadata binding, if it has one. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the read of a setting from the env the published stores take as unknown: a schema in its place would refuse in other words, and a narrower type takes an assertion
export const buildOf = (env: unknown): string | undefined => {
	// SAFETY: the env is the one the platform hands a store's class or a Worker's entrypoint, an
	// object of the deployment's bindings, whose version metadata binding, when it has one, is an
	// object; its timestamp is read as unknown and checked below.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the env is read as the platform hands it: a check that it is an object would answer an env of null or undefined with no build, where reading it throws today
	const metadata = (env as { readonly CF_VERSION_METADATA?: { readonly timestamp?: unknown } })
		.CF_VERSION_METADATA;

	return Predicate.isString(metadata?.timestamp) ? metadata.timestamp : undefined;
};

/**
 * The last moment a store's alarm is set for: the start of 2189. `setAlarm` refuses a date after 2189
 * ("This API doesn't support dates after 2189.", measured locally: it threw at 9.3e12 ms).
 */
const LAST_ALARM = Date.UTC(2189, 0, 1);

/**
 * The moment a store's alarm is set for, to run at `at` (ms since the epoch): `at`, held to the last
 * moment the platform takes. What is due later, as a socket whose credential lasts until 2286, is
 * looked at then, and set for again.
 */
export const alarmTime = (at: number): number => Math.min(at, LAST_ALARM);

/** Whether a build is from a later deploy than another; unknown when either is. */
export const isLater = (build: string | undefined, than: string | undefined): boolean =>
	build !== undefined && than !== undefined && Date.parse(build) > Date.parse(than);

/**
 * What a call, or a socket's upgrade, names of the code making it: the revision of its product's
 * contract it writes, and the build of its deploy, each absent where it names none, as in local
 * tests. A store reads either as none where it is written as no code writes it.
 */
export interface Calling {
	readonly revision?: number | undefined;
	readonly build?: string | undefined;
}

/** The code a store runs: the revision of its product's contract it reads, and its build, if known. */
export interface Running {
	readonly revision: number;
	readonly build: string | undefined;
}

/**
 * A store's refusal of a call, having run nothing: from newer code than its own, which it restarts
 * onto a moment later; or, in the inbox's stores, from older code, with arguments its own no longer
 * reads (`isOlder`), which reach it again from the caller's newer code once that has moved on. The
 * caller makes the call again, whatever it is, and never hands this on.
 */
export class Outdated extends Schema.TaggedError<Outdated>()("Outdated", {}) {}

/**
 * A store restarting onto new code takes a moment, and refuses as `Outdated` until it has: the
 * retries outlast that, six more tries, from 50 ms, doubling, with jitter. A call still refused once
 * they are spent was never answered on its merits.
 */
export const OUTDATED_RETRY = {
	schedule: Schedule.exponential("50 millis").pipe(Schedule.jittered),
	times: 6,
	// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
	while: (failure: unknown): failure is Outdated => failure instanceof Outdated,
};

/** How long a store that has refused newer code waits before restarting: long enough to answer. */
export const RESTART_DELAY_MS = 100;

/**
 * What a store aborts with as it restarts onto newer code, naming the kind of store `store` says, as
 * each product passes it: "space" for the server's spaces and people's stores, "store" for Messages'
 * boards and directories. So it is the message of the error a call that reaches it as it restarts is
 * rejected with.
 */
export const restartReason = (store: string): string =>
	`Newer code called this ${store}: restarting onto it.`;

/**
 * Whether what a call to a store was rejected with, `cause`, is that store's restart onto newer code:
 * its message is the reason the store aborted with (`restartReason`), which the platform doesn't mark
 * as one to make again. The call may have run, so a caller makes it again only where that is safe.
 */
export const isRestart = (cause: unknown, reason: string): boolean =>
	Predicate.hasProperty(cause, "message") && cause.message === reason;

/**
 * Whether `caller` is older code than the store running `own`: from an earlier build, or writing an
 * earlier revision of the contract. One that names neither, as in local tests, is not.
 */
export const isOlder = (caller: Calling | undefined, own: Running): boolean =>
	(caller?.revision ?? own.revision) < own.revision || isLater(own.build, caller?.build);

/**
 * A store's rule for newer code, for the store running `own`, which `restart` aborts: whether to
 * refuse a call or a socket's upgrade from `caller`, running nothing. Called by newer code, from a
 * later build or writing a later revision of the contract, the store refuses, and restarts onto that
 * code `RESTART_DELAY_MS` later, once the refusal is on its way; whatever reaches it until then is
 * refused the same way, whoever calls, as an older call met after a newer one would reach code the
 * newer has already moved past. Older code calling a newer store carries on, its arguments read as
 * this code reads them; one that names no revision is taken to write the store's.
 */
export const restarter = (
	own: Running,
	restart: () => void,
): ((caller: Calling | undefined) => boolean) => {
	let restarting = false;

	return (caller) => {
		const newer =
			(caller?.revision ?? own.revision) > own.revision || isLater(caller?.build, own.build);

		if (!restarting && !newer) {
			return false;
		}

		if (!restarting) {
			restarting = true;
			setTimeout(restart, RESTART_DELAY_MS);
		}

		return true;
	};
};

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
 * of the object `durableObjectReset`: an abort, as a store's own restart onto newer code is, but also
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
 * One try at a call that the object never answered: it was reset (by a deploy, or by the store
 * restarting itself onto newer code), was overloaded, or the transport failed.
 */
class Refused extends Data.TaggedError("Refused")<{ readonly cause: unknown }> {}

/**
 * A store restarts itself once newer code calls it, and a deploy resets one that is still awake on the
 * old code minutes later; either way its new instance is up within moments, and a retry on a fresh stub
 * reaches it: six more tries, from 100 ms, doubling, with jitter. That is about six seconds in all, as
 * long as the platform's own tries take at a call we leave to it, so a read waits for a store no less
 * than a reply does.
 */
const RETRY = Schedule.exponential("100 millis").pipe(Schedule.jittered);

/** How many more tries that is. */
const TIMES = 6;

/** And for a call that does harm when it runs late (`SafeTwice`): about three seconds in all. */
const TIMES_BRIEFLY = 5;

/**
 * Whether a call may run twice, and so be tried again by us: `"briefly"` where a second run does no
 * harm at once but may later, so it gives up sooner.
 */
export type SafeTwice = boolean | "briefly";

/**
 * What the stub for one try at a call is made with: how often the platform itself may send the call
 * again when it can't tell that it reached the store, and until when, in ms from its start. It never
 * runs a call twice. Without it, that is up to 4 times within 10 seconds.
 */
export interface StubOptions extends DurableObjectNamespaceGetDurableObjectOptions {
	readonly retry: { readonly maxRetries: number; readonly timeoutMs?: number };
}

/**
 * For a call we try again ourselves, the platform tries none: each of our tries would otherwise be up
 * to five of its own, 30 in half a minute and more where a store can't be reached at all. `storeCalls`
 * hands it to every such call; one tried again some other way, as an agent's wait is, takes it itself.
 */
export const OURS_ALONE: StubOptions = { retry: { maxRetries: 0 } };

/**
 * How long one try at opening a socket to a store may take, in ms. A store that is there answers an
 * upgrade within moments, and one that can't be reached refuses it, so this ends the try that does
 * neither: whoever asked hears nothing while it hangs, and a client gives up after 60 s of silence.
 */
export const OPENS_WITHIN_MS = 10_000;

/**
 * Has the platform go on with `after` once the call it came from has answered, for at most 30 s: its
 * `waitUntil`.
 */
export type Keep = (after: Promise<unknown>) => void;

/**
 * Lets go of what a store answered an upgrade with once nobody waited for it any more. A socket it took
 * is closed, as the store would otherwise count somebody on it, such as an agent still waiting.
 */
const letGo = async (answer: Response) => {
	answer.webSocket?.accept();
	answer.webSocket?.close(1000, "Opened too late.");
	await answer.body?.cancel();
};

/**
 * One try at opening a socket to a store, as `send` makes it, given up after `OPENS_WITHIN_MS`, or after
 * `within` ms where its caller has less time left: it fails as `refused` makes it, as one the platform
 * rejected does. A try given up may still reach the store, so what it answers then is let go of, by
 * `keep`: the call has often answered by then, and the platform drops what such a call left to do, while
 * the socket stays open in the store. It isn't cancelled by a signal, which would leave the socket the
 * store goes on to take open there too.
 */
export const openSocket = <E>(
	send: () => Promise<Response>,
	refused: (cause: unknown) => E,
	keep: Keep,
	within: number = OPENS_WITHIN_MS,
): Effect.Effect<Response, E> =>
	Effect.suspend(() => {
		let opening: Promise<Response> | undefined;

		return Effect.tryPromise({
			try: () => {
				opening = send();

				return opening;
			},
			catch: refused,
		}).pipe(
			Effect.onInterrupt(() =>
				Effect.sync(() => {
					if (opening !== undefined) {
						// One that failed after all, or whose answer can't be let go of, has nobody left to tell.
						keep(opening.then(letGo).catch(() => {}));
					}
				}),
			),
			Effect.timeoutOrElse({
				duration: Math.max(0, Math.min(within, OPENS_WITHIN_MS)),
				orElse: () => Effect.fail(refused(new Error("A store's socket didn't open in time."))),
			}),
		);
	});

/**
 * How code calls one kind of store, the inbox's spaces or Messages' boards and directories: `reason`
 * is what such a store aborts with as it restarts onto newer code (`restartReason`), and `unanswered`
 * makes the defect a call it never answered dies with, from what the platform last rejected it with,
 * or the `Outdated` a store went on refusing it with: the server's `SpaceUnreachable`, Messages'
 * `StoreUnanswered`. Every call to every store is made by these three, so each retries the same
 * refusals, within the same bound.
 *
 * - `reach` sends one call. `send` must reach the store on a fresh stub each time it runs, since
 *   a stub is no use once its object has reset, and must make that stub with the options it is
 *   handed, which say who tries the call again: we do, or the platform, and never both. A call
 *   the object never answered is the defect, unless `safeTwice` says running it again is safe:
 *   then it is tried again while the refusal is one to try again, at most six times more, and is
 *   the defect once the tries are spent. A refusal is one to try again when the platform says so
 *   (`platformRetryable`), or the call met the store's own restart, which rejects it with
 *   `reason` as its message and Cloudflare does not mark retryable; never when the object is
 *   overloaded. Only a call that is safe to run twice is tried again, even after a reset: a reset
 *   can land after the store ran the call and before its answer left, so a reply, say, may
 *   already be recorded, and running it again could apply it twice. A reset the call itself
 *   causes, such as a read that overflows the cache, comes back with every try, so none is tried
 *   again more than six times. A call that isn't safe to run twice is left to the platform's own
 *   tries, which send it again only where it can't have run. They can't stand in for ours: a call
 *   whose connection broke while the store was at work on it, and one that never arrived, are
 *   rejected alike, `retryable` and nothing else.
 * - `answer` sends one call, as `reach` does, and reads what the store answered with `decode`: what
 *   it answered, the failure it refused the call with, or what it died of. A call the store refused
 *   as `Outdated`, from newer code than its own, ran nothing, so it is made again, whatever it is,
 *   until the store is on the new code (`OUTDATED_RETRY`); one it still refuses so once the tries are
 *   spent was never answered on its merits, and is the defect too.
 * - `open` opens a socket, as `reach` sends a call that is safe to run twice, each try given up after
 *   `OPENS_WITHIN_MS` (`openSocket`). One given up isn't tried again: the store is there and doesn't
 *   answer, and whoever follows it by a socket opens it again itself. `keep` closes one that opens later.
 */
export const storeCalls = (reason: string, unanswered: (cause: unknown) => Error) => {
	/** Whether a call the object refused may be tried again, for a call that is safe to run twice. */
	const retryable = ({ cause }: Refused) =>
		platformRetryable(cause) || (marksOf(cause)?.overloaded !== true && isRestart(cause, reason));

	/** Makes one try, `once`, again as `safeTwice` allows, and dies of what the last was refused with. */
	const tried = <A>(once: Effect.Effect<A, Refused>, safeTwice: SafeTwice): Effect.Effect<A> => {
		const again = {
			schedule: RETRY,
			times: safeTwice === "briefly" ? TIMES_BRIEFLY : TIMES,
			while: retryable,
		};

		return (safeTwice === false ? once : Effect.retry(once, again)).pipe(
			Effect.catchTag("Refused", ({ cause }) => Effect.die(unanswered(cause))),
		);
	};

	const reach = <A>(
		send: (options: StubOptions | undefined) => Promise<A>,
		safeTwice: SafeTwice,
	): Effect.Effect<A> =>
		tried(
			Effect.tryPromise({
				try: () => send(safeTwice === false ? undefined : OURS_ALONE),
				catch: (cause) => new Refused({ cause }),
			}),
			safeTwice,
		);

	const open = (
		send: (options: StubOptions) => Promise<Response>,
		keep: Keep,
	): Effect.Effect<Response> =>
		tried(
			openSocket(
				() => send(OURS_ALONE),
				(cause) => new Refused({ cause }),
				keep,
			),
			true,
		);

	const answer = <J, A, E>(
		send: (options: StubOptions | undefined) => Promise<J>,
		safeTwice: SafeTwice,
		decode: (answered: J) => Exit.Exit<A, E | Outdated>,
	) =>
		reach(send, safeTwice).pipe(
			Effect.flatMap(decode),
			Effect.retry(OUTDATED_RETRY),
			Effect.catchIf(
				// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
				(failure): failure is Outdated => failure instanceof Outdated,
				(outdated) => Effect.die(unanswered(outdated)),
			),
		);

	return { reach, open, answer };
};
