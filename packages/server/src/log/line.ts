import { Cause, Predicate } from "effect";
import { safeMessage } from "./safe.ts";

/**
 * The one log line the core, the edge and every deployment write: a flat object, passed as the only
 * argument to the console method of its severity, which Workers Logs stores as its level. Its keys
 * become `attributes['<key>']`, named as OpenTelemetry names them (`exception.*`, `error.type`,
 * `service.*`), with Loopback's own ids under `loopback.*`. It holds no content: nothing a person or
 * agent wrote, no key and no sign-in link. Cloudflare adds the time, the trace, the request and the
 * Durable Object itself, so the line doesn't repeat them.
 */

/**
 * A line's severity, which is the console method it's written through and the level Workers Logs
 * stores. `error` is a failure a person must act on, which Workers Issues raises; `warn` is
 * something degraded but handled, and never pages; `info` is a notable fact; `debug` is detail.
 * Never `console.log`, which stores no level.
 */
export type Severity = "debug" | "info" | "warn" | "error";

/** A field's value: an id, a count or a flag, never an object. */
export type FieldValue = string | number | boolean;

/**
 * Loopback's own fields, under loopback.*: ids, as `loopback.ask.id`; counts, as `loopback.lap` and
 * `loopback.failures`; flags, as `loopback.handing_over`; and fixed names, as `loopback.call` and
 * `loopback.departure`. `error.type` for a low-cardinality kind.
 */
export type Fields = {
	readonly [key: `loopback.${string}`]: FieldValue | undefined;
	readonly "error.type"?: string;
};

/** What writes a line: its component, as `loopback-core` or a deployment's own, and its build. */
export interface Service {
	readonly name: string;
	readonly version?: string;
}

/**
 * A log line. `message` is fixed English for its event, never interpolated, and `event` the event's
 * stable dotted name, which queries and alerts filter on.
 */
export interface Line extends Fields {
	readonly message: string;
	readonly event: string;
	readonly "service.name": string;
	readonly "service.version"?: string;
	readonly "exception.type"?: string;
	readonly "exception.message"?: string;
	readonly "exception.stacktrace"?: string;
}

/** What a line says of a failure: its type, its message when that's safe, its stack, and how many. */
export interface Exception {
	readonly "exception.type"?: string;
	readonly "exception.message"?: string;
	readonly "exception.stacktrace"?: string;
	/** How many failures a Cause held, when it held more than one. */
	readonly "loopback.failures"?: number;
}

/**
 * The most characters `exception.stacktrace` holds. Published for a deployment that reads its lines
 * back, as a test of them does, and holds a stack to the cap.
 */
export const MAX_STACK = 16_384;

/** The most characters any other value holds. */
const MAX_TEXT = 512;

/**
 * The most bytes a line's JSON holds, well under the 256 KB Workers Logs keeps of a request's logs.
 * A line's named keys always fit in it: there are seven, each at most `MAX_TEXT` characters of at
 * most six bytes each, escaped.
 */
const MAX_LINE = 32 * 1024;

/** How short a stack is cut before a line sheds its ids to fit. */
const STACK_FLOOR = 4096;

/** How many causes of a failure its stack follows. */
const MAX_CAUSES = 8;

/** OpenTelemetry's type for a failure with none of its own, here anything thrown that isn't an Error. */
const OTHER = "_OTHER";

/**
 * Where a frame points: a script file, `.js`, `.mjs`, `.cjs`, `.ts`, `.tsx` and the like, with no space
 * or bracket in its path, then a line and a column. A token of text with no space in it, as an email,
 * a URL holding a token or a sentence in a script written without spaces, names no script, so a line
 * of a message ending in one is no frame.
 */
const LOCATION = String.raw`([^\s()]+\.[cm]?[jt]sx?:\d+:\d+)`;

/**
 * A stack's line that names a place in the code, in V8's shape and nothing looser:
 * `    at <location>`, or `    at <function> (<location>)`.
 */
const FRAME = new RegExp(String.raw`^ {4}at (?:${LOCATION}|.+ \(${LOCATION}\))$`);

/** A type a line holds: an identifier, as a class is named, of 64 characters at most. */
const IDENTIFIER = /^[A-Za-z_$][\w$]{0,63}$/;

