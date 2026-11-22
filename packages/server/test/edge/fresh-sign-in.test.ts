import type { Audience, Group } from "@loopbacktools/contract";
import { Predicate } from "effect";
import type { JWTPayload } from "jose";
import { describe, expect, it } from "vitest";
import { api, callTool, core, json, jwtDeployment, rpc, textOf } from "./helpers.ts";

/**
 * A deployment whose JWT gate holds sign-ins to a most age (`maxAuthAgeSeconds`) refuses every
 * operation that deletes, or changes who holds authority, to a token whose sign-in (`auth_time`) is
 * older than that, or unsaid, with 403 `auth.reauthenticate`, changing nothing: removing a group,
 * setting who is in one, and changing who may decide an ask. Everything else is served as before,
 * and a gate given no most age refuses none of them. Every call goes through the edge's own fetch,
 * gated by the login's JWTs, to the core across its binding.
 */

const HOUR = 60 * 60;

/** The most age of a sign-in the deployment allows, as hosted's Auth's `freshAge` is: a day. */
const DAY = 24 * HOUR;

/** Now, in seconds since the epoch, as a login stamps a token. */
const nowSeconds = () => Math.floor(Date.now() / 1000);

/** Who holds every token here: an owner of the workspace, whom only their sign-in's age may stop. */
const PERSON = "person-1";

/** An audience of no one: an ask only its owner sees. */
const UNSHARED: Audience = { workspace: false, groups: [], canDecide: false };

/** Shared with everyone in the workspace, who may give a final answer. */
const WORKSPACE_DECIDES: Audience = { workspace: true, groups: [], canDecide: true };

/** Shared with everyone in the workspace, to see and ask back only. */
const WORKSPACE_SEES: Audience = { workspace: true, groups: [], canDecide: false };

/**
 * A fresh workspace on a JWT-gated deployment, whose gate is given `gate`, and the owner's tokens
 * for it, signed in as each sign-in says.
 */
const setUp = async (gate: Parameters<typeof jwtDeployment>[1]) => {
	const { edge, token } = await jwtDeployment({}, gate);
	const workspace = `fresh-${crypto.randomUUID()}`;

	return {
		edge,
		workspace,
		/** The owner's token, with the sign-in claims given. */
		as: (signIn: JWTPayload) => token({ workspace, role: "owner", ...signIn }, PERSON),
		/** The owner's token, signed in just now. */
		now: () => token({ workspace, role: "owner", auth_time: nowSeconds() }, PERSON),
	};
};

type Workspace = Awaited<ReturnType<typeof setUp>>;

/** A group the owner makes, signed in just now. */
const groupIn = async ({ edge, now }: Workspace, name = "Reviewers"): Promise<Group> => {
	const made = await api("/groups", { edge, token: await now(), ...json({ name }) });
	expect(made.status).toBe(201);

	return made.json();
};

/** The workspace's groups, as the owner reads them. */
const groupsIn = async ({ edge, now }: Workspace): Promise<ReadonlyArray<Group>> => {
	const listed = await api("/groups", { edge, token: await now() });
	expect(listed.status).toBe(200);
	const body: { readonly groups: ReadonlyArray<Group> } = await listed.json();

	return body.groups;
};

/** A question the owner's agent asks in the workspace, through the core: its id. */
const askIn = async ({ workspace }: Workspace): Promise<string> => {
	const asked = await core().askQuestion(
		{ space: workspace, actor: { id: PERSON }, role: "owner", freshUntil: "unbounded" },
		{ questions: [{ question: "Ship it on Friday?" }], project: "edge-test" },
		undefined,
		undefined,
		undefined,
	);

	if (asked.outcome !== "started") {
		throw new Error(asked.outcome);
	}

	return asked.askId;
};

/** Sets who an ask is shared with, as the owner holding `token`. */
const share = async ({ edge }: Workspace, token: string, askId: string, audience: Audience) =>
	api(`/asks/${askId}/audience?owner=${PERSON}`, { edge, token, ...json(audience, "PUT") });

