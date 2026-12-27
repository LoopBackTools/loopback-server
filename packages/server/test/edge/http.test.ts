import { COMMIT, VERSION } from "../../src/log/generated/version.gen.ts";
import {
	agentRefusal,
	ALLOW,
	allowsCall,
	BUILD_HEADER,
	RELOAD_CODE,
	REVISION_HEADER,
	searchLines,
	searchWords,
	splitWords,
	toolCallParts,
} from "@loopbacktools/contract";
import type { Ask, Group, Reply, Snapshot, UploadTicket } from "@loopbacktools/contract";
import { openApiDocument } from "@loopbacktools/contract/document";
import {
	Ask as AskSchema,
	REVISION,
	Snapshot as SnapshotSchema,
	Whoami,
} from "@loopbacktools/contract/schema";
import {
	createExecutionContext,
	listDurableObjectIds,
	runInDurableObject,
	waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Effect, Predicate, Schema } from "effect";
import { Context } from "hono";
import { describe, expect, it, vi } from "vitest";
import packageJson from "../../package.json" with { type: "json" };
import { NO_DECISION } from "../../src/core/hooks.ts";
import { handlersFor } from "../../src/edge/handlers.ts";
import {
	APP_INBOX,
	budgetsFor,
	jwtGate,
	rpcOf,
	unwrapTicket,
	uploadPath,
} from "../../src/edge/index.ts";
import type { Admitted, Gate } from "../../src/edge/index.ts";
import { OPERATIONS } from "../../src/rpc/index.ts";
import type { Caller, Operation } from "../../src/rpc/index.ts";
import { drain, personStores, personStub, workspaceStub } from "../core/stores.ts";
import { PORTS, TEST_BUDGETS } from "./deployment.ts";
import { createDpopKey, dpopProof, keysOffP256, withoutCurve } from "./dpop.ts";
import {
	api,
	AUDIENCE,
	BASE,
	callTool,
	connect,
	core,
	counted,
	deploy,
	fetchEdge,
	ISSUER,
	json,
	jwtDeployment,
	opened,
	ORIGIN,
	OWNER,
	question,
	reply,
	ownerRef,
	roomOf,
	rpc,
	workspaceRef,
	textOf,
	TOKENS,
	withoutMeta,
} from "./helpers.ts";
import { issuedUpload, ok } from "../core/answered.ts";
import type { Json, JsonObject } from "../json.ts";

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

const audience = (groups: number) => ({
	workspace: false,
	groups: Array.from({ length: groups }, (_, index) => `group${String(index).padStart(5, "0")}`),
	canDecide: false,
});

const registry = () =>
	runInDurableObject(workspaceStub("default"), (_object, state) =>
		state.storage.sql
			.exec<{ person: string }>("SELECT person FROM people ORDER BY person")
			.toArray()
			.map((row) => row.person),
	);

const stores = async () => (await listDurableObjectIds(personStores())).length;

const ids = async (query: string) => {
	const response = await api(`/asks?${query}`);
	expect(response.status, query).toBe(200);
	const page: { items: Array<Ask>; nextBefore?: string } = await response.json();

	return page.items.map((item) => item.id).toSorted();
};

describe("the API", () => {
	it("serves the snapshot an inbox starts from", async () => {
		const askId = await question("Snapshot me?");
		const response = await api("/snapshot");
		expect(response.status).toBe(200);
		expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
		const snapshot: { open: Array<Ask> } = await response.json();
		expect(snapshot.open.map((open) => open.id)).toContain(askId);
	});

	it("answers 400 for a note's place the contract refuses, 422 for one that doesn't fit the review", async () => {
		const review = await core().requestReview(
			OWNER,
			{ title: "Place me", content: [{ type: "markdown", text: "Prose." }], project: "edge-test" },
			undefined,
			undefined,
			undefined,
		);

		if (review.outcome !== "started") {
			throw new Error(review.outcome);
		}

		const noteOn = (on: JsonObject) =>
			api(
				`/asks/${review.askId}/reply?owner=owner`,
				json({ outcome: "changes_requested", version: 1, notes: [{ on, text: "Here?" }] }),
			);

		for (const on of [
			{ block: "masthead" },
			{ turn: 0 },
			{ turn: 1, lines: { start: 1, end: 1 } },
			{ block: 1, turn: 1 },
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one note's place after another, each refused before the next is sent
			const refused = await noteOn(on);
			expect(refused.status, JSON.stringify(on)).toBe(400);
			// oxlint-disable-next-line no-await-in-loop -- reads the answer just given
			expect(await refused.json()).toMatchObject({ code: "request.invalid" });
		}

		for (const on of [{ block: 2 }, { block: 1, quote: "Poetry." }, { block: "summary" }]) {
			// oxlint-disable-next-line no-await-in-loop -- one note's place after another, each refused before the next is sent
			const misfit = await noteOn(on);
			expect(misfit.status, JSON.stringify(on)).toBe(422);
			// oxlint-disable-next-line no-await-in-loop -- reads the answer just given
			expect(await misfit.json()).toMatchObject({ code: "reply.invalid" });
		}
	});

	it("takes a reply, once", async () => {
		const askId = await question("Reply to me?");

		const replied = await reply(askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Yes"] }],
		});

		expect(replied.status).toBe(200);
		expect(await replied.json()).toMatchObject({ id: askId, status: "closed" });
		const again = await reply(askId, { outcome: "dismissed" });
		expect(again.status).toBe(409);
		expect(await again.json()).toMatchObject({ code: "ask.closed" });
	});

	it("answers 422 for a reply that does not fit, 400 for one the contract refuses", async () => {
		const askId = await question("Fit me?");

		const misfit = await api(
			`/asks/${askId}/reply?owner=owner`,
			json({ outcome: "approved", version: 1 }),
		);

		expect(misfit.status).toBe(422);
		expect(await misfit.json()).toMatchObject({ code: "reply.invalid" });
		const malformed = await api(`/asks/${askId}/reply?owner=owner`, json({ outcome: "maybe" }));
		expect(malformed.status).toBe(400);
		expect(await malformed.json()).toMatchObject({ code: "request.invalid" });

		const extra = await api(
			`/asks/${askId}/reply?owner=owner`,
			json({ outcome: "dismissed", why: "no" }),
		);

		expect(extra.status).toBe(400);
	});

	it("answers 404 for an ask that does not exist, and for a route, and 400 for one naming no owner", async () => {
		expect((await api("/asks/nope?owner=owner")).status).toBe(404);
		const ownerless = await api("/asks/nope");
		expect(ownerless.status).toBe(400);
		expect(await ownerless.json()).toMatchObject({ code: "request.invalid" });
		expect((await reply("nope", { outcome: "dismissed" })).status).toBe(404);
		const route = await api("/nowhere");
		expect(route.status).toBe(404);
		expect(await route.json()).toMatchObject({ code: "not_found" });
	});

	it("makes, fills, lists and removes a group, within the contract's limits", async () => {
		const created = await api("/groups", json({ name: "Backend" }));
		expect(created.status).toBe(201);
		const group: Group = await created.json();
		expect(group).toEqual({
			id: expect.stringMatching(/^[a-z2-7]{10}$/),
			name: "Backend",
			members: [],
		});
		const renamed = await api(`/groups/${group.id}`, json({ name: "Platform" }, "PUT"));
		expect(renamed.status).toBe(200);
		expect(await renamed.json()).toEqual({ ...group, name: "Platform" });

		const filled = await api(
			`/groups/${group.id}/members`,
			json({ members: ["owner", "ada"] }, "PUT"),
		);

		expect(filled.status).toBe(200);
		const platform = { id: group.id, name: "Platform", members: ["ada", "owner"] };
		expect(await filled.json()).toEqual(platform);
		// Anyone in the workspace lists them, as either of their credentials.
		const listed = await api("/groups", { token: TOKENS.ada.agents });
		expect(listed.status).toBe(200);
		expect((await listed.json<{ groups: Array<Group> }>()).groups).toContainEqual(platform);
		const tooLong = "x".repeat(81);
		const many = Array.from({ length: 1001 }, (_, index) => `person-${index}`);

		for (const [path, init] of [
			["/groups", json({ name: "" })],
			["/groups", json({ name: tooLong })],
			[`/groups/${group.id}`, json({ name: tooLong }, "PUT")],
			[`/groups/${group.id}/members`, json({ members: many }, "PUT")],
			[`/groups/${group.id}/members`, json({ members: ["ada", ""] }, "PUT")],
			[`/groups/${group.id}/members`, json({ members: ["x".repeat(257)] }, "PUT")],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const refused = await api(path, init);
			expect(refused.status, `${init.method} ${path}`).toBe(400);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await refused.json()).toMatchObject({ code: "request.invalid" });
		}

		// A person's id is 1 to 256 characters.
		const longest = "x".repeat(256);
		const atMost = await api(`/groups/${group.id}/members`, json({ members: [longest] }, "PUT"));
		expect(atMost.status).toBe(200);
		expect(await atMost.json()).toMatchObject({ members: [longest] });
		const removed = await api(`/groups/${group.id}`, { method: "DELETE" });
		expect(removed.status).toBe(204);
		expect(await removed.text()).toBe("");
		const gone = await api(`/groups/${group.id}`, { method: "DELETE" });
		expect(gone.status).toBe(404);
		expect(await gone.json()).toEqual({ code: "not_found", message: `No group ${group.id}.` });
	});

	it("refuses an audience of more than a hundred groups at the route, as the contract says", async () => {
		const askId = await question("Shared with too many?");

		const tooMany = await api(`/asks/${askId}/audience?owner=owner`, json(audience(101), "PUT"));
		expect(tooMany.status).toBe(400);
		expect(await tooMany.json()).toMatchObject({ code: "request.invalid" });
		// A hundred pass the route, and the core finds no such groups.
		const unknown = await api(`/asks/${askId}/audience?owner=owner`, json(audience(100), "PUT"));
		expect(unknown.status).toBe(422);
		expect(await unknown.json()).toMatchObject({ code: "audience.unknown_group" });
	});

	it("pages back through closed asks", async () => {
		for (const text of ["One?", "Two?", "Three?"]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await reply(await question(text), { outcome: "dismissed" });
		}

		const page: { items: Array<Ask>; nextBefore?: string } = await (
			await api("/asks?open=false&limit=2")
		).json();

		expect(page.items).toHaveLength(2);
		expect(page.items.map((item) => item.status)).toEqual(["closed", "closed"]);
		expect(page.nextBefore).toBeDefined();

		const next: { items: Array<Ask> } = await (
			await api(`/asks?open=false&limit=2&before=${encodeURIComponent(page.nextBefore ?? "")}`)
		).json();

		expect(next.items.map((item) => item.id)).not.toContain(page.items[0]?.id);
	});

	it("answers an owner no one in the workspace is as no ask, and makes no store for them", async () => {
		const askId = await question("Whose is this?");

		const before = { people: await registry(), stores: await stores() };
		expect(before.people).not.toContain("nobody");

		for (const owner of ["nobody", ""]) {
			const query = `owner=${owner}`;
			// An agent's credential reads asks and files.
			const agents = TOKENS.ada.agents;
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect((await api(`/asks/${askId}?${query}`, { token: agents })).status, query).toBe(404);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect((await api(`/files/nofile00?${query}`, { token: agents })).status, query).toBe(404);
			// The person's own credential answers and marks them too.
			const person = TOKENS.ada.inbox;

			for (const [path, init] of [
				[`/asks/${askId}?${query}`, {}],
				[`/asks/${askId}/reply?${query}`, json({ outcome: "follow_up", question: "Who?" })],
				[`/asks/${askId}/archive?${query}`, { method: "POST" }],
				[`/files/nofile00?${query}`, {}],
			] as const) {
				// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
				expect((await api(path, { ...init, token: person })).status, path).toBe(404);
			}
		}

		expect({ people: await registry(), stores: await stores() }).toEqual(before);
	});

	it("refuses a final answer from someone an ask is shared with, whatever an older page sent of deciding", async () => {
		const ada = { ...OWNER, actor: { id: "ada", name: "ada" } };

		const asked = async (text: string, canDecide: boolean) => {
			const outcome = await core().askQuestion(
				ada,
				{
					questions: [{ question: text, options: [{ label: "Yes" }, { label: "No" }] }],
					project: "edge-test",
				},
				undefined,
				undefined,
				undefined,
			);

			if (outcome.outcome !== "started") {
				throw new Error(outcome.outcome);
			}

			const set = await core().Asks_setAudience(ada, {
				id: outcome.askId,
				owner: "ada",
				workspace: true,
				groups: [],
				canDecide,
			});

			expect(set.status).toBe(200);

			return outcome.askId;
		};

		const decides = await asked("Yours to decide?", true);
		const sees = await asked("Only to see?", false);
		await drain(personStub("default", "ada"), "relay");

		const answer: Reply = {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Yes"] }],
		};

		const refused = [
			await api(`/asks/${decides}/reply?owner=ada`, json(answer)),
			await api(`/asks/${sees}/reply?owner=ada`, json(answer)),
		];

		expect(refused.map(({ status }) => status)).toEqual([403, 403]);

		for (const response of refused) {
			// oxlint-disable-next-line no-await-in-loop -- each body is read in turn, as a failure should name the first of them
			expect(await response.json()).toMatchObject({ code: "ask.denied" });
		}

		// Unshared again, so no other test in this workspace lists them.
		for (const id of [decides, sees]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const set = await core().Asks_setAudience(ada, {
				id,
				owner: "ada",
				workspace: false,
				groups: [],
				canDecide: false,
			});

			expect(set.status).toBe(200);
		}

		await drain(personStub("default", "ada"), "relay");
	});

	it("lists a caller its own asks and those shared with it", async () => {
		const ada = { ...OWNER, actor: { id: "ada", name: "ada" } };

		const asked = await core().askQuestion(
			ada,
			{
				questions: [{ question: "Seen by everyone?" }],
				project: "edge-test",
			},
			undefined,
			undefined,
			undefined,
		);

		if (asked.outcome !== "started") {
			throw new Error(asked.outcome);
		}

		const share = async (workspace: boolean) => {
			const set = await core().Asks_setAudience(ada, {
				id: asked.askId,
				owner: "ada",
				workspace,
				groups: [],
				canDecide: false,
			});

			expect(set.status).toBe(200);
			await drain(personStub("default", "ada"), "relay");
		};

		await share(true);
		const mine = await question("And one of mine?");
		/** Every ask the caller is listed: the snapshot's, and the open list's pages. */
		const snapshot = await api("/snapshot");
		expect(snapshot.status).toBe(200);
		const { open, recent } = await snapshot.json<Snapshot>();
		const page = await api("/asks?open=true&limit=100");
		expect(page.status).toBe(200);
		const { items } = await page.json<{ items: Array<Ask> }>();

		for (const [list, asks] of Object.entries({ snapshot: [...open, ...recent], paged: items })) {
			expect(
				asks.map((ask) => ask.id),
				list,
			).toEqual(expect.arrayContaining([mine, asked.askId]));
		}

		// Unshared again, so no other test in this workspace lists it.
		await share(false);
	});

	it("reads a current caller's cursor as it is", async () => {
		for (const text of ["Cursor one?", "Cursor two?", "Cursor three?"]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await reply(await question(text), { outcome: "dismissed" });
		}

		const answer = await api("/asks?limit=2", {
			headers: { [REVISION_HEADER]: String(REVISION) },
		});

		expect(answer.status).toBe(200);
		const page: { nextBefore?: string } = await answer.json();
		expect(page.nextBefore).toMatch(/^\d+_.+$/);
	});

	it("searches asks by words, project and whether they're open", async () => {
		const marker = `marker${crypto.randomUUID().replaceAll("-", "")}`;
		const open = await question(`Is ${marker} still open?`);
		const closed = await question(`Was ${marker} settled?`);
		await reply(closed, { outcome: "dismissed" });

		expect(await ids(`query=${marker}`)).toEqual([open, closed].toSorted());
		expect(await ids(`query=${marker}&open=true`)).toEqual([open]);
		expect(await ids(`query=${marker}&open=false&project=edge-test`)).toEqual([closed]);
		expect(await ids(`query=${marker}&project=elsewhere`)).toEqual([]);
		const garbled = await api("/asks?open=maybe");
		expect(garbled.status).toBe(400);
		expect(await garbled.json()).toMatchObject({ code: "request.invalid" });
	});

	it("finds a permission prompt by a word the contract's searchWords gives for it, and reads its Allow as allowed by the same call again", async () => {
		const marker = `marker${crypto.randomUUID().replaceAll("-", "")}`;
		const why = `why${crypto.randomUUID().replaceAll("-", "")}`;

		const input = {
			tool: "Bash",
			input: JSON.stringify({ command: `echo ${marker}`, description: `Prints the ${why}` }),
			session: crypto.randomUUID(),
			cwd: "/Users/ada/edge-test",
		};

		const impatient = deploy({
			budgets: () => budgetsFor("free", { ...TEST_BUDGETS, waitMs: 300 }),
		});

		const first = await callTool("ask_permission", input, { edge: impatient, declare: false });

		expect(textOf(first.result ?? {})).toBe(NO_DECISION);

		const prompt = await opened(
			(open) => open.kind === "question" && open.permission?.input === input.input,
		);

		// The description is drawn on its own, and shown only in the prompt's context: searched for,
		// it is a word the index holds because searchWords gives it.
		expect(toolCallParts(input)).toMatchObject({
			command: `echo ${marker}`,
			description: `Prints the ${why}`,
		});
		const words = splitWords(searchLines(searchWords(prompt)).join("\n"));
		expect(words).toContain(why);
		expect(await ids(`query=${why}`)).toEqual([prompt.id]);

		const allowed: Reply = {
			outcome: "answered",
			version: prompt.version,
			answers: [{ question: "1", selected: [ALLOW] }],
		};

		expect(allowsCall(allowed)).toBe(true);
		expect((await reply(prompt.id, allowed)).status).toBe(200);
		const again = await callTool("ask_permission", input, { edge: impatient, declare: false });

		expect(textOf(again.result ?? {})).toBe(
			JSON.stringify({
				hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
			}),
		);
	});

	it("serves the document as built: the contract's, naming the server's release", async () => {
		const response = await api("/openapi.json", { token: null });
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toMatch(/^application\/json/);
		expect(await response.json()).toEqual({
			...openApiDocument,
			info: { ...openApiDocument.info, version: packageJson.version },
		});
	});

	it("refuses a request without a token with a plain challenge", async () => {
		const refused = await api("/whoami", { token: null });
		expect(refused.status).toBe(401);
		expect(refused.headers.get("WWW-Authenticate")).toBe('Bearer realm="loopback"');
		expect((await api("/whoami", { token: "f".repeat(64) })).status).toBe(401);
	});
});