/** The prototypes of JavaScript's own errors, whose name a subclass inherits unless it names itself. */
const BUILT_IN: ReadonlySet<object | null> = new Set([
	Error.prototype,
	AggregateError.prototype,
	EvalError.prototype,
	RangeError.prototype,
	ReferenceError.prototype,
	SyntaxError.prototype,
	TypeError.prototype,
	URIError.prototype,
]);

/** What holds an error's `name`: the error itself, or the first prototype it inherits it from. */
const holderOfName = (error: Error): object | null => {
	let holder: object | null = error;

	while (holder !== null && !Object.hasOwn(holder, "name")) {
		holder = Reflect.getPrototypeOf(holder);
	}

	return holder;
};

/**
 * An error's type: its class's name when the class extends one of JavaScript's own errors and
 * doesn't name itself, as `class InvalidAsk extends RangeError {}`, and otherwise its name, as
 * `TypeError`, a tagged error's tag, or what its class set. Either is kept only as an identifier, and
 * anything else is `_OTHER`, so a name never carries content.
 *
 * The class's name assumes a bundle that isn't minified, which would mangle it.
 */
const typeOf = (error: Error): string => {
	const { name, constructor } = error;
	const own: unknown = Predicate.isFunction(constructor) ? constructor.name : undefined;

	const type =
		BUILT_IN.has(holderOfName(error)) &&
		Predicate.isString(own) &&
		IDENTIFIER.test(own) &&
		own !== name
			? own
			: name;

	return Predicate.isString(type) && IDENTIFIER.test(type) ? type : OTHER;
};

/**
 * What the runtime itself says as it refuses or resets something, as its source and Cloudflare's docs
 * have it. Its errors have no class of ours to declare a message, and one type stands for several.
 */
const RUNTIME_SAYS: ReadonlyArray<string> = [
	"You have exceeded the number of active timeouts you may set.",
	"Durable Object is overloaded. Too many requests queued.",
	"Durable Object is overloaded. Too much data queued.",
	"Durable Object is overloaded. Requests queued for too long.",
	"Durable Object is overloaded. Too many requests for the same object within a 10 second window.",
	"Your account is generating too much load on Durable Objects.",
	"Your account is doing too many concurrent storage operations.",
	"Durable Object reset because its code was updated.",
	"Durable Object storage operation exceeded timeout which caused object to be reset.",
	"Durable Object's isolate exceeded its memory limit",
];

/**
 * The message a line may hold: the one the error's class declares, or the runtime's own sentence that
 * the error's message begins with. That sentence is written from the list and never from the error, so
 * whatever stands after it, or whoever made the error, nothing a person wrote gets in.
 */
const messageOf = (cause: Error): string | undefined => {
	const { message }: { readonly message: unknown } = cause;

	return (
		safeMessage(cause) ??
		(Predicate.isString(message)
			? RUNTIME_SAYS.find((sentence) => message.startsWith(sentence))
			: undefined)
	);
};

/** A stack's first line: the type, and the message that's safe, if one is (`messageOf`). */
const headingOf = (cause: unknown): string => {
	if (!(cause instanceof Error)) {
		return OTHER;
	}

	const message = messageOf(cause);

	return message === undefined ? typeOf(cause) : `${typeOf(cause)}: ${message}`;
};

/**
 * The frames of an error's stack, each cut to its location: `    at <file>:<line>:<col>`. The error is
 * one `Cause.prettyErrors` rendered, whose stack begins with its name and message as they stand, so
 * that heading, every line of the message in it, is cut first. What's left is still never trusted as
 * text. A heading can be stale, since V8 writes it when the stack is first read, and anyone can
 * assign a stack, so there's no knowing where a message ends. Every line that isn't a frame in V8's
 * shape, at a script file, is dropped, and every function's name, so a line of a message shaped like
 * a frame yields at most a script's path, a line and a column, never prose.
 */
const framesOf = (error: Error): Array<string> => {
	const { stack, name, message } = error;

	if (!Predicate.isString(stack)) {
		return [];
	}

	const heading = `${String(name)}: ${String(message)}`;
	const body = stack.startsWith(heading) ? stack.slice(heading.length) : stack;

	return body.split("\n").flatMap((line) => {
		const frame = FRAME.exec(line);
		const location = frame?.[1] ?? frame?.[2];

		return location === undefined ? [] : [`    at ${location}`];
	});
};

