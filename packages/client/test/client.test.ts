import {
	answeredRevision,
	BUILD_HEADER,
	RECONNECT_ONTO_NEW_CODE,
	RELOAD_CODE,
	REVISION_HEADER,
	writeRevision,
} from "@loopbacktools/contract";
import type { ServedRevisions } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import type { Ask } from "@loopbacktools/contract/schema";
import { describe, expect, it } from "vitest";
import { Predicate } from "effect";
import type { Schema } from "effect";
import {
	anchorProblem,
	ApiError,
	bytesOf,
	connectCommands,
	createLoopbackClient,
	diagramEdits,
	diagramPositions,
	diagramText,
	diagramPositionsLines,
	diffFiles,
	foldWord,
	isDiagramPositionLine,
	isDiagramSidesLine,
	lineDiff,
	MAX_ASK_BYTES,
	MAX_EDIT_INSERT_BYTES,
	MAX_FRAME_BYTES,
	MAX_WORDS,
	PALETTE_SIZE,
	splitWords,
	withoutPositions,
} from "../src/index.ts";
import type {
	Admitted,
	Change,
	ClientFrame,
	DiagramEdits,
	DiagramHunk,
	DiagramPosition,
	DiagramPositionsLines,
	DiffFile,
	Edited,
	EditIn,
	Hello,
	InboxState,
	LineHunk,
	LoopbackApi,
	make,
	Peer,
	Peers,
	PointerIn,
	PointerOut,
	Refused,
	SelectIn,
	SelectOut,
	ServerFrame,
	SourceAt,
	SourceOut,
	Target,
	Update,
} from "../src/index.ts";
import { FakeSocket, fakeSockets, feedSocket, recording, ticketing, until } from "./fakes.ts";
import { settled } from "./settled.ts";

/**
 * The client has one API: `make` answers `LoopbackApi`, and nothing beside it, so every call a front
 * end makes, sharing an ask and its groups among them, is one of its members.
 */
const oneApi: [ReturnType<typeof make>] extends [LoopbackApi]
	? [LoopbackApi] extends [ReturnType<typeof make>]
		? true
		: false
	: false = true;

void oneApi;

/** Sharing an ask, and the groups it is shared with, are the one API's. */
const sharesThroughIt: ["setAudience" | "groups" | "people" | "more"] extends [keyof LoopbackApi]
	? true
	: false = true;

void sharesThroughIt;

const ask: Ask = {
	kind: "question",
	prompt: {
		questions: [{ question: "Tabs or spaces?", options: [{ label: "Tabs" }, { label: "Spaces" }] }],
	},
	id: "ask-1",
	status: "awaiting_human",
	version: 1,
	waiting: true,
	raisedBy: { id: "ada" },
	owner: "ada",
	audience: { workspace: false, groups: [], canDecide: false },
	permissions: { see: true, askBack: true, decide: true, dismiss: true, share: true },
	thread: [],
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("the client", () => {
	it("sends the token and the reply", async () => {
		const { calls, fetch } = recording({
			[`POST /api/v1/asks/ask-1/reply`]: () => Response.json({ ...ask, status: "closed" }),
		});

		const client = createLoopbackClient({ baseUrl: "https://lb.test/", token: "secret", fetch });

		const closed = await client.reply(ask, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Tabs"] }],
		});

		expect(closed.status).toBe("closed");
		expect(calls[0]?.url).toBe("https://lb.test/api/v1/asks/ask-1/reply?owner=ada");
		expect(new Headers(calls[0]?.init?.headers).get("Authorization")).toBe("Bearer secret");
		const sent = calls[0]?.init?.body;
		expect(Predicate.isString(sent) ? JSON.parse(sent) : sent).toEqual({
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Tabs"] }],
		});
	});

	it("rejects with the server's problem as an ApiError", async () => {
		const { fetch } = recording({
			[`POST /api/v1/asks/ask-1/reply`]: () =>
				Response.json({ code: "ask.closed", message: "Already answered." }, { status: 409 }),
		});

		const client = createLoopbackClient({
			baseUrl: "https://lb.test",
			token: async () => "fresh",
			fetch,
		});

		const error = await settled(
			client.reply({ id: "ask-1", owner: "ada" }, { outcome: "dismissed" }),
		);

		expect(error).toBeInstanceOf(ApiError);
		expect(error).toMatchObject({ status: 409, code: "ask.closed", message: "Already answered." });
	});

	it("opens one socket for each feed, each with a ticket for it", async () => {
		FakeSocket.opened.length = 0;
		const { calls, fetch } = recording({ "POST /api/v1/events/tickets": ticketing() });

		const client = createLoopbackClient({
			baseUrl: "https://lb.test",
			token: "secret",
			fetch,
			WebSocket: fakeSockets,
		});

		const stop = client.inbox.subscribe(() => undefined);
		await until(() => FakeSocket.opened.length === 2);
		expect(calls.map((call) => call.url).toSorted()).toEqual([
			"https://lb.test/api/v1/events/tickets?feed=own",
			"https://lb.test/api/v1/events/tickets?feed=workspace",
		]);

		for (const call of calls) {
			expect(new Headers(call.init?.headers).get("Authorization")).toBe("Bearer secret");
		}

		// Each socket opens with its own feed's one-time ticket; the token goes only in a header.
		expect(FakeSocket.opened.map((socket) => socket.url)).toEqual([
			"wss://lb.test/api/v1/events",
			"wss://lb.test/api/v1/events",
		]);

		for (const feed of ["own", "workspace"] as const) {
			expect(feedSocket(feed)?.protocols).toEqual([
				"loopback.v1",
				expect.stringMatching(new RegExp(`^loopback\\.ticket\\.${feed}\\.pass\\d$`)),
			]);
		}

		stop();
	});

	it("follows the inbox live, and reconnects a feed whose socket drops", async () => {
		FakeSocket.opened.length = 0;
		const { fetch } = recording({ "POST /api/v1/events/tickets": ticketing() });

		const client = createLoopbackClient({
			baseUrl: "https://lb.test",
			token: "secret",
			fetch,
			WebSocket: fakeSockets,
		});

		const states: Array<InboxState> = [];
		const stop = client.inbox.subscribe(() => states.push(client.inbox.getSnapshot()));
		await until(() => FakeSocket.opened.length === 2);
		const own = feedSocket("own");
		const workspace = feedSocket("workspace");
		own?.receive({ type: "snapshot", snapshot: { open: [], recent: [] } });
		workspace?.receive({ type: "snapshot", snapshot: { open: [], recent: [] } });
		own?.receive({ type: "ask.opened", ask });
		// Live once both feeds are, and each is heard in its own time.
		await until(() => client.inbox.getSnapshot().status === "live");
		await until(() => client.inbox.getSnapshot().open.length === 1);

		own?.drop();
		await until(() => client.inbox.getSnapshot().status === "reconnecting");
		await until(() => FakeSocket.opened.length === 3);
		const again = FakeSocket.opened[2];
		expect(again?.protocols[1]).toMatch(/^loopback\.ticket\.own\.pass\d+$/);
		const closed: Ask = { ...ask, status: "closed" };
		again?.receive({ type: "snapshot", snapshot: { open: [], recent: [closed] } });
		await until(() => client.inbox.getSnapshot().recent.length === 1);
		expect(client.inbox.getSnapshot()).toMatchObject({ status: "live", open: [] });

		stop();
		await until(() => again?.closed === true && workspace?.closed === true);
		expect(states.length).toBeGreaterThan(3);
	});
});

