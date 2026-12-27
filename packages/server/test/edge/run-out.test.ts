import {
	EVENTS_PROTOCOL,
	SOCKET_LASTS_HEADER,
	TICKET_PROTOCOL_PREFIX,
} from "@loopbacktools/contract";
import type { Reply } from "@loopbacktools/contract";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import type { Operations } from "../../src/edge/generated/app.gen.ts";
import { TOOL_NAMES } from "../../src/edge/generated/mcp.gen.ts";
import { APP_INBOX, budgetsFor, rpcOf, uploadPath } from "../../src/edge/index.ts";
import type { Admitted, EdgePorts } from "../../src/edge/index.ts";
import type { Caller } from "../../src/rpc/index.ts";
import type { CoreRpc } from "../../src/rpc/wire.ts";
import type { JsonObject } from "../json.ts";
import { ok } from "../core/answered.ts";
import { workspaceStub } from "../core/stores.ts";
import { TEST_BUDGETS } from "./deployment.ts";
import {
	BASE,
	core,
	counted,
	deploy,
	fetchEdge,
	json,
	jwtDeployment,
	opened,
	ORIGIN,
} from "./helpers.ts";
import type { Edge } from "./helpers.ts";

/**
 * A call acts for its caller only while the credential that let them in lasts. The gate looks at it
 * as a request begins, and the edge looks at its end again: once the whole of the request is in, and
 * each time the call goes to its core, however long it has waited since. What is refused then is
 * refused as the gate refuses it, 401, with nothing reached.
 *
 * The gate here takes a token that names its caller, `<workspace>/<person>/<as>`, and lets them in on
 * a credential that runs out as long after as the test says.
 */

/** What a caller is told whose credential has run out, as a JWT gate tells one who comes with it. */
const RUN_OUT = { code: "auth.unauthorized", message: "The token has expired." };

/** The challenge the gate here names for its 401s. */
const CHALLENGE = 'DPoP error="invalid_token", algs="ES256"';

const settling = (ms: number) =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});

/** A workspace of the test's own, its token for each of its people, and who they are to the core. */
const workspace = () => {
	const space = `run-out-${crypto.randomUUID().slice(0, 8)}`;

	return {
		space,
		token: (person: string, as: "person" | "agent") => `${space}/${person}/${as}`,
		caller: (person: string): Caller => ({
			space,
			actor: { id: person },
			role: "owner",
			freshUntil: "unbounded",
		}),
	};
};

/**
 * An edge whose gate lets every caller in on a credential that lasts `lastsMs` more, and when the
 * last one it let in runs out. `letIn` settles once it has let `count` in.
 */
const lasting = (
	lastsMs: number,
	ports: Partial<EdgePorts<Env>> = {},
	gate: { readonly challenge?: string; readonly servers?: ReadonlyArray<string> } = {},
) => {
	const ends: Array<number> = [];

	const edge = deploy({
		...ports,
		gate: () => ({
			authenticate: (request) =>
				Effect.sync((): Admitted => {
					const [space = "", person = "", as] = (request.headers.get("Authorization") ?? "")
						.replace("Bearer ", "")
						.split("/");

					const expiresAt = Date.now() + lastsMs;
					ends.push(expiresAt);

					const admitted: Admitted = {
						access: {
							workspace: space,
							space,
							actor: { id: person },
							role: "owner",
							as: as === "agent" ? "agent" : "person",
						},
						expiresAt,
						freshUntil: "unbounded",
						claims: {},
					};

					return gate.challenge === undefined
						? admitted
						: { ...admitted, challenge: gate.challenge };
				}),
			authorizationServers: Effect.succeed(gate.servers ?? []),
		}),
	});

	return {
		edge,
		ends,
		letIn: (count: number) => vi.waitFor(() => expect(ends).toHaveLength(count), 10_000),
		/** Waits until every credential it let someone in on has run out. */
		over: async () => {
			while (Date.now() <= Math.max(...ends)) {
				// oxlint-disable-next-line no-await-in-loop -- a wait for a moment on the clock
				await settling(20);
			}
		},
	};
};

/** The test Worker's own core, `changed` in some of its calls. */
const coreWith = (changed: (real: CoreRpc) => Partial<CoreRpc>): Partial<EdgePorts<Env>> => ({
	cores: (bound) => ({
		of: () => {
			const real = rpcOf(bound.CORE);
			const own = changed(real);

			return new Proxy(real, {
				get: (target, name) => {
					const from = Object.hasOwn(own, name) ? own : target;
					// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers, as an RPC stub answers any; no typed access names them all
					const value: unknown = Reflect.get(from, name);

					return value;
				},
			});
		},
	}),
});

