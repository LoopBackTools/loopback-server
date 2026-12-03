import { ALLOW } from "@loopbacktools/contract";
import type { Ask, Reply } from "@loopbacktools/contract";
import { describe, expect, it } from "vitest";
import { budgetsFor, rpcOf } from "../../src/edge/index.ts";
import type { JsonObject } from "../json.ts";
import { ok } from "../core/answered.ts";
import { TEST_BUDGETS } from "./deployment.ts";
import {
	breaking,
	callTool,
	core,
	deploy,
	quietFor,
	opened,
	OWNER,
	refusedIn,
	reply,
	textOf,
	withoutMeta,
} from "./helpers.ts";

/**
 * A prompt's id (`promptId`), which the plugin's mod sends with every try of one prompt. An answer
 * the server handed over may never reach the mod, as when its connection dies: the same id's next
 * try is handed it again, and no other call is. Each call here is answered in full, and the test lets
 * that answer go, as a dead connection would: the server can't tell the two apart.
 */

const decided = (decision: JsonObject) =>
	JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });

const ALLOWED = decided({ behavior: "allow" });
const DENIED = decided({ behavior: "deny", message: "Denied in Loopback." });

/** What a call that named a prompt is told while the person hasn't decided. */
const STILL_WAITING = JSON.stringify({ v: 1, waiting: true });

/** What a call that named none is told then. */
const ASK_AGAIN = decided({
	behavior: "deny",
	message: "Waiting for permission in Loopback. Make the same call again to keep waiting.",
});

const answered = (choice: string): Reply => ({
	outcome: "answered",
	version: 1,
	answers: [{ question: "1", selected: [choice] }],
});

const IMPATIENT = budgetsFor("free", { ...TEST_BUDGETS, waitMs: 300 });

/** One agent's session: its calls, and the asks they open. */
const session = () => {
	const id = crypto.randomUUID();
	const cwd = `/w/${id}`;
	const impatient = deploy({ budgets: () => IMPATIENT });
	const patient = deploy({});

	const call = async (tool: string, input: JsonObject, edge = impatient) => {
		const answer = await callTool(
			tool,
			{ v: 1, session: id, cwd, ...input },
			{ edge, declare: false },
		);

		return textOf(answer.result ?? {});
	};

	const permission = (more: JsonObject = {}, edge = impatient) =>
		call("ask_permission", { tool: "Bash", input: '{"command":"git push"}', ...more }, edge);

	const plan = (more: JsonObject = {}, edge = impatient) =>
		call("review_plan", { plan: `# Plan ${id}`, planFile: "/p.md", ...more }, edge);

	const mine = (ask: Ask) =>
		(ask.kind === "question" && ask.permission?.cwd === cwd) ||
		(ask.kind === "review" && ask.prompt.title.startsWith(`Plan ${id}`));

	return {
		permission,
		plan,
		patient,
		/** The session's open ask, but for the ones named. */
		ask: (but: ReadonlyArray<string> = []) => opened((ask) => mine(ask) && !but.includes(ask.id)),
		/** How many of the session's asks are open. */
		openNow: async () => {
			const { body } = ok(await core().Snapshots_read(OWNER, {}));

			return body.open.filter(mine).length;
		},
		endTurn: async () => {
			const ended = await callTool("terminal_answered", { v: 1, event: "turn", session: id });
			expect(textOf(ended.result ?? {})).toBe(JSON.stringify({ v: 1, refused: null }));
		},
		/** Claude Code's own prompt answered the prompt `promptId`, or one it names none of, as the plugin tells it. */
		answeredThere: (promptId: string | undefined, more: JsonObject = {}) =>
			promptId === undefined
				? callTool("terminal_answered", { v: 1, event: "prompt", session: id, ...more })
				: callTool("terminal_answered", { v: 1, event: "prompt", session: id, promptId, ...more }),
		id,
	};
};

/** An ask's status, and the last thing its thread says. */
const standing = async (askId: string) => {
	const read = await core().Asks_read(OWNER, { id: askId, owner: "owner" });

	if (read.status !== 200) {
		throw new Error(JSON.stringify(read));
	}

	const { at: _at, ...last } = read.body.thread.at(-1) ?? { at: "" };

	return { status: read.body.status, last };
};

/** What terminal_answered tells the plugin when new asks are taken. */
const TAKEN = JSON.stringify({ v: 1, refused: null });

const newId = () => crypto.randomUUID();

const say = async (id: string, words: Reply) => {
	expect((await reply(id, words)).status).toBe(200);
};