describe("a diff, as a front end draws it", () => {
	it("numbers the lines the contract lets a note be on, and lists the rest unnumbered", () => {
		// The range says two lines a side, and the hunk gives four lines of the new file.
		const diff = "@@ -1,2 +1,2 @@\n a\n b\n+c\n+d\n";
		const [file]: ReadonlyArray<DiffFile> = diffFiles(diff, "x.ts");
		expect(file?.path).toBe("x.ts");
		expect(file?.hunks[0]?.lines.map((line) => [line.kind, line.new])).toEqual([
			["context", 1],
			["context", 2],
			["added", undefined],
			["added", undefined],
		]);
		expect(anchorProblem({ type: "diff", diff }, { block: 1, lines: { start: 3, end: 3 } })).toBe(
			"Block 1 has no new line 3.",
		);
	});
});

describe("an ask's owner", () => {
	/** Ada's review, held in her store, showing the image uploaded as "u". */
	const hers: Ask = {
		kind: "review",
		prompt: { title: "Logo", content: [{ type: "image", uploadId: "u" }] },
		plan: false,
		id: "a",
		status: "awaiting_human",
		version: 1,
		waiting: false,
		thread: [],
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		raisedBy: { id: "ada" },
		owner: "ada",
		audience: { workspace: false, groups: [], canDecide: false },
		permissions: { see: true, askBack: true, decide: true, dismiss: true, share: true },
	};

	it("addresses an ask by the owner and id it is given", async () => {
		const { calls, fetch } = recording({
			"POST /api/v1/asks/a/reply": () => Response.json({ ...hers, owner: "bo" }),
			"GET /api/v1/asks/a": () => Response.json(hers),
			"POST /api/v1/asks/a/snooze": () => Response.json(hers),
			"DELETE /api/v1/asks/a/snooze": () => Response.json(hers),
			"POST /api/v1/asks/a/archive": () => Response.json(hers),
			"DELETE /api/v1/asks/a/archive": () => Response.json(hers),
			"GET /api/v1/files/u": () => new Response(new Uint8Array([1, 2, 3])),
		});

		const client = createLoopbackClient({ baseUrl: "https://lb.test", token: "secret", fetch });
		await client.reply({ id: "a", owner: "bo" }, { outcome: "approved", version: 1 });
		await client.file("u", { id: "a", owner: "ada" });
		// An ask is its own ref.
		await client.ask(hers);
		await client.snooze(hers, "2026-01-01T09:00:00.000Z");
		await client.wake(hers);
		await client.archive(hers);
		await client.unarchive(hers);
		expect(calls.map((call) => `${call.init?.method ?? "GET"} ${call.url}`)).toEqual([
			"POST https://lb.test/api/v1/asks/a/reply?owner=bo",
			"GET https://lb.test/api/v1/files/u?owner=ada",
			"GET https://lb.test/api/v1/asks/a?owner=ada",
			"POST https://lb.test/api/v1/asks/a/snooze?owner=ada",
			"DELETE https://lb.test/api/v1/asks/a/snooze?owner=ada",
			"POST https://lb.test/api/v1/asks/a/archive?owner=ada",
			"DELETE https://lb.test/api/v1/asks/a/archive?owner=ada",
		]);
	});

	it("sets an ask's audience", async () => {
		const audience = { workspace: true, groups: [], canDecide: false };

		const { calls, fetch } = recording({
			"PUT /api/v1/asks/a/audience": () => Response.json({ ...hers, audience }),
		});

		const client = createLoopbackClient({ baseUrl: "https://lb.test", token: "secret", fetch });
		expect(await client.setAudience({ id: "a", owner: "ada" }, audience)).toMatchObject({
			id: "a",
			audience,
		});
		// It names the ask's owner, which the server refuses unless it is the caller.
		expect(calls.map((call) => call.url)).toEqual([
			"https://lb.test/api/v1/asks/a/audience?owner=ada",
		]);
		expect(calls[0]?.init?.method).toBe("PUT");
		expect(new Headers(calls[0]?.init?.headers).get("Content-Type")).toBe("application/json");
		expect(new Headers(calls[0]?.init?.headers).get("Authorization")).toBe("Bearer secret");
		const sent = calls[0]?.init?.body;
		expect(Predicate.isString(sent) ? JSON.parse(sent) : sent).toEqual(audience);
	});
});

