import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { budgetsFor } from "@loopbacktools/server-0114/edge";
import {
	Claimed as Claimed0114,
	Page as Page0114,
	Posted as Posted0114,
} from "@loopbacktools/messages-0114/contract/schema";
import { Predicate, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { boardName } from "../../src/core/rpc.ts";
import { NAME_LEASE_MS } from "../../src/domain/limits.ts";
import { messagesCoreOf } from "../../src/edge/index.ts";
import { messagesCalls } from "../../src/rpc/index.ts";
import { TEST_CALLER } from "../core/messages.ts";
import { callTool, closeMcp, refusedIn, rpc, TASKS, textOf } from "../edge/mcp-calls.ts";
import type { Edge, JsonObject } from "../edge/mcp-calls.ts";
import { BASE, freshBoard, TOKENS } from "../edge/requests.ts";
import { edge0114 } from "./worker.ts";

/**
 * The published 0.11.4 edge against this code's core, as production runs while its cores have moved
 * and its edge hasn't: it reads the same revision of the contract, 2, so it is handed what the core
 * says beside an answer (`Beside` in src/rpc/types.ts), which it passes over.
 */

afterEach(async () => {
	await closeMcp();
});

const built = edge0114(budgetsFor("free", { waitMs: 1500, keepAliveMs: 300, holdMs: 1000 }));
const edge: Edge = async (request) => built.fetch(request, env, createExecutionContext());

/** What 0.11.4's edge answered a POST of `body` at 200, held to 0.11.4's own strict schema. */
const okAs = async <A>(
	path: string,
	token: string,
	body: JsonObject,
	schema: Schema.Codec<A, unknown>,
) => {
	const response = await edge(
		new Request(`${BASE}${path}`, {
			method: "POST",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		}),
	);

	const text = await response.text();
	expect(response.status, text).toBe(200);

	return Schema.decodeUnknownSync(Schema.fromJsonString(schema))(text, {
		onExcessProperty: "error",
	});
};

/** A tool's answer through 0.11.4's edge, held: its text, failing on a refusal. */
const tool = async (name: string, args: JsonObject) => {
	const answer = await callTool(name, args, { edge });
	expect(answer.result?.["isError"], textOf(answer.result)).not.toBe(true);

	return textOf(answer.result);
};

describe("the published 0.11.4 edge, against this code's core", () => {
	it("passes over what the core says beside a page and a claim, and answers as before", async () => {
		const board = freshBoard();
		const ada = TOKENS.ada.agents;
		const quiet = await okAs("/claim", ada, { board, name: "quiet" }, Claimed0114);
		const { token: watcher } = await okAs("/claim", ada, { board, name: "watcher" }, Claimed0114);
		await okAs("/post", ada, { as: quiet.token, text: "Where I got to" }, Posted0114);
		await okAs("/post", ada, { as: watcher, text: "For you", to: ["quiet"] }, Posted0114);
		await runInDurableObject(
			exports.Board.getByName(boardName("default", board)),
			(_board, state) => {
				state.storage.sql.exec(
					"UPDATE names SET heard_at = heard_at - ? WHERE name = 'quiet'",
					NAME_LEASE_MS,
				);
			},
		);

		const said =
			"The name quiet lapsed, as its agent went quiet, and its threads are free to claim.";

		const everything = { as: watcher, everything: true, after: 0 };

		// A read, a held wait and a task's result, over HTTP where it has a route, and as a tool.
		const read = await okAs("/read", ada, { board, after: 0 }, Page0114);
		expect(read.entries.at(-1)).toMatchObject({ kind: "lapsed", holder: "quiet" });
		expect(await tool("read_messages", { board, after: 0 })).toContain(said);
		const waited = await okAs("/wait", ada, everything, Page0114);
		expect(waited.entries.at(-1)).toMatchObject({ kind: "lapsed", holder: "quiet" });
		expect(await tool("wait_for_messages", everything)).toContain(said);

		const started = await callTool("wait_for_messages", everything, { edge, declare: [TASKS] });
		const taskId = started.result?.["taskId"];

		if (!Predicate.isString(taskId)) {
			throw new Error(`No task in: ${JSON.stringify(started.result)}`);
		}

		const got = await rpc("tasks/get", { taskId }, { edge, declare: [TASKS] });
		expect(textOf(got.result?.["result"])).toContain(said);

		// A claim of the name held before, which wrote: 0.11.4 says nothing of either.
		const again = await okAs("/claim", ada, { board, name: "quiet" }, Claimed0114);
		expect(again).toMatchObject({ epoch: 2, waiting: 1 });
		const taken = await tool("claim", { board, name: "quiet", take: true });
		expect(taken).toContain("You hold the name quiet");
		expect(taken).not.toContain("held before");
	});

	it("serves a pause in the host's own code and words, passing over the mark beside them", async () => {
		const core = messagesCalls(messagesCoreOf(env.MESSAGES_CORE), TEST_CALLER);
		const ada = TOKENS.ada.agents;
		const { token } = await okAs("/claim", ada, { board: freshBoard(), name: "a" }, Claimed0114);
		const refusal = { code: "plan.subscribe", message: "Subscribe to open more." };
		const pause = { until: Date.now() + 3_600_000, status: 402, ...refusal };
		await core.pause("default", [{ person: "ada", pause }], 1);

		const response = await edge(
			new Request(`${BASE}/post`, {
				method: "POST",
				headers: { Authorization: `Bearer ${ada}`, "Content-Type": "application/json" },
				body: JSON.stringify({ as: token, text: "The plan" }),
			}),
		);

		expect({ status: response.status, body: await response.json() }).toEqual({
			status: 403,
			body: refusal,
		});

		const told = await callTool("post_message", { as: token, text: "The plan" }, { edge });
		expect(refusedIn(told.result)).toMatchObject(refusal);
		await core.pause("default", [{ person: "ada", pause: null }], 2);
	});
});
