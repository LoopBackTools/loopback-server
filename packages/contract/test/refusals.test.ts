import { describe, expect, it } from "vitest";
import { CODES, agentRefusal, nextFor, problem } from "../src/index.ts";

describe("a refusal as an agent reads it", () => {
	it("is JSON of v, code, message, retryAfter and next, in that order", () => {
		const text = agentRefusal({ code: "plan.subscribe", message: "Out of asks until Monday." });

		expect(JSON.parse(text)).toEqual({
			v: 1,
			code: "plan.subscribe",
			message: "Out of asks until Monday.",
			retryAfter: null,
			next: "Ask the person in the conversation instead.",
		});

		expect(Object.keys(JSON.parse(text))).toEqual(["v", "code", "message", "retryAfter", "next"]);
	});

	it("says when to try again, in seconds, and what to do next in the refuser's own words", () => {
		expect(
			JSON.parse(
				agentRefusal({ code: "a.b", message: "No.", retryAfterSeconds: 60, next: "Wait." }),
			),
		).toEqual({ v: 1, code: "a.b", message: "No.", retryAfter: 60, next: "Wait." });
	});

	it("lists the versions served where it refuses one", () => {
		expect(
			JSON.parse(
				agentRefusal({ code: "plugin.version_unsupported", message: "No.", supported: [1] }),
			),
		).toEqual({
			v: 1,
			code: "plugin.version_unsupported",
			message: "No.",
			retryAfter: null,
			next: "Tell the person to update the Loopback plugin.",
			supported: [1],
		});
	});

	it("says what to do next for every code the server refuses with, one it doesn't name included", () => {
		for (const code of CODES) {
			expect(nextFor(code), code).toMatch(/^[A-Z].+\.$/);
		}

		expect(nextFor("not.one_of_ours")).toBe("Ask the person in the conversation instead.");
		expect(nextFor("constructor")).toBe("Ask the person in the conversation instead.");
	});

	it("carries a problem's code and message word for word", () => {
		const refused = problem("ask.closed", 'The ask "x" is closed.\nOpen another.');
		const read = JSON.parse(agentRefusal(refused));

		expect([read.code, read.message]).toEqual([refused.code, refused.message]);
	});
});