describe("a person's own marks on an ask", () => {
	const snoozeUntil = "2026-01-01T09:00:00.000Z";
	const closed: Ask = { ...ask, status: "closed", closedAt: "2026-01-01T00:05:00.000Z" };
	const archivedAt = "2026-01-01T00:10:00.000Z";

	it("snooze it until a time, with POST /asks/<id>/snooze, and wake it with DELETE", async () => {
		const { calls, fetch } = recording({
			"POST /api/v1/asks/ask-1/snooze": () => Response.json({ ...ask, snoozedUntil: snoozeUntil }),
			"DELETE /api/v1/asks/ask-1/snooze": () => Response.json(ask),
		});

		const client = createLoopbackClient({ baseUrl: "https://lb.test", token: "secret", fetch });
		expect(await client.snooze(ask, snoozeUntil)).toMatchObject({
			id: "ask-1",
			snoozedUntil: snoozeUntil,
		});
		expect(calls[0]?.url).toBe("https://lb.test/api/v1/asks/ask-1/snooze?owner=ada");
		expect(calls[0]?.init?.method).toBe("POST");
		expect(new Headers(calls[0]?.init?.headers).get("Content-Type")).toBe("application/json");
		expect(new Headers(calls[0]?.init?.headers).get("Authorization")).toBe("Bearer secret");
		const sent = calls[0]?.init?.body;
		expect(Predicate.isString(sent) ? JSON.parse(sent) : sent).toEqual({ until: snoozeUntil });

		expect(await client.wake(ask)).not.toHaveProperty("snoozedUntil");
		expect(calls[1]?.url).toBe("https://lb.test/api/v1/asks/ask-1/snooze?owner=ada");
		expect(calls[1]?.init?.method).toBe("DELETE");
	});

	it("archive it with POST /asks/<id>/archive, and unarchive it with DELETE", async () => {
		const { calls, fetch } = recording({
			"POST /api/v1/asks/ask-1/archive": () => Response.json({ ...closed, archivedAt }),
			"DELETE /api/v1/asks/ask-1/archive": () => Response.json(closed),
		});

		const client = createLoopbackClient({ baseUrl: "https://lb.test", token: "secret", fetch });
		expect(await client.archive(closed)).toMatchObject({ id: "ask-1", archivedAt });
		expect(calls[0]?.url).toBe("https://lb.test/api/v1/asks/ask-1/archive?owner=ada");
		expect(calls[0]?.init?.method).toBe("POST");
		expect(await client.unarchive(closed)).not.toHaveProperty("archivedAt");
		expect(calls[1]?.url).toBe("https://lb.test/api/v1/asks/ask-1/archive?owner=ada");
		expect(calls[1]?.init?.method).toBe("DELETE");
	});

	it("reject with the server's problem when it refuses one", async () => {
		const { fetch } = recording({
			"POST /api/v1/asks/ask-1/archive": () =>
				Response.json(
					{ code: "ask.open", message: "Only a closed ask can be archived." },
					{ status: 409 },
				),
		});

		const client = createLoopbackClient({ baseUrl: "https://lb.test", token: "secret", fetch });

		const error = await settled(client.archive({ id: "ask-1", owner: "ada" }));

		expect(error).toBeInstanceOf(ApiError);
		expect(error).toMatchObject({ status: 409, code: "ask.open" });
	});
});

describe("searching asks", () => {
	it("gives a front end the server's reading of a search's words, to mark what it found", () => {
		expect(splitWords("Café, retries").map(foldWord)).toEqual(["cafe", "retries"]);
	});

	it("sends the words, the project, whether open and the page with GET /asks, and reads the page", async () => {
		const closed: Ask = { ...ask, status: "closed", closedAt: "2026-01-01T00:05:00.000Z" };

		const { calls, fetch } = recording({
			"GET /api/v1/asks": () =>
				Response.json({ items: [closed], nextBefore: "2026-01-01T00:05:00.000Z" }),
		});

		const client = createLoopbackClient({ baseUrl: "https://lb.test", token: "secret", fetch });
		expect(
			await client.list({
				query: "tabs & spaces",
				project: "loopback",
				open: false,
				before: "2026-02-01T00:00:00.000Z",
				limit: 5,
			}),
		).toEqual({ items: [closed], nextBefore: "2026-01-01T00:05:00.000Z" });
		const url = new URL(calls[0]?.url ?? "");
		expect(url.pathname).toBe("/api/v1/asks");
		expect(Object.fromEntries(url.searchParams)).toEqual({
			query: "tabs & spaces",
			project: "loopback",
			open: "false",
			before: "2026-02-01T00:00:00.000Z",
			limit: "5",
		});
		await client.list();
		expect(calls[1]?.url).toBe("https://lb.test/api/v1/asks");
	});
});