/** Each decision, as the person gives it, and what the call that asked is told. */
const DECISIONS: ReadonlyArray<readonly [string, Reply, string]> = [
	["an Allow", answered(ALLOW), ALLOWED],
	["a Deny", answered("Deny"), DENIED],
	["a dismissal", { outcome: "dismissed" }, "{}"],
];

describe("a permission prompt's answer, handed over and lost on its way", () => {
	it.each(DECISIONS)("is %s again to the same prompt's next try", async (_, words, told) => {
		const { permission, patient, ask } = session();
		const promptId = newId();
		const first = permission({ promptId }, patient);
		await say((await ask()).id, words);
		expect(await first).toBe(told);

		expect(await permission({ promptId })).toBe(told);
		expect(await permission({ promptId })).toBe(told);
	});

	it("is never another prompt's: the same call with another id is asked afresh", async () => {
		const { permission, patient, ask } = session();
		const first = permission({ promptId: newId() }, patient);
		const { id } = await ask();
		await say(id, answered(ALLOW));
		expect(await first).toBe(ALLOWED);

		expect(await permission({ promptId: newId() })).toBe(STILL_WAITING);
		expect((await ask([id])).id).not.toBe(id);
	});

	it("is never a call's that names no prompt: it is asked afresh", async () => {
		const { permission, patient, ask } = session();
		const first = permission({ promptId: newId() }, patient);
		const { id } = await ask();
		await say(id, answered(ALLOW));
		expect(await first).toBe(ALLOWED);

		expect(await permission()).toBe(ASK_AGAIN);
		expect((await ask([id])).id).not.toBe(id);
	});

	it("is over once the turn ends: the same try, as /exit sends it again, opens no ask and takes no decision", async () => {
		const { permission, patient, ask, endTurn, openNow } = session();
		const promptId = newId();
		const first = permission({ promptId }, patient);
		await say((await ask()).id, answered(ALLOW));
		expect(await first).toBe(ALLOWED);
		await endTurn();

		expect(await permission({ promptId })).toBe("{}");
		expect(await permission({ promptId })).toBe("{}");
		expect(await openNow()).toBe(0);
	});

	it("was never given, and its turn ended: the same try opens no ask", async () => {
		const { permission, ask, endTurn, openNow } = session();
		const promptId = newId();
		expect(await permission({ promptId })).toBe(STILL_WAITING);
		await ask();
		await endTurn();

		expect(await permission({ promptId })).toBe("{}");
		expect(await openNow()).toBe(0);
	});

	it.each(DECISIONS)(
		"was %s no call took, and its turn ended: the same try opens no ask",
		async (_, words) => {
			const { permission, ask, endTurn, openNow } = session();
			const promptId = newId();
			expect(await permission({ promptId })).toBe(STILL_WAITING);
			await say((await ask()).id, words);
			await endTurn();

			expect(await permission({ promptId })).toBe("{}");
			expect(await openNow()).toBe(0);
		},
	);

	// A known gap (packages/server/tla): the server can't tell a prompt it never heard of from a new
	// turn's, so a try that first reaches it after its turn ended still opens an ask.
	it("opens an ask for a prompt's first try after its turn ended, which the server never saw", async () => {
		const { permission, endTurn, openNow } = session();
		await endTurn();

		expect(await permission({ promptId: newId() })).toBe(STILL_WAITING);
		expect(await openNow()).toBe(1);
	});

	it("leaves a call that names no prompt as it was: the same call after its turn ended is asked afresh", async () => {
		const { permission, ask, endTurn } = session();
		expect(await permission()).toBe(ASK_AGAIN);
		const { id } = await ask();
		await endTurn();

		expect(await permission()).toBe(ASK_AGAIN);
		expect((await ask([id])).id).not.toBe(id);
	});

	it("is handed on, given while no call waited", async () => {
		const { permission, ask } = session();
		const promptId = newId();
		expect(await permission({ promptId })).toBe(STILL_WAITING);
		await say((await ask()).id, answered(ALLOW));

		expect(await permission({ promptId })).toBe(ALLOWED);
		expect(await permission({ promptId })).toBe(ALLOWED);
	});
});

