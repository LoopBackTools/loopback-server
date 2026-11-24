import { RETRY_AFTER_SECONDS } from "../../src/edge/index.ts";
import { describe, expect, it } from "vitest";
import { NotConfigured, RetryLater } from "../../src/edge/index.ts";
import type { Refusal } from "../../src/edge/index.ts";
import { breaking, callTool, connect, deploy, refusedIn, textOf } from "./helpers.ts";

/** A question, as a valid call asks one. */
const asking = (question: string) => ({ questions: [{ question }], project: "edge-test" });

describe("a refusal of a tool call", () => {
	it("is one block of text, JSON of v, code, message, retryAfter and next, as an error", async () => {
		const answer = await callTool("read_ask", { askId: "missing" }, { declare: false });
		expect(answer.result?.["isError"]).toBe(true);
		expect(answer.result?.["structuredContent"]).toBeUndefined();
		expect(answer.result?.["content"]).toEqual([{ type: "text", text: expect.any(String) }]);
		const refused: unknown = JSON.parse(textOf(answer.result ?? {}));

		expect(refused).toEqual({
			v: 1,
			code: "not_found",
			message: expect.stringContaining("missing"),
			retryAfter: null,
			next: "Find the ask's askId with search_asks, then make the call again.",
		});
	});

	it("names the deployment's code, its words, when to try again and its own next step", async () => {
		const refusal: Refusal = {
			status: 402,
			code: "plan.subscribe",
			kind: "new asks",
			message: "Out of asks until Monday.",
			retryAfterSeconds: 90,
			next: "Answer in the terminal, or subscribe.",
		};

		for (const kind of ["new asks", "all"] as const) {
			const edge = deploy({ admit: () => async () => ({ ...refusal, kind }) });
			// oxlint-disable-next-line no-await-in-loop -- one call after another
			const answer = await callTool("ask_question", asking(kind), { edge, declare: false });

			expect(refusedIn(answer.result), kind).toEqual({
				v: 1,
				code: "plan.subscribe",
				message: "Out of asks until Monday.",
				retryAfter: 90,
				next: "Answer in the terminal, or subscribe.",
			});
		}
	});

	it("is request.invalid for arguments the tool doesn't take, on either era, naming the field", async () => {
		const client = await connect({ mode: "legacy" });

		const answers = [
			await callTool("ask_question", { questions: [] }, { declare: false }),
			{ result: await client.callTool({ name: "ask_question", arguments: { questions: [] } }) },
		];

		await client.close();

		for (const { result } of answers) {
			expect(refusedIn(result)).toMatchObject({
				code: "request.invalid",
				message: expect.stringMatching(
					/^Input validation error: Invalid arguments for tool ask_question: questions/,
				),
				retryAfter: null,
				next: "Correct the call as the message says, then make it again.",
			});
		}
	});

	it("is core.retry_later, with when to try again, while a core is being updated", async () => {
		const edge = breaking(new RetryLater("Loopback is being updated."));
		const answer = await callTool("ask_question", asking("Updating?"), { edge, declare: false });

		expect(refusedIn(answer.result)).toEqual({
			v: 1,
			code: "core.retry_later",
			message: "Loopback is being updated.",
			retryAfter: RETRY_AFTER_SECONDS,
			next: "Make the same call again after retryAfter seconds.",
		});
	});

	it("is server.not_configured or server.defect for the server's own failures", async () => {
		for (const [error, code, message] of [
			[new NotConfigured("Set it."), "server.not_configured", /^Set it\.$/],
			[new Error("SECRET"), "server.defect", /^Something went wrong in Loopback\. Incident \S+\.$/],
		] as const) {
			const edge = breaking(error);
			// oxlint-disable-next-line no-await-in-loop -- one call after another
			const answer = await callTool("ask_question", asking(code), { edge, declare: false });

			expect(refusedIn(answer.result), code).toEqual({
				v: 1,
				code,
				message: expect.stringMatching(message),
				retryAfter: null,
				next: "Ask the person in the conversation instead.",
			});
		}
	});
});