/** The test Worker's deployment, with every core call it makes counted in `calls`. */
const counting = (calls: Array<string>) =>
	deploy({ meter: () => (metered) => counted(metered, calls) });

/** What each hook's ask is, by the tool that opens it. */
interface HookAsks {
	readonly [tool: string]: (ask: Ask) => boolean;
}

describe("an agent's credential", () => {
	/** What an agent's credential is told when it tries to answer for the person. */
	const NOT_A_PERSON = {
		code: "reply.not_a_person",
		message: "Only the person can answer an ask: this credential is an agent's.",
	};

	/** What an agent's credential is told when it tries to change the workspace's groups. */
	const NOT_A_PERSON_FOR_GROUPS = {
		code: "reply.not_a_person",
		message: "Only the person can change groups: this credential is an agent's.",
	};

	const NOT_A_PERSON_FOR_SETTINGS = {
		code: "reply.not_a_person",
		message: "Only the person can change their settings: this credential is an agent's.",
	};

	/** What an agent's credential is told when it tries to set an ask's audience. */
	const NOT_A_PERSON_FOR_AUDIENCE = {
		code: "reply.not_a_person",
		message: "Only the person can share an ask: this credential is an agent's.",
	};

	/** What an agent's credential is told when it asks for a pass into a thread's room. */
	const NOT_A_PERSON_FOR_ROOM = {
		code: "reply.not_a_person",
		message: "Only the person can join a thread's room: this credential is an agent's.",
	};

	/**
	 * Who may call each of the inbox's operations: only the person, or the person and their agents.
	 * Every operation is here, or this doesn't compile, so a new one is classified before it ships.
	 */
	const WHO_MAY = {
		Session_whoami: "either",
		EventTickets_issue: "either",
		// Joining a thread's room lets its holder edit there as the person: the person's alone.
		RoomTickets_issue: "person",
		Snapshots_read: "either",
		Asks_list: "either",
		Asks_read: "either",
		Asks_reply: "person",
		Asks_snooze: "person",
		Asks_wake: "person",
		Asks_archive: "person",
		Asks_unarchive: "person",
		// Setting an ask's audience changes who sees it: the person's alone.
		Asks_setAudience: "person",
		Files_read: "either",
		Settings_read: "either",
		Settings_update: "person",
		Groups_list: "either",
		// Changing who is in a group changes who sees what: the person's alone.
		Groups_create: "person",
		Groups_rename: "person",
		Groups_remove: "person",
		Groups_setMembers: "person",
		// The URL is the credential, whoever's token comes with it.
		Uploads_store: "either",
	} as const satisfies Record<Operation, "person" | "either">;

	/** A request for each operation, on an open ask and a closed one: its URL and how it's sent. */
	const REQUESTS = {
		Session_whoami: () => [`${BASE}/whoami`, {}],
		EventTickets_issue: () => [`${BASE}/events/tickets?feed=own`, { method: "POST" }],
		RoomTickets_issue: ({ open }) => [`${BASE}/asks/${open}/room?owner=owner`, { method: "POST" }],
		Snapshots_read: () => [`${BASE}/snapshot`, {}],
		Asks_list: () => [`${BASE}/asks?open=true`, {}],
		Asks_read: ({ open }) => [`${BASE}/asks/${open}?owner=owner`, {}],
		Asks_reply: ({ open }) => [
			`${BASE}/asks/${open}/reply?owner=owner`,
			json({ outcome: "dismissed" }),
		],
		Asks_snooze: ({ open }) => [
			`${BASE}/asks/${open}/snooze?owner=owner`,
			json({ until: new Date(Date.now() + 60 * 60 * 1000).toISOString() }),
		],
		Asks_wake: ({ open }) => [`${BASE}/asks/${open}/snooze?owner=owner`, { method: "DELETE" }],
		Asks_archive: ({ closed }) => [
			`${BASE}/asks/${closed}/archive?owner=owner`,
			{ method: "POST" },
		],
		Asks_unarchive: ({ closed }) => [
			`${BASE}/asks/${closed}/archive?owner=owner`,
			{ method: "DELETE" },
		],
		Asks_setAudience: ({ open }) => [
			`${BASE}/asks/${open}/audience?owner=owner`,
			json({ workspace: true, groups: [], canDecide: false }, "PUT"),
		],
		Files_read: () => [`${BASE}/files/missing`, {}],
		Settings_read: () => [`${BASE}/settings`, {}],
		Settings_update: () => [`${BASE}/settings`, json({ approvals: { codex: true } }, "PATCH")],
		Groups_list: () => [`${BASE}/groups`, {}],
		Groups_create: () => [`${BASE}/groups`, json({ name: "Backend" })],
		Groups_rename: () => [`${BASE}/groups/nogroup0000`, json({ name: "Platform" }, "PUT")],
		Groups_remove: () => [`${BASE}/groups/nogroup0000`, { method: "DELETE" }],
		Groups_setMembers: () => [
			`${BASE}/groups/nogroup0000/members`,
			json({ members: ["ada"] }, "PUT"),
		],
		Uploads_store: () => [
			`${ORIGIN}${uploadPath({ workspace: "default", storeRef: workspaceRef, token: "not-a-ticket" })}`,
			{ method: "PUT", body: png, headers: { "Content-Type": "image/png" } },
		],
	} satisfies {
		readonly [Op in Operation]: (asks: {
			readonly open: string;
			readonly closed: string;
		}) => readonly [url: string, init: RequestInit];
	};

	it("is refused, with 403 reply.not_a_person before the core hears of it, every operation only the person may call, and no other", async () => {
		const open = await question("Answer me as the person only?");
		const closed = await question("Archive me as the person only?");
		expect((await reply(closed, { outcome: "dismissed" })).status).toBe(200);
		const personOnly = OPERATIONS.filter((operation) => WHO_MAY[operation] === "person");
		expect(personOnly).toEqual([
			"RoomTickets_issue",
			"Asks_reply",
			"Asks_snooze",
			"Asks_wake",
			"Asks_archive",
			"Asks_unarchive",
			"Asks_setAudience",
			"Settings_update",
			"Groups_create",
			"Groups_rename",
			"Groups_remove",
			"Groups_setMembers",
		]);
		const heard = [];

		for (const operation of OPERATIONS) {
			const [url, init]: readonly [string, RequestInit] = REQUESTS[operation]({ open, closed });
			const headers = new Headers(init.headers);
			headers.set("Authorization", `Bearer ${TOKENS.owner.agents}`);
			const calls: Array<string> = [];
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const answered = await fetchEdge(url, { ...init, headers }, counting(calls));
			const refused = answered.status === 403;
			heard.push(
				refused
					? // oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
						{ operation, refused, body: await answered.json(), reachedCore: calls.length > 0 }
					: { operation, refused },
			);
		}

		// Each person-only operation refused before the core hears of it; every other let through.
		expect(heard).toEqual(
			OPERATIONS.map((operation) =>
				WHO_MAY[operation] === "person"
					? {
							operation,
							refused: true,
							body: operation.startsWith("Groups_")
								? NOT_A_PERSON_FOR_GROUPS
								: operation === "Settings_update"
									? NOT_A_PERSON_FOR_SETTINGS
									: operation === "Asks_setAudience"
										? NOT_A_PERSON_FOR_AUDIENCE
										: operation === "RoomTickets_issue"
											? NOT_A_PERSON_FOR_ROOM
											: NOT_A_PERSON,
							reachedCore: false,
						}
					: { operation, refused: false },
			),
		);
		expect((await core().Asks_read(OWNER, { id: open, owner: "owner" })).body).toMatchObject({
			status: "awaiting_human",
		});
	});

	it("is refused a reply with 403 reply.not_a_person, before the core hears of it, and the person's inbox is answered", async () => {
		const askId = await question("May I approve my own plan?");

		const answer: Reply = {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Yes"] }],
		};

		for (const token of [TOKENS.owner.agents, TOKENS.ada.agents]) {
			const calls: Array<string> = [];

			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const refused = await api(`/asks/${askId}/reply?owner=owner`, {
				...json(answer),
				token,
				edge: counting(calls),
			});

			expect(refused.status).toBe(403);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await refused.json()).toEqual(NOT_A_PERSON);
			expect(calls).toEqual([]);

			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const dismissing = await api(`/asks/${askId}/reply?owner=owner`, {
				...json({ outcome: "dismissed" }),
				token,
			});

			expect(dismissing.status).toBe(403);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await dismissing.json()).toEqual(NOT_A_PERSON);
		}

		expect((await core().Asks_read(OWNER, { id: askId, owner: "owner" })).body).toMatchObject({
			status: "awaiting_human",
		});
		const answered = await reply(askId, answer);
		expect(answered.status).toBe(200);
		expect(await answered.json()).toMatchObject({ id: askId, status: "closed" });
	});

	it("is refused snoozing, waking, archiving and unarchiving an ask, which the person's inbox may", async () => {
		const open = await question("Snooze me for the person?");
		const closed = await question("Archive me for the person?");
		expect((await reply(closed, { outcome: "dismissed" })).status).toBe(200);
		const until = new Date(Date.now() + 60 * 60 * 1000).toISOString();

		const moves: ReadonlyArray<readonly [string, RequestInit]> = [
			[`/asks/${open}/snooze?owner=owner`, json({ until })],
			[`/asks/${open}/snooze?owner=owner`, { method: "DELETE" }],
			[`/asks/${closed}/archive?owner=owner`, { method: "POST" }],
			[`/asks/${closed}/archive?owner=owner`, { method: "DELETE" }],
		];

		for (const [path, init] of moves) {
			const calls: Array<string> = [];

			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const refused = await api(path, {
				...init,
				token: TOKENS.owner.agents,
				edge: counting(calls),
			});

			expect(refused.status, `${init.method} ${path}`).toBe(403);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await refused.json()).toEqual(NOT_A_PERSON);
			expect(calls).toEqual([]);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect((await api(path, init)).status, `${init.method} ${path}`).toBe(200);
		}
	});

	it("says which credential made the call: the inbox token's is a person's, the agents token's an agent's", async () => {
		expect(await (await api("/whoami")).json()).toMatchObject({ credential: "person" });
		expect(await (await api("/whoami", { token: TOKENS.owner.agents })).json()).toMatchObject({
			credential: "agent",
		});
	});

	it("reads the inbox, follows it and reads its files, as the person's does", async () => {
		const askId = await question("Read me as an agent?");
		const asAgent = { token: TOKENS.owner.agents };
		const snapshot = await api("/snapshot", asAgent);
		expect(snapshot.status).toBe(200);
		expect((await snapshot.json<Snapshot>()).open.map((open) => open.id)).toContain(askId);
		expect((await api("/asks?open=true", asAgent)).status).toBe(200);
		expect(await (await api(`/asks/${askId}?owner=owner`, asAgent)).json()).toMatchObject({
			id: askId,
		});
		expect(await (await api("/whoami", asAgent)).json()).toEqual({
			...(await (await api("/whoami")).json<object>()),
			credential: "agent",
		});
		expect((await api("/events/tickets?feed=own", { ...asAgent, method: "POST" })).status).toBe(
			201,
		);
		const upload = issuedUpload(await core().createUpload(OWNER, "image/png"));

		const stored = await fetchEdge(
			`${ORIGIN}${uploadPath({ workspace: "default", storeRef: upload.storeRef, token: upload.token })}`,
			{ method: "PUT", body: png, headers: { "Content-Type": "image/png" } },
		);

		expect(stored.status).toBe(201);
		expect((await api(`/files/${upload.uploadId}?owner=owner`, asAgent)).status).toBe(200);
	});

	it("calls every agent tool over MCP", async () => {
		const asAgent = { token: TOKENS.owner.agents };
		const listed = await rpc("tools/list", {}, asAgent);
		expect(listed.error).toBeUndefined();

		// SAFETY: a `tools/list` result holds its tools as an array, each named.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the list is read as this shape: checking it would add a refusal the test doesn't make today
		const named = (listed.result?.["tools"] ?? []) as ReadonlyArray<{ readonly name: string }>;
		const tools = named.map((tool) => tool.name);

		const asking = `Called as an agent ${crypto.randomUUID()}?`;
		// The question ask_question opens, which the calls after it move on and close.
		let asked = "";
		// What the hooks' calls name, and the session they are from.
		const hooked = `As an agent ${crypto.randomUUID()}`;
		const session = crypto.randomUUID();

		const HOOK_ASKS: HookAsks = {
			review_plan: (ask) => ask.kind === "review" && ask.prompt.title === hooked,
			ask_permission: (ask) =>
				ask.kind === "question" && ask.prompt.questions[0]?.question === `Run "${hooked}"?`,
		};

		const calls: ReadonlyArray<readonly [string, () => JsonObject]> = [
			["ask_question", () => ({ questions: [{ question: asking }], project: "edge-test" })],
			[
				"request_review",
				() => ({
					title: "Review me as an agent",
					content: [{ type: "markdown", text: "Looks right?" }],
					project: "edge-test",
				}),
			],
			["request_action", () => ({ title: "Sign in as an agent", project: "edge-test" })],
			["send_update", () => ({ title: "Told as an agent", project: "edge-test" })],
			["update_ask", () => ({ askId: asked, blocking: "the release" })],
			["search_asks", () => ({ query: asking })],
			["read_ask", () => ({ askId: asked })],
			["open_inbox", () => ({})],
			["create_upload", () => ({ contentType: "image/png" })],
			[
				"submit_feedback",
				() => ({ message: "Called as an agent, to see it sent.", type: "other", impact: "none" }),
			],
			["close_ask", () => ({ askId: asked, reason: "Settled it in the code." })],
			[
				"review_plan",
				() => ({
					plan: `# ${hooked}\n\nOne step.`,
					planFile: "/p.md",
					session,
					cwd: "/w/edge-test",
				}),
			],
			[
				"ask_permission",
				() => ({ tool: "Bash", input: JSON.stringify({ command: hooked }), session, cwd: "/w" }),
			],
			// What the hooks say the terminal answered: here, a turn of a session with nothing open.
			["terminal_answered", () => ({ event: "turn", session: crypto.randomUUID() })],
			// The project the plugin's mod names a session's hook asks by.
			["session_project", () => ({ v: 1, session: crypto.randomUUID(), project: "edge-test" })],
			[
				"permission_denied",
				() => ({
					tool: "Bash",
					input: JSON.stringify({ command: hooked }),
					reason: "[Destructive or Unwanted Actions]",
					session,
					cwd: "/w/edge-test",
				}),
			],
		];

		expect(calls.map(([name]) => name).toSorted()).toEqual(tools.toSorted());
		const hookAnswers: Record<string, Json | undefined> = {};

		for (const [name, args] of calls) {
			const call = callTool(name, args(), asAgent);
			// A hook's call waits for the person, never as a task: they dismiss it, which decides nothing.
			const asks = HOOK_ASKS[name];

			if (asks !== undefined) {
				// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
				const dismissed = await reply((await opened(asks)).id, { outcome: "dismissed" });

				if (dismissed.status !== 200) {
					throw new Error(`${name}: ${dismissed.status}`);
				}
			}

			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const answer = await call;
			expect(answer.error, name).toBeUndefined();
			expect(answer.result?.["isError"], `${name}: ${JSON.stringify(answer.result)}`).toBeFalsy();

			if (asks !== undefined) {
				hookAnswers[name] = answer.result?.["content"];
			}

			if (name === "ask_question") {
				// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
				const askedQuestion = await opened(
					(open) => open.kind === "question" && open.prompt.questions[0]?.question === asking,
				);

				asked = askedQuestion.id;
			}
		}

		expect((await core().Asks_read(OWNER, { id: asked, owner: "owner" })).body).toMatchObject({
			status: "closed",
			blocking: "the release",
		});
		expect(hookAnswers).toEqual({
			review_plan: [{ type: "text", text: "{}" }],
			ask_permission: [{ type: "text", text: "{}" }],
		});

		// The person dismisses what the other tools opened, leaving the space as the test found it.
		for (const title of ["Review me as an agent", "Sign in as an agent", "Told as an agent"]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const ask = await opened((open) => "title" in open.prompt && open.prompt.title === title);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect((await reply(ask.id, { outcome: "dismissed" })).status).toBe(200);
		}

		// And the update the auto-mode hook's tool sent.
		const denied = await opened(
			(open) => open.kind === "update" && (open.prompt.body ?? "").includes(hooked),
		);

		expect((await reply(denied.id, { outcome: "dismissed" })).status).toBe(200);
	});
});

