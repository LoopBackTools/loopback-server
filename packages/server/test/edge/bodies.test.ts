import { EVENTS_PROTOCOL, TICKET_PROTOCOL_PREFIX } from "@loopbacktools/contract";
import { openApiDocument } from "@loopbacktools/contract/document";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { BODY_MAX } from "../../src/edge/bodies.ts";
import { BATCH_MAX } from "../../src/edge/mcp/cancel.ts";
import { budgetsFor, rpcOf, uploadPath } from "../../src/edge/index.ts";
import { issuedUpload } from "../core/answered.ts";
import { TEST_BUDGETS } from "./deployment.ts";
import { fixture } from "./fixture-mount.ts";
import {
	api,
	BASE,
	callTool,
	core,
	counted,
	deploy,
	fetchEdge,
	opened,
	ORIGIN,
	OWNER,
	ownerRef,
	reply,
	textOf,
	TOKENS,
} from "./helpers.ts";

/**
 * Every body the edge takes in is held to one size and one time, at each of its three ways in: the
 * contract's routes, `/mcp`, and a mount's paths. Nobody it turns away has a body read, and an upload
 * stays a stream.
 */

/** How long a body may take at `QUICK`'s deployments. */
const BODY_MS = 300;

const QUICK = budgetsFor("free", { ...TEST_BUDGETS, waitMs: 60_000, bodyMs: BODY_MS });

const pause = (ms: number) =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

const AGENT = { Authorization: `Bearer ${TOKENS.owner.agents}` };

/** Each way in: where it is, how it is asked, and what its refusal says in its own framing. */
const WAYS_IN = [
	{
		way: "a route of the contract's",
		url: `${BASE}/agent/questions`,
		method: "PUT",
		told: (message: string) => ({ code: "request.invalid", message }),
	},
	{
		way: "/mcp",
		url: `${ORIGIN}/mcp`,
		method: "POST",
		// A body that breaks off is no JSON, JSON-RPC's parse error; the others are the server's refusals.
		told: (message: string, status: number) => ({
			jsonrpc: "2.0",
			error: { code: status === 400 ? -32_700 : -32_000, message },
			id: null,
		}),
	},
	{
		way: "a mount's path",
		url: `${ORIGIN}/fixture/hello`,
		method: "POST",
		told: (message: string) => ({ code: "request.invalid", message }),
	},
] as const;

/** Sends a body to one way in of a deployment with a mount, with an agent's token unless told not to. */
const sent = async (
	{ url, method }: (typeof WAYS_IN)[number],
	body: BodyInit,
	{
		headers = AGENT,
		mount = fixture().mount,
	}: { headers?: HeadersInit; mount?: ReturnType<typeof fixture>["mount"] } = {},
) => {
	const all = new Headers(headers);
	all.set("Content-Type", "application/json");
	all.set("Accept", "application/json, text/event-stream");

	return fetchEdge(url, { method, headers: all, body }, deploy({ budgets: () => QUICK }, [mount]));
};

/** A body that sends `first` and then does `then`, counting how often it is asked for more. */
const streamed = (
	first: Uint8Array,
	then: (body: ReadableStreamDefaultController<Uint8Array>) => void = () => undefined,
) => {
	let asked = 0;

	const body = new ReadableStream<Uint8Array>(
		{
			pull: (controller) => {
				asked += 1;

				if (asked === 1) {
					controller.enqueue(first);
				} else {
					then(controller);
				}
			},
		},
		// Nothing is sent before somebody reads.
		{ highWaterMark: 0 },
	);

	return { body, asked: () => asked };
};

describe.each(WAYS_IN)("a body sent to $way", (way) => {
	it("is refused past the most it may be, and not at it", async () => {
		const most = await sent(way, " ".repeat(BODY_MAX));
		const more = await sent(way, " ".repeat(BODY_MAX + 1));

		expect(most.status).not.toBe(413);
		expect(more.status).toBe(413);
		expect(await more.json()).toEqual(
			way.told("The request is too large: its body may be up to 4 MB.", 413),
		);
	});

	it("is refused once it has taken too long", async () => {
		const answer = await sent(way, streamed(new Uint8Array(10)).body);

		expect(answer.status).toBe(408);
		expect(await answer.json()).toEqual(
			way.told("The rest of the request didn't arrive in time. Send it again.", 408),
		);
	});

	it("is refused when it breaks off", async () => {
		const left = streamed(new Uint8Array(10), (body) => {
			body.error(new Error("The client left."));
		});

		const answer = await sent(way, left.body);

		expect(answer.status).toBe(400);
		expect(await answer.json()).toEqual(
			way.told("The request ended before all of it was sent. Send it again.", 400),
		);
	});

	it("isn't read for a caller the gate doesn't let in", async () => {
		const { body, asked } = streamed(new Uint8Array(10));

		expect((await sent(way, body, { headers: {} })).status).toBe(401);
		expect(asked()).toBe(0);
	});
});

