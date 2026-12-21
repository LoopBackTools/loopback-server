import { UploadTicket } from "@loopbacktools/contract/schema";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { AGENT_OPERATIONS, coreOnFirstUse } from "../../src/edge/agent.ts";
import type { AgentCaller } from "../../src/edge/agent.ts";
import { APP_INBOX, Unauthorized } from "../../src/edge/ports.ts";
import type { AskOutcome, CoreCalls, IssuedUpload } from "../../src/rpc/index.ts";

describe("a core reached on first use", () => {
	it("is reached once, however many times the call asks for it", async () => {
		// SAFETY: the core is only handed back by the lazy reach, and never called.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stand-in with only what the test calls: a whole one would answer, with what the test made up, a call the code under test makes by mistake, which throws today
		const core = { revision: async () => 3 } as CoreCalls;
		let reached = 0;

		const lazy = coreOnFirstUse(async () => {
			reached += 1;

			return core;
		});

		expect(reached).toBe(0);
		const [first, second] = await Promise.all([lazy(), lazy()]);
		expect(first).toBe(core);
		expect(second).toBe(core);
		expect(await lazy()).toBe(core);
		expect(reached).toBe(1);
	});

	it("keeps a failure: the next ask gets the same rejection, without reaching again", async () => {
		const behind = new Error("The core is behind.");
		let reached = 0;

		const lazy = coreOnFirstUse(() => {
			reached += 1;

			return Promise.reject(behind);
		});

		await expect(lazy()).rejects.toBe(behind);
		await expect(lazy()).rejects.toBe(behind);
		expect(reached).toBe(1);
	});
});

describe("an agent's link to its inbox", () => {
	const answering: Pick<CoreCalls, "pausedNow"> = { pausedNow: async () => null };
	// SAFETY: open_inbox calls the core's pausedNow, and nothing else of it.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stand-in with only what the test calls: a whole one would answer, with what the test made up, a call the code under test makes by mistake, which throws today
	const unpaused = answering as CoreCalls;

	/** An agent call from the owner's agent, whose person's asks aren't paused. */
	const agent: AgentCaller = {
		surface: "http",
		access: {
			workspace: "acme",
			space: "default",
			actor: { id: "owner" },
			role: "owner",
			as: "agent",
		},
		caller: { space: "default", actor: { id: "owner" }, role: "owner", freshUntil: "unbounded" },
		core: async () => unpaused,
		origin: "https://loopback.test",
		inbox: APP_INBOX,
		feedback: undefined,
		run: Effect.runPromise,
		wait: () => ({ budgetMs: 0, keepAliveMs: 0, progress: async () => {} }),
		failed: (error) => {
			throw error;
		},
		unsaid: () => {},
		refuse: (said) => {
			throw new Error(said.message);
		},
	};

	it.each([
		["can't be reached", () => Promise.reject(new Error("Gone."))],
		["says nothing in time", () => new Promise<never>(() => {})],
	])(
		"is given within about a second where its core %s, and that is logged",
		async (_, pausedNow) => {
			const unsaid: Array<unknown> = [];
			const from = performance.now();
			const silent: Pick<CoreCalls, "pausedNow"> = { pausedNow };

			const linked = await AGENT_OPERATIONS.open_inbox(
				{
					...agent,
					// SAFETY: open_inbox calls the core's pausedNow, and nothing else of it.
					// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stand-in with only what the test calls: a whole one would answer, with what the test made up, a call the code under test makes by mistake, which throws today
					core: async () => silent as CoreCalls,
					unsaid: (cause) => unsaid.push(cause),
				},
				{},
			);

			expect(linked.status).toBe(200);
			expect(unsaid).toHaveLength(1);
			// The plugin waits three.
			expect(performance.now() - from).toBeLessThan(3000);
		},
	);

	it("isn't given to a caller whose credential ran out before the core could say, which is no failure of the core's", async () => {
		const runOut = new Unauthorized({ reason: "The token has expired." });
		const unsaid: Array<unknown> = [];
		const failed: Array<unknown> = [];

		await expect(
			AGENT_OPERATIONS.open_inbox(
				{
					...agent,
					core: () => Promise.reject(runOut),
					unsaid: (cause) => unsaid.push(cause),
					failed: (cause) => {
						failed.push(cause);

						throw cause;
					},
				},
				{},
			),
		).rejects.toBe(runOut);

		expect({ unsaid, failed }).toEqual({ unsaid: [], failed: [runOut] });
	});

	it("links an ask in the inbox with its owner", async () => {
		// Over HTTP, as this caller came, the address is the body's `url`.
		const linked = await AGENT_OPERATIONS.open_inbox(agent, { askId: "ask-1" });
		expect(linked.body).toEqual({ url: "https://loopback.test/w/default/asks/ask-1?owner=owner" });
		// The inbox itself names no owner.
		expect((await AGENT_OPERATIONS.open_inbox(agent, {})).body).toEqual({
			url: "https://loopback.test/w/default",
		});
	});
});

