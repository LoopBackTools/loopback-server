import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { messagesCalls } from "../../src/rpc/index.ts";
import { messagesCoreOf } from "../../src/edge/index.ts";
import type { Pause } from "../../src/rpc/index.ts";
import { closeMcp, connect, refusedIn } from "./mcp-calls.ts";
import { closeAll, freshBoard, holderToken, post, TOKENS } from "./requests.ts";

/**
 * A paused person's agent through the development edge (docs/messages.md, "Counting and pausing"): the
 * refusal an agent reads over HTTP and over MCP carries the host's own code and words.
 */

/** The workspace the token gate opens. */
const SPACE = "default";

/** The host's side of the core the development edge reaches. */
const core = () =>
	messagesCalls(messagesCoreOf(env.MESSAGES_CORE), {
		service: { name: "loopback-messages-test" },
		event: "test.core_failed",
	});

/** The revision of the last word said: each later word's is higher. */
let revision = 0;

/** Pauses Ada with `pause`, or with none lets her carry on. */
const say = async (pause: Pause | null) => {
	revision += 1;
	await core().pause(SPACE, [{ person: "ada", pause }], revision);
};

afterEach(async () => {
	await say(null);
	closeAll();
	await closeMcp();
});

const SUBSCRIBE = "You've used this week's 100 free threads. Subscribe to open more.";
const LIMIT = "This workspace has reached this week's limit.";

/** A pause for an hour. */
const hour = (status: number, code: string, message: string): Pause => ({
	until: Date.now() + 3_600_000,
	status,
	code,
	message,
});

/** A whole number of seconds within the hour a pause lasts. */
const withinTheHour = (seconds: number) => {
	expect(Number.isInteger(seconds)).toBe(true);
	expect(seconds).toBeGreaterThan(3500);
	expect(seconds).toBeLessThanOrEqual(3600);
};

describe("a paused person's agent", () => {
	it("is refused a new thread over HTTP 403 with the host's code and words", async () => {
		const token = await holderToken(TOKENS.ada.agents, freshBoard(), "reviewer");

		await say(hour(402, "plan.subscribe", SUBSCRIBE));

		expect(await post("/post", TOKENS.ada.agents, { as: token, text: "The plan" })).toMatchObject({
			status: 403,
			body: { code: "plan.subscribe", message: SUBSCRIBE },
		});
	});

	it("at the paid limit is refused 429 over HTTP, with Retry-After", async () => {
		const token = await holderToken(TOKENS.ada.agents, freshBoard(), "reviewer");

		await say(hour(429, "plan.limit", LIMIT));

		const answer = await post("/post", TOKENS.ada.agents, { as: token, text: "The plan" });

		expect(answer).toMatchObject({ status: 429, body: { code: "plan.limit", message: LIMIT } });
		withinTheHour(Number(answer.headers.get("Retry-After")));
	});

	it("reads over MCP the host's words, and a move for a code the contract doesn't declare", async () => {
		const token = await holderToken(TOKENS.ada.agents, freshBoard(), "reviewer");
		const client = await connect();

		const refusal = async () =>
			refusedIn(
				await client.callTool({ name: "post_message", arguments: { as: token, text: "The plan" } }),
			);

		await say(hour(402, "plan.subscribe", SUBSCRIBE));

		expect(await refusal()).toEqual({
			v: 1,
			code: "plan.subscribe",
			message: SUBSCRIBE,
			retryAfter: null,
			next: "Ask the person in the conversation instead.",
		});

		await say(hour(429, "plan.limit", LIMIT));

		expect(await refusal()).toEqual({
			v: 1,
			code: "plan.limit",
			message: LIMIT,
			retryAfter: expect.any(Number),
			next: "Ask the person in the conversation instead.",
		});
	});
});
