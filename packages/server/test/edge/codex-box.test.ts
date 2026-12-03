import type { Ask } from "@loopbacktools/contract";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Tool } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { budgetsFor } from "../../src/edge/index.ts";
import { CODEX } from "../../src/edge/clients/codex.ts";
import { HOOK_OPERATIONS } from "../../src/edge/plugin.ts";
import { TEST_BUDGETS } from "./deployment.ts";
import {
	BASE,
	breaking,
	callTool,
	core,
	deploy,
	fetchEdge,
	json,
	ORIGIN,
	OWNER,
	reply,
	textOf,
	TOKENS,
} from "./helpers.ts";

/** How long a Codex call waits on once its box is taken away, as Codex's profile says. */
const HAND_BACK_GAP_MS = CODEX.holdsOnce?.handBackGapMs ?? Number.NaN;

/**
 * A permission prompt of Codex's plugin (`client: "codex"`), whose box in Codex's own terminal (an MCP
 * elicitation) the person can answer as well as the inbox, first answer winning; and whose wait, run
 * out, hands the call back to Codex's own prompt, undecided. Codex's MCP client is the SDK's, in the
 * 2025 era, saying Codex's version in its user-agent as Codex's does, and answering each box as the
 * test says.
 */

type BoxAnswer = "accept" | "decline" | "cancel" | "never";

/** What a tool call of the client's answers. */
type Called = Awaited<ReturnType<Client["callTool"]>>;

const ALLOWED = JSON.stringify({
	hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
});

const denied = (message: string) =>
	JSON.stringify({
		hookSpecificOutput: {
			hookEventName: "PermissionRequest",
			decision: { behavior: "deny", message },
		},
	});

/** One Codex session's client, its boxes as they came and went, and what it answers each. */
const codex = async (options: {
	readonly answer?: BoxAnswer;
	readonly version?: string;
	readonly waitMs?: number;
	readonly person?: "owner" | "ada";
	readonly edge?: ReturnType<typeof deploy>;
	readonly userAgent?: string;
}) => {
	const edge =
		options.edge ??
		deploy({
			budgets: () => budgetsFor("free", { ...TEST_BUDGETS, waitMs: options.waitMs ?? 10_000 }),
		});

	const seen: Array<{ readonly what: string; readonly at: number; readonly id?: string }> = [];
	const start = Date.now();
	const answer = options.answer ?? "never";

	const client = new Client(
		{ name: "codex-mcp-client", version: options.version ?? "0.173.0" },
		{ capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: "legacy" } },
	);

	client.setRequestHandler("elicitation/create", async (request, context) => {
		const id = String(context.mcpReq.id);
		seen.push({ what: `box ${request.params.message}`, at: Date.now() - start, id });

		if (answer === "never") {
			await new Promise<void>((resolve) => {
				context.mcpReq.signal.addEventListener("abort", () => {
					seen.push({ what: "box withdrawn", at: Date.now() - start, id });
					resolve();
				});
			});

			return { action: "cancel" };
		}

		return answer === "accept" ? { action: "accept", content: {} } : { action: answer };
	});

	await client.connect(
		new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
			fetch: (url, init) => fetchEdge(String(url), init, edge),
			requestInit: {
				headers: {
					Authorization: `Bearer ${TOKENS[options.person ?? "owner"].agents}`,
					"User-Agent": options.userAgent ?? `codex-mcp-client/${options.version ?? "0.173.0"}`,
				},
			},
		}),
	);

	const id = crypto.randomUUID();
	const cwd = `/w/${id}`;

	const ask = (client_: "codex" | "claude-code" = "codex") =>
		client.callTool(
			{
				name: "ask_permission",
				arguments: {
					v: 1,
					session: id,
					cwd,
					tool: "Bash",
					input: ' {"command":"git push","description":"Push the branch"}',
					client: client_,
				},
			},
			{ onprogress: () => {}, resetTimeoutOnProgress: true, timeout: 60_000 },
		);

	/** The session's prompt's ask, open or closed: the newest of them, read once it is there. */
	const asked = async (): Promise<Ask> => {
		for (let tries = 0; tries < 100; tries += 1) {
			// oxlint-disable-next-line no-await-in-loop -- read again until the ask is there, as `opened` does
			const lists = await Promise.all([
				core().Asks_list(OWNER, { open: true }),
				core().Asks_list(OWNER, {}),
			]);

			const mine = lists
				.flatMap((listed) => (listed.status === 200 ? listed.body.items : []))
				.find((each) => each.kind === "question" && each.permission?.cwd === cwd);

			if (mine !== undefined) {
				return mine;
			}

			// oxlint-disable-next-line no-await-in-loop -- read again until the ask is there, as `opened` does
			await new Promise((resolve) => {
				setTimeout(resolve, 50);
			});
		}

		throw new Error("The ask never opened.");
	};

	const answered = (result: Called) => ({ ...result, at: Date.now() - start });

	/**
	 * Codex's Stop, as its hook can say it: only the session it fills in, and what its arguments name,
	 * its hook reading the answer as its own (`reply: "none"`).
	 */
	const stopped = (session: string = id, more: Readonly<Record<string, string>> = {}) =>
		client.callTool({
			name: "terminal_answered",
			arguments: { v: 1, event: "turn", session, reply: "none", ...more },
		});

	return { ask, asked, seen, answered, edge, stopped, tools: () => client.listTools() };
};

