import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loggerLayer } from "../../src/log/index.ts";
import {
	answerOf,
	CallFailed,
	CORE_CODES,
	MESSAGES_CODES,
	resultAt,
	taggedDecoder,
} from "../../src/log/service.ts";

/**
 * How a caller reads an answer (`answerOf`): every call through an adapter reads one, so its decoder
 * is built once for each code list, as each caller passes its own constant, never once a call.
 */

describe("reading an answer", () => {
	it("builds its decoder once for each code list, and one of its own for each list", () => {
		expect(taggedDecoder(CORE_CODES)).toBe(taggedDecoder(CORE_CODES));
		expect(taggedDecoder(MESSAGES_CODES)).toBe(taggedDecoder(MESSAGES_CODES));
		expect(taggedDecoder(MESSAGES_CODES)).not.toBe(taggedDecoder(CORE_CODES));
	});

	it("holds each answer to its own list's codes", () => {
		const behind = { rpc: 2, ok: false, error: { code: "CoreBehind", message: "Behind." } };

		expect(answerOf(behind, CORE_CODES)).toEqual({ form: "undecodable" });
		expect(answerOf(behind, MESSAGES_CODES)).toEqual({ form: "tagged", result: behind });
	});
});

/** What the core's boundary answers a call that died of `failed`, passed on, and the errors it wrote. */
const answered = async (failed: CallFailed) => {
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});

	const result = await Effect.runPromise(
		Effect.die(failed).pipe(
			resultAt("ready", { codes: CORE_CODES, failures: {}, texts: {} }),
			Effect.provide(loggerLayer({ name: "loopback-core" })),
		),
	);

	return { result, lines: errors.mock.calls.map(([line]: ReadonlyArray<unknown>) => line) };
};

describe("a boundary meeting a failure passed on from another Worker", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("keeps the incident its code's own Worker logged, and writes nothing", async () => {
		const { result, lines } = await answered(
			new CallFailed({
				error: { code: "CoreBehind", message: "Behind.", incident: "passed-on" },
				call: "boards",
			}),
		);

		expect(result).toMatchObject({ ok: false, error: { code: "CallDied", incident: "passed-on" } });
		expect(lines).toEqual([]);
	});

	it("names the incident it makes for a code it hasn't, with none, in one error", async () => {
		const { result, lines } = await answered(
			new CallFailed({ error: { code: "CoreBehind", message: "Behind." }, call: "boards" }),
		);

		expect(result).toMatchObject({ ok: false, error: { code: "CallDied" } });
		const incident = result.ok ? undefined : result.error.incident;
		expect(incident).toEqual(expect.any(String));
		expect(lines).toEqual([
			expect.objectContaining({
				"loopback.call": "ready",
				"error.type": "CoreBehind",
				"loopback.incident.id": incident,
			}),
		]);
	});
});
