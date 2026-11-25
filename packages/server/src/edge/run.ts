import { problem } from "@loopbacktools/contract";
import { Cause, Effect, Exit, ManagedRuntime, Predicate } from "effect";
import { EVENTS } from "../log/events.ts";
import { isRemote, log, loggerLayer, SafeMessage } from "../log/index.ts";
import type { Fields } from "../log/index.ts";
import { EDGE } from "../log/server.ts";
import type { CoreRpc } from "../rpc.ts";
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

/** The setting that is missing or wrong, when a failure is one. */
export const notConfigured = (cause: unknown): NotConfigured | undefined =>
	defectOf(cause, NotConfigured);

/** The failure that says a workspace's core is being made or updated, when a failure is one. */
export const retryLater = (cause: unknown): RetryLater | undefined => defectOf(cause, RetryLater);

/**
 * The failure that says an address names a workspace with no core, when a failure is one. A route
 * that is reached by an address chooses its own answer; anywhere else it is a defect, answered by
 * `answerUnhandled` as a 500 with an incident id.
 */
export const noCore = (cause: unknown): NoCore | undefined => defectOf(cause, NoCore);

/**
 * The call to the core each failure the core sent back came from, as `calling` saw it fail: its
 * `loopback.call` and `loopback.space.id`. Kept beside the failure, never on it, so what the edge
 * hands on is the core's own error.
 */
const failedCalls = new WeakMap<object, Fields>();

/**
 * A workspace's core whose calls are each remembered, when one fails over RPC, as the call that
 * failed: the method's name, `loopback.call`, as the core's own line for it names it, and the
 * workspace, `loopback.space.id`, when a gate vouched for it (`vouched`). One read from an address
 * anyone can type is a stranger's word, and no line holds it. `logUnhandled` names them. A method
 * named by a symbol, as `Symbol.dispose`, which `using` calls on a stub its holder lets go of, is
 * no call to the core, and runs on the stub itself, as a stub's own methods must. It is the core as
 * it was typed, so a stub's own methods are there to call.
 */
export const calling = <Stub extends CoreRpc>(
	core: Stub,
	workspace: string,
	vouched: boolean,
): Stub => {
	const ids = (call: string): Fields =>
		vouched ? { "loopback.call": call, "loopback.space.id": workspace } : { "loopback.call": call };

	return new Proxy(core, {
		get(target, name) {
			// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers, as an RPC stub answers any; no typed access names them all
			const value: unknown = Reflect.get(target, name);

			if (!Predicate.isFunction(value)) {
				return value;
			}

			if (!Predicate.isString(name)) {
				const own: unknown = value.bind(target);

				return own;
			}

			return async (...args: Array<unknown>) => {
				try {
					// oxlint-disable-next-line anti-slop/no-reflect-apply, quality/no-reflect-apply -- calls the method on its own target; a typed value.call would be read off an RPC stub as a remote method
					const result: unknown = await Reflect.apply(value, target, args);

					return result;
				} catch (error) {
					if (isRemote(error)) {
						failedCalls.set(error, ids(name));
					}

					throw error;
				}
			};
		},
	});
};

/**
 * Logs a request that died, once, where it is answered, at its real level, under the request's id,
 * which the caller is told as the incident:
 * - one its client abandoned, only interrupted, not at all;
 * - a workspace's core being made or updated (`RetryLater`) as a warning: expected, and it passes;
 * - a deployment that isn't configured as an error, which a person must fix;
 * - a failure the core sent back over RPC as a warning, `edge.core_failed`, naming the call and its
 *   workspace (`calling`) and nothing of the failure: the core logged that where it happened, and
 *   this puts the incident on a line beside it;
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

	const ids = { "loopback.request.id": requestId };
	// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
	const defect = cause instanceof Unhandled ? cause.defect : cause;

	if (retryLater(cause) !== undefined) {
		write.warn(
			EVENTS.retryLater,
			"A request was asked to retry while its workspace's core is made or updated",
			ids,
			failure,
		);
	} else if (notConfigured(cause) !== undefined) {
		write.error(EVENTS.notConfigured, "The deployment isn't configured", ids, failure);
	} else if (isRemote(defect)) {
		const call = failedCalls.get(defect);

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

/** Logs that a core didn't say whether a caller's asks are paused, which the call went on without. */
export const logUnsaid = (cause: unknown, requestId: string): void => {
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