describe("caching", () => {
	it("lets public documents be cached, and nothing else", async () => {
		const jwt = await jwtDeployment();

		const answers = [
			["/api/v1/openapi.json", await api("/openapi.json", { token: null })],
			["/llms.txt", await fetchEdge(`${ORIGIN}/llms.txt`)],
			[
				"/.well-known/oauth-protected-resource",
				await fetchEdge(`${ORIGIN}/.well-known/oauth-protected-resource`, {}, jwt.edge),
			],
			[
				"/.well-known/oauth-protected-resource/mcp",
				await fetchEdge(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`, {}, jwt.edge),
			],
		] as const;

		for (const [path, answer] of answers) {
			expect(answer.status, path).toBe(200);
			expect(answer.headers.get("Cache-Control"), path).toBe("public, max-age=300");
		}

		const askId = await question("Cache me?");

		for (const answer of [
			await api("/whoami"),
			await api("/snapshot"),
			await api(`/asks/${askId}?owner=owner`),
			await api("/whoami", { token: null }),
			await api("/nowhere"),
			await api("/events"),
			await fetchEdge(`${ORIGIN}/.well-known/oauth-protected-resource`),
		]) {
			expect(answer.headers.get("Cache-Control"), answer.url).toBe("no-store");
		}
	});
});

describe("the version", () => {
	const later = { [REVISION_HEADER]: String(REVISION + 1) };

	it("is named on every answer, refusals included", async () => {
		const answers = [
			await api("/whoami"),
			await api("/whoami", { token: null }),
			await api("/nowhere"),
			await api("/whoami", { headers: later }),
		];

		expect(answers.map((answer) => answer.status)).toEqual([200, 401, 404, 409]);

		for (const answer of answers) {
			expect(answer.headers.get(REVISION_HEADER)).toBe(String(REVISION));
			expect(answer.headers.get(BUILD_HEADER)).toBe(env.CF_VERSION_METADATA.timestamp);
		}
	});

	it("refuses a client writing a later revision, which reloads, before anything runs", async () => {
		const askId = await question("Reply from the future?");

		const refused = await api(`/asks/${askId}/reply?owner=owner`, {
			...json({ outcome: "dismissed" }),
			headers: { "Content-Type": "application/json", ...later },
		});

		expect(refused.status).toBe(409);
		expect(await refused.json()).toMatchObject({ code: RELOAD_CODE });
		expect((await core().Asks_read(OWNER, { id: askId, owner: "owner" })).body).toMatchObject({
			status: "awaiting_human",
		});
	});

	it("refuses a client naming revision 1, 2 or 3 the same way, which reloads, before anything runs", async () => {
		const askId = await question("Reply from before the first revision?");

		for (const revision of ["1", "2", "3"]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const refused = await api(`/asks/${askId}/reply?owner=owner`, {
				...json({ outcome: "answered", selected: ["Yes"] }),
				headers: { "Content-Type": "application/json", [REVISION_HEADER]: revision },
			});

			expect(refused.status, revision).toBe(409);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await refused.json(), revision).toMatchObject({ code: RELOAD_CODE });
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const asked = await api("/whoami", { headers: { [REVISION_HEADER]: revision } });
			expect(asked.status, revision).toBe(409);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await asked.json(), revision).toMatchObject({ code: RELOAD_CODE });
		}

		expect((await core().Asks_read(OWNER, { id: askId, owner: "owner" })).body).toMatchObject({
			status: "awaiting_human",
		});
	});

	it("refuses an agent naming revision 3 over MCP, before anything runs", async () => {
		const refused = await fetchEdge(`${ORIGIN}/mcp`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${TOKENS.owner.agents}`,
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				[REVISION_HEADER]: "3",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		});

		expect(refused.status).toBe(409);
		expect(await refused.json()).toMatchObject({ code: RELOAD_CODE });
	});

	it("takes an agent's ask_question over MCP naming revision 4, and refuses it naming revision 3", async () => {
		const current = await connect({ revision: String(REVISION) });
		const text = "Ship revision 4 alone?";

		const call = current.callTool({
			name: "ask_question",
			arguments: { questions: [{ question: text }], project: "edge-test" },
		});

		const ask = await opened(
			(open) => open.kind === "question" && open.prompt.questions[0]?.question === text,
		);

		expect(ask).toMatchObject({ owner: "owner", status: "awaiting_human" });
		await reply(ask.id, { outcome: "dismissed" });
		expect((await call).isError).toBeFalsy();
		await current.close();
		await expect(connect({ revision: "3" })).rejects.toThrow();
	});

	it("GET /api/v1/version needs no auth, says no-store, wakes no store, and names the release and its commit", async () => {
		// A deployment whose every core is out of reach: an answer that needed one would fail.
		const reached: Array<string> = [];

		const edge = deploy({
			cores: () => ({
				of: (workspace) => {
					reached.push(workspace);
					throw new Error("No core is reached for the version.");
				},
			}),
		});

		for (const headers of [{}, { Authorization: "Bearer nobody's" }]) {
			// oxlint-disable-next-line no-await-in-loop -- one request at a time, so a failure names the headers it was sent with
			const answer = await fetchEdge(`${BASE}/version`, { headers }, edge);
			expect(answer.status, JSON.stringify(headers)).toBe(200);
			expect(answer.headers.get("Cache-Control")).toBe("no-store");
			expect(answer.headers.get(REVISION_HEADER)).toBe(String(REVISION));
			expect(answer.headers.get(BUILD_HEADER)).toBe(env.CF_VERSION_METADATA.timestamp);
			// oxlint-disable-next-line no-await-in-loop -- read as its request answers, above
			expect(await answer.json()).toEqual({
				revision: REVISION,
				build: env.CF_VERSION_METADATA.timestamp,
				server: VERSION,
				commit: COMMIT,
			});
		}

		expect(reached).toEqual([]);
	});

	it("is named to the core on every call, as the build of the edge it came through", async () => {
		const callers: Array<Caller> = [];

		const edge = deploy({
			cores: (bound) => ({
				of: () => {
					const target = rpcOf(bound.CORE);

					return new Proxy(target, {
						get(stub, name) {
							// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers, as an RPC stub answers any; no typed access names them all
							const value: unknown = Reflect.get(stub, name);

							if (name !== "Session_whoami" || !Predicate.isFunction(value)) {
								return value;
							}

							return (caller: Caller, input: Record<string, never>) => {
								callers.push(caller);

								return stub.Session_whoami(caller, input);
							};
						},
					});
				},
			}),
		});

		expect((await api("/whoami", { edge })).status).toBe(200);
		expect(callers).toEqual([
			expect.objectContaining({ edgeBuild: env.CF_VERSION_METADATA.timestamp }),
		]);
	});

	it("serves a client writing this revision, or naming none", async () => {
		for (const headers of [{ [REVISION_HEADER]: String(REVISION) }, {}]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const answer = await api("/whoami", { headers });
			expect(answer.status).toBe(200);
		}
	});

	it("refuses an answer in another shape than this revision's", async () => {
		const askId = await question("Answered in an old shape?");

		for (const revision of [undefined, String(REVISION)]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const refused = await api(`/asks/${askId}/reply?owner=owner`, {
				...json({ outcome: "answered", selected: ["Yes"] }),
				headers:
					revision === undefined
						? { "Content-Type": "application/json" }
						: { "Content-Type": "application/json", [REVISION_HEADER]: revision },
			});

			expect(refused.status, String(revision)).toBe(400);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await refused.json()).toMatchObject({ code: "request.invalid" });
		}
	});
});