describe("a caller the deployment turns away", () => {
	it("has no body read by a route", async () => {
		const { body, asked } = streamed(new Uint8Array(10));

		const answer = await fetchEdge(
			`${BASE}/agent/questions`,
			{ method: "PUT", headers: { ...AGENT, "Content-Type": "application/json" }, body },
			deploy({
				budgets: () => QUICK,
				admit: () => async () => ({ status: 429, code: "over.limit", message: "Too many." }),
			}),
		);

		expect(answer.status).toBe(429);
		expect(asked()).toBe(0);
	});
});

describe("a mount", () => {
	it("is handed the request whole, with the signal its client leaves by", async () => {
		const handed: Array<{ text: string; signal: AbortSignal; type: string | null }> = [];

		const { mount } = fixture(undefined, async (request) => {
			const { signal, headers } = request;
			handed.push({ text: await request.text(), signal, type: headers.get("Content-Type") });

			return new Response(null, { status: 204 });
		});

		const client = new AbortController();

		const request = new Request(`${ORIGIN}/fixture/hello`, {
			method: "POST",
			headers: { ...AGENT, "Content-Type": "text/plain" },
			body: "hello",
			signal: client.signal,
		});

		const ctx = createExecutionContext();
		const answer = await deploy({}, [mount]).fetch(request, env, ctx);
		await waitOnExecutionContext(ctx);

		expect(answer.status).toBe(204);
		expect(handed.map(({ text, type }) => ({ text, type }))).toEqual([
			{ text: "hello", type: "text/plain" },
		]);
		expect(handed[0]?.signal.aborted).toBe(false);
		client.abort();
		expect(handed[0]?.signal.aborted).toBe(true);
	});
});

/** The headers by which a request says it has a body, as a client or a proxy may send them on any. */
const FRAMED = [
	["a body of no bytes", { "Content-Length": "0" }],
	["a body of two bytes", { "Content-Length": "2" }],
	["a body in pieces", { "Transfer-Encoding": "chunked" }],
] as const;

/** A way in, whose credential reads there, and how it is answered. */
const READ = [
	["a route of the contract's", `${BASE}/snapshot`, TOKENS.owner.inbox, 200],
	["/mcp", `${ORIGIN}/mcp`, TOKENS.owner.agents, 405],
	["a mount's path", `${ORIGIN}/fixture/hello`, TOKENS.owner.agents, 200],
] as const;

/**
 * Asks the edge over a binding, where the runtime makes the request the edge is handed, as it does of
 * one that comes over a socket: one made here could have no body where its method gives it no meaning.
 */
const askedOver = async (url: string, method: string, headers: Record<string, string>) => {
	const answer = await exports.MountedEdge.fetch(url, { method, headers });

	return { status: answer.status, text: await answer.text() };
};

describe.each(READ)("a request that only reads, at %s", (_, url, token, status) => {
	it.each(
		["GET", "HEAD"].flatMap((method) =>
			FRAMED.map(([what, framing]) => [method, what, framing] as const),
		),
	)("is answered as ever where it is a %s that says it has %s", async (method, _what, framing) => {
		const headers = { Authorization: `Bearer ${token}` };
		const plain = await askedOver(url, method, headers);

		expect(plain.status).toBe(status);
		expect(await askedOver(url, method, { ...headers, ...framing })).toEqual(plain);
	});
});

describe("the live connection", () => {
	it("opens for a request that says it has a body of no bytes, as a proxy may have it", async () => {
		const issued = await api("/events/tickets?feed=own", { method: "POST" });
		const { ticket } = await issued.json<{ readonly ticket: string }>();

		const { status, webSocket } = await exports.MountedEdge.fetch(`${BASE}/events`, {
			headers: {
				Upgrade: "websocket",
				"Sec-WebSocket-Protocol": `${EVENTS_PROTOCOL}, ${TICKET_PROTOCOL_PREFIX}${ticket}`,
				"Content-Length": "0",
			},
		});

		expect(status).toBe(101);
		webSocket?.accept();
		webSocket?.close();
	});
});

/** What the mount says it was handed, for a request of no body but what its headers say. */
const handed = async (method: string, headers: Record<string, string>) => {
	const { text } = await askedOver(`${ORIGIN}/fixture/hello`, method, { ...AGENT, ...headers });

	return text;
};

