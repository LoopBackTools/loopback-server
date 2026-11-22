import { NO_ROUTE } from "@loopbacktools/contract";
import { env } from "cloudflare:workers";
import { assert, describe, expect, it } from "vitest";
import { NoCore, rpcOf, wrapTicket } from "../../src/edge/index.ts";
import { strangerCores } from "./deployment.ts";
import { createExecutionContext } from "cloudflare:test";
import { api, BASE, core, deploy, fetchEdge, OWNER, ownerRef, workspaceRef } from "./helpers.ts";
import { issuedUpload } from "../core/answered.ts";

/**
 * An address anyone can type, an upload's or an event ticket's, may name a workspace that has no
 * core. A router that never creates one for a stranger says so with `NoCore`, and the edge answers
 * each route as that route answers a secret the core doesn't know.
 */

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

const edge = deploy({ cores: strangerCores });

/** An upload whose body is a stream that records when it is cancelled, and a way to await that. */
const streamed = (settle = true) => {
	const state = { cancelled: false };

	const body = new ReadableStream<Uint8Array>({
		pull: (controller) => {
			controller.enqueue(png);
		},
		cancel: () => {
			state.cancelled = true;

			if (!settle) {
				return new Promise<void>(() => {});
			}
		},
	});

	return { state, body };
};

const putStreamed = async (
	workspace: string,
	body: ReadableStream<Uint8Array>,
	to = edge,
	path = `${BASE}/uploads/${workspace}/${workspaceRef}/any-token`,
) =>
	fetchEdge(
		path,
		// SAFETY: a streamed body is sent with duplex "half", which the runtime takes and RequestInit's
		// type leaves out; the rest is a RequestInit's.
		{
			method: "PUT",
			body,
			duplex: "half",
			headers: { "Content-Type": "image/png", "Content-Length": String(png.byteLength) },
		} as RequestInit,
		to,
	);