describe("a workspace's groups", () => {
	it("manages groups through their routes", async () => {
		const group = { id: "g", name: "Backend", members: [] };

		const { calls, fetch } = recording({
			"GET /api/v1/groups": () => Response.json({ groups: [group] }),
			"POST /api/v1/groups": () => Response.json(group, { status: 201 }),
			"PUT /api/v1/groups/g": () => Response.json({ ...group, name: "Platform" }),
			"PUT /api/v1/groups/g/members": () => Response.json({ ...group, members: ["ada"] }),
			"DELETE /api/v1/groups/g": () => new Response(null, { status: 204 }),
			"GET /api/v1/people": () => Response.json({ people: [{ id: "ada", name: "ada" }] }),
		});

		const client = createLoopbackClient({ baseUrl: "https://lb.test", token: "secret", fetch });

		/** The method, URL and JSON body of the nth call. */
		const sent = (index: number) => {
			const call = calls[index];
			const body = call?.init?.body;

			return {
				method: call?.init?.method ?? "GET",
				url: call?.url,
				body: Predicate.isString(body) ? JSON.parse(body) : body,
				json: new Headers(call?.init?.headers).get("Content-Type") === "application/json",
			};
		};

		expect(await client.createGroup("Backend")).toEqual(group);
		expect(sent(0)).toEqual({
			method: "POST",
			url: "https://lb.test/api/v1/groups",
			body: { name: "Backend" },
			json: true,
		});
		expect(await client.renameGroup("g", "Platform")).toEqual({ ...group, name: "Platform" });
		expect(sent(1)).toEqual({
			method: "PUT",
			url: "https://lb.test/api/v1/groups/g",
			body: { name: "Platform" },
			json: true,
		});
		expect(await client.setMembers("g", ["ada"])).toEqual({ ...group, members: ["ada"] });
		expect(sent(2)).toEqual({
			method: "PUT",
			url: "https://lb.test/api/v1/groups/g/members",
			body: { members: ["ada"] },
			json: true,
		});
		expect(await client.groups()).toEqual({ groups: [group] });
		expect(sent(3)).toMatchObject({ method: "GET", url: "https://lb.test/api/v1/groups" });
		expect(await client.removeGroup("g")).toBeUndefined();
		expect(sent(4)).toMatchObject({ method: "DELETE", url: "https://lb.test/api/v1/groups/g" });
		expect(await client.people()).toEqual({ people: [{ id: "ada", name: "ada" }] });
		expect(sent(5)).toMatchObject({ method: "GET", url: "https://lb.test/api/v1/people" });

		for (const index of [0, 1, 2, 3, 4, 5]) {
			expect(new Headers(calls[index]?.init?.headers).get("Authorization")).toBe("Bearer secret");
		}
	});

	it("rejects with the server's problem when it refuses a change", async () => {
		const { fetch } = recording({
			"PUT /api/v1/groups/g/members": () =>
				Response.json(
					{ code: "groups.too_many", message: "These people are already in 100 groups: bo." },
					{ status: 422 },
				),
		});

		const client = createLoopbackClient({ baseUrl: "https://lb.test", token: "secret", fetch });
		const error = await settled(client.setMembers("g", ["bo"]));
		expect(error).toBeInstanceOf(ApiError);
		expect(error).toMatchObject({ status: 422, code: "groups.too_many" });
	});
});

describe("a person's own settings", () => {
	it("reads and changes them through their route", async () => {
		const { calls, fetch } = recording({
			"GET /api/v1/settings": () => Response.json({ approvals: {} }),
			"PATCH /api/v1/settings": () => Response.json({ approvals: { codex: false } }),
		});

		const client = createLoopbackClient({ baseUrl: "https://lb.test", token: "secret", fetch });

		expect(await client.settings()).toEqual({ approvals: {} });
		expect(await client.changeSettings({ approvals: { codex: false } })).toEqual({
			approvals: { codex: false },
		});

		const [read, changed] = calls;
		expect([read?.init?.method ?? "GET", read?.url]).toEqual([
			"GET",
			"https://lb.test/api/v1/settings",
		]);
		expect([changed?.init?.method, changed?.url, changed?.init?.body]).toEqual([
			"PATCH",
			"https://lb.test/api/v1/settings",
			JSON.stringify({ approvals: { codex: false } }),
		]);
		expect(new Headers(changed?.init?.headers).get("Content-Type")).toBe("application/json");
	});

	it("rejects with 403 reply.not_a_person when an agent's credential tries to change them", async () => {
		const { fetch } = recording({
			"PATCH /api/v1/settings": () =>
				Response.json(
					{
						code: "reply.not_a_person",
						message: "Only the person can change their settings: this credential is an agent's.",
					},
					{ status: 403 },
				),
		});

		const client = createLoopbackClient({ baseUrl: "https://lb.test", token: "agents", fetch });
		const error = await settled(client.changeSettings({ approvals: { codex: false } }));
		expect(error).toBeInstanceOf(ApiError);
		expect(error).toMatchObject({ status: 403, code: "reply.not_a_person" });
	});
});

