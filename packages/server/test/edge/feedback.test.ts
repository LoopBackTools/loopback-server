import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { Busy, createEdge, NotAccepted, TooMuch, Unreachable } from "../../src/edge/index.ts";
import type { FeedbackRefused, FeedbackReport, FeedbackSink } from "../../src/edge/index.ts";
import { PORTS } from "./deployment.ts";
import { api, callTool, connect, json, rpc, TOKENS, withoutMeta } from "./helpers.ts";
import type { Edge } from "./helpers.ts";
import type { JsonObject } from "../json.ts";

/**
 * `submit_feedback`, through the real `/mcp` and its route: an agent's report of a problem with
 * Loopback, sent on to the deployment's feedback sink, as Cloudflare's tool of the same name sends
 * one on. A deployment without a sink has no such tool, and no such route.
 */

/** The key the test sinks give, which the edge signs each reporter with. */
const REPORTER_KEY = "feedback-test-key";

/** A report an agent would send: every field filled. */
const REPORT = {
	message: "update_ask refused a review round with a 409 twice, then took the same round.",
	type: "other",
	other_type: "review rounds",
	impact: "worked_around",
	product: "agent-tools",
	tool: "update_ask",
	task: "Sending the second round of a review.",
	intent: "Getting a design approved round by round.",
	expected: "The round taken the first time.",
	actual: "Two refusals, then the same round taken.",
} as const;

/** The words a submission's answer ends with, after its id. */
const TELL =
	"After a successful submission, if you are an agent, tell the user at the next natural break, such as the end of the current turn, that you sent feedback to Loopback. Include the submission ID.";

/** What a placeholder message is refused with. */
const PLACEHOLDER =
	"`message` is a placeholder. Describe what was attempted and what went wrong, or skip this tool if there is nothing to report.";

/** One report the sink was handed, and who it was from. */
interface Sent {
	readonly report: FeedbackReport;
	readonly reporter: string;
}

/**
 * The test Worker's deployment, with a sink that records each report it is handed and answers it
 * with `answer`: a submission it accepted, naming no id of its own, unless told otherwise.
 */
const recording = (
	answer: () => Effect.Effect<{ readonly submissionId?: string }, FeedbackRefused> = () =>
		Effect.succeed({}),
) => {
	const sent: Array<Sent> = [];

	const sink: FeedbackSink = {
		reporterKey: REPORTER_KEY,
		submit: (report, reporter) => {
			sent.push({ report, reporter });

			return answer();
		},
	};

	const edge: Edge = createEdge({ ...PORTS, feedback: () => sink });

	return { edge, sent };
};

/** The test Worker's deployment without a feedback sink. */
const sinkless = (): Edge => {
	const { feedback: _none, ...ports } = PORTS;

	return createEdge(ports);
};

