import { describe, expect, it } from "vitest";
import { answerOf, CORE_CODES, MESSAGES_CODES, taggedDecoder } from "../../src/log/service.ts";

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