describe("two identical permission calls at once, each a prompt of its own", () => {
	it("are asked apart, and one Allow answers one of them", async () => {
		const { permission, patient, ask } = session();
		const one = newId();
		const other = newId();
		const first = permission({ promptId: one }, patient);
		const { id } = await ask();
		expect(await permission({ promptId: other })).toBe(STILL_WAITING);
		const second = await ask([id]);
		await say(id, answered(ALLOW));
		expect(await first).toBe(ALLOWED);

		expect(await permission({ promptId: other })).toBe(STILL_WAITING);
		await say(second.id, answered("Deny"));
		expect(await permission({ promptId: other })).toBe(DENIED);
		expect(await permission({ promptId: one })).toBe(ALLOWED);
	});
});

describe("a call that names no prompt, as a settings hook's", () => {
	it("joins the one open ask of the same call, and takes an answer its prompt hasn't", async () => {
		const { permission, ask } = session();
		const promptId = newId();
		expect(await permission({ promptId })).toBe(STILL_WAITING);
		const { id } = await ask();
		expect(await permission()).toBe(ASK_AGAIN);
		await say(id, answered(ALLOW));
		expect(await permission()).toBe(ALLOWED);

		// The hook's now: the prompt's own try is asked afresh.
		expect(await permission({ promptId })).toBe(STILL_WAITING);
		expect((await ask([id])).id).not.toBe(id);
	});

	it("shares no Allow with the prompt it joined, both waiting as it lands", async () => {
		const { permission, patient, ask } = session();
		const promptId = newId();
		expect(await permission({ promptId })).toBe(STILL_WAITING);
		const { id } = await ask();
		const both = [permission({}, patient), permission({ promptId }, patient)];
		// Long enough for both calls to be waiting on the one ask.
		await new Promise((resolve) => {
			setTimeout(resolve, 500);
		});
		await say(id, answered(ALLOW));
		const told = await Promise.all(both);

		expect(told.filter((each) => each === ALLOWED)).toHaveLength(1);
		expect([ASK_AGAIN, STILL_WAITING]).toContain(told.find((each) => each !== ALLOWED));
	});

	it("opens its own where two are open, as it can't tell them apart", async () => {
		const { permission, ask } = session();
		await permission({ promptId: newId() });
		const one = await ask();
		await permission({ promptId: newId() });
		const two = await ask([one.id]);

		expect(await permission()).toBe(ASK_AGAIN);
		expect((await ask([one.id, two.id])).id).not.toBe(one.id);
	});
});

describe("a plan's approval, handed over and lost on its way", () => {
	it("is the same prompt's again, for the same plan", async () => {
		const { plan, patient, ask } = session();
		const promptId = newId();
		const first = plan({ promptId }, patient);
		await say((await ask()).id, { outcome: "approved", version: 1 });
		const told = await first;
		expect(told).toContain('"behavior":"allow"');

		expect(await plan({ promptId })).toBe(told);
		expect(await plan({ promptId })).toBe(told);
	});

	it("is never another prompt's, nor a call's that names none", async () => {
		const { plan, patient, ask } = session();
		const first = plan({ promptId: newId() }, patient);
		const { id } = await ask();
		await say(id, { outcome: "approved", version: 1 });
		await first;

		expect(await plan({ promptId: newId() })).toBe(STILL_WAITING);
		const next = await ask([id]);
		await say(next.id, { outcome: "dismissed" });
	});

	it("is gone once the turn ends", async () => {
		const { plan, patient, ask, endTurn } = session();
		const promptId = newId();
		const first = plan({ promptId }, patient);
		const { id } = await ask();
		await say(id, { outcome: "approved", version: 1 });
		await first;
		await endTurn();

		expect(await plan({ promptId })).toBe(STILL_WAITING);
		expect((await ask([id])).id).not.toBe(id);
	});
});

describe("a decision a call on PreToolUse took", () => {
	it("is handed to the prompt Claude Code shows next for the same call, and to its tries after", async () => {
		const { permission, ask } = session();
		const before = { event: "PreToolUse" };
		const promptId = newId();
		expect(await permission(before)).toContain('"permissionDecision":"deny"');
		await say((await ask()).id, answered(ALLOW));
		expect(await permission(before)).toContain('"permissionDecision":"allow"');

		expect(await permission({ promptId })).toBe(ALLOWED);
		expect(await permission({ promptId })).toBe(ALLOWED);
		expect(await permission({ promptId: newId() })).toBe(STILL_WAITING);
	});

	it("is still to be taken where PreToolUse only asked: the prompt makes that ask its own", async () => {
		const { permission, ask } = session();
		const promptId = newId();
		await permission({ event: "PreToolUse" });
		const { id } = await ask();
		expect(await permission({ promptId })).toBe(STILL_WAITING);
		expect(await permission({ promptId })).toBe(STILL_WAITING);
		await say(id, answered(ALLOW));

		expect(await permission({ promptId })).toBe(ALLOWED);
		expect(await permission({ promptId })).toBe(ALLOWED);
		// The prompt's alone: another run of the command is asked afresh.
		expect(await permission({ event: "PreToolUse" })).toContain('"permissionDecision":"deny"');
	});
});

