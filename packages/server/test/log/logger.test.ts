import { Cause, Effect, Exit, References } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import { log, loggerLayer, SafeMessage } from "../../src/log/index.ts";
import type { Line, Service } from "../../src/log/index.ts";

const SERVICE: Service = { name: "loopback-core", version: "0.8.0" };

/** An error of ours, whose class declares its message: fixed English with no content. */
class Gone extends Error {
	static readonly [SafeMessage] = "The store is gone.";
}

/** What someone wrote, which no line may hold. */
const SECRET = "my secret plan";

const METHODS = ["error", "warn", "info", "debug", "log", "trace"] as const;

type Method = (typeof METHODS)[number];

let spies: Record<Method, MockInstance>;

/** Records `console[method]`'s calls, and writes nothing. */
const spy = (method: Method) => vi.spyOn(console, method).mockImplementation(() => {});

beforeEach(() => {
	spies = {
		error: spy("error"),
		warn: spy("warn"),
		info: spy("info"),
		debug: spy("debug"),
		log: spy("log"),
		trace: spy("trace"),
	};
});

afterEach(() => {
	vi.restoreAllMocks();
});

/** Each console call, as the method called and what it was passed, in no particular order. */
const calls = () =>
	METHODS.flatMap((method) => spies[method].mock.calls.map((args) => ({ method, args })));

/** Runs `effect` with the line's logger, and every level logged. */
const run = (effect: Effect.Effect<void>) =>
	Effect.runSync(
		effect.pipe(
			Effect.provide(loggerLayer(SERVICE)),
			Effect.provideService(References.MinimumLogLevel, "All"),
		),
	);