/** An ask's status, the last entry of its thread, and whether anyone but an agent wrote in it. */
const standing = async (askId: string) => {
	const read = await core().Asks_read(OWNER, { id: askId, owner: "owner" });

	if (read.status !== 200) {
		throw new Error(JSON.stringify(read));
	}

	const { thread, status } = read.body;
	const { at: _at, ...last } = thread.at(-1) ?? { at: "" };

	return { status, last, people: thread.filter((entry) => entry.author === "human").length };
};

describe("a box in Codex's terminal beside its permission prompt", () => {
	it.each<readonly [BoxAnswer, string]>([
		["accept", ALLOWED],
		["decline", denied("Denied in the terminal.")],
		["cancel", denied("Cancelled in the terminal.")],
	])(
		"answered %s there, decides that call alone, closing the ask as answered in the terminal",
		async (answer, told) => {
			const { ask, asked, seen } = await codex({ answer });

			const result = await ask();

			expect(textOf(result)).toBe(told);
			expect(seen.map(({ what }) => what)).toEqual([
				"box Allow Bash?\n\ngit push\n\nWhy: Push the branch\n\nLoopback has asked in your inbox too.",
			]);
			const asked_ = await asked();
			expect(asked_.client).toBe("codex 0.173.0");
			expect(await standing(asked_.id)).toEqual({
				status: "closed",
				last: { author: "agent", closed: "Answered in the terminal.", origin: "terminal" },
				people: 0,
			});
		},
	);

	it("is taken away before the person's answer in the inbox decides the call", async () => {
		const { ask, asked, seen, answered } = await codex({ answer: "never" });
		const pending = ask().then(answered);

		const { id } = await asked();
		expect(
			(
				await reply(id, {
					outcome: "answered",
					version: 1,
					answers: [{ question: "1", selected: ["Allow"] }],
				})
			).status,
		).toBe(200);
		const result = await pending;

		expect(textOf(result)).toBe(ALLOWED);
		const withdrawn = seen.find(({ what }) => what === "box withdrawn");
		expect(withdrawn).toBeDefined();
		expect(withdrawn?.at).toBeLessThanOrEqual(result.at);
	});

	it.each([
		["Codex before 0.173.0", { version: "0.172.9" }, "codex"],
		["Claude Code's plugin", {}, "claude-code"],
	] as const)("is never put in the terminal of %s", async (_, options, client_) => {
		const { ask, asked, seen } = await codex({ ...options, answer: "accept" });
		const pending = ask(client_);

		await reply((await asked()).id, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Deny"] }],
		});

		expect(textOf(await pending)).toContain('"behavior":"deny"');
		expect(seen).toEqual([]);
	});
});