describe("a message from a newer revision of the contract", () => {
	it("of a kind of ask the client doesn't know reads as unknown, and the rest as they are", async () => {
		const { fetch } = recording({
			[`GET /api/v1/snapshot`]: () =>
				Response.json({ open: [ask, { ...ask, id: "ask-2", kind: "poll" }], recent: [] }),
		});

		const client = createLoopbackClient({ baseUrl: "https://lb.test", token: "secret", fetch });
		const snapshot = await client.snapshot();
		expect(snapshot.open.map((item) => item.kind)).toEqual(["question", "unknown"]);
		expect(snapshot.open[1]).toMatchObject({ id: "ask-2", was: "poll" });
	});

	it("on the event socket, of a type the client doesn't know, is skipped", async () => {
		FakeSocket.opened.length = 0;
		const { fetch } = recording({ "POST /api/v1/events/tickets": ticketing() });

		const client = createLoopbackClient({
			baseUrl: "https://lb.test",
			token: "secret",
			fetch,
			WebSocket: fakeSockets,
		});

		const stop = client.inbox.subscribe(() => undefined);
		await until(() => FakeSocket.opened.length === 2);
		feedSocket("workspace")?.receive({ type: "snapshot", snapshot: { open: [], recent: [] } });
		const socket = feedSocket("own");
		socket?.receive({ type: "snapshot", snapshot: { open: [], recent: [] } });
		socket?.receive({ type: "ask.deleted", id: "ask-1" });
		socket?.receive({ type: "ask.opened", ask });
		await until(() => client.inbox.getSnapshot().open.length === 1);
		expect(client.inbox.getSnapshot()).toMatchObject({ status: "live", open: [{ id: "ask-1" }] });
		stop();
	});

	it("on the event socket, of a type the client doesn't know, says nothing of an update and keeps the socket", async () => {
		// As a page from before the version frame reads that frame: a type it doesn't know, skipped.
		FakeSocket.opened.length = 0;
		const { fetch } = recording({ "POST /api/v1/events/tickets": ticketing() });

		const client = createLoopbackClient({
			baseUrl: "https://lb.test",
			token: "secret",
			fetch,
			WebSocket: fakeSockets,
		});

		const following = client.inbox.subscribe(() => undefined);
		const stop = client.update.subscribe(() => undefined);
		await until(() => FakeSocket.opened.length === 2);
		const socket = feedSocket("workspace");
		feedSocket("own")?.receive({ type: "snapshot", snapshot: { open: [], recent: [] } });
		socket?.receive({ type: "snapshot", snapshot: { open: [], recent: [] } });
		socket?.receive({
			type: "deployed",
			revision: REVISION + 1,
			build: "2099-01-01T00:00:00.000Z",
		});
		socket?.receive({ type: "ask.opened", ask });
		await until(() => client.inbox.getSnapshot().open.length === 1);
		expect(client.inbox.getSnapshot()).toMatchObject({ status: "live", open: [{ id: "ask-1" }] });
		expect(client.update.getSnapshot()).toBe("none");
		expect(FakeSocket.opened).toHaveLength(2);
		expect(socket?.closed).toBe(false);
		stop();
		following();
	});
});

describe("a body that isn't the contract", () => {
	it("is refused as invalid_body, not handed on as if it were", async () => {
		const { fetch } = recording({ [`GET /api/v1/whoami`]: () => Response.json({ nope: true }) });
		const client = createLoopbackClient({ baseUrl: "https://lb.test", token: "secret", fetch });
		const error = await settled(client.whoami());
		expect(error).toBeInstanceOf(ApiError);
		expect(error).toMatchObject({ status: 200, code: "invalid_body" });
	});
});