describe("a core behind the edge", () => {
	it("answers 503 asking for a retry, after a few tries", async () => {
		const edge = deploy({ cores: () => ({ of: () => rpcOf(env.OLD_CORE) }) });
		const response = await api("/snapshot", { edge });
		expect(response.status).toBe(503);
		expect(response.headers.get("Retry-After")).toBe("5");
		expect(await response.json()).toMatchObject({ code: "core.retry_later" });
	}, 30_000);
});

const put = (path: string, body: BodyInit, type = "image/png") =>
	fetchEdge(`${ORIGIN}${path}`, { method: "PUT", body, headers: { "Content-Type": type } });

const at = (token: string, workspace = "default", space = ownerRef) =>
	uploadPath({ workspace, storeRef: space, token });

const ticket = async () => issuedUpload(await core().createUpload(OWNER, "image/png"));

describe("uploads", () => {
	it("hands an agent an address naming the workspace, which stores the image", async () => {
		const response = await api("/agent/uploads", json({ contentType: "image/png" }));
		expect(response.status).toBe(201);
		const issued: UploadTicket = await response.json();
		const token = issued.uploadUrl.split("/").at(-1) ?? "";
		expect(issued.uploadUrl).toBe(`${BASE}/uploads/default/${ownerRef}/${token}`);
		expect(issued.command).toContain(`'${issued.uploadUrl}'`);
		const stored = await put(new URL(issued.uploadUrl).pathname, png);
		expect(stored.status).toBe(201);
		expect(await stored.json()).toEqual({
			uploadId: issued.uploadId,
			contentType: "image/png",
			size: png.byteLength,
		});
	});

	it("has no address that names no workspace", async () => {
		const issued = await ticket();
		expect((await put(`/api/v1/uploads/${issued.storeRef}/${issued.token}`, png)).status).toBe(404);
		expect((await put(at(issued.token), png)).status).toBe(201);
	});

	it("stores an image once, without credentials, and serves it to the space", async () => {
		const issued = await ticket();
		const stored = await put(at(issued.token), png);
		expect(stored.status).toBe(201);
		expect(await stored.json()).toEqual({
			uploadId: issued.uploadId,
			contentType: "image/png",
			size: png.byteLength,
		});
		expect((await put(at(issued.token), png)).status).toBe(410);

		const file = await api(`/files/${issued.uploadId}?owner=owner`);
		expect(file.status).toBe(200);
		expect(file.headers.get("Content-Type")).toBe("image/png");
		expect(new Uint8Array(await file.arrayBuffer())).toEqual(png);
		expect((await api(`/files/${issued.uploadId}?owner=owner`, { token: null })).status).toBe(401);
	});

	it("refuses an image sent without its length, leaving the ticket for one that has it", async () => {
		const issued = await ticket();

		const unsized = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(png);
				controller.close();
			},
		});

		const response = await put(at(issued.token), unsized);
		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({ code: "upload.length_required" });
		expect((await put(at(issued.token), png)).status).toBe(201);
	});

	it("refuses the wrong type, an unknown ticket, and an unknown space", async () => {
		const issued = await ticket();
		const wrongType = await put(at(issued.token), png, "image/gif");
		expect(wrongType.status).toBe(422);
		expect(await wrongType.json()).toMatchObject({ code: "upload.rejected" });
		expect((await put(at("unknown"), png)).status).toBe(404);
		expect((await put(at(issued.token, "default", "f".repeat(64)), png)).status).toBe(404);
		expect((await put(at(issued.token, "default", "not-an-id"), png)).status).toBe(404);
	});

	it("refuses an image over the limit, leaving the ticket for one that fits", async () => {
		const issued = await ticket();
		expect((await put(at(issued.token), new Uint8Array(issued.maxBytes + 1))).status).toBe(413);
		expect((await put(at(issued.token), png)).status).toBe(201);
	});

	it("answers 404 for a file that was never stored", async () => {
		const issued = await ticket();
		expect((await api(`/files/${issued.uploadId}?owner=owner`)).status).toBe(404);
	});

	it("stores an image and serves it while R2 fails the first read of each call, logging no error", async () => {
		const edge = deploy({ cores: (bound) => ({ of: () => rpcOf(bound.FLAKY_FILES_CORE) }) });
		const issued = await ticket();
		const logged = vi.spyOn(console, "error");

		const stored = await fetchEdge(
			`${ORIGIN}${at(issued.token)}`,
			{
				method: "PUT",
				body: png,
				headers: { "Content-Type": "image/png", "Content-Length": String(png.byteLength) },
			},
			edge,
		);

		const file = await api(`/files/${issued.uploadId}?owner=owner`, { edge });
		const errors = logged.mock.calls.length;
		logged.mockRestore();
		expect(stored.status).toBe(201);
		expect(file.status).toBe(200);
		expect(file.headers.get("Content-Type")).toBe("image/png");
		expect(new Uint8Array(await file.arrayBuffer())).toEqual(png);
		expect(errors).toBe(0);
	});
});

