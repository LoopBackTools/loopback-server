import { Cause, Effect, Exit, Logger, ManagedRuntime } from "effect";
import { NoCore, NotConfigured, problem, RETRY_AFTER_SECONDS, RetryLater } from "./problems.ts";

export type EdgeRuntime = ManagedRuntime.ManagedRuntime<never, never>;

/**
 * The runtime every request runs on. It holds the logger and nothing else: logs are JSON, which
 * Workers Logs indexes. A gate is a port, so a deployment's is not a layer in it. It is built on
 * first use.
 */
export const edgeRuntime: EdgeRuntime = ManagedRuntime.make(Logger.layer([Logger.consoleJson]));

/**
 * A request that died rather than failing with a declared error: the deployment is not configured,
 * the request was abandoned, or something is broken. Thrown past the handler to `answerUnhandled`.
 */
export class Unhandled extends Error {
	override readonly name = "Unhandled";
	readonly defect: unknown;
	readonly interrupted: boolean;
	constructor(cause: Cause.Cause<unknown>) {
		const defect = Cause.squash(cause);
		super(defect instanceof Error ? defect.message : String(defect));
		this.defect = defect;
		this.interrupted = Cause.hasInterrupts(cause);
	}
}

/**
 * Runs an effect on the runtime. Its error channel is `never`: every declared error has already
 * become an answer. What remains dies: it is logged under the request's id, and thrown as
 * `Unhandled`. A request its client abandoned is only interrupted, and not logged.
 */
export const run = async <A>(
	runtime: EdgeRuntime,
	signal: AbortSignal,
	requestId: string,
	effect: Effect.Effect<A, never>,
): Promise<A> => {
	const exit = await runtime.runPromiseExit(
		effect.pipe(
			Effect.tapCause((cause) =>
				Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logError("Request died", cause),
			),
			Effect.annotateLogs({ requestId }),
		),
		{ signal },
	);
	if (Exit.isSuccess(exit)) return exit.value;
	throw new Unhandled(exit.cause);
};

/** The defect behind a failure, when `run` wrapped it. */
const defectOf = (error: unknown): unknown => (error instanceof Unhandled ? error.defect : error);

/** The setting that is missing or wrong, when a failure is one. */
export const notConfigured = (error: unknown): NotConfigured | undefined => {
	const defect = defectOf(error);
	return defect instanceof NotConfigured ? defect : undefined;
};

/** The failure that says a workspace's core is being made or updated, when a failure is one. */
export const retryLater = (error: unknown): RetryLater | undefined => {
	const defect = defectOf(error);
	return defect instanceof RetryLater ? defect : undefined;
};

/**
 * The failure that says an address names a workspace with no core, when a failure is one. A route
 * that is reached by an address chooses its own answer; anywhere else it is a defect, answered by
 * `answerUnhandled` as a 500 with an incident id.
 */
export const noCore = (error: unknown): NoCore | undefined => {
	const defect = defectOf(error);
	return defect instanceof NoCore ? defect : undefined;
};

/**
 * What the caller of a request that died is told: only its id. `run` has logged it already;
 * anything else that reached here died outside it, a call to the core among them, and is logged now.
 */
export const incident = (error: unknown, requestId: string): string => {
	if (!(error instanceof Unhandled)) {
		console.error(
			JSON.stringify({
				level: "ERROR",
				message: "Request died",
				requestId,
				cause:
					error instanceof Error ? { message: error.message, stack: error.stack } : String(error),
			}),
		);
	}
	return `Something went wrong in Loopback. Incident ${requestId}.`;
};

/**
 * What an unhandled request answers: a 503 asking for a retry while a core is being made or updated,
 * a 500 naming a missing setting, or a 500 with an incident id.
 */
export const answerUnhandled = (error: unknown, requestId: string): Response => {
	const later = retryLater(error);
	if (later !== undefined) {
		return Response.json(problem("core.retry_later", later.message), {
			status: 503,
			headers: { "Retry-After": String(RETRY_AFTER_SECONDS) },
		});
	}
	const missing = notConfigured(error);
	if (missing !== undefined) {
		return Response.json(problem("server.not_configured", missing.message), { status: 500 });
	}
	return Response.json(problem("server.defect", incident(error, requestId)), { status: 500 });
};