/** A core that takes `ms` to say its revision, as one being updated does, which the edge waits for. */
const slowToReach = (ms: number) =>
	coreWith((real) => ({
		revision: async () => {
			await settling(ms);

			return real.revision();
		},
	}));

/**
 * Sends a request whose head is sent now and whose body only once the test says so, as a client on a
 * slow line may, and answers what comes of it.
 */
const bodyLater = (edge: Edge, url: string, init: ReturnType<typeof json>, token: string) => {
	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	const headers = new Headers(init.headers);
	headers.set("Authorization", `Bearer ${token}`);
	const answer = fetchEdge(url, { ...init, headers, body: readable }, edge);

	return async (): Promise<Response> => {
		const writer = writable.getWriter();
		await writer.write(new TextEncoder().encode(init.body));
		await writer.close();

		return answer;
	};
};

/**
 * An MCP request, as a 2026-07-28 client that holds no task sends it, naming what it names, the tool it
 * calls or the task it checks.
 */
const mcp = (method: string, params: JsonObject, named = "") => {
	const sent = json({
		jsonrpc: "2.0",
		id: 1,
		method,
		params: {
			...params,
			_meta: {
				"io.modelcontextprotocol/protocolVersion": "2026-07-28",
				"io.modelcontextprotocol/clientInfo": { name: "run-out-test", version: "1.0.0" },
				"io.modelcontextprotocol/clientCapabilities": {},
			},
		},
	});

	const headers = {
		...sent.headers,
		Accept: "application/json, text/event-stream",
		"MCP-Protocol-Version": "2026-07-28",
		"Mcp-Method": method,
	};

	return { ...sent, headers: named === "" ? headers : { ...headers, "Mcp-Name": named } };
};

const tool = (name: string, args: JsonObject) => mcp("tools/call", { name, arguments: args }, name);

/** The text a tool answered with, from the stream its answer came on. */
const toolText = (streamed: string): string => {
	const line = streamed.split("\n").findLast((each) => each.startsWith("data:")) ?? "data:{}";

	// SAFETY: an answer to a tool call is a JSON-RPC message holding the tool's result.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the message is read as it came, and each test says what it holds
	const { result } = JSON.parse(line.slice(5)) as {
		readonly result?: { readonly content?: ReadonlyArray<{ readonly text?: string }> };
	};

	return result?.content?.[0]?.text ?? "";
};

const ASKING = {
	questions: [{ question: "Shall it ship?", options: [{ label: "Yes" }, { label: "No" }] }],
	project: "run-out",
};

const YES: Reply = {
	outcome: "answered",
	version: 1,
	answers: [{ question: "1", selected: ["Yes"] }],
};

/**
 * A question `caller` asks, waited on by no one: another each time, as the same one asked again is
 * the same ask.
 */
const asked = async (caller: Caller): Promise<string> => {
	const question = `Shall ${crypto.randomUUID()} ship?`;

	const outcome = await core().askQuestion(
		caller,
		{ ...ASKING, questions: [{ ...ASKING.questions[0], question }] },
		undefined,
		undefined,
		undefined,
	);

	if (outcome.outcome !== "started") {
		throw new Error(`The question was ${outcome.outcome}.`);
	}

	return outcome.askId;
};

/** Whom the workspace's store knows. */
const registry = async (space: string) => {
	const { runInDurableObject } = await import("cloudflare:test");

	return runInDurableObject(workspaceStub(space), (_space, state) =>
		state.storage.sql
			.exec<{ person: string }>("SELECT person FROM people ORDER BY person")
			.toArray()
			.map(({ person }) => person),
	);
};

/**
 * Every operation of the contract, with a valid request for it, on one of two sides: it acts for the
 * caller the gate let in, and so is refused once their credential has run out, or it acts for nobody,
 * and says why. Every operation is here, or this doesn't compile, so a new one is put on a side
 * before it ships.
 */
interface Acting {
	readonly as: "person" | "agent";
	readonly request: readonly [path: string, init: RequestInit];
}

interface ForNobody {
	readonly nobody: string;
	readonly request: readonly [path: string, init: RequestInit];
}