/** Who an ask is shared with, as the owner reads it. */
const audienceOf = async (workspace: Workspace, askId: string): Promise<Audience> => {
	const read = await api(`/asks/${askId}?owner=${PERSON}`, {
		edge: workspace.edge,
		token: await workspace.now(),
	});

	expect(read.status).toBe(200);
	const ask: { readonly audience: Audience } = await read.json();

	return ask.audience;
};

/**
 * Each operation that deletes, or changes who holds authority: what it acts on, made by a sign-in
 * just now; the call, made with `token`; and a check that it changed nothing.
 */
interface Destructive {
	readonly prepare: (workspace: Workspace) => Promise<string>;
	readonly call: (workspace: Workspace, token: string, id: string) => Promise<Response>;
	readonly unchanged: (workspace: Workspace, id: string) => Promise<void>;
}

/** An ask shared as `audience` by a sign-in just now. */
const askSharedAs = (audience: Audience) => async (workspace: Workspace) => {
	const askId = await askIn(workspace);

	if (audience !== UNSHARED) {
		expect((await share(workspace, await workspace.now(), askId, audience)).status).toBe(200);
	}

	return askId;
};

/** A check that an ask is still shared as `audience`. */
const stillShared = (audience: Audience) => async (workspace: Workspace, askId: string) => {
	expect(await audienceOf(workspace, askId)).toEqual(audience);
};

const DESTRUCTIVE: ReadonlyArray<readonly [string, Destructive]> = [
	[
		"remove a group",
		{
			prepare: async (workspace) => (await groupIn(workspace)).id,
			call: ({ edge }, token, id) => api(`/groups/${id}`, { edge, token, method: "DELETE" }),
			unchanged: async (workspace, id) => {
				expect((await groupsIn(workspace)).map((group) => group.id)).toEqual([id]);
			},
		},
	],
	[
		"set who is in a group",
		{
			prepare: async (workspace) => (await groupIn(workspace)).id,
			call: ({ edge }, token, id) =>
				api(`/groups/${id}/members`, { edge, token, ...json({ members: ["person-2"] }, "PUT") }),
			unchanged: async (workspace, id) => {
				expect(await groupsIn(workspace)).toEqual([{ id, name: "Reviewers", members: [] }]);
			},
		},
	],
	[
		"let the workspace decide an ask",
		{
			prepare: askSharedAs(UNSHARED),
			call: (workspace, token, askId) => share(workspace, token, askId, WORKSPACE_DECIDES),
			unchanged: stillShared(UNSHARED),
		},
	],
	[
		"take deciding an ask from the workspace, which still sees it",
		{
			prepare: askSharedAs(WORKSPACE_DECIDES),
			call: (workspace, token, askId) => share(workspace, token, askId, WORKSPACE_SEES),
			unchanged: stillShared(WORKSPACE_DECIDES),
		},
	],
	[
		"unshare an ask from the workspace that decides it",
		{
			prepare: askSharedAs(WORKSPACE_DECIDES),
			call: (workspace, token, askId) =>
				share(workspace, token, askId, { workspace: false, groups: [], canDecide: true }),
			unchanged: stillShared(WORKSPACE_DECIDES),
		},
	],
];

/** The sign-ins a day's most age refuses: one older than a day, and one the token says nothing of. */
const REFUSED_SIGN_INS: ReadonlyArray<readonly [string, () => JWTPayload]> = [
	["signed in 25 hours ago", () => ({ auth_time: nowSeconds() - 25 * HOUR })],
	["that says nothing of its sign-in", () => ({})],
];