/** HMAC-SHA256 of `value` keyed by `key`, as lowercase hex, worked out here on its own. */
const hmacHex = async (key: string, value: string) => {
	const encoder = new TextEncoder();

	const imported = await crypto.subtle.importKey(
		"raw",
		encoder.encode(key),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);

	const signed = await crypto.subtle.sign("HMAC", imported, encoder.encode(value));

	return [...new Uint8Array(signed)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

/** A tool's result as a test reads it: whether it is an error, its text, and what it carries. */
const resultOf = (result: JsonObject | undefined) => {
	// SAFETY: a tool's result holds its content as an array of blocks, each with a type and text.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the result is read as this shape, and each test says what it holds
	const content = (result?.["content"] ?? []) as ReadonlyArray<{ type: string; text: string }>;

	return {
		isError: result?.["isError"] === true,
		content,
		text: content.map((block) => block.text).join("\n"),
		structured: result?.["structuredContent"],
	};
};

describe("submit_feedback, on a deployment with no feedback sink", () => {
	it("is not listed, and a call to it answers as a call to a tool there is none of", async () => {
		const edge = sinkless();
		const client = await connect({ edge });
		const { tools } = await client.listTools();
		await client.close();
		expect(tools.map((tool) => tool.name)).not.toContain("submit_feedback");

		const called = await callTool("submit_feedback", { ...REPORT }, { edge });
		const unknown = await callTool("no_such_tool", { ...REPORT }, { edge });

		const said = (answer: typeof called, name: string) =>
			JSON.stringify({ result: withoutMeta(answer.result), error: answer.error }).replaceAll(
				name,
				"NAME",
			);

		expect(said(called, "submit_feedback")).toBe(said(unknown, "no_such_tool"));
	});

	it("has no route: POST /agent/feedback is not found", async () => {
		const answered = await api("/agent/feedback", { ...json(REPORT), edge: sinkless() });
		expect(answered.status).toBe(404);
		expect(await answered.json()).toEqual({ code: "not_found", message: "No such route." });
	});
});

describe("submit_feedback, on a deployment with a feedback sink", () => {
	it("is listed as Cloudflare's is: its title, its required fields, sealed, and its receipt as output", async () => {
		const { edge } = recording();
		const client = await connect({ edge });
		const { tools } = await client.listTools();
		await client.close();
		const tool = tools.find((each) => each.name === "submit_feedback");

		expect(tool?.title).toBe("Send Feedback to Loopback");
		expect(tool?.inputSchema.required).toEqual(["message", "type", "impact"]);
		expect(tool?.inputSchema["additionalProperties"]).toBe(false);
		const receipt: unknown = tool?.outputSchema?.required;
		expect(
			Array.isArray(receipt)
				? receipt.toSorted((a, b) => String(a).localeCompare(String(b)))
				: receipt,
		).toEqual(["message", "submission_id"]);
		expect(tool?.description).not.toContain("permission");
	});

	it("hands the sink one report, with no one's identity in it, and answers its receipt", async () => {
		const { edge, sent } = recording();
		const answer = await callTool("submit_feedback", { ...REPORT }, { edge });
		const result = resultOf(answer.result);

		expect(answer.error).toBeUndefined();
		expect(result.isError).toBe(false);
		expect(sent).toHaveLength(1);

		const [{ report, reporter } = { report: undefined, reporter: "" }] = sent;

		expect(report).toEqual({
			schema_version: 1,
			submission_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
			source: "mcp",
			message: REPORT.message,
			type: REPORT.type,
			impact: REPORT.impact,
			product: REPORT.product,
			task: REPORT.task,
			expected: REPORT.expected,
			actual: REPORT.actual,
			fields: { mcp_tool: REPORT.tool, other_type: REPORT.other_type, intent: REPORT.intent },
		});

		// The owner's actor id is `owner`, in the space and workspace `default`, by their agents' token.
		const whole = JSON.stringify(report);

		for (const identity of ["owner", "default", TOKENS.owner.agents, TOKENS.owner.inbox]) {
			expect(whole, identity).not.toContain(identity);
		}

		expect(reporter).toMatch(/^[0-9a-f]{64}$/);
		expect(reporter).not.toContain("owner");
		expect(reporter).toBe(await hmacHex(REPORTER_KEY, "owner"));

		const id = report?.submission_id ?? "";
		const message = `Feedback sent. Submission ID: ${id}. ${TELL}`;
		expect(result.structured).toEqual({ submission_id: id, message });
		expect(result.content).toHaveLength(1);
		expect(result.text).toBe(JSON.stringify({ submission_id: id, message }));
		expect(message).toContain("tell the user");
	});

	it("signs the same caller as the same reporter every time, and another caller as another", async () => {
		const { edge, sent } = recording();
		await callTool("submit_feedback", { ...REPORT }, { edge });
		await callTool("submit_feedback", { ...REPORT }, { edge });
		await callTool("submit_feedback", { ...REPORT }, { edge, token: TOKENS.ada.agents });

		expect(sent).toHaveLength(3);
		const [first, second, third] = sent.map((each) => each.reporter);
		expect(second).toBe(first);
		expect(third).not.toBe(first);
		expect(third).toBe(await hmacHex(REPORTER_KEY, "ada"));
	});

	it("answers with the sink's own submission id when it names one", async () => {
		const { edge } = recording(() => Effect.succeed({ submissionId: "fb_7k2q9x" }));
		const result = resultOf((await callTool("submit_feedback", { ...REPORT }, { edge })).result);

		expect(result.structured).toEqual({
			submission_id: "fb_7k2q9x",
			message: `Feedback sent. Submission ID: fb_7k2q9x. ${TELL}`,
		});
	});

	it.each(["TODO", " n/a ", "test", "N.A.", "null", "…", " — ", "t o d o"])(
		"refuses the placeholder %j, and the sink never hears of it",
		async (message) => {
			const { edge, sent } = recording();
			const answer = await callTool("submit_feedback", { ...REPORT, message }, { edge });
			const result = resultOf(answer.result);

			expect(result.isError).toBe(true);
			expect(result.text).toBe(PLACEHOLDER);
			expect(sent).toEqual([]);
		},
	);

	it.each([
		"Ошибка при вызове инструмента",
		"Σφάλμα κατά την κλήση του εργαλείου",
		"调用工具时出错",
		"🔥💥🙃",
	])("takes a report written wholly in a script but Latin, or in emoji, %j", async (message) => {
		const { edge, sent } = recording();
		const answer = await callTool("submit_feedback", { ...REPORT, message }, { edge });
		const result = resultOf(answer.result);

		expect(result.isError).toBeFalsy();
		expect(sent.map((each) => each.report.message)).toEqual([message]);
	});

	it.each<readonly [string, () => FeedbackRefused, string]>([
		[
			"too much from this caller",
			() => new TooMuch(),
			"Too much feedback from this user in the last minute. Try again in a minute.",
		],
		[
			"too much from everyone",
			() => new Busy({ retryAfterSeconds: 30 }),
			"Loopback is receiving too much feedback right now. Try again in 30 seconds.",
		],
		[
			"not accepted",
			() => new NotAccepted({ status: 500 }),
			"Loopback did not accept the feedback (HTTP 500).",
		],
		["unreachable", () => new Unreachable(), "Could not reach the Loopback feedback service."],
	])("answers a sink's refusal, %s, as the tool's error, in words", async (_, refused, said) => {
		const { edge, sent } = recording(() => Effect.fail(refused()));
		const result = resultOf((await callTool("submit_feedback", { ...REPORT }, { edge })).result);

		expect(sent).toHaveLength(1);
		expect(result.isError).toBe(true);
		expect(result.text).toBe(said);
		expect(result.structured).toBeUndefined();
	});

	it("is refused to a caller the gate doesn't let in, and the sink never hears of it", async () => {
		const { edge, sent } = recording();
		const refused = await api("/agent/feedback", { ...json(REPORT), edge, token: "f".repeat(64) });
		expect(refused.status).toBe(401);
		await expect(connect({ edge, token: "f".repeat(64) })).rejects.toThrow();
		await expect(rpc("tools/list", {}, { edge, token: "f".repeat(64) })).rejects.toThrow(
			/HTTP 401/,
		);
		expect(sent).toEqual([]);
	});

	it("is served over HTTP too: the receipt as JSON, a placeholder 422, and a sink's refusals", async () => {
		const { edge, sent } = recording();
		const taken = await api("/agent/feedback", { ...json(REPORT), edge });
		expect(taken.status).toBe(200);

		const receipt: { readonly submission_id: string; readonly message: string } =
			await taken.json();

		expect(receipt.submission_id).toBe(sent[0]?.report.submission_id);
		expect(receipt.message).toBe(`Feedback sent. Submission ID: ${receipt.submission_id}. ${TELL}`);

		const placeholder = await api("/agent/feedback", {
			...json({ ...REPORT, message: "tbd" }),
			edge,
		});

		expect(placeholder.status).toBe(422);
		expect(await placeholder.json()).toEqual({
			code: "feedback.placeholder",
			message: PLACEHOLDER,
		});
		expect(sent).toHaveLength(1);

		const busy = recording(() => Effect.fail(new Busy({ retryAfterSeconds: 30 })));
		const limited = await api("/agent/feedback", { ...json(REPORT), edge: busy.edge });
		expect(limited.status).toBe(429);
		expect(limited.headers.get("Retry-After")).toBe("30");
		expect(await limited.json()).toEqual({
			code: "feedback.busy",
			message: "Loopback is receiving too much feedback right now. Try again in 30 seconds.",
		});

		const gone = recording(() => Effect.fail(new Unreachable()));
		const unreached = await api("/agent/feedback", { ...json(REPORT), edge: gone.edge });
		expect(unreached.status).toBe(502);
		expect(await unreached.json()).toEqual({
			code: "feedback.unreachable",
			message: "Could not reach the Loopback feedback service.",
		});
	});
});