describe("an update to Loopback under the client", () => {
	const whoami = { space: "default", actor: { id: "owner" }, credential: "person" };
	const BUILD = "2026-11-01T10:00:00.000Z";
	const LATER = "2026-11-01T11:00:00.000Z";
	const EARLIER = "2026-11-01T09:00:00.000Z";

	/** A server whose answers name the version `serving` holds at the time. */
	const serving = (version: { build: string; revision?: number }) => {
		// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- conflict: no-unknown-parameters refuses unknown and no-object-parameters object for a value JSON.stringify takes as it comes, and no declared type takes every caller's
		const answer = <A>(body: A, status = 200) =>
			Response.json(body, {
				status,
				headers: {
					[REVISION_HEADER]: String(version.revision ?? REVISION),
					[BUILD_HEADER]: version.build,
				},
			});

		return {
			version,
			...recording({
				"GET /api/v1/whoami": () => answer(whoami),
				"GET /api/v1/version": () =>
					answer({ revision: version.revision ?? REVISION, build: version.build }),
				"POST /api/v1/events/tickets": () =>
					answer({ ticket: "space.pass", expiresAt: "2026-11-01T10:01:00.000Z" }, 201),
			}),
		};
	};

	it("names the revision the client writes on every request", async () => {
		const { calls, fetch } = serving({ build: BUILD });
		await createLoopbackClient({ baseUrl: "https://lb.test", fetch }).whoami();
		expect(new Headers(calls[0]?.init?.headers).get(REVISION_HEADER)).toBe(String(REVISION));
	});

	it("is offered once a later build answers, and required once a later revision does, for good", async () => {
		const server = serving({ build: BUILD });
		const client = createLoopbackClient({ baseUrl: "https://lb.test", fetch: server.fetch });
		const heard: Array<Update> = [];
		const stop = client.update.subscribe(() => heard.push(client.update.getSnapshot()));

		const after = async (version: { build: string; revision?: number }) => {
			Object.assign(server.version, version);
			await client.whoami();
			await new Promise((resolve) => {
				setTimeout(resolve, 10);
			});

			return client.update.getSnapshot();
		};

		expect(await after({ build: BUILD })).toBe("none");
		expect(await after({ build: BUILD })).toBe("none");
		// An isolate still finishing on the code from before is no update.
		expect(await after({ build: EARLIER })).toBe("none");
		expect(await after({ build: LATER })).toBe("available");
		expect(await after({ build: LATER, revision: REVISION + 1 })).toBe("required");
		expect(await after({ build: BUILD, revision: REVISION })).toBe("required");
		expect(heard).toEqual(["none", "available", "required"]);
		stop();
	});

	it("reads a newer revision only as the server writes one, never as `05`, `5.0` or `0x5`", async () => {
		let named = "";

		const { fetch } = recording({
			"GET /api/v1/whoami": () =>
				Response.json(whoami, { headers: { [REVISION_HEADER]: named, [BUILD_HEADER]: BUILD } }),
		});

		const client = createLoopbackClient({ baseUrl: "https://lb.test", fetch });
		const stop = client.update.subscribe(() => undefined);

		const after = async (header: string) => {
			named = header;
			await client.whoami();
			await new Promise((resolve) => {
				setTimeout(resolve, 10);
			});

			return client.update.getSnapshot();
		};

		const newer = REVISION + 1;

		// A newer revision written any way but the server's own is no revision at all.
		for (const written of [
			`0${newer}`,
			`${newer}.0`,
			`0x${newer.toString(16)}`,
			`${newer}e0`,
			`+${newer}`,
		]) {
			// oxlint-disable-next-line no-await-in-loop -- each answer is heard once the one before it has been, so a failure names the form it was in
			expect(await after(written), JSON.stringify(written)).toBe("none");
		}

		// Written as the server writes it, it is.
		expect(await after(String(newer))).toBe("required");
		stop();
	});

	it("is required once the server refuses the client as from a newer revision", async () => {
		const { fetch } = recording({
			"GET /api/v1/whoami": () =>
				Response.json({ code: RELOAD_CODE, message: "Reload it." }, { status: 409 }),
		});

		const client = createLoopbackClient({ baseUrl: "https://lb.test", fetch });
		const stop = client.update.subscribe(() => undefined);
		const error = await settled(client.whoami());
		expect(error).toMatchObject({ status: 409, code: RELOAD_CODE });
		await until(() => client.update.getSnapshot() === "required");
		stop();
	});

	it("is heard from the answer each connection of the event socket begins with", async () => {
		FakeSocket.opened.length = 0;
		const { fetch } = serving({ build: BUILD, revision: REVISION + 1 });

		const client = createLoopbackClient({
			baseUrl: "https://lb.test",
			fetch,
			WebSocket: fakeSockets,
		});

		const following = client.inbox.subscribe(() => undefined);
		const stop = client.update.subscribe(() => undefined);
		await until(() => FakeSocket.opened.length >= 1);
		await until(() => client.update.getSnapshot() !== "none");
		expect(client.update.getSnapshot()).toBe("required");
		stop();
		following();
	});

	// Every test here starts the page's build at BUILD, its first answer, so this one holds however
	// many came before it in the page.
	it("is offered by a client made after a later build was heard in the page, as the page is older", async () => {
		const server = serving({ build: BUILD });
		await createLoopbackClient({ baseUrl: "https://lb.test", fetch: server.fetch }).whoami();
		server.version.build = LATER;

		// A host makes one client per workspace, and this one is made once the deploy has landed.
		const after = createLoopbackClient({ baseUrl: "https://lb.test", fetch: server.fetch });
		const stop = after.update.subscribe(() => undefined);
		await after.whoami();
		await until(() => after.update.getSnapshot() !== "none");
		expect(after.update.getSnapshot()).toBe("available");
		stop();
	});

	it("is heard from a version frame on the event socket, as from an answer, and never goes back", async () => {
		FakeSocket.opened.length = 0;
		const { calls, fetch } = serving({ build: BUILD });

		const client = createLoopbackClient({
			baseUrl: "https://lb.test",
			fetch,
			WebSocket: fakeSockets,
		});

		const heard: Array<Update> = [];
		const following = client.inbox.subscribe(() => undefined);
		const stop = client.update.subscribe(() => heard.push(client.update.getSnapshot()));
		await until(() => FakeSocket.opened.length === 2);
		// Either feed's: this server's tickets don't say which.
		const [socket] = FakeSocket.opened;
		socket?.receive({ type: "snapshot", snapshot: { open: [], recent: [] } });
		socket?.receive({ type: "version", revision: REVISION, build: BUILD });
		await new Promise((resolve) => {
			setTimeout(resolve, 10);
		});
		expect(client.update.getSnapshot()).toBe("none");

		socket?.receive({ type: "version", revision: REVISION, build: LATER });
		await until(() => client.update.getSnapshot() === "available");
		// A frame naming an earlier build, as from a store that met an edge before the last, is no
		// step back.
		socket?.receive({ type: "version", revision: REVISION, build: EARLIER });
		socket?.receive({ type: "version", revision: REVISION, build: BUILD });
		await new Promise((resolve) => {
			setTimeout(resolve, 10);
		});
		expect(heard).toEqual(["none", "available"]);
		// A frame at the client's own revision asks the server nothing.
		expect(calls.map((call) => new URL(call.url).pathname)).not.toContain("/api/v1/version");
		// The frame is the update's, and changes nothing in the inbox or the socket it came on.
		expect(client.inbox.getSnapshot().open).toEqual([]);
		expect(FakeSocket.opened).toHaveLength(2);
		stop();
		following();
	});

	// A release rolls the cores onto a later revision before it deploys the edge. A store on the later
	// core says so in its frame while the edge in front still serves this page's revision, so a reload
	// would load this page again, hear the frame again, and reload again until the edge is deployed.
	it("asks the edge when a frame names a later revision, and is required only once the edge says so", async () => {
		FakeSocket.opened.length = 0;
		const server = serving({ build: BUILD });

		const client = createLoopbackClient({
			baseUrl: "https://lb.test",
			fetch: server.fetch,
			WebSocket: fakeSockets,
		});

		const versions = () =>
			server.calls.filter((call) => new URL(call.url).pathname === "/api/v1/version").length;

		const heard: Array<Update> = [];
		const following = client.inbox.subscribe(() => undefined);
		const stop = client.update.subscribe(() => heard.push(client.update.getSnapshot()));
		await until(() => FakeSocket.opened.length === 2);
		const [socket] = FakeSocket.opened;
		socket?.receive({ type: "snapshot", snapshot: { open: [], recent: [] } });

		// The store is on the later core; the edge still answers this page's revision and build.
		socket?.receive({ type: "version", revision: REVISION + 1, build: BUILD });
		await new Promise((resolve) => {
			setTimeout(resolve, 20);
		});
		expect(client.update.getSnapshot()).toBe("none");
		await until(() => versions() === 1);

		// The edge is deployed onto the later revision: the frame naming its build asks it again, and
		// its answer is what requires the reload.
		Object.assign(server.version, { revision: REVISION + 1, build: LATER });
		socket?.receive({ type: "version", revision: REVISION + 1, build: LATER });
		await until(() => client.update.getSnapshot() === "required");
		expect(versions()).toBe(2);
		expect(heard).toEqual(["none", "available", "required"]);
		stop();
		following();
	});

	// A store moved onto other code closes the sockets older code accepted with 1012, "Loopback was
	// updated." (rehearsal run 5, 2026-11-28). The edge may not be deployed yet, as with a frame naming
	// a later revision, so the client asks it at once, before it reconnects, and offers the reload
	// only where the edge's answer says its page is later.
	it("asks the edge at once when a store closes its socket for new code, and no other close", async () => {
		FakeSocket.opened.length = 0;
		const server = serving({ build: BUILD });

		const client = createLoopbackClient({
			baseUrl: "https://lb.test",
			fetch: server.fetch,
			WebSocket: fakeSockets,
		});

		const paths = () => server.calls.map((call) => new URL(call.url).pathname);
		const following = client.inbox.subscribe(() => undefined);
		const stop = client.update.subscribe(() => undefined);
		await until(() => FakeSocket.opened.length === 2);
		const [first, second] = FakeSocket.opened;
		first?.receive({ type: "snapshot", snapshot: { open: [], recent: [] } });
		second?.receive({ type: "snapshot", snapshot: { open: [], recent: [] } });

		// Another close is the socket's alone: the client reconnects, and asks the edge nothing.
		first?.closeWith(1006);
		await until(() => FakeSocket.opened.length === 3);
		expect(paths()).not.toContain("/api/v1/version");

		// The edge is deployed; the store's close says so first.
		Object.assign(server.version, { build: LATER });
		const before = server.calls.length;
		second?.closeWith(RECONNECT_ONTO_NEW_CODE, "Loopback was updated.");
		await until(() => client.update.getSnapshot() === "available");
		expect(paths().slice(before)[0]).toBe("/api/v1/version");
		stop();
		following();
	});

	it("is asked again with recheck, one request for the version the server answers with", async () => {
		let build = BUILD;

		/** An answer naming the version the server is at, in its headers and, for the version, its body. */
		const at = (body: typeof whoami | { readonly revision: number; readonly build: string }) =>
			Response.json(body, {
				headers: { [REVISION_HEADER]: String(REVISION), [BUILD_HEADER]: build },
			});

		const { calls, fetch } = recording({
			"GET /api/v1/whoami": () => at(whoami),
			"GET /api/v1/version": () => at({ revision: REVISION, build }),
		});

		const client = createLoopbackClient({ baseUrl: "https://lb.test", fetch });
		const stop = client.update.subscribe(() => undefined);
		await client.whoami();
		await client.recheck();
		expect(client.update.getSnapshot()).toBe("none");

		// The page asks the server nothing of its own, and the deploy lands.
		build = LATER;
		await client.recheck();
		await until(() => client.update.getSnapshot() === "available");
		expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
			"/api/v1/whoami",
			"/api/v1/version",
			"/api/v1/version",
		]);

		// It names the revision the client writes, as every request does.
		for (const call of calls) {
			expect(new Headers(call.init?.headers).get(REVISION_HEADER)).toBe(String(REVISION));
		}

		stop();
	});

	it("is heard from what the version recheck reads says, as from its headers", async () => {
		const { fetch } = recording({
			"GET /api/v1/version": () => Response.json({ revision: REVISION + 1, build: LATER }),
		});

		const client = createLoopbackClient({ baseUrl: "https://lb.test", fetch });
		const stop = client.update.subscribe(() => undefined);
		await client.recheck();
		await until(() => client.update.getSnapshot() !== "none");
		expect(client.update.getSnapshot()).toBe("required");
		stop();
	});
});

