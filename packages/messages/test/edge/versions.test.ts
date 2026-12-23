import { budgetsFor, createEdge, inboxAt } from "@loopbacktools/server/edge";
import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect, Stream } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Messages, MessagesClient } from "../../src/client/index.ts";
import type { Update } from "../../src/client/index.ts";
import { OLDEST_SERVED, REVISION_HEADER } from "../../src/contract/index.ts";
import { Page, REVISION } from "../../src/contract/schema.ts";
import { MessagesCore } from "../../src/core/index.ts";
import { messagesMount } from "../../src/edge/index.ts";
import { DEV_MESSAGES, DEV_PORTS } from "../../dev/edge.ts";
import { callTool, closeMcp, edgeWith, refusedIn } from "./mcp-calls.ts";
import type { Edge } from "./mcp-calls.ts";
import { BASE, closeAll, freshBoard, holderToken, ok, post, send, TOKENS } from "./requests.ts";

/**
 * Messages' revision on its crossings past the core, as the server's own (docs/versioned-messages.md):
 * every answer of the mount's names a revision of Messages' contract (`Loopback-Messages-Revision`),
 * the one the request named where the mount serves it, and the latest otherwise; a request naming one
 * it doesn't serve is refused `reload`, running nothing; its client names its own on every request, and
 * hears when Messages no longer serves it; and the edge sends a workspace's core nothing until the core
 * speaks the edge's revision or a later one.
 */

afterEach(async () => {
	closeAll();
	await closeMcp();
});

/** The revision a header names Messages' contract at, as the code writes it. */
const NAMED = String(REVISION);

/** What `REVISION_HEADER` a request names, or none. */
const naming = (revision: string | undefined): Record<string, string> =>
	revision === undefined ? {} : { [REVISION_HEADER]: revision };

/** The names a list header of `response`'s holds, as a browser reads one, in lower case. */
const listed = (response: Response, header: string) =>
	(response.headers.get(header) ?? "").split(",").map((name) => name.trim().toLowerCase());

/** A read of `board` through `token`, naming `revision`, or none. */
const readNaming = (board: string, token: string, revision: string | undefined) =>
	send("/read", {
		method: "POST",
		token,
		body: JSON.stringify({ board }),
		headers: { "Content-Type": "application/json", ...naming(revision) },
	});

