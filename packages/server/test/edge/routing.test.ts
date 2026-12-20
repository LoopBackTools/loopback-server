import type { UploadTicket } from "@loopbacktools/contract";
import { Effect } from "effect";
import { beforeEach, describe, expect, it } from "vitest";
import { rpcOf, unwrapTicket, wrapTicket } from "../../src/edge/index.ts";
import type { Access, Admitted, Gate } from "../../src/edge/index.ts";
import {
	api,
	BASE,
	connect,
	core,
	counted,
	deploy,
	fetchEdge,
	json,
	ORIGIN,
	OWNER,
	ownerRef,
} from "./helpers.ts";
import { issuedUpload } from "../core/answered.ts";

/**
 * Each call reaches the core of the workspace it names: the caller's, for what the gate let in, and
 * the one an event ticket or an upload address carries, for what isn't gated. The gate here opens a
 * workspace whose name is not its space's, so a call routed by the space, or by anything else, is
 * seen to go astray. The cores are told which: the access the gate verified, or `null` for a
 * workspace read from an address anyone can type.
 */

/** Where the gate opens the owner's space: in workspace `acme`, with the person's own credential. */
const ACME: Access = {
	workspace: "acme",
	space: "default",
	actor: OWNER.actor,
	role: "owner",
	as: "person",
};

/** The workspaces the deployment's cores were asked for, in order, and the access each came with. */
const routed: Array<[string, Access | null]> = [];

/** The request each of the deployment's cores was asked for, in order, by its id. */
const requests: Array<string> = [];

/** Opens the owner's space in workspace `acme`, for a token that runs out soon. */
const acme: Gate = {
	authenticate: () =>
		Effect.succeed<Admitted>({
			access: ACME,
			// A wait answers before the token runs out, so an agent's call returns in a moment.
			expiresAt: Date.now() + 2000,
			freshUntil: "unbounded",
			claims: {},
		}),
	authorizationServers: Effect.succeed([]),
};

const edge = deploy({
	gate: () => acme,
	cores: (bound) => ({
		of: (workspace, access, requestId) => {
			routed.push([workspace, access]);
			requests.push(requestId);

			return rpcOf(bound.CORE);
		},
	}),
});

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

const put = (path: string) =>
	fetchEdge(
		`${ORIGIN}${path}`,
		{
			method: "PUT",
			body: png,
			// Called in-process, the request carries only the headers given; a client sends this one.
			headers: { "Content-Type": "image/png", "Content-Length": String(png.byteLength) },
		},
		edge,
	);

beforeEach(() => {
	routed.length = 0;
	requests.length = 0;
});

// A deployment's own adapter over the binding `of` answers writes its lines with no sight of the
// edge's: so `of` is handed the request's id, the one the edge's lines and its incidents name, and
// an adapter's line for this request can name it too.
describe("the cores, asked for a request's core", () => {
	it("are handed the request's id, the Ray it came with, for the lines an adapter writes of it", async () => {
		const ray = "8f1c2d3e4a5b6c7d-LHR";

		expect((await api("/snapshot", { edge, headers: { "CF-Ray": ray } })).status).toBe(200);
		expect(requests).toEqual([ray]);
	});
});

describe("a call reaches its workspace's core", () => {
	it("for the inbox's operations, the caller's workspace", async () => {
		expect((await api("/snapshot", { edge })).status).toBe(200);
		expect(routed).toEqual([["acme", ACME]]);
	});

	it("for an agent's operations, the caller's workspace", async () => {
		const response = await api("/agent/questions", {
			...json({ questions: [{ question: "Routed to acme?" }], project: "edge-test" }, "PUT"),
			edge,
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ reply: null });
		expect(routed).toEqual([["acme", ACME]]);
	});

	it("handing out an event ticket that names the caller's workspace", async () => {
		const response = await api("/events/tickets?feed=own", { method: "POST", edge });
		expect(response.status).toBe(201);
		const issued: { ticket: string } = await response.json();
		expect(unwrapTicket(issued.ticket)?.workspace).toBe("acme");
		expect(routed).toEqual([["acme", ACME]]);
	});

	it("handing out an upload address that names the caller's workspace", async () => {
		const response = await api("/agent/uploads", { ...json({ contentType: "image/png" }), edge });
		expect(response.status).toBe(201);
		const issued: UploadTicket = await response.json();
		expect(issued.uploadUrl).toMatch(new RegExp(`^${BASE}/uploads/acme/${ownerRef}/[^/]+$`));
		expect(routed).toEqual([["acme", ACME]]);
	});

	it("for an event socket, the workspace its ticket names", async () => {
		const issued = await core().EventTickets_issue(OWNER, { feed: "own", until: null });

		if (issued.status !== 201) {
			throw new Error(`No ticket: ${JSON.stringify(issued.body)}`);
		}

		const response = await fetchEdge(
			`${BASE}/events`,
			{
				headers: {
					Upgrade: "websocket",
					"Sec-WebSocket-Protocol": `loopback.v1, loopback.ticket.${wrapTicket("other", issued.body.ticket)}`,
				},
			},
			edge,
		);

		expect(response.status).toBe(101);
		response.webSocket?.accept();
		response.webSocket?.close();
		// The ticket's workspace is the word of whoever holds it, until the core checks its secret.
		expect(routed).toEqual([["other", null]]);
	});

	it("for an event socket opened with the caller's token, the caller's workspace", async () => {
		const response = await fetchEdge(
			`${BASE}/events?feed=own`,
			{
				headers: {
					Upgrade: "websocket",
					"Sec-WebSocket-Protocol": "loopback.v1",
					Authorization: "Bearer any",
				},
			},
			edge,
		);

		expect(response.status).toBe(101);
		response.webSocket?.accept();
		response.webSocket?.close();
		expect(routed).toEqual([["acme", ACME]]);
	});

	it("for an upload, the workspace its address names", async () => {
		const issued = issuedUpload(await core().createUpload(OWNER, "image/png"));
		expect((await put(`/api/v1/uploads/zeta/${issued.storeRef}/${issued.token}`)).status).toBe(201);
		// The address's workspace is the word of whoever holds it, until the core checks its token.
		expect(routed).toEqual([["zeta", null]]);
	});
});

