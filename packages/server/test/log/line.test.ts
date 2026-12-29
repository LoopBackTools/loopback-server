import { Cause, Data } from "effect";
import { describe, expect, it } from "vitest";
import { exceptionOf, lineOf, MAX_STACK, SafeMessage } from "../../src/log/index.ts";
import type { Exception, Line, Service } from "../../src/log/index.ts";
import type { Json } from "../json.ts";

const SERVICE: Service = { name: "loopback-core", version: "0.8.0" };

/** An error of ours, whose class declares its message: fixed English with no content. */
class Gone extends Error {
	static readonly [SafeMessage] = "The store is gone.";
}

/** What someone wrote, which no line may hold. */
const SECRET = "my secret plan";

/**
 * What someone wrote with no space in it, which a frame's location could pass for: an email, a token
 * in a URL, and a sentence in a script written without spaces.
 */
const SPACELESS = ["alice.smith@example.com", "sk_live_9f8e7d", "私の秘密の計画は金曜日"] as const;

/**
 * Lines of what someone wrote, shaped as a stack's frames: bare, as a function at a place in the code,
 * and as a place in the code itself, with spaces and without.
 */
const FRAMED = [
	`    at ${SECRET}`,
	`    at ${SECRET} (worker.js:1:1)`,
	`    at ${SECRET}:2:2`,
	`    at ${SPACELESS[0]}:1:1`,
	`    at prose (https://api.example.com/v1/asks?token=${SPACELESS[1]}:12:3)`,
	`    at ${SPACELESS[2]}:1:1`,
]
	.map((line) => `\n${line}`)
	.join("");

/** A frame as a line keeps one: its file, line and column, and nothing else. */
const FRAME = /^ {4}at [^\s()]+:\d+:\d+$/;

/** Holds `value` to none of what someone wrote, with spaces or without. */
const expectNothingWritten = (value: Exception) => {
	const json = JSON.stringify(value);

	for (const written of [SECRET, ...SPACELESS]) {
		expect(json).not.toContain(written);
	}
};

/** Holds `exception` to none of what someone wrote, and to a stack of `heading`, then frames alone. */
const expectFramesOnly = (exception: Exception, heading: string) => {
	expectNothingWritten(exception);
	const [first, ...frames] = (exception["exception.stacktrace"] ?? "").split("\n");
	expect(first).toBe(heading);
	expect(frames.length).toBeGreaterThan(0);

	for (const frame of frames) {
		expect(frame).toMatch(FRAME);
	}
};

/** The size of a line as Workers Logs receives it: its JSON, in UTF-8. */
const bytesOf = (line: Line) => new TextEncoder().encode(JSON.stringify(line)).length;

/** An error whose stack is `frames` frames long, each one `frame`. */
const withStack = (frames: number, frame = "    at handle (/worker/src/store.ts:120:15)") => {
	const error = new Gone();
	error.stack = `Error\n${`${frame}\n`.repeat(frames)}`;

	return error;
};

function readTheAsk() {
	return new SyntaxError(`Unexpected token in JSON at "${SECRET}"`);
}