describe("Messages' revision over HTTP", () => {
	it("names the revision of the contract its code writes on every answer, a refusal's as well", async () => {
		const board = freshBoard();
		await holderToken(TOKENS.ada.agents, board, "writer");

		const read = await readNaming(board, TOKENS.ada.agents, NAMED);
		const refused = await post("/post", TOKENS.ada.inbox, { as: "nobody.x", text: "Hi" });
		const unrouted = await send("/nowhere", { token: TOKENS.ada.agents });

		for (const [what, answer] of [
			["read", read],
			["refused", refused],
			["unrouted", unrouted],
		] as const) {
			expect(answer.headers.get(REVISION_HEADER), what).toBe(NAMED);
		}

		expect(read.status).toBe(200);
		expect(refused.status).toBe(403);
		expect(unrouted.status).toBe(404);
	});

	it("names it on what the edge writes itself: its 401, and a 500 for a deployment set up wrong", async () => {
		const unauthenticated = await send("/boards", {});
		const refused = await send("/boards", { token: "not-a-token" });

		// The core of a Worker whose key is unset, as a deployment that never set it serves one.
		const keyless = new MessagesCore(createExecutionContext(), { ...env, MESSAGES_KEY: "" });
		const unset = edgeWith(budgetsFor("free"), { core: () => keyless });

		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

		const failed = await unset(
			new Request(`${BASE}/boards`, { headers: { Authorization: `Bearer ${TOKENS.ada.agents}` } }),
		);

		errors.mockRestore();

		expect(unauthenticated.status).toBe(401);
		expect(refused.status).toBe(401);
		expect(failed.status).toBe(500);
		expect(await failed.json()).toMatchObject({ code: "server.not_configured" });

		for (const [what, headers] of [
			["unauthenticated", unauthenticated.headers],
			["refused", refused.headers],
			["failed", failed.headers],
		] as const) {
			expect(headers.get(REVISION_HEADER), what).toBe(NAMED);
		}
	});

	it("refuses a request naming a revision it doesn't serve 409 reload, running nothing, and serves one naming none", async () => {
		const board = freshBoard();
		const writer = await holderToken(TOKENS.ada.agents, board, "writer");

		for (const revision of [
			String(REVISION + 1),
			String(OLDEST_SERVED - 1),
			`0${REVISION}`,
			`${REVISION}.0`,
			"r2",
			"",
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one revision after another, each refused before it runs
			const refused = await send("/post", {
				method: "POST",
				token: TOKENS.ada.agents,
				body: JSON.stringify({ as: writer, text: `From revision ${revision}` }),
				headers: { "Content-Type": "application/json", ...naming(revision) },
			});

			expect(refused.status, revision).toBe(409);
			expect(refused.body, revision).toEqual({
				code: "reload",
				message: "This is from another version of Messages than the server. Reload it.",
			});
			expect(refused.headers.get(REVISION_HEADER), revision).toBe(NAMED);
		}

		// None of them was posted; a request naming none, as a client from before the header, is
		// taken to write this revision.
		const page = ok(await readNaming(board, TOKENS.ada.agents, undefined), Page);

		expect(page.entries.map(({ kind }) => kind)).toEqual(["claimed"]);
	});

	it("answers a request in the older revision it names, where the mount still serves it, on every answer", async () => {
		const latest = REVISION + 1;
		const edge = edgeWith(budgetsFor("free"), { revisions: { oldest: REVISION, latest } });

		const ask = (path: string, revision: string | undefined, token?: string) => {
			const headers = new Headers(naming(revision));

			if (token !== undefined) {
				headers.set("Authorization", `Bearer ${token}`);
			}

			return edge(new Request(`${BASE}${path}`, { headers }));
		};

		for (const [path, token, status] of [
			["/boards", TOKENS.ada.agents, 200],
			["/nowhere", TOKENS.ada.agents, 404],
			["/boards", undefined, 401],
			["/boards/a-board/live", TOKENS.ada.inbox, 426],
		] as const) {
			for (const [named, says] of [
				[NAMED, NAMED],
				[String(latest), String(latest)],
				[undefined, String(latest)],
			] as const) {
				// oxlint-disable-next-line no-await-in-loop -- one request at a time, so a failure names the one it was for
				const answer = await ask(path, named, token);
				expect(answer.status, path).toBe(status);
				expect(answer.headers.get(REVISION_HEADER), `${path}, naming ${named}`).toBe(says);
			}
		}

		const refused = await ask("/boards", String(latest + 1), TOKENS.ada.agents);
		expect(refused.status).toBe(409);
		expect(refused.headers.get(REVISION_HEADER)).toBe(String(latest));
	});

	it("is a header the inbox's origin may send and read across origins, as the edge's CORS says", async () => {
		const inbox = "https://inbox.test";

		const edge = createEdge({ ...DEV_PORTS, inbox: () => inboxAt(inbox) }, [
			messagesMount(DEV_MESSAGES),
		]);

		/** What the edge answers `request`, as the Worker would. */
		const fetched = async (request: Request) => edge.fetch(request, env, createExecutionContext());

		const preflight = await fetched(
			new Request(`${BASE}/read`, {
				method: "OPTIONS",
				headers: {
					Origin: inbox,
					"Access-Control-Request-Method": "POST",
					"Access-Control-Request-Headers": `authorization,content-type,${REVISION_HEADER.toLowerCase()}`,
				},
			}),
		);

		expect(preflight.status).toBe(204);
		expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(inbox);
		expect(listed(preflight, "Access-Control-Allow-Headers")).toContain(
			REVISION_HEADER.toLowerCase(),
		);

		const board = freshBoard();
		await holderToken(TOKENS.ada.agents, board, "writer");

		const read = await fetched(
			new Request(`${BASE}/read`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${TOKENS.ada.agents}`,
					"Content-Type": "application/json",
					Origin: inbox,
					[REVISION_HEADER]: NAMED,
				},
				body: JSON.stringify({ board }),
			}),
		);

		expect(read.status).toBe(200);
		expect(read.headers.get("Access-Control-Allow-Origin")).toBe(inbox);
		expect(listed(read, "Access-Control-Expose-Headers")).toContain(REVISION_HEADER.toLowerCase());
		expect(read.headers.get(REVISION_HEADER)).toBe(NAMED);
	});
});

/**
 * A core of this Worker's that answers `revision` with `revision`, counting how often it is asked,
 * as a workspace's core on older or newer code does.
 */
const coreAt = (revision: number) => {
	const asked = { revision: 0 };

	class Answering extends MessagesCore {
		override revision() {
			asked.revision += 1;

			return Promise.resolve(revision);
		}
	}

	return { core: new Answering(createExecutionContext(), env), asked };
};

/** An edge whose every workspace's core is `core`. */
const edgeOver = (core: MessagesCore): Edge => edgeWith(budgetsFor("free"), { core: () => core });

describe("the edge, meeting its core", () => {
	it("serves a core that speaks its revision, asking it once", async () => {
		const { core, asked } = coreAt(REVISION);
		const edge = edgeOver(core);

		for (let calls = 0; calls < 3; calls++) {
			// oxlint-disable-next-line no-await-in-loop -- one call after another, the first leaving the check remembered
			const boards = await edge(
				new Request(`${BASE}/boards`, {
					headers: { Authorization: `Bearer ${TOKENS.ada.agents}` },
				}),
			);

			expect(boards.status).toBe(200);
		}

		expect(asked.revision).toBe(1);
	});

	it("serves a core ahead of it, as a core rolls out before its edge", async () => {
		const { core } = coreAt(REVISION + 1);

		const boards = await edgeOver(core)(
			new Request(`${BASE}/boards`, { headers: { Authorization: `Bearer ${TOKENS.ada.agents}` } }),
		);

		expect(boards.status).toBe(200);
	});

	// Each call waits out the edge's three asks again, a second apart, before it is refused.
	it("sends a core still behind nothing, answering 503 core.retry_later over HTTP and the same refusal over MCP", async () => {
		const { core, asked } = coreAt(REVISION - 1);
		const edge = edgeOver(core);

		const boards = await edge(
			new Request(`${BASE}/boards`, { headers: { Authorization: `Bearer ${TOKENS.ada.agents}` } }),
		);

		expect(boards.status).toBe(503);
		expect(await boards.json()).toMatchObject({ code: "core.retry_later" });
		// The edge writes it, as it writes its own 503s, naming the revision as the mount's answers do.
		expect(boards.headers.get(REVISION_HEADER)).toBe(NAMED);
		// Asked once, and three times again a second apart, as the server's edge asks its own core.
		expect(asked.revision).toBe(4);

		const posting = await callTool("post_message", { as: "writer.x", text: "Hi" }, { edge });

		expect(refusedIn(posting.result)).toMatchObject({
			code: "core.retry_later",
			next: "Make the same call again after retryAfter seconds.",
		});
	}, 15_000);
});

/** What the development edge answers, with what `rewrite` does to each request first. */
const edgeRewriting =
	(rewrite: (headers: Headers) => void): typeof fetch =>
	async (input, init) => {
		const request = new Request(input, init);
		rewrite(request.headers);

		return exports.default.fetch(request);
	};

describe("the Messages client, across versions", () => {
	it("names its revision on every request, and hears none newer from this edge", async () => {
		const named: Array<string | null> = [];

		const client = new MessagesClient({
			baseUrl: "https://messages.test",
			token: TOKENS.ada.agents,
			fetch: edgeRewriting((headers) => {
				named.push(headers.get(REVISION_HEADER));
			}),
		});

		const heard: Array<Update> = [];
		const stop = client.onUpdate((update) => heard.push(update));

		await client.boards();
		stop();

		expect(named).toEqual([NAMED]);
		expect(heard).toEqual(["none"]);
	});

	it("goes on, with no update to ask for, where the server writes a later revision and still serves its own", async () => {
		const edge = edgeWith(budgetsFor("free"), {
			revisions: { oldest: REVISION, latest: REVISION + 1 },
		});

		const client = new MessagesClient({
			baseUrl: "https://messages.test",
			token: TOKENS.ada.agents,
			fetch: async (input, init) => edge(new Request(input, init)),
		});

		const heard: Array<Update> = [];
		const stop = client.onUpdate((update) => heard.push(update));

		await client.boards();
		stop();

		expect(heard).toEqual(["none"]);
	});

	it("needs an update once the server names a later revision, or refuses it reload", async () => {
		for (const [what, fetcher] of [
			[
				"later",
				async (input: RequestInfo | URL, init?: RequestInit) => {
					const answer = await exports.default.fetch(new Request(input, init));
					const later = new Response(answer.body, answer);
					later.headers.set(REVISION_HEADER, String(REVISION + 1));

					return later;
				},
			],
			[
				"rolled back",
				edgeRewriting((headers) => {
					headers.set(REVISION_HEADER, String(REVISION + 1));
				}),
			],
		] as const) {
			const update = Effect.gen(function* () {
				const messages = yield* Messages;
				yield* Effect.exit(messages.boards);

				return yield* Stream.runHead(messages.update);
			}).pipe(
				Effect.provide(
					Messages.layer({
						baseUrl: "https://messages.test",
						token: TOKENS.ada.agents,
						fetch: fetcher,
					}),
				),
			);

			// oxlint-disable-next-line no-await-in-loop -- one client after another
			expect(await Effect.runPromise(update), what).toMatchObject({ value: "required" });
		}
	});
});