const ACTS = {
	Session_whoami: { as: "person", request: ["/whoami", {}] },
	Versions_read: {
		nobody: "It says which code serves the API, to anyone, with no credential.",
		request: ["/version", {}],
	},
	EventTickets_issue: { as: "person", request: ["/events/tickets?feed=own", { method: "POST" }] },
	RoomTickets_issue: { as: "person", request: ["/asks/a1/room?owner=ada", { method: "POST" }] },
	Snapshots_read: { as: "person", request: ["/snapshot", {}] },
	Asks_list: { as: "person", request: ["/asks?open=true", {}] },
	Asks_read: { as: "person", request: ["/asks/a1?owner=ada", {}] },
	Asks_reply: { as: "person", request: ["/asks/a1/reply?owner=ada", json(YES)] },
	Asks_snooze: {
		as: "person",
		request: ["/asks/a1/snooze?owner=ada", json({ until: "2099-01-01T00:00:00.000Z" })],
	},
	Asks_wake: { as: "person", request: ["/asks/a1/snooze?owner=ada", { method: "DELETE" }] },
	Asks_archive: { as: "person", request: ["/asks/a1/archive?owner=ada", { method: "POST" }] },
	Asks_unarchive: { as: "person", request: ["/asks/a1/archive?owner=ada", { method: "DELETE" }] },
	Asks_setAudience: {
		as: "person",
		request: [
			"/asks/a1/audience?owner=ada",
			json({ workspace: false, people: ["bob"], groups: [], canDecide: false }, "PUT"),
		],
	},
	Files_read: { as: "person", request: ["/files/missing?owner=ada", {}] },
	Settings_read: { as: "person", request: ["/settings", {}] },
	Settings_update: {
		as: "person",
		request: ["/settings", json({ approvals: { codex: true } }, "PATCH")],
	},
	Groups_list: { as: "person", request: ["/groups", {}] },
	Groups_create: { as: "person", request: ["/groups", json({ name: "Backend" })] },
	Groups_rename: { as: "person", request: ["/groups/nogroup0000", json({ name: "Web" }, "PUT")] },
	Groups_remove: { as: "person", request: ["/groups/nogroup0000", { method: "DELETE" }] },
	Groups_setMembers: {
		as: "person",
		request: ["/groups/nogroup0000/members", json({ members: ["ada"] }, "PUT")],
	},
	People_list: { as: "person", request: ["/people", {}] },
	Uploads_store: {
		nobody:
			"Its address is the credential, which the core checks as the upload begins and again as it ends.",
		request: [
			uploadPath({ workspace: "default", storeRef: "0".repeat(64), token: "not-a-ticket" }).replace(
				"/api/v1",
				"",
			),
			{ method: "PUT", body: "bytes", headers: { "Content-Type": "image/png" } },
		],
	},
	ask_question: { as: "agent", request: ["/agent/questions", json(ASKING, "PUT")] },
	request_review: {
		as: "agent",
		request: [
			"/agent/reviews",
			json(
				{
					title: "A plan",
					content: [{ type: "markdown", text: "Do it." }],
					project: "run-out",
				},
				"PUT",
			),
		],
	},
	request_action: {
		as: "agent",
		request: [
			"/agent/actions",
			json({ title: "Grant it", steps: "Settings.", project: "run-out" }, "PUT"),
		],
	},
	send_update: {
		as: "agent",
		request: [
			"/agent/updates",
			json({ title: "Done", body: "It's done.", project: "run-out" }, "PUT"),
		],
	},
	update_ask: {
		as: "agent",
		request: ["/agent/moves", json({ askId: "a1", message: "And?" }, "PUT")],
	},
	close_ask: {
		as: "agent",
		request: ["/agent/closes", json({ askId: "a1", reason: "Stale." }, "PUT")],
	},
	search_asks: { as: "agent", request: ["/agent/asks?query=anything", {}] },
	read_ask: { as: "agent", request: ["/agent/asks/a1", {}] },
	open_inbox: { as: "agent", request: ["/agent/inbox", {}] },
	create_upload: { as: "agent", request: ["/agent/uploads", json({ contentType: "image/png" })] },
	submit_feedback: {
		as: "agent",
		request: [
			"/agent/feedback",
			json({ message: "The inbox lost a reply.", type: "bug", impact: "blocked" }),
		],
	},
	review_plan: {
		as: "agent",
		request: [
			"/agent/plans",
			json({ plan: "1. Do it.", planFile: "/p.md", session: "s1", cwd: "/w" }, "PUT"),
		],
	},
	ask_permission: {
		as: "agent",
		request: [
			"/agent/permissions",
			json({ v: 1, tool: "Bash", input: "{}", session: "s1", cwd: "/w" }, "PUT"),
		],
	},
	permission_denied: {
		as: "agent",
		request: [
			"/agent/denials",
			json({ v: 1, tool: "Bash", input: "{}", reason: "No", session: "s1", cwd: "/w" }, "PUT"),
		],
	},
	terminal_answered: {
		as: "agent",
		request: ["/agent/terminal", json({ event: "turn", session: "s1" }, "PUT")],
	},
	session_project: {
		as: "agent",
		request: ["/agent/projects", json({ session: "s1", project: "p" }, "PUT")],
	},
} satisfies { readonly [Operation in keyof Operations]: Acting | ForNobody };