/** A plugin call's arguments, in a session of its own. */
const made = (input: JsonObject) => ({
	v: 1,
	session: crypto.randomUUID(),
	cwd: "/w",
	...input,
});

describe("a try of a prompt, as the server fails", () => {
	const calls = [
		["ask_permission", { tool: "Bash", input: "{}" }, "askPermission"],
		["review_plan", { plan: "# Plan", planFile: "/p.md" }, "reviewPlan"],
	] as const;

	it("is told to try again, and when, while its core is being updated", async () => {
		const edge = deploy({ cores: (bound) => ({ of: () => rpcOf(bound.OLD_CORE) }) });

		for (const [tool, input] of calls) {
			const args = made({ ...input, promptId: newId() });
			// oxlint-disable-next-line no-await-in-loop -- one call after another
			const { result } = await callTool(tool, args, { edge, declare: false });
			const refused = refusedIn(result);
			expect(refused["code"], tool).toBe("core.retry_later");
			expect(refused["retryAfter"], tool).toBeGreaterThan(0);
		}
	}, 30_000);

	it("is told of a failure, never that the person decided nothing", async () => {
		for (const [tool, input, broken] of calls) {
			const edge = breaking(new Error("broken"), broken);
			const args = made({ ...input, promptId: newId() });
			// oxlint-disable-next-line no-await-in-loop -- one call after another
			const { result } = await callTool(tool, args, { edge, declare: false });
			expect(refusedIn(result)["code"], tool).toBe("server.defect");
		}
	});

	it("is answered nothing, as before, where its call names no prompt", async () => {
		for (const [tool, input, broken] of calls) {
			const edge = breaking(new Error("broken"), broken);
			// oxlint-disable-next-line no-await-in-loop -- one call after another
			const { result } = await callTool(tool, made(input), { edge, declare: false });
			expect(withoutMeta(result), tool).toEqual(quietFor(tool));
		}
	});
});

describe("a prompt's id", () => {
	const calls = [
		["ask_permission", { tool: "Bash", input: "{}" }],
		["review_plan", { plan: "# Plan", planFile: "/p.md" }],
	] as const;

	it.each(["", "x".repeat(15), "x".repeat(65), 7, null])(
		"is refused as %j, saying so, where a call that names none is answered nothing",
		async (promptId) => {
			for (const [tool, input] of calls) {
				const args = { v: 1, session: crypto.randomUUID(), cwd: "/w", ...input, promptId };
				// oxlint-disable-next-line no-await-in-loop -- one call after another
				const { result } = await callTool(tool, args, { declare: false });
				const refused = refusedIn(result);
				expect(refused["code"], tool).toBe("request.invalid");
				expect(refused["message"], tool).toContain("promptId");
			}
		},
	);

	it("has its call's other faults told too: a version this server doesn't serve", async () => {
		for (const [tool, input] of calls) {
			const args = { v: 99, session: crypto.randomUUID(), cwd: "/w", ...input, promptId: newId() };
			// oxlint-disable-next-line no-await-in-loop -- one call after another
			const { result } = await callTool(tool, args, { declare: false });
			expect(refusedIn(result)["code"], tool).toBe("plugin.version_unsupported");
		}
	});
});