describe("an address that names no core", () => {
	it("an upload to a workspace with no core answers 404 and cancels its body", async () => {
		const { state, body } = streamed();
		const response = await putStreamed("missing", body);
		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({ code: "upload.not_found", message: "No such upload." });
		await expect.poll(() => state.cancelled).toBe(true);
	});

	it("an upload whose core's revision says it is gone answers 404", async () => {
		const { state, body } = streamed();
		const response = await putStreamed("gone", body);
		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({ code: "upload.not_found", message: "No such upload." });
		await expect.poll(() => state.cancelled).toBe(true);
	});

	it("an upload its workspace's core holds no ticket for answers the same 404, from the core", async () => {
		// The workspace's own store takes no uploads, and the owner's issued no such token: the core
		// answers each as no upload, in the edge's words, so neither tells a stranger the core is there.
		for (const path of [
			`${BASE}/uploads/default/${workspaceRef}/any-token`,
			`${BASE}/uploads/default/${ownerRef}/any-token`,
		]) {
			const { state, body } = streamed();
			// oxlint-disable-next-line no-await-in-loop -- each upload is sent once the one before it has answered, so a failure names the address it was for
			const response = await putStreamed("default", body, edge, path);
			expect(response.status, path).toBe(404);
			// oxlint-disable-next-line no-await-in-loop -- read as its upload answers, above
			expect(await response.json(), path).toEqual({
				code: "upload.not_found",
				message: "No such upload.",
			});
			// oxlint-disable-next-line no-await-in-loop -- the body's cancel is awaited before the next upload is sent
			await expect.poll(() => state.cancelled).toBe(true);
		}
	});

	it("a ticket naming a workspace with no core is refused as an invalid ticket", async () => {
		const response = await fetchEdge(
			`${BASE}/events`,
			{
				headers: {
					Upgrade: "websocket",
					"Sec-WebSocket-Protocol": `loopback.v1, loopback.ticket.${wrapTicket("missing", `${workspaceRef}.secret`)}`,
				},
			},
			edge,
		);

		expect(response.status).toBe(401);
		// A ticket is no bearer credential: its refusal carries no challenge.
		expect(response.headers.has("WWW-Authenticate")).toBe(false);
		expect(await response.json()).toEqual({
			code: "auth.unauthorized",
			message: "The event ticket is not valid, or was already used.",
		});
	});

	it("answers an unknown workspace's ticket as a wrong secret: status, headers and body alike", async () => {
		const answered = async (offered: string) => {
			const response = await fetchEdge(
				`${BASE}/events`,
				{
					headers: {
						Upgrade: "websocket",
						"Sec-WebSocket-Protocol": `loopback.v1, loopback.ticket.${offered}`,
					},
				},
				edge,
			);

			return {
				status: response.status,
				headers: Object.fromEntries(response.headers),
				body: await response.text(),
			};
		};

		// A workspace with no core, refused by the edge; a ticket that names no workspace, refused by
		// the edge; one naming no store of the core's, refused by the core; and a wrong secret for the
		// owner's own store, refused by that store.
		const unknown = await answered(wrapTicket("missing", `${workspaceRef}.secret`));
		const unrouted = await answered("nonsense");
		const unstored = await answered(wrapTicket("default", `p${"0".repeat(64)}.secret`));
		const wrong = await answered(wrapTicket("default", `${ownerRef}.wrong-secret`));
		expect(wrong.status).toBe(401);
		expect(unknown).toEqual(wrong);
		expect(unrouted).toEqual(wrong);
		expect(unstored).toEqual(wrong);
		expect(wrong.headers).not.toHaveProperty("www-authenticate");

		// The header path's 401 keeps its challenge: a bearer token is what it asks for.
		const unsigned = await fetchEdge(
			`${BASE}/events?feed=own`,
			{ headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": "loopback.v1" } },
			edge,
		);

		expect(unsigned.status).toBe(401);
		expect(unsigned.headers.get("WWW-Authenticate")).toBe('Bearer realm="loopback"');
	});

	it("a vouched call whose adapter throws NoCore answers 500 with an incident", async () => {
		const vouched = deploy({
			cores: () => ({
				of: () => {
					throw new NoCore("No core for the owner's workspace.");
				},
			}),
		});

		const response = await api("/snapshot", { edge: vouched });
		expect(response.status).toBe(500);
		const problem: { code: string; message: string } = await response.json();
		expect(problem.code).toBe("server.defect");
		expect(problem.message).toMatch(/Incident /);
	});
});

describe("an upload to the removed two-part path", () => {
	it("cancels a PUT to the removed two-part upload path, answering that no route serves it", async () => {
		const { state, body } = streamed();

		// `/uploads/<store>/<token>`, as uploads were addressed before they named their workspace.
		const response = await putStreamed(
			"default",
			body,
			edge,
			`${BASE}/uploads/${workspaceRef}/any-token`,
		);

		expect(response.status).toBe(404);
		expect(await response.json()).toEqual(NO_ROUTE);
		await expect.poll(() => state.cancelled).toBe(true);
	});
});

describe("an upload's body cancel", () => {
	it("never holds the answer back, however long the body's cancel takes", async () => {
		const { state, body } = streamed(false);
		const ctx = createExecutionContext();

		const answered = edge.fetch(
			new Request(
				`${BASE}/uploads/missing/${workspaceRef}/any-token`,
				// SAFETY: a streamed body is sent with duplex "half", which the runtime takes and
				// RequestInit's type leaves out; the rest is a RequestInit's.
				{
					method: "PUT",
					body,
					duplex: "half",
					headers: { "Content-Type": "image/png", "Content-Length": String(png.byteLength) },
				} as RequestInit,
			),
			env,
			ctx,
		);

		const timeout = new Promise<"late">((resolve) => {
			setTimeout(() => resolve("late"), 2000);
		});

		const response = await Promise.race([answered, timeout]);
		assert(response !== "late");
		expect(response.status).toBe(404);
		await expect.poll(() => state.cancelled).toBe(true);
	});

	it("leaves a stored upload alone: 201, and the file is stored", async () => {
		const issued = issuedUpload(await core().createUpload(OWNER, "image/png"));

		const body = new ReadableStream<Uint8Array>({
			start: (controller) => {
				controller.enqueue(png);
				controller.close();
			},
		});

		const response = await putStreamed(
			"default",
			body,
			edge,
			`${BASE}/uploads/default/${issued.storeRef}/${issued.token}`,
		);

		expect(response.status).toBe(201);
		expect(await response.json()).toMatchObject({ uploadId: issued.uploadId });
	});
});

describe("an upload refused without being read", () => {
	it("told to retry later cancels its body and answers 503", async () => {
		const behind = deploy({ cores: () => ({ of: () => rpcOf(env.OLD_CORE) }) });
		const { state, body } = streamed();
		const response = await putStreamed("acme", body, behind);
		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({ code: "core.retry_later" });
		await expect.poll(() => state.cancelled).toBe(true);
	}, 30_000);
});