describe("a failure's exception.* fields", () => {
	it("keeps a safe error's message, type and stack", () => {
		const exception = exceptionOf(new Gone());

		expect(exception["exception.type"]).toBe("Gone");
		expect(exception["exception.message"]).toBe("The store is gone.");
		expect(exception["exception.stacktrace"]).toMatch(/^Gone: The store is gone\.\n\s+at /);
	});

	it("keeps a foreign error's type and stack, but never its message or the stack's first line", () => {
		const foreign = new SyntaxError(`Unexpected token in JSON at "${SECRET}"`);
		const [firstLine] = (foreign.stack ?? "").split("\n");

		const exception = exceptionOf(foreign);

		expect(exception["exception.type"]).toBe("SyntaxError");
		expect(exception).not.toHaveProperty(["exception.message"]);
		expect(exception["exception.stacktrace"]).toMatch(/^SyntaxError\n\s+at /);
		expect(exception["exception.stacktrace"]).not.toContain(firstLine);
		expect(JSON.stringify(exception)).not.toContain(SECRET);
	});

	it("keeps none of a foreign message that runs over several lines, or of a foreign cause's", () => {
		// A message's every line comes before the stack's frames, and a cause's message is rendered
		// with the cause. A message changed after the error was made is still in its stack's heading.
		const multiline = new TypeError(`Bad value:\n${SECRET}\n    at ${SECRET}`);
		const wrapped = new Gone(undefined, { cause: new Error(`D1_ERROR: ${SECRET}`) });
		const rewritten = new RangeError(`Out of range:\n${SECRET}`);
		// V8 writes a stack's heading when it's first read: read, it keeps the message as it was.
		expect(rewritten.stack).toContain(SECRET);
		rewritten.message = "Out of range";
		// Fresh, with every line of its message in its stack's heading as it stands, one of them shaped
		// as a frame in a script file, and a cause of the same.
		const scriptFrame = `\n    at /home/${SPACELESS[0]}/notes.js:3:4`;

		const fresh = new Error(`Bad input:${FRAMED}${scriptFrame}`, {
			cause: new SyntaxError(`Unexpected token:${FRAMED}${scriptFrame}`),
		});

		const exceptions = [
			exceptionOf(multiline),
			exceptionOf(wrapped),
			exceptionOf(Cause.fail(wrapped)),
			exceptionOf(rewritten),
			exceptionOf(fresh),
		];

		expect(exceptions.map((exception) => exception["exception.type"])).toEqual([
			"TypeError",
			"Gone",
			"Gone",
			"RangeError",
			"Error",
		]);

		for (const exception of exceptions) {
			expectNothingWritten(exception);
		}

		expect(exceptions[1]?.["exception.stacktrace"]).toMatch(/\n {2}\[cause\]: Error\n/);
		expect(exceptions[4]?.["exception.stacktrace"]).toMatch(/^Error\n {4}at /);
		expect(exceptions[4]?.["exception.stacktrace"]).toMatch(
			/\n {2}\[cause\]: SyntaxError\n {6}at /,
		);
	});

	it("keeps no line of a message whose stack was read before the message changed", () => {
		const error = new Error(`Bad input:${FRAMED}`);
		// V8 writes a stack's heading when it's first read, so the stack keeps the message as it was.
		expect(error.stack).toContain(SECRET);
		error.message = "Bad input";

		expectFramesOnly(exceptionOf(error), "Error");
	});

	it("keeps no line of a message holding frames whose stack was read before its name changed", () => {
		const error = new Error(`Unexpected token:${FRAMED}`);
		expect(error.stack).toContain(SECRET);
		error.name = "ParseError";

		expectFramesOnly(exceptionOf(error), "ParseError");
	});

	it("keeps no line of a message given context after its stack was read", () => {
		const error = new SyntaxError(`Unexpected token in JSON:${FRAMED}`);
		expect(error.stack).toContain(SECRET);
		error.message = `While reading the ask: ${error.message}`;

		expectFramesOnly(exceptionOf(error), "SyntaxError");
	});

	it("keeps no line of a stack overwritten with content, and no frame's function", () => {
		const error = new Error("x");
		error.stack = `Error: x${FRAMED}`;

		expect(exceptionOf(error)["exception.stacktrace"]).toBe("Error\n    at worker.js:1:1");
	});

	it("keeps a frame as its file, line and column alone, never its function's name", () => {
		const exception = exceptionOf(readTheAsk());

		expect(exception["exception.stacktrace"]).not.toContain("readTheAsk");
		expectFramesOnly(exception, "SyntaxError");
	});

	it("keeps a cause's frames the same way, and none of a cause that isn't an Error", () => {
		const stale = new Error(`D1_ERROR:${FRAMED}`);
		expect(stale.stack).toContain(SECRET);
		stale.message = "D1_ERROR";

		const exceptions = [
			exceptionOf(new Error("Outer", { cause: stale })),
			exceptionOf(new Error("Outer", { cause: `Some text:${FRAMED}` })),
		];

		for (const exception of exceptions) {
			expectNothingWritten(exception);
		}

		const [stack, text] = exceptions.map((exception) =>
			(exception["exception.stacktrace"] ?? "").split("\n"),
		);

		const cause = stack?.indexOf("  [cause]: Error") ?? -1;
		expect(cause).toBeGreaterThan(0);

		for (const frame of stack?.slice(cause + 1) ?? []) {
			expect(frame).toMatch(/^ {6}at [^\s()]+:\d+:\d+$/);
		}

		expect(text?.at(-1)).toBe("  [cause]: _OTHER");
	});

	it("reads the first failure of a Cause with several, and counts them", () => {
		const cause = Cause.combine(Cause.fail(new Gone()), Cause.die(new TypeError(SECRET)));

		const exception = exceptionOf(cause);

		expect(exception["exception.type"]).toBe("Gone");
		expect(exception["exception.message"]).toBe("The store is gone.");
		expect(exception["loopback.failures"]).toBe(2);
		expect(JSON.stringify(exception)).not.toContain(SECRET);
		// One failure is not counted.
		expect(exceptionOf(Cause.fail(new Gone()))).not.toHaveProperty(["loopback.failures"]);
	});

	it("maps anything that isn't an Error to _OTHER, with no message and no stack", () => {
		const others = [SECRET, { reason: SECRET }, 42, null, undefined, Cause.fail(SECRET)];

		expect(others.map((other) => exceptionOf(other))).toEqual(
			others.map(() => ({ "exception.type": "_OTHER" })),
		);
		// A Cause with nothing in it has no failure to describe.
		expect(exceptionOf(Cause.empty)).toEqual({});
	});

	it("never throws, even for an error whose properties throw as they're read", () => {
		const hostile = new Proxy(new Error(SECRET), {
			get: () => {
				throw new Error(SECRET);
			},
		});

		expect(exceptionOf(hostile)).toEqual({ "exception.type": "_OTHER" });
		expect(lineOf(SERVICE, "error", "core.call_died", "A call died", {}, hostile)).toMatchObject({
			"exception.type": "_OTHER",
		});
	});
});