describe("an agent over HTTP", () => {
	it("waits for the reply to its question, and hears what it means", async () => {
		const asked = api(
			"/agent/questions",
			json(
				{
					questions: [{ question: "Over HTTP?", options: [{ label: "Yes" }, { label: "No" }] }],
					project: "edge-test",
				},
				"PUT",
			),
		);

		const ask = await opened(
			(open) => open.kind === "question" && open.prompt.questions[0]?.question === "Over HTTP?",
		);

		await reply(ask.id, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Yes"] }],
		});
		const response = await asked;
		expect(response.status).toBe(200);
		// JSON over HTTP, for clients that parse: the reply, beside the text an MCP client is told.
		expect(response.headers.get("Content-Type")).toMatch(/^application\/json\b/);
		expect(await response.json()).toEqual({
			askId: ask.id,
			reply: { outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Yes"] }] },
			message: `Answered: question "Over HTTP?" (${ask.id}).\nQuestion 1: "Yes"`,
		});
	});

	it("waits for the person to do what it asked, and hears that it's done", async () => {
		const title = `Sign in to the dashboard ${crypto.randomUUID()}`;

		const asked = api(
			"/agent/actions",
			json({ title, steps: "Use the team account.", project: "edge-test" }, "PUT"),
		);

		const ask = await opened((open) => open.kind === "action" && open.prompt.title === title);
		expect(ask).toMatchObject({ version: 1, prompt: { steps: "Use the team account." } });
		const done = await reply(ask.id, { outcome: "done", version: 1, note: "signed in" });
		expect(done.status).toBe(200);
		expect(await done.json()).toMatchObject({ kind: "action", status: "closed" });
		const response = await asked;
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			askId: ask.id,
			reply: { outcome: "done", version: 1, note: "signed in" },
			message: `Done: action "${title}" (${ask.id}). They wrote: "signed in".`,
		});
	});

	it("tells the person something, hears at once that it was sent, and the person reads it", async () => {
		const title = `Finished the migration ${crypto.randomUUID()}`;
		const response = await api("/agent/updates", json({ title, project: "edge-test" }, "PUT"));
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toMatch(/^application\/json\b/);
		const ask = await opened((open) => open.kind === "update" && open.prompt.title === title);
		expect(ask).toMatchObject({ status: "awaiting_human", version: 1, prompt: { title } });
		expect(await response.json()).toEqual({
			askId: ask.id,
			reply: null,
			message: `Sent: update "${title}" (${ask.id}).`,
		});
		// A read names the version it read, as every final answer on a versioned ask does.
		const unversioned = await api(`/asks/${ask.id}/reply`, json({ outcome: "read" }));
		expect(unversioned.status).toBe(400);
		expect(await unversioned.json()).toMatchObject({ code: "request.invalid" });
		const read = await reply(ask.id, { outcome: "read", version: 1 });
		expect(read.status).toBe(200);
		expect(await read.json()).toMatchObject({ kind: "update", status: "closed" });
	});

	it("gets a reply that landed after its client left by calling again, which rejoins the ask", async () => {
		const text = `Still yours after leaving? ${crypto.randomUUID()}`;
		const body = { questions: [{ question: text }], project: "edge-test" };
		const leaving = new AbortController();

		// Through the test Worker's own fetch, so the runtime cancels the request when the client goes.
		const first = api("/agent/questions", { ...json(body, "PUT"), signal: leaving.signal }).then(
			() => "answered",
			() => "aborted",
		);

		const ask = await opened(
			(open) => open.kind === "question" && open.prompt.questions[0]?.question === text,
		);

		leaving.abort();
		expect(await first).toBe("aborted");
		// Well inside the wait's lap of TEST_BUDGETS.keepAliveMs, so no lap has found the client gone.
		expect(TEST_BUDGETS.keepAliveMs).toBe(1000);
		await new Promise((resolve) => {
			setTimeout(resolve, 100);
		});
		await reply(ask.id, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: [], text: "Here" }],
		});

		// Called again with the same arguments, on a deployment that waits five seconds at most: the
		// retry takes the reply on its wait's first look, which a loaded machine has taken over a
		// second to reach, and a retry that opened a second ask would say so inside the test's timeout.
		const again = await api("/agent/questions", {
			...json(body, "PUT"),
			edge: deploy({ budgets: () => budgetsFor("free", { waitMs: 5000, keepAliveMs: 1000 }) }),
		});

		expect(again.status).toBe(200);
		expect(await again.json()).toMatchObject({
			askId: ask.id,
			reply: { answers: [{ text: "Here" }] },
		});
		const snapshot = ok(await core().Snapshots_read(OWNER, {}));

		const asked = [...snapshot.body.open, ...snapshot.body.recent].filter(
			(each) => each.kind === "question" && each.prompt.questions[0]?.question === text,
		);

		expect(asked.map((each) => each.id)).toEqual([ask.id]);
	}, 20_000);

	it("is refused with the contract's status and code", async () => {
		const response = await api(
			"/agent/moves",
			json({ askId: "missing", message: "Hello?" }, "PUT"),
		);

		expect(response.status).toBe(404);
		expect(response.headers.get("Content-Type")).toMatch(/^application\/json\b/);
		expect(await response.json()).toEqual({ code: "not_found", message: 'No ask "missing".' });
		const closing = await api("/agent/closes", json({ askId: "missing", reason: "Gone." }, "PUT"));
		expect(closing.status).toBe(404);
		expect(await closing.json()).toEqual({ code: "not_found", message: 'No ask "missing".' });

		// What an MCP client is told as text alone is the problem's message here, beside its code.
		const unshown = await api(
			"/agent/reviews",
			json(
				{
					title: "A missing image",
					content: [{ type: "image", uploadId: "nope" }],
					project: "edge-test",
				},
				"PUT",
			),
		);

		expect(unshown.status).toBe(422);
		expect(unshown.headers.get("Content-Type")).toMatch(/^application\/json\b/);
		expect(await unshown.json()).toEqual({
			code: "content.invalid",
			message: 'No uploaded image "nope". Upload it with create_upload first.',
		});
	});

	it("changes an ask, so the person's answer to the version it replaced is refused with 409 ask.changed, and closes it", async () => {
		const askId = await question("Change me while they answer?");

		const changed = await api(
			"/agent/moves",
			json(
				{
					askId,
					questions: [
						{
							question: "Change me while they answer?",
							options: [{ label: "Yes" }, { label: "No" }, { label: "Later" }],
						},
					],
				},
				"PUT",
			),
		);

		expect(changed.status).toBe(200);
		expect(await changed.json()).toEqual({
			askId,
			reply: null,
			message: `Changed question "Change me while they answer?" (${askId}), now version 2. Still their move: their reply reaches the task or call waiting on this ask. If that call's wait ran out, make it again with its original arguments.`,
		});

		const stale = await reply(askId, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Yes"] }],
		});

		expect(stale.status).toBe(409);
		expect(await stale.json()).toEqual({
			code: "ask.changed",
			message:
				"This thread changed while you were answering. Read it again and answer what it asks now.",
		});

		const closed = await api(
			"/agent/closes",
			json({ askId, reason: "Settled another way." }, "PUT"),
		);

		expect(closed.status).toBe(200);
		expect(await closed.json()).toEqual({
			askId,
			reply: null,
			message: `Closed question "Change me while they answer?" (${askId}).`,
		});
		const again = await api("/agent/moves", json({ askId, message: "One more thing." }, "PUT"));
		expect(again.status).toBe(409);
		expect(await again.json()).toEqual({
			code: "ask.closed",
			message: "That ask is closed. Open a new ask for anything still to settle.",
		});
	});

	it("takes the person's answer to the version an agent's change made", async () => {
		const askId = await question("Answer the new version?");
		await core().updateAsk(OWNER, {
			askId,
			questions: [
				{ question: "Answer the new version?", options: [{ label: "Yes, now" }, { label: "No" }] },
			],
		});

		const fresh = await reply(askId, {
			outcome: "answered",
			version: 2,
			answers: [{ question: "1", selected: ["Yes, now"] }],
		});

		expect(fresh.status).toBe(200);
		expect(await fresh.json()).toMatchObject({ id: askId, status: "closed", version: 2 });
	});

	it("searches the person's asks, and reads one in full, as JSON with the words an agent reads", async () => {
		const marker = `marker${crypto.randomUUID().replaceAll("-", "")}`;
		const askId = await question(`Can ${marker} be found?`);
		const found = await api(`/agent/asks?query=${marker}`);
		expect(found.status).toBe(200);
		const body: { asks: Array<Ask>; message: string } = await found.json();
		expect(body.asks.map((each) => each.id)).toEqual([askId]);
		expect(body.message).toBe(
			`1 ask:\n${askId} · question · edge-test · open, their move · "Can ${marker} be found?"`,
		);

		const read = await api(`/agent/asks/${askId}`);
		expect(read.status).toBe(200);
		const whole: { ask: Ask; message: string } = await read.json();
		expect(whole.ask.id).toBe(askId);
		expect(whole.message.split("\n")[0]).toBe(
			`question "Can ${marker} be found?" (${askId}) · edge-test · version 1`,
		);

		const missing = await api("/agent/asks/missing");
		expect(missing.status).toBe(404);
		expect(await missing.json()).toEqual({ code: "not_found", message: 'No ask "missing".' });
	});

	it("reads a review's diagram as people edit it in its room: as working beside the words over HTTP, and the words alone over MCP", async () => {
		const source = "graph TD\n  a --> b\n";

		const review = await core().requestReview(
			OWNER,
			{
				title: "Edit me in the room",
				content: [{ type: "diagram", syntax: "mermaid", source }],
				project: "edge-test",
			},
			undefined,
			undefined,
			undefined,
		);

		if (review.outcome !== "started") {
			throw new Error(review.outcome);
		}

		const { askId } = review;

		// No room yet, so nothing is being edited.
		const before = await api(`/agent/asks/${askId}`);
		expect(before.status).toBe(200);
		expect(Object.keys(await before.json())).toEqual(["ask", "message"]);

		const room = await roomOf(askId);
		await room.edit(1, 0, source, `${source}  b --> c\n`);
		const during = await api(`/agent/asks/${askId}`);
		expect(during.status).toBe(200);
		const read: { ask: Ask; working?: unknown; message: string } = await during.json();
		expect(Object.keys(read)).toEqual(["ask", "working", "message"]);
		expect(read.working).toEqual([{ block: 1, rev: 1, source: `${source}  b --> c\n` }]);

		expect(
			read.message.endsWith(
				[
					"",
					"",
					"Being edited now, not sent yet: diagram 1 at rev 1, 1 edit:",
					"```diff\n@@ line 3 @@\n+  b --> c\n```",
					"Diagram 1 as it is now:",
					"```mermaid\ngraph TD\n  a --> b\n  b --> c\n```",
					"Their reply carries the diagram as they send it.",
				].join("\n"),
			),
		).toBe(true);

		const told = await callTool("read_ask", { askId });
		expect(told.result?.["structuredContent"]).toBeUndefined();
		expect(told.result?.["content"]).toEqual([{ type: "text", text: read.message }]);
		room.close();
	});

	it("refuses a search for more than fifty asks, or by more than 500 characters, as the contract's validator does", async () => {
		const refused = await api("/agent/asks?limit=51");
		expect(refused.status).toBe(400);
		expect(await refused.json()).toMatchObject({ code: "request.invalid" });
		expect((await api("/agent/asks?limit=50")).status).toBe(200);
		expect((await api("/agent/asks?limit=0")).status).toBe(400);

		for (const path of ["/agent/asks", "/asks"]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const long = await api(`${path}?query=${"x".repeat(501)}`);
			expect(long.status, path).toBe(400);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await long.json(), path).toMatchObject({ code: "request.invalid" });
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect((await api(`${path}?query=${"x".repeat(500)}`)).status, path).toBe(200);
		}
	});

	it("finds the person's inbox", async () => {
		const response = await api("/agent/inbox?askId=ask-1");
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toMatch(/^application\/json\b/);
		expect(await response.json()).toEqual({
			url: "https://loopback.test/w/default/asks/ask-1?owner=owner",
		});
	});

	it("hears no reply yet before its token runs out, however long the plan would wait", async () => {
		const expiring: Gate = {
			authenticate: () =>
				Effect.succeed<Admitted>({
					access: {
						workspace: "default",
						space: "default",
						actor: OWNER.actor,
						role: "owner",
						as: "agent",
					},
					expiresAt: Date.now() + 2000,
					freshUntil: "unbounded",
					claims: {},
				}),
			authorizationServers: Effect.succeed([]),
		};

		// The deployment's own budget would wait 10 s.
		expect(TEST_BUDGETS.waitMs).toBe(10_000);
		const started = Date.now();

		const answered = await api("/agent/questions", {
			...json(
				{ questions: [{ question: "Before the token runs out?" }], project: "edge-test" },
				"PUT",
			),
			edge: deploy({ gate: () => expiring }),
		});

		expect(Date.now() - started).toBeLessThan(8000);
		expect(answered.status).toBe(200);
		expect(await answered.json()).toMatchObject({
			reply: null,
			message: expect.stringMatching(/^No reply yet: question "Before the token runs out\?" /),
		});
	});
});