describe("a deployment that asks for a sign-in within a day", () => {
	describe.each(REFUSED_SIGN_INS)("refuses a token %s", (_, signIn) => {
		it.each(DESTRUCTIVE)("the right to %s, changing nothing", async (_name, operation) => {
			const workspace = await setUp({ maxAuthAgeSeconds: DAY });
			const id = await operation.prepare(workspace);

			const refused = await operation.call(workspace, await workspace.as(signIn()), id);

			// A removal that went through answers 204, with no body.
			const body = await refused.text();

			expect({ status: refused.status, body: body === "" ? null : JSON.parse(body) }).toEqual({
				status: 403,
				body: { code: "auth.reauthenticate", message: expect.any(String) },
			});
			await operation.unchanged(workspace, id);
		});
	});

	it("lets a sign-in within the day remove a group, fill one and let the workspace decide an ask", async () => {
		const workspace = await setUp({ maxAuthAgeSeconds: DAY });
		const { edge } = workspace;
		const recent = await workspace.as({ auth_time: nowSeconds() - 23 * HOUR });
		const kept = await groupIn(workspace, "Kept");
		const gone = await groupIn(workspace, "Gone");
		const askId = await askIn(workspace);

		const statuses = {
			filled: (
				await api(`/groups/${kept.id}/members`, {
					edge,
					token: recent,
					...json({ members: ["person-2"] }, "PUT"),
				})
			).status,
			removed: (await api(`/groups/${gone.id}`, { edge, token: recent, method: "DELETE" })).status,
			shared: (await share(workspace, recent, askId, WORKSPACE_DECIDES)).status,
		};

		expect(statuses).toEqual({ filled: 200, removed: 204, shared: 200 });
		expect(await groupsIn(workspace)).toEqual([
			{ id: kept.id, name: "Kept", members: ["person-2"] },
		]);
		expect(await audienceOf(workspace, askId)).toEqual(WORKSPACE_DECIDES);
	});

	it("refuses at the gate a token that says its person signed in after it was issued", async () => {
		const workspace = await setUp({ maxAuthAgeSeconds: DAY });
		const group = await groupIn(workspace);
		const ahead = await workspace.as({ auth_time: nowSeconds() + HOUR });

		const statuses = {
			whoami: (await api("/whoami", { edge: workspace.edge, token: ahead })).status,
			removed: (
				await api(`/groups/${group.id}`, { edge: workspace.edge, token: ahead, method: "DELETE" })
			).status,
		};

		expect(statuses).toEqual({ whoami: 401, removed: 401 });
		expect((await groupsIn(workspace)).map((each) => each.id)).toEqual([group.id]);
	});

	it("still serves a stale sign-in everything that deletes nothing and moves no authority", async () => {
		const workspace = await setUp({ maxAuthAgeSeconds: DAY });
		const { edge } = workspace;
		const stale = await workspace.as({ auth_time: nowSeconds() - 25 * HOUR });
		const askId = await askIn(workspace);
		const group = await groupIn(workspace);

		const made = await api("/groups", { edge, token: stale, ...json({ name: "Made stale" }) });

		const statuses = {
			whoami: (await api("/whoami", { edge, token: stale })).status,
			snapshot: (await api("/snapshot", { edge, token: stale })).status,
			groups: (await api("/groups", { edge, token: stale })).status,
			made: made.status,
			renamed: (
				await api(`/groups/${group.id}`, {
					edge,
					token: stale,
					...json({ name: "Renamed" }, "PUT"),
				})
			).status,
			read: (await api(`/asks/${askId}?owner=${PERSON}`, { edge, token: stale })).status,
			// Shared to see and ask back only: reading is no authority.
			sharedToSee: (await share(workspace, stale, askId, WORKSPACE_SEES)).status,
			// The same audience again moves no one's right to decide.
			sharedAgain: (await share(workspace, stale, askId, WORKSPACE_SEES)).status,
			answered: (
				await api(`/asks/${askId}/reply?owner=${PERSON}`, {
					edge,
					token: stale,
					...json({
						outcome: "answered",
						version: 1,
						answers: [{ question: "1", selected: [], text: "Yes" }],
					}),
				})
			).status,
		};

		expect(statuses).toEqual({
			whoami: 200,
			snapshot: 200,
			groups: 200,
			made: 201,
			renamed: 200,
			read: 200,
			sharedToSee: 200,
			sharedAgain: 200,
			answered: 200,
		});
		expect(await audienceOf(workspace, askId)).toEqual(WORKSPACE_SEES);
	});
});