/** An Error whose name is `name`. */
const named = (name: string) => {
	const error = new Error("x");
	error.name = name;

	return error;
};

describe("a failure's exception.type", () => {
	it("is an identifier of 64 characters at most, or _OTHER, on the stack's first line too", () => {
		const names = [SECRET, "Bad:Name", "Line\nBreak", "9Lives", "A".repeat(65), ""];

		const exceptions = names.map((name) => exceptionOf(named(name)));

		for (const exception of exceptions) {
			expect(exception["exception.type"]).toBe("_OTHER");
			expect(exception["exception.stacktrace"]?.split("\n")[0]).toBe("_OTHER");
			expect(JSON.stringify(exception)).not.toContain(SECRET);
		}

		expect(
			["A".repeat(64), "$_Ok9"].map((name) => exceptionOf(named(name))["exception.type"]),
		).toEqual(["A".repeat(64), "$_Ok9"]);
	});

	it("is a subclass's own name when it extends a built-in error without naming itself", () => {
		class InvalidAsk extends RangeError {}

		class StoreMissing extends Error {}

		class ReadFailed extends TypeError {
			constructor() {
				super("x");
				this.name = "JsonReadFailed";
			}
		}

		class Tagged extends Data.TaggedError("StoreGone") {}

		const errors = [
			new InvalidAsk("x"),
			new StoreMissing("x"),
			new ReadFailed(),
			new Tagged(),
			new RangeError("x"),
			new AggregateError([], "x"),
		];

		expect(errors.map((error) => exceptionOf(error)["exception.type"])).toEqual([
			"InvalidAsk",
			"StoreMissing",
			"JsonReadFailed",
			"StoreGone",
			"RangeError",
			"AggregateError",
		]);
		expect(exceptionOf(new InvalidAsk("x"))["exception.stacktrace"]).toMatch(/^InvalidAsk\n/);
	});
});