/**
 * A page and the edge it reaches on two revisions of the contract, as between a deploy and the page's
 * reload, or after a rollback. The edge answers by the contract's own rule (`answeredRevision`).
 */
describe("a page on one revision, against an edge on another", () => {
	const BUILD = "2026-11-01T10:00:00.000Z";
	const LATER = "2026-11-01T11:00:00.000Z";
	const whoami = { space: "default", actor: { id: "owner" }, credential: "person" };

	/** The edge in front of the page, serving the revisions and build `on` holds at the time. */
	const edgeOn = (on: { build: string; revisions: ServedRevisions }) => {
		/** An answer to the call being made: `body` of the revision it is answered in, or the refusal. */
		const answer = (body: (says: number) => Schema.Json, status = 200): Response => {
			const named = new Headers(server.calls.at(-1)?.init?.headers).get(REVISION_HEADER);
			const { served, says } = answeredRevision(named, on.revisions);
			const headers = { [REVISION_HEADER]: writeRevision(says), [BUILD_HEADER]: on.build };

			return served
				? Response.json(body(says), { status, headers })
				: Response.json({ code: RELOAD_CODE, message: "Reload it." }, { status: 409, headers });
		};

		const server = recording({
			"GET /api/v1/whoami": () => answer(() => whoami),
			"GET /api/v1/version": () => answer((says) => ({ revision: says, build: on.build })),
			"POST /api/v1/events/tickets": () =>
				answer(() => ({ ticket: "space.pass", expiresAt: "2026-11-01T10:01:00.000Z" }), 201),
		});

		return { on, fetch: server.fetch };
	};

	const following = (edge: ReturnType<typeof edgeOn>) => {
		const client = createLoopbackClient({
			baseUrl: "https://lb.test",
			fetch: edge.fetch,
			WebSocket: fakeSockets,
		});

		const heard: Array<Update> = [];
		const stop = client.update.subscribe(() => heard.push(client.update.getSnapshot()));

		return { client, heard, stop };
	};

	it("is offered a reload and not made to, by an edge a revision on that still serves the page's", async () => {
		const edge = edgeOn({ build: BUILD, revisions: { oldest: REVISION, latest: REVISION } });
		const { client, heard, stop } = following(edge);
		await client.whoami();

		Object.assign(edge.on, {
			build: LATER,
			revisions: { oldest: REVISION, latest: REVISION + 1 },
		});

		expect(await client.whoami()).toMatchObject(whoami);
		await until(() => client.update.getSnapshot() === "available");
		await client.recheck();
		expect(heard).toEqual(["none", "available"]);
		stop();
	});

	it("is told no more by the frame of a store on the later one, which only has it ask the edge", async () => {
		FakeSocket.opened.length = 0;
		const edge = edgeOn({ build: BUILD, revisions: { oldest: REVISION, latest: REVISION } });
		const { client, heard, stop } = following(edge);
		await client.whoami();
		const reading = client.inbox.subscribe(() => undefined);
		await until(() => FakeSocket.opened.length === 2);

		Object.assign(edge.on, {
			build: LATER,
			revisions: { oldest: REVISION, latest: REVISION + 1 },
		});

		const [socket] = FakeSocket.opened;
		socket?.receive({ type: "snapshot", snapshot: { open: [], recent: [] } });
		socket?.receive({ type: "version", revision: REVISION + 1, build: LATER });
		await until(() => client.update.getSnapshot() === "available");
		await new Promise((resolve) => {
			setTimeout(resolve, 20);
		});
		expect(heard).toEqual(["none", "available"]);
		stop();
		reading();
	});

	it.each<[string, ServedRevisions]>([
		["rolled back to one before the page's", { oldest: REVISION - 1, latest: REVISION - 1 }],
		["that no longer serves the page's", { oldest: REVISION + 1, latest: REVISION + 1 }],
	])("must reload, against one %s", async (_, revisions) => {
		const { client, stop } = following(edgeOn({ build: BUILD, revisions }));
		expect(await settled(client.whoami())).toMatchObject({ status: 409, code: RELOAD_CODE });
		await until(() => client.update.getSnapshot() === "required");
		stop();
	});
});