describe("a deployment's ports", () => {
	it("admit can turn a caller away, before the core is called", async () => {
		const calls: Array<string> = [];

		const edge = deploy({
			cores: (bound) => ({
				of: (workspace) => {
					calls.push(`of ${workspace}`);

					return counted(rpcOf(bound.CORE), calls);
				},
			}),
			admit: () => async () => ({ status: 429, code: "rate_limited", message: "Slow down." }),
		});

		const snapshot = await api("/snapshot", { edge });
		expect(snapshot.status).toBe(429);
		expect(await snapshot.json()).toEqual({ code: "rate_limited", message: "Slow down." });

		const events = await api("/events", {
			edge,
			headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": "loopback.v1" },
		});

		expect(events.status).toBe(429);

		// MCP serves the request, and answers the tool call with the refusal's words.
		const mcp = await callTool(
			"ask_question",
			{ questions: [{ question: "Admit me?" }], project: "t" },
			{ edge, declare: false },
		);

		expect(withoutMeta(mcp.result)).toEqual({
			resultType: "complete",
			isError: true,
			content: [
				{
					type: "text",
					text: agentRefusal({ code: "rate_limited", message: "Slow down." }),
				},
			],
		});
		expect(calls).toEqual([]);
	});

	it("admit lets a caller it answers nothing for through", async () => {
		const admitted: Array<string> = [];

		const edge = deploy({
			admit:
				() =>
				async ({ access }) => {
					admitted.push(access.actor.id);

					return undefined;
				},
		});

		expect((await api("/snapshot", { edge })).status).toBe(200);
		expect(admitted).toEqual(["owner"]);
	});

	it("meter sees each core call", async () => {
		const calls: Array<string> = [];
		const edge = deploy({ meter: () => (wrapped) => counted(wrapped, calls) });
		expect((await api("/snapshot", { edge })).status).toBe(200);
		expect(calls).toEqual(["Snapshots_read"]);
	});

	it("handlers are built once, not for each request", () => {
		const first = new Context(new Request(`${BASE}/snapshot`));
		const second = new Context(new Request(`${BASE}/whoami`));
		expect(handlersFor(first)).toBe(handlersFor(second));
	});

	it("reads each port once for an environment, and again for another", async () => {
		const reads: Array<string> = [];

		const edge = deploy({
			gate: (bound) => {
				reads.push("gate");

				return PORTS.gate(bound);
			},
			cores: (bound) => {
				reads.push("cores");

				return PORTS.cores(bound);
			},
			budgets: (bound) => {
				reads.push("budgets");

				return PORTS.budgets(bound);
			},
			inbox: (bound) => {
				reads.push("inbox");

				return PORTS.inbox(bound);
			},
		});

		for (const path of ["/whoami", "/snapshot", "/agent/inbox"]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect((await api(path, { edge })).status, path).toBe(200);
		}

		expect(reads).toEqual(["gate", "cores", "budgets", "inbox"]);
		const ctx = createExecutionContext();

		const another = await edge.fetch(
			new Request(`${BASE}/whoami`, { headers: { Authorization: `Bearer ${TOKENS.owner.inbox}` } }),
			{ ...env },
			ctx,
		);

		await waitOnExecutionContext(ctx);
		expect(another.status).toBe(200);
		expect(reads).toEqual([
			"gate",
			"cores",
			"budgets",
			"inbox",
			"gate",
			"cores",
			"budgets",
			"inbox",
		]);
	});
});

describe("the event ticket", () => {
	it("names the workspace", async () => {
		const response = await api("/events/tickets?feed=own", { method: "POST" });
		expect(response.status).toBe(201);
		const issued: { ticket: string } = await response.json();
		expect(issued.ticket.split(".")).toHaveLength(3);
		const wrapped = unwrapTicket(issued.ticket);
		expect(wrapped?.workspace).toBe("default");
		expect(wrapped?.ticket).toMatch(new RegExp(`^${ownerRef}\\.[^.]+$`));
	});

	it("names the store of the feed it opens, which a caller must name", async () => {
		const workspace = await api("/events/tickets?feed=workspace", { method: "POST" });
		expect(workspace.status).toBe(201);
		const issued: { ticket: string } = await workspace.json();
		expect(unwrapTicket(issued.ticket)?.ticket).toMatch(new RegExp(`^${workspaceRef}\\.[^.]+$`));
		const unnamed = await api("/events/tickets", { method: "POST" });
		expect(unnamed.status).toBe(400);
		expect(await unnamed.json()).toMatchObject({ code: "request.invalid" });
	});
});

/** Every place a decoded message was read as `unknown`, by path: none, for what this edge sends. */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- conflict: no-unknown-parameters refuses unknown for a value the walk recurses into, which is of any kind, as Object.values hands it on, and no declared type takes every one
const unknownsIn = <A>(value: A, path = "$"): Array<string> => {
	if (Array.isArray(value)) {
		return value.flatMap((item, index) => unknownsIn(item, `${path}[${index}]`));
	}

	// Arrays are walked above, so what's left to walk is an object.
	if (!Predicate.isObject(value)) {
		return [];
	}

	const record = value;
	const here = ["kind", "type", "outcome"].some((tag) => record[tag] === "unknown") ? [path] : [];

	return [
		...here,
		...Object.entries(record).flatMap(([key, inner]) => unknownsIn(inner, `${path}.${key}`)),
	];
};

describe("what the edge sends", () => {
	it("a reader decodes as what it is, at the contract's latest revision", async () => {
		const askId = await question("Read me?");
		await reply(askId, { outcome: "follow_up", question: "Which?" });

		const review = await core().requestReview(
			OWNER,
			{
				title: "Every block",
				summary: "Read in full.",
				content: [
					{ type: "markdown", text: "Prose." },
					{ type: "code", code: "const x = 1;", language: "ts", filename: "x.ts" },
					{ type: "diff", diff: "-a\n+b", filename: "a.txt" },
				],
				project: "edge-test",
			},
			undefined,
			undefined,
			undefined,
		);

		if (review.outcome !== "started") {
			throw new Error(review.outcome);
		}

		await reply(review.askId, {
			outcome: "changes_requested",
			version: 1,
			notes: [{ on: { block: 2, lines: { start: 1, end: 1 } }, text: "Why one?" }],
		});

		const snapshot = Schema.decodeUnknownSync(SnapshotSchema)(
			await (await api("/snapshot")).json(),
		);

		expect(new Set(snapshot.open.map((item) => item.kind))).toEqual(
			new Set(["question", "review"]),
		);
		expect(unknownsIn(snapshot)).toEqual([]);

		const one = Schema.decodeUnknownSync(AskSchema)(
			await (await api(`/asks/${review.askId}?owner=owner`)).json(),
		);

		expect(unknownsIn(one)).toEqual([]);
		expect(
			unknownsIn(Schema.decodeUnknownSync(Whoami)(await (await api("/whoami")).json())),
		).toEqual([]);
	});
});