describe("the log line's writers", () => {
	it("writes each severity through its console method, and never console.log", () => {
		const write = log(SERVICE);
		write.debug("test.debug", "A detail");
		write.info("test.info", "A fact");
		write.warn("test.warn", "Something degraded");
		write.error("test.error", "Something failed");
		run(
			Effect.gen(function* () {
				yield* Effect.logDebug("A detail").pipe(Effect.annotateLogs({ event: "test.debug" }));
				yield* Effect.logInfo("A fact").pipe(Effect.annotateLogs({ event: "test.info" }));
				yield* Effect.logWarning("Something degraded").pipe(
					Effect.annotateLogs({ event: "test.warn" }),
				);
				yield* Effect.logError("Something failed").pipe(
					Effect.annotateLogs({ event: "test.error" }),
				);
			}),
		);

		const written = calls();
		expect(written).toHaveLength(8);

		for (const { method, args } of written) {
			// One argument, the line itself, from the method its event is named for.
			expect(args).toHaveLength(1);
			expect(args[0]).toMatchObject({ event: `test.${method}`, "service.name": "loopback-core" });
			expect(args[0]).not.toHaveProperty(["level"]);
		}

		expect(spies.log).not.toHaveBeenCalled();
		expect(spies.trace).not.toHaveBeenCalled();

		for (const method of ["error", "warn", "info", "debug"] as const) {
			expect(spies[method]).toHaveBeenCalledTimes(2);
		}
	});

	it("writes a failure's type on a line below error, never its stack or its message", () => {
		// Workers Issues opens an issue for a line holding a stack trace, and a warning never pages.
		const retry = { "error.type": "RetryLater" } as const;
		const write = log(SERVICE);
		write.warn("core.port_backing_off", "A port is backing off", retry, new Gone());
		write.info("core.port_retried", "A port was retried", retry, new TypeError(SECRET));
		write.debug("core.port_detail", "A port's detail", retry, new Gone());
		run(
			Effect.gen(function* () {
				yield* Effect.logWarning("A port is backing off", Cause.fail(new Gone())).pipe(
					Effect.annotateLogs({ event: "core.port_backing_off", ...retry }),
				);
				yield* Effect.logInfo("A port was retried", new TypeError(SECRET)).pipe(
					Effect.annotateLogs({ event: "core.port_retried", ...retry }),
				);
				yield* Effect.logDebug("A port's detail", Cause.die(new Gone())).pipe(
					Effect.annotateLogs({ event: "core.port_detail", ...retry }),
				);
			}),
		);

		expect(
			calls().map(({ method, args }) => {
				const line: Line = args[0];

				return [method, line["exception.type"]];
			}),
		).toEqual([
			["warn", "Gone"],
			["warn", "Gone"],
			["info", "TypeError"],
			["info", "TypeError"],
			["debug", "Gone"],
			["debug", "Gone"],
		]);

		for (const { args } of calls()) {
			expect(args[0]).toHaveProperty(["error.type"], "RetryLater");
			expect(args[0]).not.toHaveProperty(["exception.stacktrace"]);
			expect(args[0]).not.toHaveProperty(["exception.message"]);
		}

		expect(JSON.stringify(calls())).not.toContain(SECRET);
	});

	it("writes an Effect.logError with an event annotation as one error line, its cause in exception.*", () => {
		run(
			Effect.logError("A call died", Cause.fail(new Gone())).pipe(
				Effect.annotateLogs({
					event: "core.call_died",
					"loopback.space.id": "space-1",
					// Not one of the line's: not written.
					requestId: "request-1",
				}),
			),
		);

		expect(calls().map(({ method }) => method)).toEqual(["error"]);
		expect(spies.error.mock.calls[0]).toStrictEqual([
			{
				message: "A call died",
				event: "core.call_died",
				"exception.type": "Gone",
				"exception.message": "The store is gone.",
				"exception.stacktrace": expect.stringMatching(/^Gone: The store is gone\.\n\s+at /),
				"service.name": "loopback-core",
				"service.version": "0.8.0",
				"loopback.space.id": "space-1",
			},
		]);
	});

	it("writes a Cause with several failures as one line, counting them", () => {
		// A failure whose finalizer dies too: the Cause holds both.
		const exit = Effect.runSyncExit(
			Effect.fail(new Gone()).pipe(Effect.ensuring(Effect.die(new TypeError("my secret plan")))),
		);

		if (!Exit.isFailure(exit)) {
			throw new Error("The effect was meant to fail.");
		}

		run(Effect.logError("A call died", exit.cause).pipe(Effect.annotateLogs({ event: "e" })));

		expect(calls()).toHaveLength(1);
		expect(spies.error.mock.calls[0]?.[0]).toMatchObject({
			"exception.type": "Gone",
			"loopback.failures": 2,
		});
		expect(JSON.stringify(spies.error.mock.calls[0])).not.toContain("my secret plan");
	});

	it("writes Effect's Fatal as error and Trace as debug", () => {
		run(
			Effect.gen(function* () {
				yield* Effect.logFatal("A core can't start").pipe(Effect.annotateLogs({ event: "fatal" }));
				yield* Effect.logTrace("A step").pipe(Effect.annotateLogs({ event: "trace" }));
			}),
		);

		expect(
			calls().map(({ method, args }) => {
				const line: { event: string } = args[0];

				return [method, line.event];
			}),
		).toEqual([
			["error", "fatal"],
			["debug", "trace"],
		]);
	});

	it("writes an error given as an Effect log's only message as its failure, named by its type", () => {
		run(
			Effect.logError(new TypeError(SECRET)).pipe(
				Effect.annotateLogs({ event: "core.read_failed" }),
			),
		);

		expect(calls().map(({ method }) => method)).toEqual(["error"]);
		expect(spies.error.mock.calls[0]).toStrictEqual([
			{
				message: "TypeError",
				event: "core.read_failed",
				"exception.type": "TypeError",
				"exception.stacktrace": expect.stringMatching(/^TypeError\n {4}at /),
				"service.name": "loopback-core",
				"service.version": "0.8.0",
			},
		]);
		expect(JSON.stringify(spies.error.mock.calls)).not.toContain(SECRET);
	});

	it("writes a defect given after an Effect log's message as its failure", () => {
		run(
			Effect.gen(function* () {
				yield* Effect.logError("A read failed", new TypeError(SECRET)).pipe(
					Effect.annotateLogs({ event: "core.read_failed" }),
				);
				// With a Cause too, the Cause's failure is first, and the defect is counted.
				yield* Effect.logError("A call died", Cause.fail(new Gone()), new TypeError(SECRET)).pipe(
					Effect.annotateLogs({ event: "core.call_died" }),
				);
			}),
		);

		expect(calls().map(({ method }) => method)).toEqual(["error", "error"]);
		expect(spies.error.mock.calls[0]).toStrictEqual([
			{
				message: "A read failed",
				event: "core.read_failed",
				"exception.type": "TypeError",
				"exception.stacktrace": expect.stringMatching(/^TypeError\n {4}at /),
				"service.name": "loopback-core",
				"service.version": "0.8.0",
			},
		]);
		expect(spies.error.mock.calls[1]?.[0]).toMatchObject({
			message: "A call died",
			"exception.type": "Gone",
			"loopback.failures": 2,
		});
		expect(JSON.stringify(spies.error.mock.calls)).not.toContain(SECRET);
	});

	it("writes every error among an Effect log's messages as its failure, and counts them", () => {
		run(
			Effect.gen(function* () {
				// A value given for context before the error hides nothing.
				yield* Effect.logError("Ask failed", { askId: "ask-1" }, new TypeError(SECRET)).pipe(
					Effect.annotateLogs({ event: "core.ask_failed" }),
				);
				yield* Effect.logError(new Gone(), new TypeError(SECRET)).pipe(
					Effect.annotateLogs({ event: "core.two_failed" }),
				);
			}),
		);

		expect(calls().map(({ method }) => method)).toEqual(["error", "error"]);
		expect(spies.error.mock.calls[0]).toStrictEqual([
			{
				message: "Ask failed",
				event: "core.ask_failed",
				"exception.type": "TypeError",
				"exception.stacktrace": expect.stringMatching(/^TypeError\n {4}at /),
				"service.name": "loopback-core",
				"service.version": "0.8.0",
			},
		]);
		expect(spies.error.mock.calls[1]?.[0]).toMatchObject({
			message: "Gone",
			event: "core.two_failed",
			"exception.type": "Gone",
			"exception.message": "The store is gone.",
			"loopback.failures": 2,
		});
		expect(JSON.stringify(spies.error.mock.calls)).not.toContain(SECRET);
	});

	it("writes a value that isn't a string or an error as a failure only on an error log with none", () => {
		run(
			Effect.gen(function* () {
				// A fact, with a count or a value for context: no failure.
				yield* Effect.logInfo("Processed", 3).pipe(
					Effect.annotateLogs({ event: "core.processed" }),
				);
				yield* Effect.logWarning("Retrying", { attempt: 2 }).pipe(
					Effect.annotateLogs({ event: "core.retrying" }),
				);
				// An error log with nothing else to say what failed still says something did.
				// oxlint-disable-next-line anti-slop-effect/no-manual-tagged-construction -- the test logs a plain tagged value, not an error, to hold what a line says of one
				yield* Effect.logError({ _tag: "NotFound", said: SECRET }).pipe(
					Effect.annotateLogs({ event: "core.not_found" }),
				);
			}),
		);

		const service = { "service.name": "loopback-core", "service.version": "0.8.0" };
		expect(calls().map(({ method, args }): Array<unknown> => [method, args[0]])).toStrictEqual([
			[
				"error",
				{ message: "_OTHER", event: "core.not_found", "exception.type": "_OTHER", ...service },
			],
			["warn", { message: "Retrying", event: "core.retrying", ...service }],
			["info", { message: "Processed", event: "core.processed", ...service }],
		]);
		expect(JSON.stringify(calls())).not.toContain(SECRET);
	});

	it("names a log with no event annotation, and never writes a message that isn't a string", () => {
		run(
			Effect.gen(function* () {
				yield* Effect.logWarning({ said: SECRET }, "A second message");
				yield* Effect.logWarning({ said: SECRET });
				yield* Effect.logWarning();
			}),
		);

		const unnamed = {
			event: "effect.unnamed",
			"service.name": "loopback-core",
			"service.version": "0.8.0",
		};

		expect(spies.warn.mock.calls).toStrictEqual([
			// The first string is the message, and a warning's other values aren't a failure.
			[{ message: "A second message", ...unnamed }],
			[{ message: "An Effect log with no message", ...unnamed }],
			[{ message: "An Effect log with no message", ...unnamed }],
		]);
		expect(JSON.stringify(spies.warn.mock.calls)).not.toContain(SECRET);
	});
});