const OPERATIONS: ReadonlyArray<readonly [string, Acting | ForNobody]> = Object.entries(ACTS);

const ACTING = OPERATIONS.flatMap(([operation, acts]) =>
	"as" in acts ? [[operation, acts] as const] : [],
);

const FOR_NOBODY = OPERATIONS.flatMap(([operation, acts]) =>
	"nobody" in acts ? [[operation, acts.nobody, acts.request] as const] : [],
);

/** An edge that records everything a call reaches: each core, the people, the feedback sink, the inbox. */
const recorded = (lastsMs: number) => {
	const reached: Array<string> = [];

	const { edge } = lasting(lastsMs, {
		cores: (bound) => ({ of: () => counted(rpcOf(bound.CORE), reached) }),
		people: () => ({
			list: () =>
				Effect.sync(() => {
					reached.push("people");

					return [{ id: "ada" }, { id: "bob" }];
				}),
		}),
		feedback: () => ({
			reporterKey: "run-out-test-key",
			submit: () =>
				Effect.sync(() => {
					reached.push("feedback");

					return {};
				}),
		}),
		inbox: () => ({
			...APP_INBOX,
			url: (link) => {
				reached.push("inbox");

				return APP_INBOX.url(link);
			},
		}),
		budgets: () => budgetsFor("free", { ...TEST_BUDGETS, waitMs: 1 }),
	});

	return { edge, reached };
};