/**
 * A stack as JavaScript writes one, from the error Effect's `Cause.prettyErrors` renders for what was
 * thrown (its frames cut where Effect's own begin, with the spans of `Effect.fn` added): a heading,
 * the frames, then each cause's, indented. A message, a cause's included, is in it only when it's
 * safe. A cause that isn't an Error has no frames, since its stack would be made from its text.
 */
const stackOf = (pretty: Error, cause: unknown, depth = 0): string => {
	const lines = [headingOf(cause), ...(cause instanceof Error ? framesOf(pretty) : [])];

	if (pretty.cause instanceof Error && depth < MAX_CAUSES) {
		const inner = cause instanceof Error ? cause.cause : undefined;
		const [heading, ...rest] = stackOf(pretty.cause, inner, depth + 1).split("\n");
		lines.push(`  [cause]: ${heading}`, ...rest.map((line) => `  ${line}`));
	}

	return lines.join("\n");
};

/**
 * A Cause's failure, as Effect's `OtlpLogger` reads one through `Cause.prettyErrors`: the first of its
 * Fail and Die reasons, with the count when there are several, so that a Cause makes one line however
 * many fibers failed. What was thrown decides its type and whether its class declares a message,
 * since what `prettyErrors` renders keeps neither the class nor its `SafeMessage`.
 */
const ofCause = (cause: Cause.Cause<unknown>): Exception => {
	// One Error per Fail or Die reason, in order, or one InterruptError for a Cause of interrupts only.
	const pretty = Cause.prettyErrors(cause);
	const [first] = pretty;

	if (first === undefined) {
		return {};
	}

	const thrown = cause.reasons.flatMap((reason) =>
		Cause.isFailReason(reason) ? [reason.error] : Cause.isDieReason(reason) ? [reason.defect] : [],
	);

	const original = thrown.length === 0 ? first : thrown[0];
	const counted = pretty.length > 1 ? { "loopback.failures": pretty.length } : {};

	if (!(original instanceof Error)) {
		return { "exception.type": OTHER, ...counted };
	}

	const message = messageOf(original);

	const typed = { "exception.type": typeOf(original) };
	const told = message === undefined ? typed : { ...typed, "exception.message": message };

	return { ...told, "exception.stacktrace": stackOf(first, original), ...counted };
};

/**
 * A failure's `exception.*` fields, from a `Cause`, an `Error`, or anything else thrown.
 *
 * - An error whose own class declares its message as `SafeMessage` keeps that text, never the
 *   error's own `message`, with its type and stack.
 * - An error whose message begins with a sentence of the runtime's own keeps that sentence.
 * - Any other error keeps its type and stack, and never its message, nor a cause's: its stack's
 *   heading is rebuilt with the type alone.
 * - A stack keeps only its frames, each cut to its file, line and column, since no line of it can be
 *   trusted as text.
 * - Anything else is `_OTHER`, with no message and no stack.
 *
 * Whatever isn't a Cause is read as the defect of one, so everything thrown takes the same path. It
 * never throws: an error whose properties throw as they're read is `_OTHER` too. Published for a
 * deployment that writes a failure's fields somewhere other than its line, or tests what they hold.
 */
export const exceptionOf = (cause: unknown): Exception => {
	try {
		return ofCause(Cause.isCause(cause) ? cause : Cause.die(cause));
	} catch {
		return { "exception.type": OTHER };
	}
};

/** Whether a field's value is one a line holds: a string, a finite number or a boolean. */
const isFieldValue = (value: unknown): value is FieldValue =>
	Predicate.isString(value) ||
	Predicate.isBoolean(value) ||
	(Predicate.isNumber(value) && Number.isFinite(value));

/**
 * The fields a line keeps: `error.type` when it's a string, and each loopback.* field whose value is
 * a string, a finite number or a boolean. Anything else is dropped, never stringified, so a field can
 * neither hold an object nor replace one of the line's own keys.
 */
