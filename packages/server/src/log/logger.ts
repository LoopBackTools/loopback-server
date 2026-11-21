import { Cause, Logger, Predicate, References } from "effect";
import type { Layer, LogLevel } from "effect";
import { exceptionOf, lineOf } from "./line.ts";
import type { Fields, Line, Service, Severity } from "./line.ts";

/** Writes one line: its event's name and fixed message, its ids, and what failed, if anything did. */
export type Write = (event: string, message: string, fields?: Fields, cause?: unknown) => void;

/**
 * The line's writer for code that isn't Effect, for one service: a function for each severity.
 * Only `error` writes a failure's stack and message; the others write its type.
 *
 *     const write = log({ name: "hosted-mail" });
 *     write.error("mail.send_failed", "A message couldn't be sent", { "loopback.space.id": id }, error);
 */
export const log = (service: Service): Record<Severity, Write> => ({
	debug: (...line) => console.debug(lineOf(service, "debug", ...line)),
	info: (...line) => console.info(lineOf(service, "info", ...line)),
	warn: (...line) => console.warn(lineOf(service, "warn", ...line)),
	error: (...line) => console.error(lineOf(service, "error", ...line)),
});

/** The event of an Effect log with no `event` annotation. */
const UNNAMED_EVENT = "effect.unnamed";

/** The message of an Effect log with neither a string nor a failure among its messages. */
const UNNAMED_MESSAGE = "An Effect log with no message";

/**
 * The failure of an Effect log: its Cause, then every Error among its messages, in order, so a line
 * reads the first and counts them all. Effect moves only a Cause out of a log's messages, so
 * `Effect.logError(error)` holds the error there, and it's never dropped, nor hidden by a value given
 * for context before it. Any other value that isn't a string, as a count or an object given for
 * context, is a failure only on an error log that has none otherwise:
 * `Effect.logError({ _tag: "NotFound" })` still says something failed, and
 * `Effect.logInfo("Processed", 3)` is a fact.
 */
const failureOf = (
	messages: ReadonlyArray<unknown>,
	cause: Cause.Cause<unknown>,
	severity: Severity,
): Cause.Cause<unknown> | undefined => {
	const failure = messages
		.filter((each) => each instanceof Error)
		.reduce<Cause.Cause<unknown>>((sum, error) => Cause.combine(sum, Cause.die(error)), cause);

	if (failure.reasons.length > 0) {
		return failure;
	}

	const other = messages.findIndex((each) => !Predicate.isString(each));

	return severity === "error" && other !== -1 ? Cause.die(messages[other]) : undefined;
};

/**
 * The message of an Effect log: the first string among its messages, or else its failure's type. A
 * value that isn't a string is never written as one.
 */
const messageOf = (messages: ReadonlyArray<unknown>, failure: Cause.Cause<unknown> | undefined) =>
	messages.find((each): each is string => Predicate.isString(each)) ??
	(failure === undefined ? undefined : exceptionOf(failure)["exception.type"]) ??
	UNNAMED_MESSAGE;

/**
 * The line of an Effect log: its message and failure, its `event` annotation the event, and its
 * loopback.* and error.type annotations the fields. Its other messages and annotations, and its
 * spans, aren't written.
 */
const lineOfLog = (
	service: Service,
	{ message, cause, fiber, logLevel }: Logger.Options<unknown>,
): Line => {
	const { event, ...annotations } = fiber.getRef(References.CurrentLogAnnotations);
	const messages: ReadonlyArray<unknown> = Array.isArray(message) ? message : [message];
	const severity = severityOf(logLevel);
	const failure = failureOf(messages, cause, severity);

	return lineOf(
		service,
		severity,
		Predicate.isString(event) ? event : UNNAMED_EVENT,
		messageOf(messages, failure),
		// SAFETY: lineOf reads each annotation for what it is, keeping only an error.type that's a
		// string and a loopback.* field that's a string, a finite number or a boolean.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Effect types a log's annotations as unknown values; typing lineOf's fields so would change the published log helper's signature, and a check here would drop in its own words what lineOf drops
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
 * A log's first string is the line's message, and its Cause, with every Error among its messages, the
 * failure. Its `event` annotation is the event, and its loopback.* and error.type annotations the
 * fields.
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
