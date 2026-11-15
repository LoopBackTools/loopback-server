import type { UploadTicket } from "@loopbacktools/contract";
import { Effect } from "effect";
import { beforeEach, describe, expect, it } from "vitest";
import { type Admitted, type Gate, unwrapTicket, wrapTicket } from "../../src/edge/index.ts";
import { rpcOf } from "./deployment.ts";
import {
	api,
	BASE,
	connect,
	core,
	deploy,
	fetchEdge,
	json,
	ORIGIN,
	OWNER,
	spaceId,
} from "./helpers.ts";

/**
 * Each call reaches the core of the workspace it names: the caller's, for what the gate let in, and
 * the one an event ticket or an upload address carries, for what isn't gated. The gate here opens a
 * workspace whose name is not its space's, so a call routed by the space, or by anything else, is
 * seen to go astray.
 */

/** The workspaces the deployment's cores were asked for, in order. */
const routed: string[] = [];

/** Opens the owner's space in workspace `acme`, for a token that runs out at once. */
const acme: Gate = {
	authenticate: () =>
		Effect.succeed<Admitted>({
			access: { workspace: "acme", space: "default", actor: OWNER.actor },
			// A wait answers before the token runs out, so an agent's call returns at once.
			expiresAt: Date.now() + 50,
			claims: {},
		}),
	authorizationServers: Effect.succeed([]),
};

const edge = deploy({
	gate: () => acme,
	cores: (bound) => ({
		of: (workspace) => {
			routed.push(workspace);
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
});

describe("a call reaches its workspace's core", () => {
	it("for the inbox's operations, the caller's workspace", async () => {
		expect((await api("/snapshot", { edge })).status).toBe(200);
		expect(routed).toEqual(["acme"]);
	});

	it("for an agent's operations, the caller's workspace", async () => {
		const response = await api("/agent/questions", {
			...json({ question: "Routed to acme?", project: "edge-test" }, "PUT"),
			edge,
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ reply: null });
		expect(routed).toEqual(["acme"]);
	});

	it("handing out an event ticket that names the caller's workspace", async () => {
		const response = await api("/events/tickets", { method: "POST", edge });
		expect(response.status).toBe(201);
		const issued: { ticket: string } = await response.json();
		expect(unwrapTicket(issued.ticket)?.workspace).toBe("acme");
		expect(routed).toEqual(["acme"]);
	});

	it("handing out an upload address that names the caller's workspace", async () => {
		const response = await api("/agent/uploads", { ...json({ contentType: "image/png" }), edge });
		expect(response.status).toBe(201);
		const issued: UploadTicket = await response.json();
		expect(issued.uploadUrl).toMatch(new RegExp(`^${BASE}/uploads/acme/${spaceId}/[^/]+$`));
		expect(routed).toEqual(["acme"]);
	});

	it("for an event socket, the workspace its ticket names", async () => {
		const issued = await core().EventTickets_issue(OWNER, {});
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
		expect(routed).toEqual(["other"]);
	});

	it("for an upload, the workspace its address names (revision 3)", async () => {
		const issued = await core().createUpload(OWNER, "image/png");
		expect((await put(`/api/v1/uploads/zeta/${issued.spaceId}/${issued.token}`)).status).toBe(201);
		expect(routed).toEqual(["zeta"]);
	});

	it("for an upload at a revision 2 address, the workspace of its space's name", async () => {
		const issued = await core().createUpload(OWNER, "image/png");
		expect((await put(`/api/v1/uploads/${issued.spaceId}/${issued.token}`)).status).toBe(201);
		expect(routed).toEqual([issued.spaceId]);
	});
});

describe("a call that needs no core", () => {
	it("reaches none: open_inbox over HTTP and MCP, and an MCP client connecting and listing", async () => {
		const inbox = await api("/agent/inbox", { edge });
		expect(inbox.status).toBe(200);
		expect(await inbox.json()).toEqual({ url: `${ORIGIN}/w/default` });
		const client = await connect({ edge });
		expect((await client.listTools()).tools).toHaveLength(7);
		const opened = await client.callTool({ name: "open_inbox", arguments: {} });
		expect(opened.structuredContent).toEqual({ url: `${ORIGIN}/w/default` });
		expect(routed).toEqual([]);
		// A call that needs its core reaches it, once, over either.
		const uploads = json({ contentType: "image/png" });
		expect((await api("/agent/uploads", { ...uploads, edge })).status).toBe(201);
		expect(routed).toEqual(["acme"]);
		const upload = await client.callTool({
			name: "create_image_upload",
			arguments: { contentType: "image/png" },
		});
		expect(upload.isError ?? false).toBe(false);
		expect(routed).toEqual(["acme", "acme"]);
		await client.close();
	});
});