/**
 * An agent's call into workspace `workspace`, at the edge's `origin`, whose core issues one upload.
 */
const agentIn = (workspace: string, origin = "https://loopback.test"): AgentCaller => {
	const issued: IssuedUpload = {
		outcome: "issued",
		uploadId: "up1",
		storeRef: `p${"a".repeat(64)}`,
		token: "tok_1-a",
		contentType: "image/png",
		expiresAt: "2026-11-22T00:00:00.000Z",
		maxBytes: 1,
	};

	const uploads: Pick<CoreCalls, "createUpload"> = { createUpload: async () => issued };
	// SAFETY: create_upload calls the core's createUpload, and nothing else of it.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stand-in with only what the test calls: a whole one would answer, with what the test made up, a call the code under test makes by mistake, which throws today
	const core = uploads as CoreCalls;

	return {
		surface: "http",
		access: { workspace, space: workspace, actor: { id: "owner" }, role: "owner", as: "agent" },
		caller: { space: workspace, actor: { id: "owner" }, role: "owner", freshUntil: "unbounded" },
		core: async () => core,
		origin,
		inbox: APP_INBOX,
		feedback: undefined,
		run: Effect.runPromise,
		wait: () => ({ budgetMs: 0, keepAliveMs: 0, progress: async () => {} }),
		failed: (error) => {
			throw error;
		},
		unsaid: () => {},
		refuse: (said) => {
			throw new Error(said.message);
		},
	};
};

describe("an agent's upload command", () => {
	it("hands an agent a command whose quotes hold, for workspace x'(calc)'", async () => {
		const answered = await AGENT_OPERATIONS.create_upload(agentIn("x'(calc)'"), {
			contentType: "image/png",
		});

		expect(answered.status).toBe(201);
		const { command, uploadUrl } = Schema.decodeUnknownSync(UploadTicket)(answered.body);
		// Its two quoted values, the header and the address, and no quote of the workspace's.
		expect(command.split("'")).toHaveLength(5);
		expect(command).toContain(`'${uploadUrl}'`);
		expect(new URL(uploadUrl).pathname).toBe(
			`/api/v1/uploads/x%27%28calc%29%27/p${"a".repeat(64)}/tok_1-a`,
		);
	});

	it("quotes each value of the command as a POSIX shell reads it whole, a quote in it included", async () => {
		// An origin that holds a quote, as a URL's host may, which no escaping of the address reaches.
		const answered = await AGENT_OPERATIONS.create_upload(agentIn("w", "https://lo'op.test"), {
			contentType: "image/png",
		});

		const { command } = Schema.decodeUnknownSync(UploadTicket)(answered.body);
		expect(command).toBe(
			String.raw`curl -sS --fail-with-body -X PUT -H 'Content-Type: image/png' --data-binary @FILE 'https://lo'\''op.test/api/v1/uploads/w/p${"a".repeat(64)}/tok_1-a'`,
		);
	});
});

describe("a one-call client's permission prompt", () => {
	it("keeps part of its credential for what follows its wait, and reads the answer that landed last on all of it", async () => {
		const kept: Array<number | undefined> = [];

		const waiting: AskOutcome = {
			outcome: "waiting",
			kind: "question",
			askId: "a1",
			message: "{}",
		};

		const asked: Pick<CoreCalls, "askPermission" | "elicitationAnswered"> = {
			askPermission: async () => waiting,
			elicitationAnswered: async () => false,
		};

		const answered = await AGENT_OPERATIONS.ask_permission(
			{
				...agentIn("w"),
				// SAFETY: a one-call client's prompt calls askPermission and elicitationAnswered, and nothing else.
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stand-in with only what the test calls: a whole one would answer, with what the test made up, a call the code under test makes by mistake, which throws today
				core: async () => asked as CoreCalls,
				wait: (keptMs) => {
					kept.push(keptMs);

					return { budgetMs: 0, keepAliveMs: 0, progress: async () => {} };
				},
			},
			{ client: "codex", tool: "Bash", input: "{}", session: "s1", cwd: "/w" },
		);

		expect(answered.status).toBe(200);
		expect(kept).toEqual([1000, undefined]);
	});
});