describe("a safe error's message", () => {
	/** A base class of ours, plain, that declares its message. */
	class CoreFailure extends Error {
		static readonly [SafeMessage]: string = "A core call failed.";
	}

	/** A base class of ours, tagged, that declares its message, and can be given another. */
	class Refused extends Data.TaggedError("Refused")<{ readonly message?: string }> {
		static readonly [SafeMessage] = "The port refused.";
	}

	it("is the text its class declares, never the message the error was given", () => {
		const exceptions = [
			exceptionOf(new CoreFailure(SECRET)),
			exceptionOf(new Refused({ message: SECRET })),
		];

		expect(exceptions.map((exception) => exception["exception.message"])).toEqual([
			"A core call failed.",
			"The port refused.",
		]);
		expect(
			exceptions.map((exception) => exception["exception.stacktrace"]?.split("\n")[0]),
		).toEqual(["CoreFailure: A core call failed.", "Refused: The port refused."]);

		for (const exception of exceptions) {
			expect(JSON.stringify(exception)).not.toContain(SECRET);
		}
	});

	it("isn't a subclass's that passes content to its base, plain or tagged", () => {
		class BadInput extends CoreFailure {
			constructor(input: string) {
				super(`Can't read ${input}`);
			}
		}

		class RefusedBecause extends Refused {
			constructor(why: string) {
				super({ message: `The port refused: ${why}` });
			}
		}

		const exceptions = [exceptionOf(new BadInput(SECRET)), exceptionOf(new RefusedBecause(SECRET))];

		expect(exceptions.map((exception) => exception["exception.type"])).toEqual([
			"BadInput",
			"Refused",
		]);

		for (const exception of exceptions) {
			expect(exception).not.toHaveProperty(["exception.message"]);
			expect(JSON.stringify(exception)).not.toContain(SECRET);
		}

		// Each base still declares its own.
		expect(exceptionOf(new CoreFailure())["exception.message"]).toBe("A core call failed.");
		expect(exceptionOf(new Refused({}))["exception.message"]).toBe("The port refused.");
	});

	it("isn't a subclass's whose message is a getter, plain or tagged", () => {
		class BadInput extends CoreFailure {
			constructor(readonly input: string) {
				super();
			}
			override get message() {
				return `Can't read ${this.input}`;
			}
		}

		class RefusedBecause extends Refused {
			constructor(readonly why: string) {
				super({});
			}
			override get message() {
				return `The port refused: ${this.why}`;
			}
		}

		const errors = [new BadInput(SECRET), new RefusedBecause(SECRET)];
		// The getter is what anyone reading the error's message gets.
		expect(errors.map((error) => error.message)).toEqual([
			`Can't read ${SECRET}`,
			`The port refused: ${SECRET}`,
		]);

		const exceptions = errors.map((error) => exceptionOf(error));

		for (const exception of exceptions) {
			expect(exception).not.toHaveProperty(["exception.message"]);
			expect(JSON.stringify(exception)).not.toContain(SECRET);
		}

		expect(exceptionOf(new CoreFailure())["exception.message"]).toBe("A core call failed.");
	});

	it("isn't a static getter's, declared on the class or defined on it later", () => {
		class RefusedByGetter extends Error {
			static get [SafeMessage]() {
				return `The port refused: ${SECRET}`;
			}
		}

		class Redefined extends Error {
			static readonly [SafeMessage] = "The store is gone.";
		}

		Object.defineProperty(Redefined, SafeMessage, { get: () => `The store is gone: ${SECRET}` });
		// Either getter is what anyone reading the class's text gets.
		expect([RefusedByGetter[SafeMessage], Redefined[SafeMessage]]).toEqual([
			`The port refused: ${SECRET}`,
			`The store is gone: ${SECRET}`,
		]);

		const exceptions = [exceptionOf(new RefusedByGetter()), exceptionOf(new Redefined())];

		expect(exceptions.map((exception) => exception["exception.type"])).toEqual([
			"RefusedByGetter",
			"Redefined",
		]);
		expect(
			exceptions.map((exception) => exception["exception.stacktrace"]?.split("\n")[0]),
		).toEqual(["RefusedByGetter", "Redefined"]);

		for (const exception of exceptions) {
			expect(exception).not.toHaveProperty(["exception.message"]);
			expect(JSON.stringify(exception)).not.toContain(SECRET);
		}
	});

	it("is a subclass's that declares its own", () => {
		class StoreGone extends CoreFailure {
			static override readonly [SafeMessage] = "The store is gone.";
		}

		expect(exceptionOf(new StoreGone(SECRET))).toMatchObject({
			"exception.type": "StoreGone",
			"exception.message": "The store is gone.",
		});
		expect(JSON.stringify(exceptionOf(new StoreGone(SECRET)))).not.toContain(SECRET);
	});
});

