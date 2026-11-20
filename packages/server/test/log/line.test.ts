import { Cause } from "effect";
import { describe, expect, it } from "vitest";
import { exceptionOf, lineOf, MAX_STACK, SafeMessage, type Service } from "../../src/log/index.ts";

const SERVICE: Service = { name: "loopback-core", version: "0.8.0" };

/** An error of ours, whose message is fixed English with no content, marked as one. */
class Gone extends Error {
	readonly [SafeMessage] = true as const;
	override readonly message = "The store is gone.";
}

/** What someone wrote, which no line may hold. */
const SECRET = "my secret plan";

/** The size of a line as Workers Logs receives it: its JSON, in UTF-8. */
const bytesOf = (line: object) => new TextEncoder().encode(JSON.stringify(line)).length;

/** An error whose stack is `frames` frames long, each one `frame`. */
const withStack = (frames: number, frame = "    at handle (/worker/src/store.ts:120:15)") => {
	const error = new Gone();
	error.stack = `Error\n${`${frame}\n`.repeat(frames)}`;
	return error;
};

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

		const exceptions = [
			exceptionOf(multiline),
			exceptionOf(wrapped),
			exceptionOf(Cause.fail(wrapped)),
			exceptionOf(rewritten),
		];

		expect(exceptions.map((exception) => exception["exception.type"])).toEqual([
			"TypeError",
			"Gone",
			"Gone",
			"RangeError",
		]);
		for (const exception of exceptions) expect(JSON.stringify(exception)).not.toContain(SECRET);
		expect(exceptions[1]?.["exception.stacktrace"]).toMatch(/\n {2}\[cause\]: Error\n/);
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
		expect(lineOf(SERVICE, "core.call_died", "A call died", {}, hostile)).toMatchObject({
			"exception.type": "_OTHER",
		});
	});
});

describe("a line", () => {
	it("writes service.name, service.version, event and message, and no level key", () => {
		const line = lineOf(SERVICE, "core.call_died", "A call died", {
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
			Object.keys(lineOf({ name: "loopback-core" }, "core.started", "A core started")),
		).toEqual(["message", "event", "service.name"]);
	});

	it("puts its failure's exception.* fields beside its own", () => {
		const line = lineOf(SERVICE, "core.call_died", "A call died", {}, new Gone());

		expect(line).toMatchObject({
			message: "A call died",
			event: "core.call_died",
			"exception.type": "Gone",
			"exception.message": "The store is gone.",
			"service.name": "loopback-core",
		});
		expect(line["exception.stacktrace"]).toMatch(/^Gone: The store is gone\.\n/);
	});

	it("drops a non-primitive field without throwing", () => {
		const circular: Record<string, unknown> = {};
		circular["self"] = circular;

		const line = lineOf(SERVICE, "e", "m", {
			"loopback.x": {} as never,
			"loopback.circular": circular as never,
			"loopback.big": 1n as never,
			"loopback.call": (() => SECRET) as never,
			"loopback.symbol": Symbol(SECRET) as never,
			"loopback.nan": Number.NaN,
			"loopback.kept": "id-1",
			// A field can't be named outside loopback.*, so it can't replace the line's own keys.
			...({ message: SECRET, level: "ERROR" } as object),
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
		lineOf(SERVICE, "e", "m", { "loopback.x": {} });
		// @ts-expect-error A field is never a bigint.
		lineOf(SERVICE, "e", "m", { "loopback.x": 1n });
		// @ts-expect-error A field is named under loopback.
		lineOf(SERVICE, "e", "m", { name: "Ada" });
		// @ts-expect-error error.type is a string.
		lineOf(SERVICE, "e", "m", { "error.type": 500 });
		expect(lineOf(SERVICE, "e", "m", { "loopback.x": 1n as never })).not.toHaveProperty([
			"loopback.x",
		]);
	});

	it("caps the stack at MAX_STACK and keeps a line under 32 KB", () => {
		expect(MAX_STACK).toBe(16_384);
		const huge = withStack(20_000);
		const fat = Object.fromEntries(
			Array.from({ length: 200 }, (_, at) => [`loopback.field${at}`, "x".repeat(100_000)]),
		);

		const lean = lineOf(SERVICE, "e", "m", { "loopback.space.id": "space-1" }, huge);
		const bloated = lineOf(SERVICE, "e".repeat(100_000), "m".repeat(100_000), fat, huge);

		expect(lean["exception.stacktrace"]?.length).toBeLessThanOrEqual(16_384);
		expect(lean["exception.stacktrace"]).toMatch(/^Gone: The store is gone\.\n\s+at handle/);
		expect(lean["loopback.space.id"]).toBe("space-1");
		expect(bytesOf(lean)).toBeLessThan(32 * 1024);
		expect(bytesOf(bloated)).toBeLessThan(32 * 1024);
		expect(bloated["service.name"]).toBe("loopback-core");
	});

	it("keeps a line under 32 KB when its stack's characters take several bytes, and keeps its ids", () => {
		// 16,384 characters, nearly all of three bytes each, are over 40 KB: the stack is cut to fit,
		// not the ids.
		const wide = withStack(2_000, `    at ${"処".repeat(60)}`);

		const line = lineOf(SERVICE, "e", "m", { "loopback.space.id": "space-1" }, wide);

		expect(bytesOf(line)).toBeLessThan(32 * 1024);
		expect(line["loopback.space.id"]).toBe("space-1");
		expect(line["exception.stacktrace"]).toMatch(/^Gone: The store is gone\.\n\s+at 処/);
	});
});