describe("a permission prompt Claude Code's own prompt answered", () => {
	it("has its ask closed at once, as answered in the terminal, and the call waiting on it handed nothing", async () => {
		const { permission, patient, ask, answeredThere } = session();
		const promptId = newId();
		const waiting = permission({ promptId }, patient);
		const { id } = await ask();

		expect(textOf((await answeredThere(promptId)).result ?? {})).toBe(TAKEN);
		expect(await waiting).toBe("{}");
		expect(await standing(id)).toEqual({
			status: "closed",
			last: { author: "agent", closed: "Answered in the terminal.", origin: "terminal" },
		});
	});

	it("is over: the same prompt's try after opens no ask", async () => {
		const { permission, ask, answeredThere, openNow } = session();
		const promptId = newId();
		expect(await permission({ promptId })).toBe(STILL_WAITING);
		await ask();
		await answeredThere(promptId);

		expect(await permission({ promptId })).toBe("{}");
		expect(await openNow()).toBe(0);
	});

	it("closes that prompt's ask alone: another prompt of the same call stays open", async () => {
		const { permission, ask, answeredThere, openNow } = session();
		const [first, second] = [newId(), newId()];
		expect(await permission({ promptId: first })).toBe(STILL_WAITING);
		const { id } = await ask();
		expect(await permission({ promptId: second })).toBe(STILL_WAITING);
		await ask([id]);
		expect(await openNow()).toBe(2);

		await answeredThere(first);
		expect(await openNow()).toBe(1);
		expect((await standing(id)).status).toBe("closed");
		expect(await permission({ promptId: second })).toBe(STILL_WAITING);
	});

	it("has a decision no call took voided: neither its try nor a call that names no prompt is handed it", async () => {
		const { permission, ask, answeredThere } = session();
		const promptId = newId();
		expect(await permission({ promptId })).toBe(STILL_WAITING);
		const { id } = await ask();
		await say(id, answered(ALLOW));
		await answeredThere(promptId);

		expect(await permission({ promptId })).toBe("{}");
		expect(await permission()).toBe(ASK_AGAIN);
		expect((await ask([id])).id).not.toBe(id);
	});

	it("leaves a decision a call took as it was", async () => {
		const { permission, patient, ask, answeredThere } = session();
		const promptId = newId();
		const first = permission({ promptId }, patient);
		await say((await ask()).id, answered(ALLOW));
		expect(await first).toBe(ALLOWED);
		await answeredThere(promptId);

		expect(await permission({ promptId })).toBe("{}");
	});

	it("is the caller's own session's alone: another session's close of its id closes nothing", async () => {
		const { permission, ask, openNow } = session();
		const other = session();
		const promptId = newId();
		expect(await permission({ promptId })).toBe(STILL_WAITING);
		const { id } = await ask();

		expect(textOf((await other.answeredThere(promptId)).result ?? {})).toBe(TAKEN);
		expect(await openNow()).toBe(1);
		expect((await standing(id)).status).not.toBe("closed");
	});

	it("is its agent's alone: a subagent's prompt closes for that subagent, never for the main agent", async () => {
		const { permission, ask, answeredThere, openNow } = session();
		const promptId = newId();
		expect(await permission({ promptId, agent: "a1" })).toBe(STILL_WAITING);
		const { id } = await ask();

		await answeredThere(promptId);
		expect(await openNow()).toBe(1);
		await answeredThere(promptId, { agent: "a2" });
		expect(await openNow()).toBe(1);
		await answeredThere(promptId, { agent: "a1" });
		expect(await openNow()).toBe(0);
		expect((await standing(id)).last).toMatchObject({ closed: "Answered in the terminal." });
	});

	it("never closes a plan's review, which spans the agent's turns", async () => {
		const { plan, ask, answeredThere, openNow } = session();
		const promptId = newId();
		await plan({ promptId });
		await ask();

		await answeredThere(promptId);
		expect(await openNow()).toBe(1);
	});

	it.each<readonly [string, string | undefined, JsonObject]>([
		["names no promptId", undefined, {}],
		["names a plan", "0b8f6c1e-2d4a-4f7e-9c3b-5a6d7e8f9a0b", { plan: "# Plan" }],
	])("is refused when it %s", async (_, promptId, more) => {
		const { answeredThere } = session();
		expect(refusedIn((await answeredThere(promptId, more)).result)).toMatchObject({
			code: "content.invalid",
		});
	});

	it("is the only event that names a promptId", async () => {
		const { id } = session();

		const ended = await callTool("terminal_answered", {
			v: 1,
			event: "turn",
			session: id,
			promptId: newId(),
		});

		expect(refusedIn(ended.result)).toMatchObject({ code: "content.invalid" });
	});
});

describe("a permission prompt's input, as Codex's hook sends it", () => {
	it("is the same call with the space Codex's hook puts before it, and is shown without it", async () => {
		const { permission, ask, openNow } = session();

		expect(await permission({ input: ' {"command":"git push"}' })).toBe(ASK_AGAIN);
		const asked = await ask();
		expect(asked.kind === "question" ? asked.permission?.input : asked.kind).toBe(
			'{"command":"git push"}',
		);
		expect(await permission({ input: '{"command":"git push"}' })).toBe(ASK_AGAIN);
		expect(await openNow()).toBe(1);
	});
});