describe("an error of the runtime's own", () => {
	const TIMERS = "You have exceeded the number of active timeouts you may set.";

	it("keeps the runtime's sentence, and nothing that stands after it", () => {
		const error = new DOMException(
			`${TIMERS} max active timeouts: 10000, someone's words`,
			"QuotaExceededError",
		);

		const exception = exceptionOf(error);
		expect(exception["exception.type"]).toBe("QuotaExceededError");
		expect(exception["exception.message"]).toBe(TIMERS);
		expect(exception["exception.stacktrace"]?.split("\n")[0]).toBe(`QuotaExceededError: ${TIMERS}`);
		expect(JSON.stringify(exception)).not.toContain("someone's words");
	});

	it("isn't one whose message is no text, which keeps its type and its frames all the same", () => {
		const exception = exceptionOf(Object.assign(new TypeError("before"), { message: 7 }));
		expect(exception["exception.type"]).toBe("TypeError");
		expect(exception).not.toHaveProperty("exception.message");
		expect(exception["exception.stacktrace"]?.split("\n")[0]).toBe("TypeError");
		expect(exception["exception.stacktrace"]).toContain("line.test.ts");
	});

	it("isn't one that only quotes such a sentence, or whose words nobody listed", () => {
		for (const message of [`someone wrote: ${TIMERS}`, "someone's words", ""]) {
			expect(exceptionOf(new Error(message))).not.toHaveProperty("exception.message");
		}
	});
});