const fieldsOf = (fields: Fields | undefined): Map<string, FieldValue> => {
	const kept = new Map<string, FieldValue>();

	if (fields === undefined) {
		return kept;
	}

	try {
		for (const [key, value] of Object.entries(fields)) {
			if (key === "error.type") {
				if (Predicate.isString(value)) {
					kept.set(key, value);
				}
			} else if (key.startsWith("loopback.") && isFieldValue(value)) {
				kept.set(key, value);
			}
		}
	} catch {
		// Fields that throw as they're read, from a proxy or a getter, are dropped with the rest.
	}

	return kept;
};

/** `text`, cut to `max` characters when it's longer, ending in "…". */
const capped = (text: string, max: number) =>
	text.length <= max ? text : `${text.slice(0, max - 1)}…`;

const encoder = new TextEncoder();

/** The bytes a key and its value add to a line's JSON, in UTF-8, with the colon and comma after. */
const sizeOf = (key: string, value: FieldValue) =>
	encoder.encode(JSON.stringify(key)).length + encoder.encode(JSON.stringify(value)).length + 2;

/**
 * Fits a line under `MAX_LINE` bytes. Each value is capped already, so only a stack of wide
 * characters, or many fields, can run over: the stack's tail goes first, down to `STACK_FLOOR`
 * characters, then the loopback.* fields from the last, then the rest of the stack.
 */
const fitted = (line: Map<string, FieldValue>): Map<string, FieldValue> => {
	// Two bytes for the braces, and one too many for the last comma: an upper bound.
	let size = 2;

	for (const [key, value] of line) {
		size += sizeOf(key, value);
	}

	const STACK = "exception.stacktrace";
	let stack = line.get(STACK);

	while (size >= MAX_LINE && Predicate.isString(stack) && stack.length > STACK_FLOOR) {
		const shorter = capped(stack, Math.max(STACK_FLOOR, Math.floor(stack.length / 2)));
		size += sizeOf(STACK, shorter) - sizeOf(STACK, stack);
		line.set(STACK, shorter);
		stack = shorter;
	}

	for (const [key, value] of [...line].toReversed()) {
		if (size < MAX_LINE) {
			break;
		}

		if (key.startsWith("loopback.")) {
			line.delete(key);
			size -= sizeOf(key, value);
		}
	}

	if (size >= MAX_LINE) {
		line.delete(STACK);
	}

	return line;
};

/**
 * A line at a severity, which shapes it but isn't written in it: its event's fixed message and
 * name, the service writing it, its fields, and the `exception.*` fields of what failed, if anything
 * did. Only an error line holds a failure's stack and message. Below error, a line holds its type
 * alone, since Workers Issues opens an issue for a line holding a stack trace, and a warning never
 * pages. Every string is capped, at `MAX_STACK` characters for the stack, and the line's JSON stays
 * under 32 KB. Published for a deployment that writes its lines through a sink of its own, or tests
 * what one holds.
 */
export const lineOf = (
	service: Service,
	severity: Severity,
	event: string,
	message: string,
	fields?: Fields,
	cause?: unknown,
): Line => {
	const own = fieldsOf(fields);
	const exception = cause === undefined ? {} : exceptionOf(cause);

	const line = new Map<string, FieldValue>([
		["message", message],
		["event", event],
	]);

	const set = (key: string, value: FieldValue | undefined) => {
		if (value !== undefined) {
			line.set(key, value);
		}
	};

	set("error.type", own.get("error.type"));
	set("exception.type", exception["exception.type"]);

	if (severity === "error") {
		set("exception.message", exception["exception.message"]);
		set("exception.stacktrace", exception["exception.stacktrace"]);
	}

	set("service.name", service.name);
	set("service.version", service.version);

	for (const [key, value] of own) {
		if (key !== "error.type") {
			set(key, value);
		}
	}

	set("loopback.failures", exception["loopback.failures"]);

	for (const [key, value] of line) {
		if (Predicate.isString(value)) {
			line.set(key, capped(value, key === "exception.stacktrace" ? MAX_STACK : MAX_TEXT));
		}
	}

	const kept: Fields = Object.fromEntries(fitted(line));

	// SAFETY: it holds `message`, `event` and `service.name`, set first and never shed.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a check would add a refusal, on every line written, of a line without them, which lineOf never builds
	return kept as Line;
};
