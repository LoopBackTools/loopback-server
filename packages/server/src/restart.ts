import { Predicate, Schedule, Schema } from "effect";

/**
 * How a store meets newer code, for every product's stores: the inbox's spaces and people's stores,
 * and Messages' boards and directories (docs/versioned-messages.md, "1. Worker → space"). For a while
 * after a deploy, a Durable Object goes on running the code it started with while newer code calls
 * it. So every call, and every socket's upgrade, names the code making it: the revision of its
 * product's contract it writes, and the build of its deploy (`buildOf`). A store called by newer
 * code refuses, running nothing (`Outdated`), and restarts onto that code a moment later
 * (`restarter`); its caller makes the call again until it is answered (`OUTDATED_RETRY`), and tells
 * a call that met the restart itself by the reason the store aborted with (`isRestart`).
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
 * A store's refusal of a call from newer code than its own: it ran nothing, and restarts onto the new
 * code a moment later. The caller makes the call again, whatever it is, and never hands this on.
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
 * What a store aborts with as it restarts onto newer code, naming what it is, as "space" or "board",
 * and so the message of the error a call that reaches it as it restarts is rejected with.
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