describe("a JWT-gated deployment", () => {
	it("opens the space the token's claim names, as the person its subject names", async () => {
		const { edge, token } = await jwtDeployment();
		const response = await api("/whoami", { edge, token: await token() });
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			space: "acme",
			actor: { id: "person-1", name: "Ada" },
			role: "member",
			credential: "person",
		});
	});

	it("answers 503 asking for a retry while the login's key set is out of reach, warning of it, never paging", async () => {
		const { token } = await jwtDeployment();

		const edge = deploy({
			gate: () =>
				jwtGate({
					jwksUrl: `${ISSUER}/.well-known/jwks.json`,
					fetcher: { fetch: async () => new Response("down", { status: 503 }) },
					issuer: ISSUER,
					audience: AUDIENCE,
					spaceClaim: "workspace",
					as: () => "person",
				}),
		});

		const written: Array<{
			readonly level: string;
			readonly event: unknown;
			readonly reason?: unknown;
		}> = [];

		const spies = (["warn", "error"] as const).map((level) =>
			vi.spyOn(console, level).mockImplementation((...said: Array<unknown>) => {
				const [line] = said;
				written.push({
					level,
					event: Predicate.hasProperty(line, "event") ? line.event : line,
					reason: Predicate.hasProperty(line, "loopback.retry.reason")
						? line["loopback.retry.reason"]
						: undefined,
				});
			}),
		);

		const response = await api("/whoami", { edge, token: await token() }).finally(() => {
			for (const spy of spies) {
				spy.mockRestore();
			}
		});

		expect(response.status).toBe(503);
		expect(response.headers.get("Retry-After")).toBe("5");
		expect(await response.json()).toMatchObject({
			code: "core.retry_later",
			message: "This deployment's sign-in keys can't be read just now: try again in a moment.",
		});
		// The line names the key set as the reason, so it isn't taken for a core being updated.
		expect(written).toEqual([
			{
				level: "warn",
				event: "edge.retry_later",
				reason: "This deployment's sign-in keys can't be read just now: try again in a moment.",
			},
		]);
	});

	it("refuses a token without an exp, and one living longer than its most, letting one within it in", async () => {
		const { edge, token } = await jwtDeployment();
		const hourOn = Math.floor(Date.now() / 1000) + 3600;

		const statuses = {
			undated: (await api("/whoami", { edge, token: await token({}, "person-1", null) })).status,
			hourLong: (await api("/whoami", { edge, token: await token({}, "person-1", hourOn) })).status,
			fiveMinutes: (await api("/whoami", { edge, token: await token() })).status,
		};

		expect(statuses).toEqual({ undated: 401, hourLong: 401, fiveMinutes: 200 });
	});

	it("says an agent's JWT is an agent's credential", async () => {
		const { edge, token } = await jwtDeployment();
		const response = await api("/whoami", { edge, token: await token({ kind: "agent" }) });
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ credential: "agent" });
	});

	it("reads a person's workspace role apart from whether the token is theirs: an admin answers, an owner's agent doesn't", async () => {
		const { edge, token } = await jwtDeployment();
		const workspace = `roles-${crypto.randomUUID()}`;
		const admin = await token({ workspace, role: "admin" });
		const whoami = await api("/whoami", { edge, token: admin });
		expect(await whoami.json()).toEqual({
			space: workspace,
			actor: { id: "person-1", name: "Ada" },
			role: "admin",
			credential: "person",
		});

		const asked = await core().askQuestion(
			{ space: workspace, actor: { id: "person-1" }, role: "admin", freshUntil: "unbounded" },
			{ questions: [{ question: "Ship it on Friday?" }], project: "edge-test" },
			undefined,
			undefined,
			undefined,
		);

		if (asked.outcome !== "started") {
			throw new Error(asked.outcome);
		}

		const path = `/asks/${asked.askId}/reply?owner=person-1`;
		const ownersAgent = await token({ workspace, role: "owner", kind: "agent" });

		const refused = await api(path, {
			edge,
			token: ownersAgent,
			...json({ outcome: "dismissed" }),
		});

		expect(refused.status).toBe(403);
		const answered = await api(path, { edge, token: admin, ...json({ outcome: "dismissed" }) });
		expect(answered.status).toBe(200);
	});

	it("refuses a request without a token, pointing MCP clients at its resource metadata", async () => {
		const { edge } = await jwtDeployment();

		for (const response of [
			await api("/whoami", { edge, token: null }),
			await fetchEdge(
				AUDIENCE,
				{ method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
				edge,
			),
		]) {
			expect(response.status, response.url).toBe(401);
			expect(response.headers.get("WWW-Authenticate"), response.url).toBe(
				`Bearer realm="loopback", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
			);
		}
	});

	it("keeps each space's asks, files and events to the tokens that name it", async () => {
		const { edge, token } = await jwtDeployment();

		const acmeCaller: Caller = {
			space: "acme",
			actor: { id: "person-1" },
			role: "owner",
			freshUntil: "unbounded",
		};

		const asked = await core().askQuestion(
			acmeCaller,
			{
				questions: [{ question: "Only for acme?" }],
				project: "edge-test",
			},
			undefined,
			undefined,
			undefined,
		);

		if (asked.outcome !== "started") {
			throw new Error(asked.outcome);
		}

		const acme = await token({ workspace: "acme" });
		const globex = await token({ workspace: "globex" });
		const askedFor = `/asks/${asked.askId}?owner=person-1`;
		expect((await api(askedFor, { edge, token: acme })).status).toBe(200);
		expect((await api(askedFor, { edge, token: globex })).status).toBe(404);
		const snapshot: Snapshot = await (await api("/snapshot", { edge, token: globex })).json();
		expect(snapshot.open.map((item) => item.id)).not.toContain(asked.askId);

		const upload = issuedUpload(await core().createUpload(acmeCaller, "image/png"));

		const stored = await fetchEdge(
			`${ORIGIN}${uploadPath({ workspace: "acme", storeRef: upload.storeRef, token: upload.token })}`,
			{
				method: "PUT",
				body: png,
				// Called in-process, the request carries only the headers given; a client sends this one.
				headers: { "Content-Type": "image/png", "Content-Length": String(png.byteLength) },
			},
			edge,
		);

		expect(stored.status).toBe(201);
		const file = `/files/${upload.uploadId}?owner=person-1`;
		expect((await api(file, { edge, token: acme })).status).toBe(200);
		expect((await api(file, { edge, token: globex })).status).toBe(404);

		const socket = await api("/events?feed=own", {
			edge,
			token: globex,
			headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": "loopback.v1" },
		});

		expect(socket.status).toBe(101);

		const first = new Promise<string>((resolve) => {
			socket.webSocket?.addEventListener("message", (event) => resolve(String(event.data)), {
				once: true,
			});
		});

		socket.webSocket?.accept();
		const frame: { type: string; snapshot: Snapshot } = JSON.parse(await first);
		expect(frame.type).toBe("snapshot");
		expect(frame.snapshot.open.map((item) => item.id)).not.toContain(asked.askId);
		socket.webSocket?.close();
	});

	it("keeps each person's snooze and archive to them, over the routes", async () => {
		const { edge, token } = await jwtDeployment();
		const workspace = `marks-${crypto.randomUUID()}`;
		const ada = await token({ workspace }, "ada");
		const ben = await token({ workspace }, "ben");
		// An ask both read: Ada's, shared with everyone, which Ben reads through the workspace's store.
		const adaCaller = { ...OWNER, space: workspace, actor: { id: "ada", name: "ada" } };

		const agentAsked = await core().askQuestion(
			adaCaller,
			{
				questions: [{ question: "Snooze me?" }],
				project: "edge-test",
			},
			undefined,
			undefined,
			undefined,
		);

		if (agentAsked.outcome !== "started") {
			throw new Error(agentAsked.outcome);
		}

		const relayed = () => drain(personStub(workspace, "ada"), "relay");

		const set = await core().Asks_setAudience(adaCaller, {
			id: agentAsked.askId,
			owner: "ada",
			workspace: true,
			groups: [],
			canDecide: false,
		});

		expect(set.status).toBe(200);
		await relayed();
		const asked = { askId: agentAsked.askId };
		const path = `/asks/${asked.askId}`;
		const owned = "?owner=ada";
		const until = new Date(Date.now() + 60 * 60 * 1000).toISOString();

		const snoozed = await api(`${path}/snooze${owned}`, { edge, token: ada, ...json({ until }) });
		expect(snoozed.status).toBe(200);
		expect(await snoozed.json()).toMatchObject({ id: asked.askId, snoozedUntil: until });
		expect(await (await api(`${path}${owned}`, { edge, token: ada })).json()).toMatchObject({
			snoozedUntil: until,
		});
		expect(await (await api(`${path}${owned}`, { edge, token: ben })).json()).not.toHaveProperty(
			"snoozedUntil",
		);

		const past = await api(`${path}/snooze${owned}`, {
			edge,
			token: ada,
			...json({ until: new Date(Date.now() - 60 * 1000).toISOString() }),
		});

		expect(past.status).toBe(422);
		expect(await past.json()).toMatchObject({ code: "snooze.invalid" });

		const malformed = await api(`${path}/snooze${owned}`, {
			edge,
			token: ada,
			...json({ until: "tomorrow" }),
		});

		expect(malformed.status).toBe(400);
		const woken = await api(`${path}/snooze${owned}`, { edge, token: ada, method: "DELETE" });
		expect(woken.status).toBe(200);
		expect(await woken.json()).not.toHaveProperty("snoozedUntil");

		const early = await api(`${path}/archive${owned}`, { edge, token: ada, method: "POST" });
		expect(early.status).toBe(409);
		expect(await early.json()).toEqual({
			code: "ask.open",
			message: "Only a closed thread can be archived.",
		});

		const dismissed = await api(`${path}/reply${owned}`, {
			edge,
			token: ada,
			...json({ outcome: "dismissed" }),
		});

		expect(dismissed.status).toBe(200);
		await relayed();
		const archived = await api(`${path}/archive${owned}`, { edge, token: ada, method: "POST" });
		expect(archived.status).toBe(200);
		expect(await archived.json()).toMatchObject({
			status: "closed",
			archivedAt: expect.any(String),
		});

		const recentOf = async (as: string) =>
			(await (await api("/snapshot", { edge, token: as })).json<Snapshot>()).recent.map(
				(item) => item.id,
			);

		expect(await recentOf(ada)).not.toContain(asked.askId);
		expect(await recentOf(ben)).toContain(asked.askId);
		const unarchived = await api(`${path}/archive${owned}`, { edge, token: ada, method: "DELETE" });
		expect(unarchived.status).toBe(200);
		expect(await unarchived.json()).not.toHaveProperty("archivedAt");
		expect(await recentOf(ada)).toContain(asked.askId);
	});

	it("refuses a reply from a token the deployment reads as an agent's, and takes the person's", async () => {
		const { edge, token } = await jwtDeployment();
		const workspace = `roles-${crypto.randomUUID()}`;

		const asked = await core().askQuestion(
			{ space: workspace, actor: { id: "person-1" }, role: "member", freshUntil: "unbounded" },
			{ questions: [{ question: "Approve it myself?" }], project: "edge-test" },
			undefined,
			undefined,
			undefined,
		);

		if (asked.outcome !== "started") {
			throw new Error(asked.outcome);
		}

		const path = `/asks/${asked.askId}/reply?owner=person-1`;

		for (const kind of ["agent", undefined]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const refused = await api(path, {
				edge,
				// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
				token: await token({ workspace, kind }),
				...json({ outcome: "dismissed" }),
			});

			expect(refused.status, String(kind)).toBe(403);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await refused.json()).toEqual({
				code: "reply.not_a_person",
				message: "Only the person can answer an ask: this credential is an agent's.",
			});
		}

		const agent = await token({ workspace, kind: "agent" });
		expect((await api(`/asks/${asked.askId}?owner=person-1`, { edge, token: agent })).status).toBe(
			200,
		);

		const answered = await api(path, {
			edge,
			token: await token({ workspace }),
			...json({ outcome: "dismissed" }),
		});

		expect(answered.status).toBe(200);
	});

	it("admits a token bound to a device's key with its proof for the URL called, and answers one sent as Bearer with a DPoP challenge", async () => {
		const { edge, token } = await jwtDeployment();
		const device = await createDpopKey();
		const bound = await token({ cnf: { jkt: device.jkt } });
		const whoami = `${BASE}/whoami`;
		const proof = await dpopProof(device, { htm: "GET", htu: whoami, accessToken: bound });

		const admitted = await fetchEdge(
			whoami,
			{ headers: { Authorization: `DPoP ${bound}`, DPoP: proof } },
			edge,
		);

		expect(admitted.status).toBe(200);
		expect(await admitted.json()).toMatchObject({ actor: { id: "person-1", name: "Ada" } });

		// A POST whose URL carries a query, its proof naming the URL without it (RFC 9449 §4.2).
		const tickets = `${BASE}/events/tickets`;

		const issued = await fetchEdge(
			`${tickets}?feed=own`,
			{
				method: "POST",
				headers: {
					Authorization: `DPoP ${bound}`,
					DPoP: await dpopProof(device, { htm: "POST", htu: tickets, accessToken: bound }),
				},
			},
			edge,
		);

		expect(issued.status).toBe(201);

		const asBearer = await fetchEdge(
			whoami,
			{ headers: { Authorization: `Bearer ${bound}`, DPoP: proof } },
			edge,
		);

		expect(asBearer.status).toBe(401);
		expect(asBearer.headers.get("WWW-Authenticate")).toBe(
			'DPoP error="invalid_token", algs="ES256"',
		);
		expect(await asBearer.json()).toEqual({
			code: "auth.unauthorized",
			message: "The token is bound to a key: send it as `Authorization: DPoP`, with a DPoP proof.",
		});

		const elsewhere = await fetchEdge(
			whoami,
			{
				headers: {
					Authorization: `DPoP ${bound}`,
					DPoP: await dpopProof(device, {
						htm: "GET",
						htu: `${BASE}/snapshot`,
						accessToken: bound,
					}),
				},
			},
			edge,
		);

		expect(elsewhere.status).toBe(401);
		expect(elsewhere.headers.get("WWW-Authenticate")).toBe(
			'DPoP error="invalid_dpop_proof", algs="ES256"',
		);
		expect(await elsewhere.json()).toEqual({
			code: "auth.unauthorized",
			message: "The DPoP proof is for another URL.",
		});
	});

	it("answers a proof whose jwk is no point on P-256 401 invalid_dpop_proof, as the Workers runtime refuses to import it", async () => {
		const { edge, token } = await jwtDeployment();
		const device = await createDpopKey();
		const bound = await token({ cnf: { jkt: device.jkt } });
		const whoami = `${BASE}/whoami`;

		// The Workers runtime names its refusal of these `OperationError`, where Node says `DataError`.
		for (const [kind, jwk] of await keysOffP256()) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const refused = await fetchEdge(
				whoami,
				{
					headers: {
						Authorization: `DPoP ${bound}`,
						// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
						DPoP: await dpopProof(device, { htm: "GET", htu: whoami, accessToken: bound, jwk }),
					},
				},
				edge,
			);

			expect(refused.status, kind).toBe(401);
			expect(refused.headers.get("WWW-Authenticate"), kind).toBe(
				'DPoP error="invalid_dpop_proof", algs="ES256"',
			);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await refused.json(), kind).toEqual({
				code: "auth.unauthorized",
				message: "The DPoP proof is not valid.",
			});
		}
	});

	it("answers a proof whose jwk names no curve 401 invalid_dpop_proof, as jose refuses its thumbprint", async () => {
		const { edge, token } = await jwtDeployment();
		const device = await createDpopKey();
		const bound = await token({ cnf: { jkt: device.jkt } });
		const whoami = `${BASE}/whoami`;

		// The Workers runtime imports the key on the curve ES256 names, and the device's signature
		// verifies: jose then refuses to take a thumbprint of a key without its `crv`.
		const refused = await fetchEdge(
			whoami,
			{
				headers: {
					Authorization: `DPoP ${bound}`,
					DPoP: await dpopProof(device, {
						htm: "GET",
						htu: whoami,
						accessToken: bound,
						jwk: withoutCurve(device.publicJwk),
					}),
				},
			},
			edge,
		);

		expect(refused.status).toBe(401);
		expect(refused.headers.get("WWW-Authenticate")).toBe(
			'DPoP error="invalid_dpop_proof", algs="ES256"',
		);
		expect(await refused.json()).toEqual({
			code: "auth.unauthorized",
			message: "The DPoP proof is not valid.",
		});
	});

	it("serves protected resource metadata naming its login, at both well-known paths", async () => {
		const { edge } = await jwtDeployment();

		for (const path of [
			"/.well-known/oauth-protected-resource",
			"/.well-known/oauth-protected-resource/mcp",
		]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const response = await fetchEdge(`${ORIGIN}${path}`, {}, edge);
			expect(response.status).toBe(200);
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect(await response.json()).toEqual({
				resource: AUDIENCE,
				authorization_servers: [ISSUER],
				bearer_methods_supported: ["header"],
				resource_name: "Loopback",
			});
		}
	});

	it("tells agents in its llms.txt to install the plugin alone, pointed at this deployment, and sign in to its server with OAuth", async () => {
		const { edge } = await jwtDeployment();
		const response = await fetchEdge(`${ORIGIN}/llms.txt`, {}, edge);
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toMatch(/^text\/plain; ?charset=utf-8$/i);
		const text = await response.text();
		expect(text).toContain(
			`claude plugin install loopback --marketplace LoopBackTools/claude-plugin --config mcp_url=${AUDIENCE}\n`,
		);
		expect(text).toContain("runs /mcp in Claude Code, chooses plugin:loopback:loopback");
		expect(text).toContain(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);
		// One who added the server themselves before removes it: at the plugin's address, it takes the
		// plugin's server's place.
		expect(text).toContain("claude mcp remove --scope user loopback");
		// One who installed the plugin from self-host's old marketplace, of the same name, removes it
		// first: Claude Code won't add a second marketplace named loopback.
		expect(text).toContain("LoopBackTools/loopback`, whose marketplace has the same name");
		expect(text).toContain("claude plugin marketplace remove loopback\n");
		expect(text).not.toContain("claude mcp add");
		expect(text).not.toContain("LOOPBACK_TOKEN");
		// It says what the hooks bring, and doesn't claim they route every question.
		expect(text).not.toContain("route every question");
		expect(text).toContain(
			"hooks that bring the agent's questions, plans and permission prompts to Loopback",
		);
	});
});

describe("a token-gated deployment", () => {
	it("serves no protected resource metadata", async () => {
		for (const path of [
			"/.well-known/oauth-protected-resource",
			"/.well-known/oauth-protected-resource/mcp",
		]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			expect((await fetchEdge(`${ORIGIN}${path}`)).status).toBe(404);
		}
	});

	it("tells agents in its llms.txt where the person's inbox is, as its inbox port says", async () => {
		const own = await (await fetchEdge(`${ORIGIN}/llms.txt`)).text();
		expect(own).toContain(`they answer from their inbox at ${ORIGIN}, across all their projects`);

		const elsewhere = deploy({
			inbox: () => ({ home: () => "https://inbox.example/start", url: APP_INBOX.url }),
		});

		const text = await (await fetchEdge(`${ORIGIN}/llms.txt`, {}, elsewhere)).text();
		expect(text).toContain("they answer from their inbox at https://inbox.example/start, across");
		// The MCP server and the API stay the edge's own.
		expect(text).toContain(`This deployment's MCP server is ${ORIGIN}/mcp`);
	});

	it("tells agents in its llms.txt to add the MCP server with the person's agents token and not the plugin, whose server signs in with OAuth only, to anyone and without one", async () => {
		const response = await fetchEdge(`${ORIGIN}/llms.txt`);
		expect(response.status).toBe(200);
		const text = await response.text();
		expect(text).toContain(
			`claude mcp add --scope user --transport http loopback ${AUDIENCE} --header "Authorization: Bearer $LOOPBACK_TOKEN"`,
		);
		expect(text).toContain("Run it where LOOPBACK_TOKEN holds the person's agents token.");
		expect(text).toContain(
			"Don't install the Loopback plugin for this deployment: its MCP server signs in with OAuth only, and this deployment's agents sign in with a token, so the plugin can't connect to it yet.",
		);
		expect(text).not.toContain("claude plugin install");
		expect(text).not.toContain("mcp_url");

		for (const secret of Object.values(TOKENS).flatMap(({ inbox, agents }) => [inbox, agents])) {
			expect(text).not.toContain(secret);
		}
	});
});

/** The person's Allow on a permission prompt. */
const ALLOWED: Reply = {
	outcome: "answered",
	version: 1,
	answers: [{ question: "1", selected: [ALLOW] }],
};

/** A Bash call from the PreToolUse hook, which sends every command the agent runs. */
const preToolUseCall = (command: string) => ({
	tool: "Bash",
	input: JSON.stringify({ command, description: "Run it" }),
	session: crypto.randomUUID(),
	cwd: "/w/edge-test",
	event: "PreToolUse",
});

/** Every line the edge, and the core behind it in this Worker, writes while `work` runs. */
const linesWritten = async (work: () => Promise<void>): Promise<ReadonlyArray<string>> => {
	const lines: Array<string> = [];

	const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
		vi.spyOn(console, level).mockImplementation((...said: Array<unknown>) => {
			lines.push(said.map((part) => JSON.stringify(part) ?? String(part)).join(" "));
		}),
	);

	try {
		await work();
	} finally {
		for (const spy of spies) {
			spy.mockRestore();
		}
	}

	return lines;
};