describe("a Codex permission prompt whose wait runs out", () => {
	it("takes the box away, waits on a moment, then hands the call back undecided, closing the ask", async () => {
		const { ask, asked, seen, answered } = await codex({ answer: "never", waitMs: 1000 });

		const result = await ask().then(answered);

		expect(result.content).toEqual([{ type: "text", text: "{}" }]);
		expect(result.isError).not.toBe(true);
		expect(result.structuredContent).toEqual({ outcome: "undecided" });
		const withdrawn = seen.find(({ what }) => what === "box withdrawn");
		expect(result.at - (withdrawn?.at ?? Infinity)).toBeGreaterThanOrEqual(HAND_BACK_GAP_MS);
		expect(await standing((await asked()).id)).toMatchObject({
			status: "closed",
			last: { closed: "Handed back to the terminal.", origin: "terminal" },
			people: 0,
		});
	}, 30_000);

	it("is still decided by the person's answer in the inbox in the moment after the box went", async () => {
		const { ask, asked, seen } = await codex({ answer: "never", waitMs: 1000 });
		const pending = ask();
		const { id } = await asked();

		await expect
			.poll(() => seen.some(({ what }) => what === "box withdrawn"), { timeout: 10_000 })
			.toBe(true);
		expect(
			(
				await reply(id, {
					outcome: "answered",
					version: 1,
					answers: [{ question: "1", selected: ["Allow"] }],
				})
			).status,
		).toBe(200);

		expect(textOf(await pending)).toBe(ALLOWED);
	}, 30_000);

	it("decides nothing after it is handed back, through the inbox or the old box", async () => {
		const { ask, asked, seen, edge } = await codex({ answer: "never", waitMs: 1000 });
		await ask();
		const { id } = await asked();
		const box = seen.find(({ id: boxId }) => boxId !== undefined)?.id ?? "";

		const late = await reply(id, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Allow"] }],
		});

		expect(late.status).not.toBe(200);

		const answeredLate = await fetchEdge(
			`${ORIGIN}/mcp`,
			{
				method: "POST",
				headers: {
					Authorization: `Bearer ${TOKENS.owner.agents}`,
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
					"MCP-Protocol-Version": "2025-06-18",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: box,
					result: { action: "accept", content: {} },
				}),
			},
			edge,
		);

		expect(answeredLate.status).toBe(202);
		expect(await standing(id)).toMatchObject({
			status: "closed",
			last: { closed: "Handed back to the terminal." },
			people: 0,
		});
	}, 30_000);
});

/** Ada's own settings, as her inbox reads and changes them. */
const adaSettings = async (change?: { readonly approvals: Readonly<Record<string, boolean>> }) => {
	const headers = {
		Authorization: `Bearer ${TOKENS.ada.inbox}`,
		"Content-Type": "application/json",
	};

	const answer = await fetchEdge(
		`${BASE}/settings`,
		change === undefined ? { headers } : { headers, method: "PATCH", body: JSON.stringify(change) },
	);

	return { status: answer.status, body: await answer.json() };
};

describe("a client's approvals, turned off in the person's settings", () => {
	it("are each on until the person turns them off, by the client's name, and only the person can", async () => {
		expect(await adaSettings()).toEqual({ status: 200, body: { approvals: {} } });

		const byAgent = await fetchEdge(`${BASE}/settings`, {
			...json({ approvals: { codex: false } }, "PATCH"),
			headers: { Authorization: `Bearer ${TOKENS.ada.agents}`, "Content-Type": "application/json" },
		});

		expect(byAgent.status).toBe(403);
		expect(await adaSettings()).toEqual({ status: 200, body: { approvals: {} } });

		try {
			expect(await adaSettings({ approvals: { codex: false } })).toEqual({
				status: 200,
				body: { approvals: { codex: false } },
			});
			expect(await adaSettings({ approvals: { "claude-code": true } })).toEqual({
				status: 200,
				body: { approvals: { codex: false, "claude-code": true } },
			});
		} finally {
			await adaSettings({ approvals: { codex: true, "claude-code": true } });
		}
	});

	it("are refused for a client Loopback has no profile for, changing nothing", async () => {
		const refused = await adaSettings({ approvals: { codex: false, cursor: false } });

		expect(refused.status).toBe(422);
		expect(refused.body).toMatchObject({
			code: "plugin.client_unsupported",
			message: expect.stringContaining('"cursor"'),
		});
		expect((await adaSettings()).body).not.toMatchObject({ approvals: { codex: false } });
	});

	it("hand Codex's prompt back undecided at once, with no box and no ask", async () => {
		await adaSettings({ approvals: { codex: false } });

		try {
			const { ask, seen, answered } = await codex({ answer: "accept", person: "ada" });
			const started = Date.now();
			const result = await ask().then(answered);

			expect(result.content).toEqual([{ type: "text", text: "{}" }]);
			expect(result.structuredContent).toEqual({ outcome: "undecided" });
			expect(Date.now() - started).toBeLessThan(HAND_BACK_GAP_MS);
			expect(seen).toEqual([]);

			const listed = await fetchEdge(`${BASE}/asks?open=true`, {
				headers: { Authorization: `Bearer ${TOKENS.ada.inbox}` },
			});

			expect(listed.status).toBe(200);
			expect(await listed.text()).not.toContain("git push");
		} finally {
			await adaSettings({ approvals: { codex: true } });
		}
	}, 30_000);

	it("answer the released Claude Code plugin's prompt, which names no client, no decision at once, as Claude Code's", async () => {
		await adaSettings({ approvals: { "claude-code": false } });

		try {
			const project = crypto.randomUUID();

			const { result } = await callTool(
				"ask_permission",
				{
					v: 1,
					session: crypto.randomUUID(),
					cwd: `/w/${project}`,
					tool: "Bash",
					input: '{"command":"git push"}',
				},
				{ token: TOKENS.ada.agents, declare: false },
			);

			expect(textOf(result ?? {})).toBe("{}");

			const listed = await fetchEdge(`${BASE}/asks?open=true`, {
				headers: { Authorization: `Bearer ${TOKENS.ada.inbox}` },
			});

			expect(await listed.text()).not.toContain(project);
		} finally {
			await adaSettings({ approvals: { "claude-code": true } });
		}
	}, 30_000);
});

