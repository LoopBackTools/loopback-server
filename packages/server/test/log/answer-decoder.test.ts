import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { CORE_CODES, answerOf, fromResult, isCallFailed } from "../../src/log/service.ts";

/**
 * Every call through an adapter reads its answer with `answerOf`, so it builds the decoder of a code
 * list's tagged answer once for the list, never once a call. Building one reads the list; a decoder
 * built already reads it no more. So the list here counts every read of it, and after the first answer
 * read against it, no other answer reads it again.
 */

describe("reading answers against one code list", () => {
	it("builds the list's decoder with the first answer, and reads the list for none after it", () => {
		let reads = 0;

		// A list no other test reads, so its decoder isn't built yet, which counts each read of it.
		const codes: ReadonlyArray<string> = new Proxy(["StoreUnreachable", "CallDied"], {
			get(target, key, receiver) {
				reads += 1;

				// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers, as the list answers its own
				const value: unknown = Reflect.get(target, key, receiver);

				return value;
			},
		});

		const answer = (data: number) => answerOf({ rpc: 2, ok: true, data }, codes);

		expect(answer(0)).toEqual({ form: "tagged", result: { rpc: 2, ok: true, data: 0 } });
		expect(reads, "reads of the list as the first answer built its decoder").toBeGreaterThan(0);
		reads = 0;

		for (let data = 1; data < 5; data++) {
			expect(answer(data)).toEqual({ form: "tagged", result: { rpc: 2, ok: true, data } });
		}

		expect(reads, "reads of the list by four answers after the first, which build no decoder").toBe(
			0,
		);
	});
});

describe("reading the answer to a removal that came late", () => {
	it("hands its caller the number that stands, on the failure an adapter raises", async () => {
		const error = { code: "RemovalLate", message: "It came late.", standing: 9 };
		const read = answerOf({ rpc: 2, ok: false, error }, CORE_CODES);

		if (read.form !== "tagged") {
			throw new Error("The answer wasn't read.");
		}

		const failed = await Effect.runPromise(Effect.flip(fromResult(read.result, "removePerson")));

		expect(isCallFailed(failed)).toBe(true);
		expect(failed).toMatchObject({ code: "RemovalLate", error });
	});
});