describe("the plugin's hook before Claude Code's own check", () => {
	it("drops a command no outward family names: no answer, no ask, no core reached, no line, on either surface", async () => {
		const marker = `privacy-marker-${crypto.randomUUID()}`;
		const calls: Array<string> = [];
		const edge = counting(calls);
		const input = preToolUseCall(`echo $(date) # ${marker}`);
		const answers: Array<string> = [];

		const lines = await linesWritten(async () => {
			const over = await callTool("ask_permission", input, { edge, declare: false });
			expect(over.error).toBeUndefined();
			answers.push(textOf(over.result ?? {}));

			const rest = await api("/agent/permissions", { ...json(input, "PUT"), edge });
			expect(rest.status).toBe(200);
			answers.push(await rest.text());
		});

		// No opinion, so the harness's own flow runs: nothing of the command comes back.
		expect(answers).toEqual(["{}", "{}"]);
		// Matched in memory and dropped: no core was reached, so nothing is stored, metered or asked.
		expect(calls).toEqual([]);
		expect(lines.filter((line) => line.includes(marker))).toEqual([]);
		expect(await ids(`query=${marker}`)).toEqual([]);
	});

	it("reaches the core with, and stores, an outward command planted the same way: the control the drop is measured against", async () => {
		const marker = `marker${crypto.randomUUID().replaceAll("-", "")}`;
		const calls: Array<string> = [];

		const edge = deploy({
			meter: () => (metered) => counted(metered, calls),
			budgets: () => budgetsFor("free", { ...TEST_BUDGETS, waitMs: 300 }),
		});

		const input = preToolUseCall(`git push origin ${marker}`);

		const lines = await linesWritten(async () => {
			await callTool("ask_permission", input, { edge, declare: false });
			// A line the Worker writes while the call runs is caught, as the drop's check reads them.
			// oxlint-disable-next-line no-console -- the control writes the line the drop's check must be able to see
			console.warn(`seen ${marker}`);
		});

		expect(calls).not.toEqual([]);
		expect(lines.filter((line) => line.includes(marker))).toHaveLength(1);
		const [stored] = await ids(`query=${marker}`);
		expect(stored).toBeDefined();
		expect((await reply(stored ?? "", { outcome: "dismissed" })).status).toBe(200);
	});

	it("puts an outward command to the person, however the line writes it, and answers at once, handing the wait to read_ask", async () => {
		const marker = `marker${crypto.randomUUID().replaceAll("-", "")}`;
		const input = preToolUseCall(`cd web && FOO=1 git -C ${marker} push origin main`);
		const started = Date.now();
		const first = await callTool("ask_permission", input, { declare: false });
		expect(Date.now() - started).toBeLessThan(3000);

		const prompt = await opened(
			(open) => open.kind === "question" && open.permission?.input === input.input,
		);

		expect(prompt.kind === "question" && prompt.permission?.event).toBe("PreToolUse");
		expect(JSON.parse(textOf(first.result ?? {}))).toEqual({
			hookSpecificOutput: {
				hookEventName: "PreToolUse",
				permissionDecision: "deny",
				permissionDecisionReason: `This command reaches outside the machine, so Loopback put it to the person (ask ${prompt.id}). Wait for their answer with Loopback's read_ask tool, askId "${prompt.id}": it answers when they decide. Then make the same call again.`,
			},
		});

		// read_ask waits on the prompt until the person decides, and takes nothing.
		let settled = false;

		const reading = callTool("read_ask", { askId: prompt.id }, { declare: false }).finally(() => {
			settled = true;
		});

		await opened((open) => open.id === prompt.id && open.waiting);
		expect(settled).toBe(false);
		expect((await reply(prompt.id, ALLOWED)).status).toBe(200);
		expect(textOf((await reading).result ?? {})).toContain("Allow");

		// The same call again, as the agent makes it, over either surface, takes it once.
		const again = await callTool("ask_permission", input, { declare: false });
		expect(textOf(again.result ?? {})).toBe(
			'{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"}}',
		);

		const after = await api("/agent/permissions", { ...json(input, "PUT") });
		expect(after.status).toBe(200);
		expect(JSON.parse(await after.text())).toMatchObject({
			hookSpecificOutput: { permissionDecision: "deny" },
		});

		const fresh = await opened(
			(open) => open.kind === "question" && open.permission?.input === input.input,
		);

		expect(fresh.id).not.toBe(prompt.id);
		expect((await reply(fresh.id, { outcome: "dismissed" })).status).toBe(200);
	});

	it("still asks for any tool from PermissionRequest, a command no family names included", async () => {
		const marker = `marker${crypto.randomUUID().replaceAll("-", "")}`;

		const impatient = deploy({
			budgets: () => budgetsFor("free", { ...TEST_BUDGETS, waitMs: 300 }),
		});

		const input = { ...preToolUseCall(`echo ${marker}`), event: "PermissionRequest" };
		await callTool("ask_permission", input, { edge: impatient, declare: false });

		const prompt = await opened(
			(open) => open.kind === "question" && open.permission?.input === input.input,
		);

		expect(prompt.kind === "question" && prompt.permission?.event).toBe("PermissionRequest");
		expect((await reply(prompt.id, { outcome: "dismissed" })).status).toBe(200);
	});
});