describe("Codex's turn, ended", () => {
	it("closes the session's open prompt, from the Stop as Codex's hook can send it", async () => {
		const { ask, asked, stopped } = await codex({ answer: "never" });
		const pending = ask();
		const { id } = await asked();

		const told = await stopped();
		expect(told).toEqual({ content: [{ type: "text", text: "{}" }] });

		expect(textOf(await pending)).toBe("{}");
		expect(await standing(id)).toMatchObject({
			status: "closed",
			last: { closed: "Closed when the agent's turn ended.", origin: "terminal" },
			people: 0,
		});
	}, 30_000);

	it.each([
		["nothing open", async () => (await codex({})).stopped()],
		["refused, as with no session", async () => (await codex({})).stopped("")],
		[
			"failed in the core",
			async () =>
				(
					await codex({ edge: breaking(new Error("The core broke."), "terminalAnswered") })
				).stopped(),
		],
		[
			"refused before it was read, with a field it doesn't take",
			async () => (await codex({})).stopped(undefined, { aFieldOfItsOwn: "x" }),
		],
		[
			"refused for an event that doesn't fit",
			async () => (await codex({})).stopped(undefined, { event: "prompt" }),
		],
	] as const)(
		"is answered exactly {} when %s, which Codex reads as a quiet Stop",
		async (_, stop) => {
			expect(await stop()).toEqual({ content: [{ type: "text", text: "{}" }] });
		},
	);
});

describe("a turn's end whose plugin's own code reads the answer (`reply: \"status\"`)", () => {
	it("is told whether the caller's new asks are taken, as a call naming its version is, though it names none", async () => {
		const { result } = await callTool(
			"terminal_answered",
			{ event: "turn", session: crypto.randomUUID(), reply: "status" },
			{ declare: false },
		);

		expect(result?.isError).toBeUndefined();
		expect(textOf(result ?? {})).toBe(JSON.stringify({ v: 1, refused: null }));
	});
});

/** Each tool's name, and whether its listing keeps it from the model (`_meta.ui.visibility` of `app`). */
const hiding = async (tools: () => Promise<{ readonly tools: ReadonlyArray<Tool> }>) =>
	Object.fromEntries(
		(await tools()).tools.map((tool) => [
			tool.name,
			JSON.stringify(tool._meta?.["ui"]) === JSON.stringify({ visibility: ["app"] }),
		]),
	);

describe("Loopback's tools, as Codex lists them", () => {
	it("keep every one of the plugin's hook tools from Codex's model, and no other tool", async () => {
		const hidden = await hiding((await codex({})).tools);

		expect(HOOK_OPERATIONS.map((name) => [name, hidden[name]])).toEqual(
			HOOK_OPERATIONS.map((name) => [name, true]),
		);
		expect(hidden["ask_question"]).toBe(false);
		expect(hidden["read_ask"]).toBe(false);
	});

	it("are listed to any other client as they were, the hook tools but permission_denied visible", async () => {
		const hidden = await hiding((await codex({ userAgent: "another-client/1.0" })).tools);

		expect(HOOK_OPERATIONS.map((name) => [name, hidden[name]])).toEqual(
			HOOK_OPERATIONS.map((name) => [name, name === "permission_denied"]),
		);
	});
});

describe("a permission hook's call naming a client Loopback has no profile for", () => {
	it("is refused, saying so and naming the clients it serves, not served as another client's", async () => {
		const impatient = deploy({
			budgets: () => budgetsFor("free", { ...TEST_BUDGETS, waitMs: 300 }),
		});

		const { result } = await callTool(
			"ask_permission",
			{
				v: 1,
				session: crypto.randomUUID(),
				cwd: "/w/unknown-client",
				tool: "Bash",
				input: '{"command":"git push"}',
				client: "cursor",
			},
			{ edge: impatient, declare: false },
		);

		expect(result?.isError).toBe(true);
		expect(JSON.parse(textOf(result ?? {}))).toMatchObject({
			v: 1,
			code: "plugin.client_unsupported",
			message:
				'Loopback has no profile for the client "cursor", so it can\'t serve its plugin\'s hooks. It serves "claude-code" and "codex".',
		});
	});
});