describe("a line", () => {
	it("writes service.name, service.version, event and message, and no level key", () => {
		const line = lineOf(SERVICE, "info", "core.call_died", "A call died", {
			"error.type": "StoreGone",
			"loopback.space.id": "space-1",
			"loopback.attempts": 3,
			"loopback.retrying": false,
			"loopback.ask.id": undefined,
		});

		expect(line).toStrictEqual({
			message: "A call died",
			event: "core.call_died",
			"error.type": "StoreGone",
			"service.name": "loopback-core",
			"service.version": "0.8.0",
			"loopback.space.id": "space-1",
			"loopback.attempts": 3,
			"loopback.retrying": false,
		});
		expect(
			Object.keys(lineOf({ name: "loopback-core" }, "info", "core.started", "A core started")),
		).toEqual(["message", "event", "service.name"]);
	});

	it("puts its failure's exception.* fields beside its own", () => {
		const line = lineOf(SERVICE, "error", "core.call_died", "A call died", {}, new Gone());

		expect(line).toMatchObject({
			message: "A call died",
			event: "core.call_died",
			"exception.type": "Gone",
			"exception.message": "The store is gone.",
			"service.name": "loopback-core",
		});
		expect(line["exception.stacktrace"]).toMatch(/^Gone: The store is gone\.\n/);
	});

	it("holds a failure's stack and message on an error line only, and its type at every severity", () => {
		const below = (["debug", "info", "warn"] as const).map((severity) =>
			lineOf(SERVICE, severity, "e", "m", { "error.type": "StoreGone" }, new Gone()),
		);

		for (const line of below) {
			expect(line).toStrictEqual({
				message: "m",
				event: "e",
				"error.type": "StoreGone",
				"exception.type": "Gone",
				"service.name": "loopback-core",
				"service.version": "0.8.0",
			});
		}

		expect(lineOf(SERVICE, "error", "e", "m", {}, new Gone())).toMatchObject({
			"exception.type": "Gone",
			"exception.message": "The store is gone.",
			"exception.stacktrace": expect.stringMatching(/^Gone: The store is gone\.\n {4}at /),
		});
	});

	it("drops a non-primitive field without throwing", () => {
		const circular: Record<string, Json> = {};
		circular["self"] = circular;

		// SAFETY: none of the five fields asserted below holds a field's value; lineOf is to drop each,
		// as it reads every field for what it is.
		const line = lineOf(SERVICE, "error", "e", "m", {
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the test hands lineOf what its type refuses, to see it dropped; marking these as type errors instead stops the compiler reporting the excess key `message`, which the marker below holds it to
			"loopback.x": {} as never,
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the test hands lineOf what its type refuses, to see it dropped; marking these as type errors instead stops the compiler reporting the excess key `message`, which the marker below holds it to
			"loopback.circular": circular as never,
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the test hands lineOf what its type refuses, to see it dropped; marking these as type errors instead stops the compiler reporting the excess key `message`, which the marker below holds it to
			"loopback.big": 1n as never,
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the test hands lineOf what its type refuses, to see it dropped; marking these as type errors instead stops the compiler reporting the excess key `message`, which the marker below holds it to
			"loopback.call": (() => SECRET) as never,
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the test hands lineOf what its type refuses, to see it dropped; marking these as type errors instead stops the compiler reporting the excess key `message`, which the marker below holds it to
			"loopback.symbol": Symbol(SECRET) as never,
			"loopback.nan": Number.NaN,
			"loopback.kept": "id-1",
			// A field can't be named outside loopback.*, so it can't replace the line's own keys.
			// @ts-expect-error A field is never named outside loopback.*.
			message: SECRET,
			level: "ERROR",
		});

		expect(line).toStrictEqual({
			message: "m",
			event: "e",
			"service.name": "loopback-core",
			"service.version": "0.8.0",
			"loopback.kept": "id-1",
		});
		expect(() => JSON.stringify(line)).not.toThrow();
	});

	it("refuses a field that isn't a string, a number or a boolean, or isn't under loopback.*", () => {
		// Checked by the compiler: each call below is a type error, which `pnpm typecheck` holds.
		// @ts-expect-error A field is never an object.
		lineOf(SERVICE, "error", "e", "m", { "loopback.x": {} });
		// @ts-expect-error A field is never a bigint.
		lineOf(SERVICE, "error", "e", "m", { "loopback.x": 1n });
		// @ts-expect-error A field is named under loopback.
		lineOf(SERVICE, "error", "e", "m", { name: "Ada" });
		// @ts-expect-error error.type is a string.
		lineOf(SERVICE, "error", "e", "m", { "error.type": 500 });
		// @ts-expect-error A field is never a bigint, and one passed anyway is dropped.
		expect(lineOf(SERVICE, "error", "e", "m", { "loopback.x": 1n })).not.toHaveProperty([
			"loopback.x",
		]);
	});

	it("caps the stack at MAX_STACK and keeps a line under 32 KB", () => {
		expect(MAX_STACK).toBe(16_384);
		const huge = withStack(20_000);

		const fat = Object.fromEntries(
			Array.from({ length: 200 }, (_, at) => [`loopback.field${at}`, "x".repeat(100_000)]),
		);

		const lean = lineOf(SERVICE, "error", "e", "m", { "loopback.space.id": "space-1" }, huge);
		const bloated = lineOf(SERVICE, "error", "e".repeat(100_000), "m".repeat(100_000), fat, huge);

		expect(lean["exception.stacktrace"]?.length).toBeLessThanOrEqual(16_384);
		expect(lean["exception.stacktrace"]).toMatch(
			/^Gone: The store is gone\.\n {4}at \/worker\/src\/store\.ts:120:15\n/,
		);
		expect(lean["loopback.space.id"]).toBe("space-1");
		expect(bytesOf(lean)).toBeLessThan(32 * 1024);
		expect(bytesOf(bloated)).toBeLessThan(32 * 1024);
		expect(bloated["service.name"]).toBe("loopback-core");
	});

	it("keeps a line under 32 KB when its stack's characters take several bytes, and keeps its ids", () => {
		// 16,384 characters, nearly all of three bytes each, are over 40 KB: the stack is cut to fit,
		// not the ids.
		const wide = withStack(2000, `    at /worker/${"処".repeat(60)}.ts:1:1`);

		const line = lineOf(SERVICE, "error", "e", "m", { "loopback.space.id": "space-1" }, wide);

		expect(bytesOf(line)).toBeLessThan(32 * 1024);
		expect(line["loopback.space.id"]).toBe("space-1");
		expect(line["exception.stacktrace"]).toMatch(/^Gone: The store is gone\.\n {4}at \/worker\/処/);
	});
});