describe("a call that needs no core", () => {
	it("reaches none: the people a group can hold, and an MCP client connecting and listing", async () => {
		const people = await api("/people", { edge });
		expect(people.status).toBe(200);
		expect(await people.json()).toMatchObject({ people: [{ id: "owner" }, { id: "ada" }] });
		const client = await connect({ edge });
		expect((await client.listTools()).tools).toHaveLength(16);
		expect(routed).toEqual([]);
		// A call that needs its core reaches it, once, over either: the inbox's address too, which says
		// whether asks are taken.
		const inbox = await api("/agent/inbox", { edge });
		expect(inbox.status).toBe(200);
		expect(await inbox.json()).toEqual({ url: `${ORIGIN}/w/default` });
		const opened = await client.callTool({ name: "open_inbox", arguments: {} });
		expect(opened.content).toEqual([{ type: "text", text: `${ORIGIN}/w/default` }]);
		expect(opened.structuredContent).toBeUndefined();
		expect(routed).toEqual([
			["acme", ACME],
			["acme", ACME],
		]);
		routed.length = 0;
		const uploads = json({ contentType: "image/png" });
		expect((await api("/agent/uploads", { ...uploads, edge })).status).toBe(201);
		expect(routed).toEqual([["acme", ACME]]);

		const upload = await client.callTool({
			name: "create_upload",
			arguments: { contentType: "image/png" },
		});

		expect(upload.isError ?? false).toBe(false);
		expect(routed).toEqual([
			["acme", ACME],
			["acme", ACME],
		]);
		await client.close();
	});
});

describe("a workspace no gate vouched for", () => {
	it("is asked its core's revision on every call, and never remembered", async () => {
		const calls: Array<string> = [];

		const counting = deploy({
			gate: () => acme,
			cores: (bound) => ({ of: () => counted(rpcOf(bound.CORE), calls) }),
		});

		const revisions = () => calls.filter((call) => call === "revision").length;

		const stranger = (attempt: number) =>
			fetchEdge(
				`${BASE}/uploads/anything-at-all/${ownerRef}/not-a-token-${attempt}`,
				{
					method: "PUT",
					body: png,
					headers: { "Content-Type": "image/png", "Content-Length": String(png.byteLength) },
				},
				counting,
			);

		// A stranger's upload address, twice: the core refuses each, and the edge remembers nothing.
		expect((await stranger(1)).status).toBe(404);
		expect((await stranger(2)).status).toBe(404);
		expect(revisions()).toBe(2);
		// The caller's own workspace, which the gate vouched for, is asked once and remembered.
		expect((await api("/snapshot", { edge: counting })).status).toBe(200);
		expect((await api("/snapshot", { edge: counting })).status).toBe(200);
		expect(revisions()).toBe(3);
	});
});

describe("the meter", () => {
	it("is told the workspace each core call is for, and who the gate let in, if anyone", async () => {
		const metered: Array<{ workspace: unknown; admitted: unknown }> = [];

		const metering = deploy({
			gate: () => acme,
			meter: () => (wrapped, scope) => {
				metered.push({ workspace: scope.workspace, admitted: scope.admitted });

				return wrapped;
			},
		});

		const issued = issuedUpload(await core().createUpload(OWNER, "image/png"));

		const upload = await fetchEdge(
			`${BASE}/uploads/zeta/${issued.storeRef}/${issued.token}`,
			{
				method: "PUT",
				body: png,
				headers: { "Content-Type": "image/png", "Content-Length": String(png.byteLength) },
			},
			metering,
		);

		expect(upload.status).toBe(201);
		expect((await api("/snapshot", { edge: metering })).status).toBe(200);
		expect(metered).toEqual([
			// An upload's address is its credential: the workspace it names, and no one the gate let in.
			{ workspace: "zeta", admitted: null },
			{
				workspace: "acme",
				admitted: {
					access: ACME,
					expiresAt: expect.any(Number),
					freshUntil: "unbounded",
					claims: {},
				},
			},
		]);
	});
});
