import { Cause, Effect, Exit } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import {
	answeredAt,
	EVENTS,
	isRemote,
	local,
	loggerLayer,
	SafeMessage,
} from "../../src/log/index.ts";
import type { Service } from "../../src/log/index.ts";

/**
 * The boundary a deployment's Worker answers a call at (`answeredAt`), as its RPC members run it: a
 * failure of its own is logged there, once, and the call dies with the given class's fixed text in
 * its place; one that came back over RPC, which the Worker it came from logged, goes on as it came,
 * unlogged.
 */

const SERVICE: Service = { name: "hosted-control" };

/** The class a boundary answers a failure with: fixed text, which says nothing of what failed. */
class Refused extends Error {
	static readonly [SafeMessage] = "That couldn't be done just now. It was logged.";
	override readonly name = "Refused";
	constructor() {
		super(Refused[SafeMessage]);
	}
}

/** What someone wrote, quoted by a foreign error, which no line and no answer may hold. */
const SECRET = "ada@example.com asked for the plan";

/** An error as the Workers runtime hands one back across a binding: marked `remote`. */
const remote = (error: Error) => Object.assign(error, { remote: true });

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

/** Each console call, as the method called and what it was passed. */
const calls = () =>
	METHODS.flatMap((method) => spies[method].mock.calls.map((args) => ({ method, args })));

/** Runs `effect` at the boundary of a call named `provision`, on the line's logger. */
const answered = <E>(effect: Effect.Effect<string, E>) =>
	Effect.runPromiseExit(
		effect.pipe(answeredAt("provision", Refused), Effect.provide(loggerLayer(SERVICE))),
	);

/** What a call that failed at the boundary died with. */
// oxlint-disable-next-line anti-slop/no-unknown-returns, quality/no-unknown-returns -- what a call died with is any value at all, which the tests look at for what it is
const diedOf = (exit: Exit.Exit<string>): unknown => {
	if (Exit.isSuccess(exit)) {
		throw new Error("The call succeeded.");
	}

	return Cause.squash(exit.cause);
};

describe("a call's boundary", () => {
	it("answers what the call answers, and writes nothing", async () => {
		const exit = await answered(Effect.succeed("made"));

		expect(exit).toStrictEqual(Exit.succeed("made"));
		expect(calls()).toEqual([]);
	});

	it.each([
		{ how: "dies", failing: Effect.die(new TypeError(SECRET)) },
		{ how: "fails", failing: Effect.fail(new TypeError(SECRET)) },
	])(
		"logs a failure of its own once, as an error naming the call, when the call $how, and answers it with the class's fixed text",
		async ({ failing }) => {
			const died = diedOf(await answered(failing));

			expect(died).toBeInstanceOf(Refused);
			expect(died).toHaveProperty("message", "That couldn't be done just now. It was logged.");
			expect(calls().map(({ method, args }) => [method, args])).toEqual([
				[
					"error",
					[
						expect.objectContaining({
							message: "A call failed, and was answered with fixed text",
							event: EVENTS.callFailed,
							"service.name": "hosted-control",
							"loopback.call": "provision",
							"exception.type": "TypeError",
						}),
					],
				],
			]);
			expect(JSON.stringify(calls())).not.toContain(SECRET);
			expect(JSON.stringify(died)).not.toContain(SECRET);
		},
	);

	it.each([
		{ how: "dies", failing: (error: Error) => Effect.die(error) },
		{ how: "fails", failing: (error: Error) => Effect.fail(error) },
	])(
		"passes a failure marked remote on as it came, unlogged, when the call $how of it",
		async ({ failing }) => {
			const sent = remote(new Error("A store didn't answer. The core logged why."));

			expect(diedOf(await answered(failing(sent)))).toBe(sent);
			expect(calls()).toEqual([]);
		},
	);

	it("passes on a failure already answered with the class, as a boundary inside it answers, unlogged", async () => {
		const inner = new Refused();

		expect(diedOf(await answered(Effect.die(inner)))).toBe(inner);
		expect(calls()).toEqual([]);
	});

	it("logs only its own failure when one marked remote failed beside it, and answers with the class", async () => {
		const both = Effect.failCause(
			Cause.fromReasons<never>([
				Cause.makeDieReason(remote(new Error(SECRET))),
				Cause.makeDieReason(new RangeError(SECRET)),
			]),
		);

		expect(diedOf(await answered(both))).toBeInstanceOf(Refused);
		expect(calls().map(({ method, args }) => [method, args])).toEqual([
			[
				"error",
				[
					expect.objectContaining({
						event: EVENTS.callFailed,
						"loopback.call": "provision",
						"exception.type": "RangeError",
					}),
				],
			],
		]);
		expect(calls()[0]?.args[0]).not.toHaveProperty(["loopback.failures"]);
		expect(JSON.stringify(calls())).not.toContain(SECRET);
	});

	it("lets an interrupted call end interrupted, unlogged", async () => {
		const exit = await answered(Effect.interrupt);

		expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
		expect(calls()).toEqual([]);
	});
});

describe("whether a failure came back over RPC", () => {
	it("is told by the runtime's `remote` mark alone", () => {
		expect(isRemote(remote(new Error("sent")))).toBe(true);
		expect(isRemote(new Error("ours"))).toBe(false);
		expect(isRemote({ remote: "true" })).toBe(false);
		expect(isRemote(undefined)).toBe(false);
	});

	it("leaves a failure of its own to log beside a line, and nothing of one marked remote", () => {
		const ours = new Error("ours");

		expect(local(ours)).toBe(ours);
		expect(local(remote(new Error("sent")))).toBeUndefined();
	});
});
