import { problem } from "@loopbacktools/contract";
import { Cause, Effect, Exit, ManagedRuntime } from "effect";
import { EVENTS } from "../log/events.ts";
import { isRemote, log, loggerLayer, SafeMessage } from "../log/index.ts";
import type { Fields } from "../log/line.ts";
import { isCallFailed, notConfiguredOf } from "../log/service.ts";
import type { CallFailed } from "../log/service.ts";
import { EDGE } from "../log/server.ts";
import { failedCallOf, wasPaged } from "../rpc/calls.ts";
import { Unauthorized } from "./ports.ts";
import { NoCore, NotConfigured, RETRY_AFTER_SECONDS, RetryLater } from "./problems.ts";

export type EdgeRuntime = ManagedRuntime.ManagedRuntime<never, never>;

/**
 * The runtime every request runs on. It holds the logger and nothing else: the edge's lines, one
 * object through the console method of each one's severity, which Workers Logs stores. A gate is a
 * port, so a deployment's is not a layer in it. It is built on first use.
 */
export const edgeRuntime: EdgeRuntime = ManagedRuntime.make(loggerLayer(EDGE));

/** The edge's writer for code that isn't Effect. */
const write = log(EDGE);

/**
 * A request that died rather than failing with a declared error: the deployment is not configured,
 * the request was abandoned, or something is broken. Thrown past the handler to `answerUnhandled`,
 * holding what died, but saying nothing of it: its message is fixed.
 */
export class Unhandled extends Error {
	static readonly [SafeMessage] = "A request died.";
	override readonly name = "Unhandled";
	/** What died: the Cause the effect ended with. */
	readonly died: Cause.Cause<unknown>;
	readonly defect: unknown;
	constructor(cause: Cause.Cause<unknown>) {
		super(Unhandled[SafeMessage]);
		this.died = cause;
		this.defect = Cause.squash(cause);
	}
}

/**
 * Runs an effect on the runtime. Its error channel is `never`: every declared error has already
 * become an answer. What remains dies, and is thrown as `Unhandled`, to be logged where it is
 * answered (`logUnhandled`), once. A line the effect writes names the request's id.
 */
export const run = async <A>(
	runtime: EdgeRuntime,
	signal: AbortSignal,
	requestId: string,
	effect: Effect.Effect<A, never>,
): Promise<A> => {
	const exit = await runtime.runPromiseExit(
		effect.pipe(Effect.annotateLogs({ "loopback.request.id": requestId })),
		{ signal },
	);

	if (Exit.isSuccess(exit)) {
		return exit.value;
	}

	throw new Unhandled(exit.cause);
};

/** The defect behind a failure, when `run` wrapped it, or else the failure, if it is a `kind`. */
const defectOf = <E>(cause: unknown, kind: abstract new (...args: never) => E): E | undefined => {
	// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
	const defect = cause instanceof Unhandled ? cause.defect : cause;

	// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for the named class's own instances; a tag or name test would also take another class's error, or a copy
	return defect instanceof kind ? defect : undefined;
};

/**
 * The setting that is missing or wrong, when a failure is one: the deployment's own (`NotConfigured`),
 * or a core's that can't run any call, as its adapter raised it (`CallFailed` of `NotConfigured`,
 * `notConfiguredOf`), each with what the setting must be. Both are answered 500
 * `server.not_configured`.
 */
export const notConfigured = (cause: unknown): { readonly message: string } | undefined => {
	// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
	const defect = cause instanceof Unhandled ? cause.defect : cause;

	return defectOf(cause, NotConfigured) ?? notConfiguredOf(defect)?.error;
};

/** The failure that asks the caller to try again later, when a failure is one. */
export const retryLater = (cause: unknown): RetryLater | undefined => defectOf(cause, RetryLater);

/**
 * The failure that says an address names a workspace with no core, when a failure is one. A route
 * that is reached by an address chooses its own answer; anywhere else it is a defect, answered by
 * `answerUnhandled` as a 500 with an incident id.
 */
export const noCore = (cause: unknown): NoCore | undefined => defectOf(cause, NoCore);

/**
 * Why a caller is no longer let in, when that is what a call ended with: their credential ran out as it
 * went on (`stillIn`). It is the edge's answer, at 401, and no failure, so no line is written of it, as
 * none is of a caller the gate refuses.
 */
export const turnedAway = (cause: unknown): Unauthorized | undefined =>
	defectOf(cause, Unauthorized);

/** What the line of a failure no adapter paged names of it: its call and workspace, code and incident. */
const unpaged = (failed: CallFailed): Fields => {
	const called: Fields =
		failed.space === undefined
			? { "loopback.call": failed.call, "error.type": failed.code }
			: {
					"loopback.call": failed.call,
					"loopback.space.id": failed.space,
					"error.type": failed.code,
				};

	return failed.incident === undefined
		? called
		: { ...called, "loopback.incident.id": failed.incident };
};