describe("an agent whose sign-in is 25 hours old, where a sign-in within a day is asked for", () => {
	it("goes on working: every agent tool, over MCP and the agent's routes, reads no freshness", async () => {
		const workspace = await setUp({ maxAuthAgeSeconds: DAY });
		const { edge } = workspace;
		// The token its agent was connected with keeps that sign-in's `auth_time`.
		const agent = await workspace.as({ auth_time: nowSeconds() - 25 * HOUR, kind: "agent" });
		const asKnown = { edge, token: agent };

		const opened = await callTool(
			"ask_question",
			{ questions: [{ question: "Keep the old cache?" }], project: "edge-test" },
			asKnown,
		);

		const opening = opened.result?.["taskId"];
		const taskId = Predicate.isString(opening) ? opening : "";
		const askId = taskId.split(":")[1] ?? "";

		/** What a tool or route answered: whether it erred, and what it said. */
		const outcomes = {
			ask_question: { error: opened.error, isError: opened.result?.["isError"], taskId },
			...Object.fromEntries(
				await Promise.all(
					(
						[
							["tasks/get", () => rpc("tasks/get", { taskId }, asKnown)],
							["search_asks", () => callTool("search_asks", { query: "cache" }, asKnown)],
							["read_ask", () => callTool("read_ask", { askId }, asKnown)],
							[
								"create_upload",
								() => callTool("create_upload", { contentType: "image/png" }, asKnown),
							],
							["open_inbox", () => callTool("open_inbox", {}, asKnown)],
						] as const
					).map(async ([name, call]) => {
						const answered = await call();

						return [name, { error: answered.error, isError: answered.result?.["isError"] }];
					}),
				),
			),
		};

		const moved = await callTool(
			"update_ask",
			{ askId, context: "It's cold for a week." },
			asKnown,
		);

		const updated = await callTool(
			"send_update",
			{ title: "Cache kept", project: "edge-test" },
			asKnown,
		);

		const closed = await callTool("close_ask", { askId, reason: "Kept it." }, asKnown);

		const routes = {
			search: (await api("/agent/asks?query=cache", { edge, token: agent })).status,
			upload: (
				await api("/agent/uploads", { edge, token: agent, ...json({ contentType: "image/png" }) })
			).status,
		};

		const fine = { error: undefined, isError: undefined };

		expect(outcomes).toEqual({
			ask_question: { ...fine, taskId: expect.stringMatching(/^ask_question:[^:]+:0$/) },
			"tasks/get": fine,
			search_asks: fine,
			read_ask: fine,
			create_upload: fine,
			open_inbox: fine,
		});
		expect(
			[moved, updated, closed].map((answered) => ({
				error: answered.error,
				isError: answered.result?.["isError"],
				said: textOf(answered.result ?? {}).includes("Sign in again"),
			})),
		).toEqual([
			{ ...fine, said: false },
			{ ...fine, said: false },
			{ ...fine, said: false },
		]);
		expect(routes).toEqual({ search: 200, upload: 201 });
	});
});

describe("a deployment that asks for no recent sign-in", () => {
	it("removes a group, fills one and lets the workspace decide an ask with a token that says nothing of its sign-in, as before", async () => {
		const workspace = await setUp({});
		const { edge } = workspace;
		const undated = await workspace.as({});
		const kept = await groupIn(workspace, "Kept");
		const gone = await groupIn(workspace, "Gone");
		const askId = await askIn(workspace);

		const statuses = {
			filled: (
				await api(`/groups/${kept.id}/members`, {
					edge,
					token: undated,
					...json({ members: ["person-2"] }, "PUT"),
				})
			).status,
			removed: (await api(`/groups/${gone.id}`, { edge, token: undated, method: "DELETE" })).status,
			shared: (await share(workspace, undated, askId, WORKSPACE_DECIDES)).status,
		};

		expect(statuses).toEqual({ filled: 200, removed: 204, shared: 200 });
		expect((await groupsIn(workspace)).map((group) => group.id)).toEqual([kept.id]);
	});
});
