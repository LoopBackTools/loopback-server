import { type Layer, Logger, type LogLevel, References } from "effect";
import { type Fields, type Line, lineOf, type Service } from "./line.ts";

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

/** The message of an Effect log whose message isn't a string, which is never written. */
const UNNAMED_MESSAGE = "An Effect log with no message";

/**
 * The line of an Effect log: its first message, when that's a string, is the line's message; its
 * `event` annotation the event; its loopback.* and error.type annotations the fields; and its Cause
 * the failure. Any other message or annotation, and the log's spans, aren't written.
 */
const lineOfLog = (service: Service, { message, cause, fiber }: Logger.Options<unknown>): Line => {
	const { event, ...annotations } = fiber.getRef(References.CurrentLogAnnotations);
	const [first]: readonly unknown[] = Array.isArray(message) ? message : [message];
	return lineOf(
		service,
		typeof event === "string" ? event : UNNAMED_EVENT,
		typeof first === "string" ? first : UNNAMED_MESSAGE,
		annotations as Fields,
		cause,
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
 * A log's message is the line's message, its `event` annotation the event, its loopback.*
 * annotations the fields, and its Cause the failure.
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