describe("a call whose credential has run out by the time its request is in", () => {
	it.each(ACTING)("%s: is refused, with nothing reached", async (_operation, acts) => {
		const { token } = workspace();
		const { edge, reached } = recorded(-1);
		const [path, init] = acts.request;
		const headers = new Headers(init.headers);
		headers.set("Authorization", `Bearer ${token("ada", acts.as)}`);
		const answer = await fetchEdge(`${BASE}${path}`, { ...init, headers }, edge);

		expect({ status: answer.status, body: await answer.json(), reached }).toEqual({
			status: 401,
			body: RUN_OUT,
			reached: [],
		});
	});

	it.each(FOR_NOBODY)("%s: acts for nobody. %s", async (_operation, _why, [path, init]) => {
		const { token } = workspace();
		const { edge } = recorded(-1);
		const headers = new Headers(init.headers);
		headers.set("Authorization", `Bearer ${token("ada", "person")}`);
		const answer = await fetchEdge(`${BASE}${path}`, { ...init, headers }, edge);
		await answer.text();
		expect(answer.status).not.toBe(401);
	});

	it.each(ACTING)(
		"%s: is served while the credential lasts, so the request above is a valid one",
		async (_operation, acts) => {
			const { token } = workspace();
			const { edge, reached } = recorded(60_000);
			const [path, init] = acts.request;
			const headers = new Headers(init.headers);
			headers.set("Authorization", `Bearer ${token("ada", acts.as)}`);
			const answer = await fetchEdge(`${BASE}${path}`, { ...init, headers }, edge);
			await answer.text();
			expect([400, 401, 406, 500]).not.toContain(answer.status);
			expect(reached.length).toBeGreaterThan(0);
		},
	);

	it.each([
		...TOOL_NAMES.map((name) => [name, tool(name, {})] as const),
		["a task's check", mcp("tasks/get", { taskId: "question:a1:1" }, "question:a1:1")] as const,
		["the list of its tools", mcp("tools/list", {})] as const,
		[
			"the answer to a box in its terminal",
			json({ jsonrpc: "2.0", id: "lb-elicit-1", result: { action: "accept" } }),
		] as const,
	])("over MCP, %s: is refused at the request, so its client signs in again", async (_, init) => {
		const { token } = workspace();
		const { edge, reached } = recorded(-1);
		const headers = new Headers(init.headers);
		headers.set("Authorization", `Bearer ${token("ada", "agent")}`);
		const answer = await fetchEdge(`${ORIGIN}/mcp`, { ...init, headers }, edge);
		expect({ status: answer.status, body: await answer.json(), reached }).toEqual({
			status: 401,
			body: RUN_OUT,
			reached: [],
		});
	});

	it("is refused where the gate gives no time it runs out at, and its ticket, its feed and its call over MCP too", async () => {
		const { token } = workspace();
		const { edge } = lasting(Number.NaN);
		const headers = { Authorization: `Bearer ${token("ada", "person")}` };

		const answers = await Promise.all([
			fetchEdge(`${BASE}/whoami`, { headers }, edge),
			fetchEdge(`${BASE}/events/tickets?feed=own`, { method: "POST", headers }, edge),
			fetchEdge(`${BASE}/events?feed=own`, { headers: { ...headers, Upgrade: "websocket" } }, edge),
			fetchEdge(
				`${ORIGIN}/mcp`,
				{
					...mcp("tools/list", {}),
					headers: {
						...mcp("tools/list", {}).headers,
						Authorization: `Bearer ${token("ada", "agent")}`,
					},
				},
				edge,
			),
		]);

		expect(
			await Promise.all(
				answers.map(async (answer) => ({ status: answer.status, body: await answer.json() })),
			),
		).toEqual(answers.map(() => ({ status: 401, body: RUN_OUT })));
	});

	it("is refused with the challenge the gate named for the caller, or the edge's own, saying where to sign in", async () => {
		const { token } = workspace();
		const headers = { Authorization: `Bearer ${token("ada", "person")}` };
		const named = lasting(-1, {}, { challenge: CHALLENGE, servers: ["https://login.test"] });
		const unnamed = lasting(-1, {}, { servers: ["https://login.test"] });

		expect(
			(await fetchEdge(`${BASE}/whoami`, { headers }, named.edge)).headers.get("WWW-Authenticate"),
		).toBe(CHALLENGE);

		expect(
			(await fetchEdge(`${BASE}/whoami`, { headers }, unnamed.edge)).headers.get(
				"WWW-Authenticate",
			),
		).toBe(
			`Bearer realm="loopback", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
		);
	});
});

describe("a request whose body comes after its head", () => {
	it("is refused once the credential has run out meanwhile, and changes nothing", async () => {
		const { space, token, caller } = workspace();
		const askId = await asked(caller("bob"));

		ok(
			await core().Asks_setAudience(caller("bob"), {
				id: askId,
				owner: "bob",
				workspace: true,
				groups: [],
				canDecide: false,
			}),
		);

		const { edge, letIn, over } = lasting(300);

		const sends = [
			bodyLater(edge, `${BASE}/asks/${askId}/reply?owner=bob`, json(YES), token("ada", "person")),
			// A mark of her own on it is what someone it's shared with may write.
			bodyLater(
				edge,
				`${BASE}/asks/${askId}/snooze?owner=bob`,
				json({ until: new Date(Date.now() + 60 * 60_000).toISOString() }),
				token("ada", "person"),
			),
			bodyLater(
				edge,
				`${ORIGIN}/mcp`,
				tool("search_asks", { query: "ship" }),
				token("ada", "agent"),
			),
			bodyLater(
				edge,
				`${ORIGIN}/mcp`,
				tool("send_update", { title: "Hello", body: "Late.", project: "run-out" }),
				token("ada", "agent"),
			),
		];

		await letIn(sends.length);
		await over();
		await core().removePerson(space, "ada");

		for (const send of sends) {
			// oxlint-disable-next-line no-await-in-loop -- one request after another
			const answer = await send();
			// oxlint-disable-next-line no-await-in-loop -- one request after another
			expect({ status: answer.status, body: await answer.json() }).toEqual({
				status: 401,
				body: RUN_OUT,
			});
		}

		const left = ok(await core().Asks_read(caller("bob"), { id: askId, owner: "bob" })).body;
		expect(left.status).toBe("awaiting_human");
		expect(await registry(space)).toEqual(["bob"]);
	}, 30_000);

	it("is served while the credential lasts, however late the body comes", async () => {
		const { token, caller } = workspace();
		const askId = await asked(caller("ada"));
		const { edge, letIn } = lasting(Number.POSITIVE_INFINITY);

		const send = bodyLater(
			edge,
			`${BASE}/asks/${askId}/reply?owner=ada`,
			json(YES),
			token("ada", "person"),
		);

		await letIn(1);
		await settling(400);
		expect((await send()).status).toBe(200);
	});
});

describe("a call that goes to its core after its credential has run out", () => {
	it("is refused over HTTP, the inbox's address too, though a core that fails doesn't stop anyone finding it", async () => {
		const { token } = workspace();
		const { edge } = lasting(400, slowToReach(800));
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const headers = { Authorization: `Bearer ${token("ada", "agent")}` };

		const answers = await Promise.all(
			["/agent/asks?query=ship", "/agent/inbox"].map(async (path) => {
				const answer = await fetchEdge(`${BASE}${path}`, { headers }, edge);

				return { status: answer.status, body: await answer.json() };
			}),
		);

		expect(answers).toEqual([
			{ status: 401, body: RUN_OUT },
			{ status: 401, body: RUN_OUT },
		]);
		expect(errors).not.toHaveBeenCalled();
		errors.mockRestore();

		const failing = lasting(
			60_000,
			coreWith(() => ({
				pausedNow: async () => {
					throw new Error("The store is away.");
				},
			})),
		);

		expect((await fetchEdge(`${BASE}/agent/inbox`, { headers }, failing.edge)).status).toBe(200);
	}, 20_000);

	it("is refused over MCP as an agent reads a refusal, and no line calls it a failure", async () => {
		const { token } = workspace();
		const { edge } = lasting(400, slowToReach(800));
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const init = tool("search_asks", { query: "ship" });
		const headers = new Headers(init.headers);
		headers.set("Authorization", `Bearer ${token("ada", "agent")}`);
		const answer = await fetchEdge(`${ORIGIN}/mcp`, { ...init, headers }, edge);
		expect(JSON.parse(toolText(await answer.text()))).toMatchObject(RUN_OUT);
		expect(errors).not.toHaveBeenCalled();
		errors.mockRestore();
	}, 20_000);
});

describe("a call that waits for the person", () => {
	it("is held for what is left of its credential as it reaches its core, not as its request came", async () => {
		const { token } = workspace();
		const left: Array<{ readonly budgetMs: number; readonly at: number }> = [];

		const { edge, ends } = lasting(
			5000,
			coreWith((real) => ({
				revision: async () => {
					await settling(1000);

					return real.revision();
				},
				askQuestion: async (caller, input, client, wait, mode) => {
					left.push({ budgetMs: wait?.budgetMs ?? Number.NaN, at: Date.now() });

					return real.askQuestion(caller, input, client, undefined, mode);
				},
			})),
		);

		const answer = await fetchEdge(
			`${BASE}/agent/questions`,
			{
				...json(ASKING, "PUT"),
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${token("ada", "agent")}`,
				},
			},
			edge,
		);

		await answer.text();
		expect(left).toHaveLength(1);
		const [{ budgetMs, at } = { budgetMs: 0, at: 0 }] = left;
		expect(budgetMs).toBeGreaterThan(0);
		// Counted from the call, by the same clock, it ends with the credential, give or take its passage.
		expect(at + budgetMs).toBeLessThanOrEqual((ends[0] ?? 0) + 500);
	}, 20_000);

	it("hears nothing they say after its credential has run out, however long its core took to reach", async () => {
		const { token, caller } = workspace();
		const { edge, over } = lasting(4000, slowToReach(2000));

		const waiting = fetchEdge(
			`${BASE}/agent/questions`,
			{
				...json(ASKING, "PUT"),
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${token("ada", "agent")}`,
				},
			},
			edge,
		);

		const { id } = await opened(() => true, caller("ada"));
		await over();
		ok(await core().Asks_reply(caller("ada"), { id, owner: "ada", reply: YES }));
		const answer = await waiting;
		expect(answer.status).toBe(200);
		expect(await answer.json()).toMatchObject({ reply: null });

		// Nothing is lost: the same call on a credential that lasts is handed it.
		const again = await fetchEdge(
			`${BASE}/agent/questions`,
			{
				...json(ASKING, "PUT"),
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${token("ada", "agent")}`,
				},
			},
			lasting(60_000).edge,
		);

		expect(await again.json()).toMatchObject({ askId: id, reply: YES });
	}, 30_000);

	it("is ended, refused, as the person is removed, though its credential lasts", async () => {
		const { space, token, caller } = workspace();
		const { edge } = lasting(60_000);

		const waiting = fetchEdge(
			`${BASE}/agent/questions`,
			{
				...json(ASKING, "PUT"),
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${token("ada", "agent")}`,
				},
			},
			edge,
		);

		await opened(() => true, caller("ada"));
		await core().removePerson(space, "ada");
		const answer = await waiting;
		expect(answer.status).toBe(401);
		expect(await answer.json()).toMatchObject({ code: "auth.unauthorized" });
		expect(await registry(space)).toEqual([]);
	}, 30_000);
});

/** A socket's frames as it was sent them, and the code it closes with. */
const heardOn = (response: Response) => {
	expect(response.status).toBe(101);
	const { webSocket: socket } = response;

	if (socket === null) {
		throw new Error("No socket.");
	}

	const frames: Array<string> = [];
	let code: number | undefined;
	socket.addEventListener("message", ({ data }) => {
		frames.push(String(data));
	});
	socket.addEventListener("close", (event) => {
		({ code } = event);
	});
	socket.accept();

	return { socket, frames, closed: () => code };
};

/** The ticket a request is answered with, offered on the event socket as a browser offers it. */
const offered = async (response: Response, edge: Edge) => {
	expect(response.status).toBe(201);
	const { ticket }: { readonly ticket: string } = await response.json();

	return fetchEdge(
		`${BASE}/events`,
		{
			headers: {
				Upgrade: "websocket",
				"Sec-WebSocket-Protocol": `${EVENTS_PROTOCOL}, ${TICKET_PROTOCOL_PREFIX}${ticket}`,
			},
		},
		edge,
	);
};

/** A review of Ada's with a diagram, which its room holds. */
const reviewed = async (caller: Caller): Promise<string> => {
	const outcome = await core().requestReview(
		caller,
		{
			title: "The design",
			content: [{ type: "diagram", syntax: "mermaid", source: "flowchart LR\n  a --> b" }],
			project: "run-out",
		},
		undefined,
		undefined,
		undefined,
	);

	if (outcome.outcome !== "started") {
		throw new Error(`The review was ${outcome.outcome}.`);
	}

	return outcome.askId;
};

/** The frame that edits the diagram of a review (`reviewed`) at `rev`, saying `says`. */
const edit = (rev: number, says: string) =>
	JSON.stringify({
		v: 1,
		t: "edit",
		at: { version: 1, block: 1, rev },
		changes: [{ from: 0, to: 0, insert: " " }],
		says,
	});

describe("a socket open as the credential it was opened with runs out", () => {
	it.each([
		["opened with a ticket", true],
		["opened with the credential itself", false],
	] as const)(
		"%s, a feed hears what changes before then and nothing after, and is closed",
		async (_, ticketed) => {
			const { token, caller } = workspace();
			const { edge, over } = lasting(3000);
			const headers = { Authorization: `Bearer ${token("ada", "person")}` };

			const open = async (feed: string) =>
				heardOn(
					ticketed
						? await offered(
								await fetchEdge(
									`${BASE}/events/tickets?feed=${feed}`,
									{ method: "POST", headers },
									edge,
								),
								edge,
							)
						: await fetchEdge(
								`${BASE}/events?feed=${feed}`,
								{ headers: { ...headers, Upgrade: "websocket" } },
								edge,
							),
				);

			const own = await open("own");
			const shared = await open("workspace");

			/** An ask of Ada's own, and one Bob shares with the whole workspace. */
			const raised = async () => {
				const hers = await asked(caller("ada"));
				const his = await asked(caller("bob"));

				ok(
					await core().Asks_setAudience(caller("bob"), {
						id: his,
						owner: "bob",
						workspace: true,
						groups: [],
						canDecide: false,
					}),
				);

				return { hers, his };
			};

			const before = await raised();
			await vi.waitFor(() => {
				expect(own.frames.some((frame) => frame.includes(before.hers))).toBe(true);
				expect(shared.frames.some((frame) => frame.includes(before.his))).toBe(true);
			}, 10_000);

			await over();
			const after = await raised();
			// Once a feed opened since has heard them, both were told wherever they went.
			const since = lasting(60_000);

			const hears = heardOn(
				await fetchEdge(
					`${BASE}/events?feed=workspace`,
					{ headers: { ...headers, Upgrade: "websocket" } },
					since.edge,
				),
			);

			await vi.waitFor(
				() => expect(hears.frames.some((frame) => frame.includes(after.his))).toBe(true),
				10_000,
			);
			await vi.waitFor(() => expect([own.closed(), shared.closed()]).toEqual([4002, 4002]), 15_000);
			expect(own.frames.filter((frame) => frame.includes(after.hers))).toEqual([]);
			expect(shared.frames.filter((frame) => frame.includes(after.his))).toEqual([]);
			hears.socket.close();
		},
		40_000,
	);

	it("is closed though nothing changes, and hears no edit made in a thread's room, nor has one of its own taken", async () => {
		const { token, caller } = workspace();
		const askId = await reviewed(caller("ada"));
		const { edge, over } = lasting(3000);
		const since = lasting(60_000);
		const headers = { Authorization: `Bearer ${token("ada", "person")}` };

		const enter = async (through: Edge) => {
			const room = heardOn(
				await offered(
					await fetchEdge(
						`${BASE}/asks/${askId}/room?owner=ada`,
						{ method: "POST", headers },
						through,
					),
					through,
				),
			);

			await vi.waitFor(
				() => expect(room.frames.some((frame) => frame.includes(`"t":"admitted"`))).toBe(true),
				10_000,
			);

			return room;
		};

		const ending = await enter(edge);
		const going = await enter(since.edge);
		ending.socket.send(edit(0, "in time"));
		await vi.waitFor(
			() => expect(going.frames.some((frame) => frame.includes("in time"))).toBe(true),
			10_000,
		);

		await over();

		try {
			ending.socket.send(edit(1, "too late"));
		} catch {
			// Its end has closed it already, and a closed socket takes nothing.
		}

		going.socket.send(edit(1, "by someone still there"));
		await vi.waitFor(
			() =>
				expect(going.frames.some((frame) => frame.includes("by someone still there"))).toBe(true),
			10_000,
		);
		await vi.waitFor(() => expect(ending.closed()).toBe(4002), 15_000);
		expect(going.frames.filter((frame) => frame.includes("too late"))).toEqual([]);
		expect(ending.frames.filter((frame) => frame.includes("by someone still there"))).toEqual([]);
		going.socket.close();
	}, 40_000);

	it("is closed by a token's own end, behind the gate that takes a login's tokens, as a fresh feed is refused", async () => {
		const { space, caller } = workspace();
		const { edge, token } = await jwtDeployment();
		const person = await token({ workspace: space, kind: "person" }, "ada", "4s");

		const open = () =>
			fetchEdge(
				`${BASE}/events?feed=workspace`,
				{ headers: { Authorization: `Bearer ${person}`, Upgrade: "websocket" } },
				edge,
			);

		const shared = async () => {
			const id = await asked(caller("bob"));

			ok(
				await core().Asks_setAudience(caller("bob"), {
					id,
					owner: "bob",
					workspace: true,
					groups: [],
					canDecide: false,
				}),
			);

			return id;
		};

		const before = await shared();
		const feed = heardOn(await open());
		await vi.waitFor(
			() => expect(feed.frames.some((frame) => frame.includes(before))).toBe(true),
			3000,
		);
		await vi.waitFor(async () => expect((await open()).status).toBe(401), {
			timeout: 10_000,
			interval: 200,
		});
		const after = await shared();
		await vi.waitFor(() => expect(feed.closed()).toBe(4002), 10_000);
		expect(feed.frames.filter((frame) => frame.includes(after))).toEqual([]);
	}, 30_000);

	it("is told with its ticket how long it lasts, in whole seconds and never more than there are, and nothing where it has no end", async () => {
		const { token, caller } = workspace();
		const askId = await reviewed(caller("ada"));
		const headers = { Authorization: `Bearer ${token("ada", "person")}` };

		const told = async (edge: Edge) =>
			Promise.all(
				[
					"/events/tickets?feed=own",
					"/events/tickets?feed=workspace",
					`/asks/${askId}/room?owner=ada`,
				].map(async (path) => {
					const answer = await fetchEdge(`${BASE}${path}`, { method: "POST", headers }, edge);
					expect(answer.status).toBe(201);

					return answer.headers.get(SOCKET_LASTS_HEADER);
				}),
			);

		for (const lasts of await told(lasting(90_000).edge)) {
			expect(lasts).toMatch(/^\d+$/);
			expect(Number(lasts)).toBeLessThan(90);
			expect(Number(lasts)).toBeGreaterThan(60);
		}

		expect(await told(lasting(Number.POSITIVE_INFINITY).edge)).toEqual([null, null, null]);
	});

	it("is opened, both feeds, for a credential that lasts past the last moment a store's alarm takes, and the stores answer after", async () => {
		const { token } = workspace();
		const headers = { Authorization: `Bearer ${token("ada", "person")}` };
		// Until 2286, as a sign-in that writes "never" as `exp: 9999999999` lets someone in.
		const { edge } = lasting(9_999_999_999_000 - Date.now());

		const feed = async (name: string) => {
			const ticket = await fetchEdge(
				`${BASE}/events/tickets?feed=${name}`,
				{ method: "POST", headers },
				edge,
			);

			expect(ticket.headers.get(SOCKET_LASTS_HEADER)).toMatch(/^\d+$/);

			return heardOn(await offered(ticket, edge));
		};

		const own = await feed("own");
		const theirs = await feed("workspace");
		await vi.waitFor(
			() => expect([own, theirs].map(({ frames }) => frames.length > 0)).toEqual([true, true]),
			3000,
		);

		expect((await fetchEdge(`${BASE}/asks`, { headers }, edge)).status).toBe(200);
		own.socket.close();
		theirs.socket.close();
	});

	it("is told how long it lasts in plain digits, however far off its end", async () => {
		const { token } = workspace();
		const headers = { Authorization: `Bearer ${token("ada", "person")}` };
		// Five times 10^21 seconds, which `String` writes as `5e+21`.
		const { edge } = lasting(5e24);

		const ticket = await fetchEdge(
			`${BASE}/events/tickets?feed=own`,
			{ method: "POST", headers },
			edge,
		);

		expect(ticket.status).toBe(201);
		const lasts = ticket.headers.get(SOCKET_LASTS_HEADER);
		expect(lasts).toMatch(/^\d{22}$/);
	});
});