describe("how agents sign in", () => {
	it("is with OAuth where the MCP endpoint's protected resource metadata is served", async () => {
		const { fetch } = recording({
			"GET /.well-known/oauth-protected-resource/mcp": () =>
				Response.json({ resource: "https://lb.test/mcp", authorization_servers: [] }),
		});

		const client = createLoopbackClient({ baseUrl: "https://lb.test", fetch });
		expect(await client.agentSignIn()).toBe("oauth");
	});

	it("is with the token where it isn't", async () => {
		const { fetch } = recording({});
		const client = createLoopbackClient({ baseUrl: "https://lb.test", fetch });
		expect(await client.agentSignIn()).toBe("token");
	});

	it("is to the MCP server where the client says Loopback is, wherever the page is served", () => {
		const { fetch } = recording({});
		const client = createLoopbackClient({ baseUrl: "https://edge.example/loopback//", fetch });
		expect(client.baseUrl).toBe("https://edge.example/loopback");
		expect(connectCommands(client.baseUrl, "oauth").mcp).toBe("https://edge.example/loopback/mcp");
	});
});

describe("paging", () => {
	it("asks for a page of open asks after a cursor", async () => {
		const { fetch, calls } = recording({
			[`GET /api/v1/asks`]: () => Response.json({ items: [ask] }),
		});

		const client = createLoopbackClient({ baseUrl: "https://lb.test", token: "secret", fetch });
		const page = await client.list({ open: true, before: "5_a" });
		expect(page.items.map((item) => item.id)).toEqual(["ask-1"]);
		expect(calls.map((call) => call.url)).toEqual([
			"https://lb.test/api/v1/asks?open=true&before=5_a",
		]);
	});
});

describe("what a diagram's canvas imports through the client", () => {
	it("re-exports the diagram functions, the sizes and the room's constants by name", () => {
		const exported = [
			diagramPositions,
			diagramPositionsLines,
			isDiagramPositionLine,
			isDiagramSidesLine,
			withoutPositions,
			lineDiff,
			diagramEdits,
			diagramText,
			bytesOf,
		];

		expect(exported.every((one) => Predicate.isFunction(one))).toBe(true);
		expect(MAX_ASK_BYTES).toBe(256 * 1024);
		expect([MAX_FRAME_BYTES, MAX_EDIT_INSERT_BYTES, MAX_WORDS, PALETTE_SIZE]).toEqual([
			65_536, 32_768, 140, 8,
		]);
		expect(bytesOf("é")).toBe(4);
	});

	it("re-exports the diagram's and the room's types by name", () => {
		// Each type is named once, so typecheck fails where the client leaves one out.
		type Named = [
			DiagramPosition,
			DiagramPositionsLines,
			LineHunk,
			DiagramHunk,
			DiagramEdits,
			Change,
			SourceAt,
			Target,
			Peer,
			Hello,
			PointerIn,
			SelectIn,
			EditIn,
			ClientFrame,
			Admitted,
			Peers,
			PointerOut,
			SelectOut,
			Edited,
			SourceOut,
			Refused,
			ServerFrame,
		];

		const named: Named | undefined = undefined;

		expect(named).toBeUndefined();
	});
});
