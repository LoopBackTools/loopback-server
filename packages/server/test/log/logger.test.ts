import { Cause, Effect, Exit, References } from "effect";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { log, loggerLayer, SafeMessage, type Service } from "../../src/log/index.ts";

const SERVICE: Service = { name: "loopback-core", version: "0.8.0" };

/** An error of ours, whose message is fixed English with no content, marked as one. */
class Gone extends Error {
	readonly [SafeMessage] = true as const;
	override readonly message = "The store is gone.";
}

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
		if (!Exit.isFailure(exit)) throw new Error("The effect was meant to fail.");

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
			calls().map(({ method, args }) => [method, (args[0] as { event: string }).event]),
		).toEqual([
			["error", "fatal"],
			["debug", "trace"],
		]);
	});

	it("names a log with no event annotation, and never writes a message that isn't a string", () => {
		run(Effect.logWarning({ said: "my secret plan" }, "A second message"));

		expect(spies.warn.mock.calls).toStrictEqual([
			[
				{
					message: "An Effect log with no message",
					event: "effect.unnamed",
					"service.name": "loopback-core",
					"service.version": "0.8.0",
				},
			],
		]);
	});
});
