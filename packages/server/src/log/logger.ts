import { Cause, type Layer, Logger, type LogLevel, References } from "effect";
import { exceptionOf, type Fields, type Line, lineOf, type Service } from "./line.ts";

/**
 * A line's severity, which is the console method it's written through and the level Workers Logs
 * stores. `error` is a failure a person must act on, which Workers Issues raises; `warn` is
 * something degraded but handled, and never pages; `info` is a notable fact; `debug` is detail.
 * Never `console.log`, which stores no level.
 */
export type Severity = "debug" | "info" | "warn" | "error";

/** Writes one line: its event's name and fixed message, its ids, and what failed, if anything did. */
export type Write = (event: string, message: string, fields?: Fields, failure?: unknown) => void;

/**
 * The line's writer for code that isn't Effect, for one service: a function for each severity.
 *
 *     const write = log({ name: "hosted-mail" });
 *     write.error("mail.send_failed", "A message couldn't be sent", { "loopback.space.id": id }, error);
 */
export const log = (service: Service): Record<Severity, Write> => ({
	debug: (...line) => console.debug(lineOf(service, ...line)),
	info: (...line) => console.info(lineOf(service, ...line)),
	warn: (...line) => console.warn(lineOf(service, ...line)),
	error: (...line) => console.error(lineOf(service, ...line)),
});

/** The event of an Effect log with no `event` annotation. */
const UNNAMED_EVENT = "effect.unnamed";

/** The message of an Effect log with neither a string nor a failure among its messages. */
const UNNAMED_MESSAGE = "An Effect log with no message";

/**
 * The failure of an Effect log: its Cause, then the first of its messages that isn't a string, an
 * Error or any other defect. Effect moves only a Cause out of a log's messages, so
 * `Effect.logError(error)` holds the error there, and it's never dropped.
 */
const failureOf = (
	messages: readonly unknown[],
	cause: Cause.Cause<unknown>,
): Cause.Cause<unknown> | undefined => {
	const at = messages.findIndex((each) => typeof each !== "string");
	const failure = at === -1 ? cause : Cause.combine(cause, Cause.die(messages[at]));
	return failure.reasons.length === 0 ? undefined : failure;
};

/**
 * The message of an Effect log: the first string among its messages, or else its failure's type. A
 * value that isn't a string is never written as one.
 */
const messageOf = (messages: readonly unknown[], failure: Cause.Cause<unknown> | undefined) =>
	messages.find((each): each is string => typeof each === "string") ??
	(failure === undefined ? undefined : exceptionOf(failure)["exception.type"]) ??
	UNNAMED_MESSAGE;

/**
 * The line of an Effect log: its message and failure, its `event` annotation the event, and its
 * loopback.* and error.type annotations the fields. Its other messages and annotations, and its
 * spans, aren't written.
 */
const lineOfLog = (service: Service, { message, cause, fiber }: Logger.Options<unknown>): Line => {
	const { event, ...annotations } = fiber.getRef(References.CurrentLogAnnotations);
	const messages: readonly unknown[] = Array.isArray(message) ? message : [message];
	const failure = failureOf(messages, cause);
	return lineOf(
		service,
		typeof event === "string" ? event : UNNAMED_EVENT,
		messageOf(messages, failure),
		annotations as Fields,
		failure,
	);
};

/** The severity of an Effect log level: Fatal is an error, and Trace is detail. */
const severityOf = (level: LogLevel.LogLevel): Severity => {
	switch (level) {
		case "Fatal":
		case "Error":
			return "error";
		case "Warn":
			return "warn";
		case "Info":
			return "info";
		case "Debug":
		case "Trace":
		case "All":
		case "None":
			return "debug";
	}
};

/** The level `Logger.withLeveledConsole` writes through each severity's console method for. */
const LEVELS: Record<Severity, LogLevel.Severity> = {
	debug: "Debug",
	info: "Info",
	warn: "Warn",
	error: "Error",
};

/**
 * Effect's logger for one service: `Logger.withLeveledConsole` over `lineOf`, with Fatal written as
 * an error and Trace as detail, since `withLeveledConsole` would write Trace through `console.trace`.
 * A log's first string is the line's message, and its Cause, with the first of its messages that
 * isn't a string, the failure. Its `event` annotation is the event, and its loopback.* and error.type
 * annotations the fields.
 *
 *     Effect.logError("A call died", cause).pipe(Effect.annotateLogs({ event: "core.call_died" }))
 */
export const loggerLayer = (service: Service): Layer.Layer<never> => {
	const leveled = Logger.withLeveledConsole(
		Logger.make((options: Logger.Options<unknown>) => lineOfLog(service, options)),
	);
	return Logger.layer([
		Logger.make((options: Logger.Options<unknown>) =>
			leveled.log({ ...options, logLevel: LEVELS[severityOf(options.logLevel)] }),
		),
	]);
};