/**
 * Logs a request that died, once, where it is answered, at its real level, under the request's id,
 * which the caller is told as the incident:
 * - one its client abandoned, only interrupted, not at all, nor one whose caller's credential ran out
 *   as it went on, which is refused as the gate refuses (`turnedAway`);
 * - a failure a core answered, which the core's adapter read and paged (`CallFailed`), not at all:
 *   the adapter wrote its line as it read it, `edge.core_failed`, an error for a defect, a setting or
 *   a bad call and a warning for a store that didn't answer, naming the request, the call and the
 *   core's incident (`coreCalls`); one no adapter paged, as from a binding that doesn't page or a
 *   result `fromResult` raised, as a warning, `edge.remote_failed`, naming the request, the call, its
 *   workspace where it names one, the code and the incident (`wasPaged`);
 * - a call to try again later (`RetryLater`), as while a workspace's core is made or updated, or the
 *   login's key set is out of reach, as a warning naming the reason the caller was told, which is
 *   the deployment's own fixed text: expected, and it passes;
 * - a deployment that isn't configured as an error, which a person must fix;
 * - a platform fault of a call to the core, which came back over RPC, as a warning,
 *   `edge.core_failed`, naming the call and its workspace (`failedCallOf`) and nothing of the
 *   failure;
 * - any other failure that came back over RPC, as from a Worker a deployment's port reaches, as a
 *   warning, `edge.remote_failed`, naming only the request: the Worker it reached logged it, and
 *   the core has no line for it;
 * - anything else as an error, with what failed: its type and frames, never its message.
 */
export const logUnhandled = (cause: unknown, requestId: string): void => {
	// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
	const failure = cause instanceof Unhandled ? cause.died : cause;

	// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
	if (cause instanceof Unhandled && Cause.hasInterruptsOnly(cause.died)) {
		return;
	}

	if (turnedAway(cause) !== undefined) {
		return;
	}

	const ids = { "loopback.request.id": requestId };
	// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
	const defect = cause instanceof Unhandled ? cause.defect : cause;

	if (isCallFailed(defect)) {
		if (!wasPaged(defect)) {
			write.warn(EVENTS.remoteFailed, "A call over RPC failed, as the Worker it reached answered", {
				...ids,
				...unpaged(defect),
			});
		}

		return;
	}

	const later = retryLater(cause);

	if (later !== undefined) {
		write.warn(
			EVENTS.retryLater,
			"A request was asked to try again later, for the reason it was given",
			{ ...ids, "loopback.retry.reason": later.message },
			failure,
		);
	} else if (notConfigured(cause) !== undefined) {
		write.error(EVENTS.notConfigured, "The deployment isn't configured", ids, failure);
	} else if (isRemote(defect)) {
		const call = failedCallOf(defect);

		if (call === undefined) {
			write.warn(
				EVENTS.remoteFailed,
				"A call over RPC failed, which the Worker it reached logged",
				ids,
			);
		} else {
			write.warn(EVENTS.coreFailed, "A call to the core failed, which the core logged", {
				...ids,
				...call,
			});
		}
	} else {
		write.error(EVENTS.requestDied, "A request died", ids, failure);
	}
};

/**
 * Logs that a core didn't say whether a caller's asks are paused, which the call went on without: not
 * at all of one whose credential ran out first, as `logUnhandled` doesn't.
 */
export const logUnsaid = (cause: unknown, requestId: string): void => {
	if (turnedAway(cause) !== undefined) {
		return;
	}

	write.warn(
		EVENTS.pauseUnsaid,
		"A core didn't say whether its caller's asks are paused, so their inbox was answered without",
		{ "loopback.request.id": requestId },
		cause,
	);
};

/** What the caller of a request that died is told: only its id. */
export const incident = (requestId: string): string =>
	`Something went wrong in Loopback. Incident ${requestId}.`;

/**
 * What an unhandled request answers, once it is logged (`logUnhandled`): a 503 asking for a retry
 * while a core is being made or updated, a 500 naming a missing setting, or a 500 with an incident
 * id.
 */
export const answerUnhandled = (cause: unknown, requestId: string): Response => {
	logUnhandled(cause, requestId);
	const later = retryLater(cause);

	if (later !== undefined) {
		return Response.json(problem("core.retry_later", later.message), {
			status: 503,
			headers: { "Retry-After": String(RETRY_AFTER_SECONDS) },
		});
	}

	const missing = notConfigured(cause);

	if (missing !== undefined) {
		return Response.json(problem("server.not_configured", missing.message), { status: 500 });
	}

	return Response.json(problem("server.defect", incident(requestId)), { status: 500 });
};