describe("what a mount is handed", () => {
	it.each(FRAMED)("has no body of a GET's that says it has %s", async (_, framing) => {
		expect(JSON.parse(await handed("GET", framing))).toEqual({
			method: "GET",
			hasBody: false,
			length: null,
			pieces: null,
			text: "",
		});
	});

	it("has the body of any other, also one of no bytes", async () => {
		expect(JSON.parse(await handed("DELETE", { "Content-Length": "0" }))).toMatchObject({
			method: "DELETE",
			text: "",
		});

		const posted = await exports.MountedEdge.fetch(`${ORIGIN}/fixture/hello`, {
			method: "POST",
			headers: AGENT,
			body: "{}",
		});

		expect(await posted.json()).toMatchObject({ method: "POST", hasBody: true, text: "{}" });
	});
});

describe("the time a body may take", () => {
	it("ends with the body: a call that waits longer than that for its reply still gets it", async () => {
		const edge = deploy({ budgets: () => QUICK });
		const question = `Which colour, after a while? ${crypto.randomUUID()}`;

		const call = callTool(
			"ask_question",
			{ questions: [{ question }], project: "edge-test" },
			{ edge, declare: false },
		);

		const ask = await opened((one) => JSON.stringify(one).includes(question));
		await pause(BODY_MS * 4);

		const answered = await reply(ask.id, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: [], text: "Blue, in the end." }],
		});

		expect(answered.ok).toBe(true);
		expect(textOf((await call).result ?? {})).toContain("Blue, in the end.");
	});
});

/** Sends a batch of `size` messages, the first a cancel in a session: its status, and the cancels. */
const batch = async (size: number) => {
	const calls: Array<string> = [];

	const edge = deploy({ cores: () => ({ of: () => counted(rpcOf(env.CORE), calls) }) });

	const answer = await fetchEdge(
		`${ORIGIN}/mcp`,
		{
			method: "POST",
			headers: {
				...AGENT,
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				"Mcp-Session-Id": "session-1",
			},
			body: JSON.stringify([
				{ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } },
				...Array.from({ length: size - 1 }, () => ({
					jsonrpc: "2.0",
					method: "notifications/progress",
					params: { progressToken: 1, progress: 1 },
				})),
			]),
		},
		edge,
	);

	return { status: answer.status, cancels: calls.filter((call) => call === "cancelCall").length };
};

describe("a batch sent to /mcp", () => {
	it("has its cancels passed on just where the SDK takes the batch", async () => {
		expect(await batch(BATCH_MAX)).toEqual({ status: 202, cancels: 1 });
		expect(await batch(BATCH_MAX + 1)).toEqual({ status: 400, cancels: 0 });
	});
});

describe("an upload", () => {
	it("is the one operation that takes a body and asks for no bearer token", () => {
		const { paths } = openApiDocument;

		const open = Object.entries(paths).flatMap(([path, operations]) =>
			Object.entries(operations ?? {}).flatMap(([method, operation]) => {
				// SAFETY: the contract's OpenAPI document holds each path as an item of operations by method,
				// each with the body it takes and the security it asks for, where it has them.
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the document's operations are typed as any, and naming the two fields read here takes the any away
				const { requestBody, security } = operation as {
					readonly requestBody?: object;
					readonly security?: ReadonlyArray<object>;
				};

				const gated = security?.every((one) => "BearerAuth" in one) === true && security.length > 0;

				return requestBody === undefined || gated ? [] : [`${method} ${path}`];
			}),
		);

		expect(open).toEqual(["put /uploads/{workspace}/{storeRef}/{token}"]);
	});

	it("goes through past the most another body may be, and reaches the core before its last byte is sent", async () => {
		const size = BODY_MAX + 1024 * 1024;
		const first = new Uint8Array(BODY_MAX);
		// An MP4's first box, which says what it is.
		first.set([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);

		const calls: Array<string> = [];
		const { promise: reached, resolve: reach } = Promise.withResolvers<void>();

		const edge = deploy({
			budgets: () => QUICK,
			cores: () => ({
				of: () =>
					counted(rpcOf(env.CORE), {
						push: (call: string) => {
							if (call === "Uploads_store") {
								reach();
							}

							return calls.push(call);
						},
					}),
			}),
		});

		const { readable, writable } = new FixedLengthStream(size);
		const writer = writable.getWriter();
		const issued = issuedUpload(await core().createUpload(OWNER, "video/mp4"));

		const answer = fetchEdge(
			`${ORIGIN}${uploadPath({ workspace: "default", storeRef: ownerRef, token: issued.token })}`,
			{
				method: "PUT",
				headers: { "Content-Type": "video/mp4", "Content-Length": String(size) },
				body: readable,
			},
			edge,
		);

		await writer.write(first);
		await reached;
		// Longer than any other body may take.
		await pause(BODY_MS * 2);
		await writer.write(new Uint8Array(size - first.length));
		await writer.close();

		expect((await answer).status).toBe(201);
		expect(calls).toContain("Uploads_store");
	});
});
