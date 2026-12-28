import {
	BUILD_HEADER,
	NO_ROUTE,
	REVISION_HEADER,
	SOCKET_LASTS_HEADER,
} from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { Effect, Predicate } from "effect";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { JWTPayload } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import { createEdge, jwtGate, NoCore, NotConfigured, RetryLater } from "../../src/edge/index.ts";
import type { Access, Admit, EdgePorts, Mount, MountCall } from "../../src/edge/index.ts";
import { PORTS, TEST_BUDGETS } from "./deployment.ts";
import { createDpopKey, dpopProof } from "./dpop.ts";
import type { DpopKey } from "./dpop.ts";
import { fixture, fixtureCore } from "./fixture-mount.ts";
import type { FixtureCore } from "./fixture-mount.ts";
import {
	AUDIENCE,
	BASE,
	deploy,
	fetchEdge,
	ISSUER,
	jwtDeployment,
	MAX_LIFETIME_SECONDS,
	ORIGIN,
	TOKENS,
} from "./helpers.ts";
import type { JsonObject } from "../json.ts";

/**
 * A deployment's mount is served behind the edge's own gate, router and failure handling: its paths
 * are among the edge's, answered for a caller the gate let in as the mount serves that caller, with
 * the edge's headers, all but the inbox's revision, which is the inbox's own.
 */

/** A path of the fixture mount's. */
const AT = `${ORIGIN}/fixture/hello`;

/** The owner's agents' token, as a request to the token-gated test deployment carries it. */
const OWNER = { Authorization: `Bearer ${TOKENS.owner.agents}` };

/** The names a list header of `response`'s holds, as a browser reads one. */
const listed = (response: Response, header: string) =>
	(response.headers.get(header) ?? "").split(",").map((name) => name.trim());

/** The fixture mount, failing with `error` as it says whom it serves. */
const cannotSay = (error: Error) =>
	fixture(async () => {
		throw error;
	});

/** What the owner's agents are answered at the fixture's path, by an edge with `mount`. */
const askWith = async (mount: Mount<Env>) => fetchEdge(AT, { headers: OWNER }, deploy({}, [mount]));

describe("a mount's paths", () => {
	it("serves a mount's path to a caller it serves, as the gate let them in", async () => {
		const { mount, asked } = fixture();
		const { edge, token } = await jwtDeployment({}, {}, [mount]);

		const response = await fetchEdge(
			AT,
			{ headers: { Authorization: `Bearer ${await token({ workspace: "acme" }, "person-7")}` } },
			edge,
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			workspace: "acme",
			actor: "person-7",
			path: "/fixture/hello",
		});
		expect(asked.map(({ access }) => access.workspace)).toEqual(["acme"]);
	});

	it("hands the mount a caller's call and nothing else: who they are, the request's id, the deployment's budgets, work after the answer, and their core", async () => {
		const { mount, asked, calls } = fixture();
		const ray = "8f1c2d3e4a5b6c7d-LHR";
		const headers = { ...OWNER, "CF-Ray": ray };

		const response = await fetchEdge(AT, { headers }, deploy({}, [mount]));

		expect(response.status).toBe(200);
		expect(calls).toEqual([
			{
				admitted: asked[0],
				requestId: ray,
				budgets: TEST_BUDGETS,
				waitUntil: expect.any(Function),
				core: expect.any(Function),
				people: { list: expect.any(Function) },
			},
		]);
	});

	it("hands the mount who is in the caller's workspace, as the deployment names them, and asks for no one else's", async () => {
		const { mount, calls } = fixture();
		const asked: Array<Access> = [];
		const ada = { id: "ada", name: "Ada", email: "ada@example.com" };

		const edge = deploy(
			{
				people: () => ({
					list: (access) => {
						asked.push(access);

						return Effect.succeed([ada]);
					},
				}),
			},
			[mount],
		);

		expect((await fetchEdge(AT, { headers: OWNER }, edge)).status).toBe(200);
		// A mount that names no one asks nothing.
		expect(asked).toEqual([]);

		const [call] = calls;

		if (call === undefined) {
			throw new Error("The mount was handed no call.");
		}

		expect(await Effect.runPromise(call.people.list(call.admitted.access))).toEqual([ada]);
		expect(asked).toEqual([call.admitted.access]);
	});

	it("answers 404 NO_ROUTE when the mount serves nobody for this caller", async () => {
		const { mount, asked } = fixture(() => false);

		const response = await fetchEdge(AT, { headers: OWNER }, deploy({}, [mount]));

		expect(response.status).toBe(404);
		expect(await response.json()).toEqual(NO_ROUTE);
		// It was asked, for the caller the gate let in, and said it serves them nothing.
		expect(asked.map(({ access }) => access.actor.id)).toEqual(["owner"]);
	});

	it("waits for a mount that says later whom it serves, asked once for each request, of its own caller alone", async () => {
		const { mount, asked, calls } = fixture(async ({ access }) => {
			await scheduler.wait(1);

			return access.actor.id === "owner";
		});

		const edge = deploy({}, [mount]);
		const callers = { owner: TOKENS.owner.agents, ada: TOKENS.ada.agents };

		const ask = async (who: keyof typeof callers) =>
			(await fetchEdge(AT, { headers: { Authorization: `Bearer ${callers[who]}` } }, edge)).status;

		// In both orders on one edge, so no answer about one caller stands for the next.
		expect(await ask("owner")).toBe(200);
		expect(await ask("ada")).toBe(404);
		expect(await ask("owner")).toBe(200);
		expect(await Promise.all([ask("ada"), ask("owner")])).toEqual([404, 200]);
		expect(asked).toHaveLength(5);
		expect(calls.map(({ admitted }) => admitted.access.actor.id)).toEqual([
			"owner",
			"owner",
			"owner",
		]);
	});

	it("answers what a mount throws as it says whom it serves as a failure, never as a caller it doesn't serve", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const warnings = vi.spyOn(console, "warn").mockImplementation(() => undefined);

		const died = cannotSay(new Error("The switch can't be read."));
		const later = cannotSay(new RetryLater("The switch is being read."));

		const failed = await askWith(died.mount);
		const retried = await askWith(later.mount);

		expect(failed.status).toBe(500);
		expect(await failed.text()).toContain("Incident");
		expect(retried.status).toBe(503);
		expect(await retried.json()).toMatchObject({ code: "core.retry_later" });
		expect([errors.mock.calls.length, warnings.mock.calls.length]).toEqual([1, 1]);
		expect([...died.calls, ...later.calls]).toEqual([]);
		errors.mockRestore();
		warnings.mockRestore();
	});

	it("refuses, with the edge's 401, a caller whose credential ran out while the mount was saying whom it serves", async () => {
		const { mount, asked, calls } = fixture(async ({ expiresAt }) => {
			while (Date.now() <= expiresAt) {
				// oxlint-disable-next-line no-await-in-loop -- a wait for a moment on the clock
				await scheduler.wait(20);
			}

			return true;
		});

		const edge = deploy(
			{
				gate: () => ({
					authenticate: () =>
						Effect.sync(() => ({
							access: {
								workspace: "default",
								space: "default",
								actor: { id: "owner" },
								role: "owner" as const,
								as: "agent" as const,
							},
							expiresAt: Date.now() + 300,
							freshUntil: "unbounded" as const,
							claims: {},
						})),
					authorizationServers: Effect.succeed([]),
				}),
			},
			[mount],
		);

		expect((await fetchEdge(AT, { headers: OWNER }, edge)).status).toBe(401);
		expect(asked).toHaveLength(1);
		expect(calls).toEqual([]);
	});

	it("answers a caller the mount doesn't serve as the mount says, the same at every path of its", async () => {
		const unserved = { code: "fixture.none", message: "No fixture here." } as const;
		const { mount } = fixture(({ access }) => access.actor.id !== "owner");
		const edge = deploy({}, [{ ...mount, unserved, streams: (method) => method === "PUT" }]);

		const asked: ReadonlyArray<readonly [string, RequestInit]> = [
			["/fixture/hello", {}],
			["/fixture/none", {}],
			["/fixture/hello", { method: "POST", body: "{}" }],
			["/fixture/hello", { method: "PUT", body: "one" }],
			["/fixture/live", { headers: { Upgrade: "websocket" } }],
		];

		for (const [path, init] of asked) {
			const headers = new Headers(init.headers);
			headers.set("Authorization", OWNER.Authorization);
			// oxlint-disable-next-line no-await-in-loop -- one request after another
			const response = await fetchEdge(`${ORIGIN}${path}`, { ...init, headers }, edge);

			expect(response.status, path).toBe(404);
			// oxlint-disable-next-line no-await-in-loop -- the answer to the request above
			expect(await response.json()).toEqual({ code: "fixture.none", message: "No fixture here." });
		}

		// Nobody whom the gate doesn't let in is told.
		expect((await fetchEdge(AT, {}, edge)).status).toBe(401);
	});

	it("challenges an unauthenticated request to a mount's path with the edge's 401", async () => {
		const { mount, asked } = fixture();
		const { edge } = await jwtDeployment({}, {}, [mount]);

		const response = await fetchEdge(AT, {}, edge);

		expect(response.status).toBe(401);
		expect(response.headers.get("WWW-Authenticate")).toBe(
			`Bearer realm="loopback", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
		);
		expect(await response.json()).toMatchObject({ code: "auth.unauthorized" });
		expect(asked).toEqual([]);
	});

	it("serves them whatever the deployment's admission says, whose refusals are the inbox's", async () => {
		const { mount } = fixture();
		let admitted = 0;

		const refuseAll: Admit = async () => {
			admitted += 1;

			return { status: 403, code: "plan.refused", message: "Not on this plan." };
		};

		const edge = deploy({ admit: () => refuseAll }, [mount]);

		expect((await fetchEdge(AT, { headers: OWNER }, edge)).status).toBe(200);
		expect(admitted).toBe(0);
		// The control: the same deployment's admission refuses the inbox's API.
		expect((await fetchEdge(`${BASE}/whoami`, { headers: OWNER }, edge)).status).toBe(403);
		expect(admitted).toBe(1);
	});

	it("answers with the edge's headers, but names none of the inbox's revision or build", async () => {
		const { mount } = fixture();
		const edge = deploy({}, [mount]);

		const response = await fetchEdge(AT, { headers: OWNER }, edge);

		expect(response.status).toBe(200);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
		expect(response.headers.get(REVISION_HEADER)).toBeNull();
		expect(response.headers.get(BUILD_HEADER)).toBeNull();
		// The control: the same edge names both on the inbox's API.
		const api = await fetchEdge(`${BASE}/whoami`, { headers: OWNER }, edge);
		expect(api.headers.get(REVISION_HEADER)).toBe(String(REVISION));
		expect(api.headers.get(BUILD_HEADER)).not.toBeNull();
	});

	it("names the headers a mount declares on every answer to its paths, the edge's own among them", async () => {
		const headers = { "Fixture-Revision": "3" };
		const serving = { ...fixture().mount, headers };
		const servingNobody = { ...fixture(() => false).mount, headers };

		const failing = {
			...fixture(
				() => true,
				async () => {
					throw new Error("The fixture failed.");
				},
			).mount,
			headers,
		};

		const { edge: gated } = await jwtDeployment({}, {}, [serving]);
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

		const answers = {
			served: await fetchEdge(AT, { headers: OWNER }, deploy({}, [serving])),
			unauthenticated: await fetchEdge(AT, {}, gated),
			unserved: await fetchEdge(AT, { headers: OWNER }, deploy({}, [servingNobody])),
			failed: await fetchEdge(AT, { headers: OWNER }, deploy({}, [failing])),
		};

		errors.mockRestore();

		expect(Object.entries(answers).map(([what, { status }]) => [what, status])).toEqual([
			["served", 200],
			["unauthenticated", 401],
			["unserved", 404],
			["failed", 500],
		]);

		for (const [what, answer] of Object.entries(answers)) {
			expect(answer.headers.get("Fixture-Revision"), what).toBe("3");
		}

		// The control: the inbox's API names none of the mount's.
		const api = await fetchEdge(`${BASE}/whoami`, { headers: OWNER }, deploy({}, [serving]));

		expect(api.headers.get("Fixture-Revision")).toBeNull();
	});

	it("names the revision a request names on every answer to its paths, where the mount says which it serves", async () => {
		const headers = { "Fixture-Revision": { oldest: 3, latest: 5 } };
		const { edge } = await jwtDeployment({}, {}, [{ ...fixture().mount, headers }]);
		const served = deploy({}, [{ ...fixture().mount, headers }]);

		for (const [named, says] of [
			["3", "3"],
			["4", "4"],
			["5", "5"],
			[undefined, "5"],
			// One it doesn't serve is the mount's to refuse, and is told the latest.
			["2", "5"],
			["6", "5"],
			["04", "5"],
		] as const) {
			const naming = named === undefined ? {} : { "Fixture-Revision": named };

			// oxlint-disable-next-line no-await-in-loop -- each revision is named once the one before it was answered, so a failure names the revision it was for
			const answer = await fetchEdge(AT, { headers: { ...OWNER, ...naming } }, served);
			expect(answer.status, named).toBe(200);
			expect(answer.headers.get("Fixture-Revision"), named).toBe(says);

			// oxlint-disable-next-line no-await-in-loop -- the edge's own refusal, made as its revision's call above is
			const refused = await fetchEdge(AT, { headers: naming }, edge);
			expect(refused.status, named).toBe(401);
			expect(refused.headers.get("Fixture-Revision"), named).toBe(says);
		}
	});

	it("serves a request naming another revision of the inbox's contract, which the inbox's API refuses", async () => {
		const { mount } = fixture();
		const edge = deploy({}, [mount]);

		for (const revision of [String(REVISION + 1), "1"]) {
			const headers = { ...OWNER, [REVISION_HEADER]: revision };

			// oxlint-disable-next-line no-await-in-loop -- each revision is named once the one before it was served, so a failure names the revision it was for
			expect((await fetchEdge(AT, { headers }, edge)).status, revision).toBe(200);
			// oxlint-disable-next-line no-await-in-loop -- the control, made as its revision's call above is
			expect((await fetchEdge(`${BASE}/whoami`, { headers }, edge)).status, revision).toBe(409);
		}
	});

	it("lets the inbox's origin read a mount's paths across origins, as it reads the API", async () => {
		const inbox = "https://inbox.example";
		const { mount, asked } = fixture();

		const edge = deploy(
			{ inbox: () => ({ home: () => `${inbox}/`, url: ({ space }) => `${inbox}/w/${space}` }) },
			[mount],
		);

		const preflight = await fetchEdge(
			AT,
			{
				method: "OPTIONS",
				headers: {
					Origin: inbox,
					"Access-Control-Request-Method": "POST",
					"Access-Control-Request-Headers": "authorization,content-type",
				},
			},
			edge,
		);

		expect(preflight.status).toBe(204);
		expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(inbox);
		expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain("Authorization");
		// A preflight carries no credentials, and is answered before the gate or the mount hear of it.
		expect(asked).toEqual([]);

		const read = await fetchEdge(AT, { headers: { ...OWNER, Origin: inbox } }, edge);

		expect(read.status).toBe(200);
		expect(read.headers.get("Access-Control-Allow-Origin")).toBe(inbox);
		expect(read.headers.get("Vary")).toContain("Origin");

		const other = await fetchEdge(
			AT,
			{ headers: { ...OWNER, Origin: "https://evil.example" } },
			edge,
		);

		expect(other.headers.get("Access-Control-Allow-Origin")).toBeNull();
	});

	it("lets the inbox's origin send and read the headers a mount declares, on its paths alone", async () => {
		const inbox = "https://inbox.example";
		const mount: Mount<Env> = { ...fixture().mount, headers: { "Fixture-Revision": "3" } };

		const edge = deploy(
			{ inbox: () => ({ home: () => `${inbox}/`, url: ({ space }) => `${inbox}/w/${space}` }) },
			[mount],
		);

		/** A preflight from the inbox's origin to `url`, for a POST that sends `headers`. */
		const preflight = async (url: string) =>
			fetchEdge(
				url,
				{
					method: "OPTIONS",
					headers: {
						Origin: inbox,
						"Access-Control-Request-Method": "POST",
						"Access-Control-Request-Headers": "authorization,fixture-revision",
					},
				},
				edge,
			);

		const allowed = await preflight(AT);

		expect(allowed.status).toBe(204);
		expect(listed(allowed, "Access-Control-Allow-Headers")).toEqual([
			"Authorization",
			"Content-Type",
			"Fixture-Revision",
		]);

		const read = await fetchEdge(AT, { headers: { ...OWNER, Origin: inbox } }, edge);

		expect(read.status).toBe(200);
		expect(listed(read, "Access-Control-Expose-Headers")).toEqual([
			"Retry-After",
			"Fixture-Revision",
		]);

		// The control: the inbox's API lets the same origin send and read its own, and no mount's.
		const api = await preflight(`${BASE}/whoami`);

		expect(listed(api, "Access-Control-Allow-Headers")).toEqual([
			"Authorization",
			"Content-Type",
			REVISION_HEADER,
		]);

		const whoami = await fetchEdge(
			`${BASE}/whoami`,
			{ headers: { ...OWNER, Origin: inbox } },
			edge,
		);

		expect(listed(whoami, "Access-Control-Expose-Headers")).toEqual([
			"Retry-After",
			REVISION_HEADER,
			BUILD_HEADER,
			SOCKET_LASTS_HEADER,
		]);
	});

	it("lets the inbox's origin send and read the headers a mount lists for a browser, beside those it declares, and names none of them itself", async () => {
		const inbox = "https://inbox.example";

		const mount: Mount<Env> = {
			...fixture().mount,
			headers: { "Fixture-Revision": "3" },
			cors: { sent: ["If-None-Match", "Fixture-Path"], read: ["ETag", "Content-Disposition"] },
		};

		const edge = deploy(
			{ inbox: () => ({ home: () => `${inbox}/`, url: ({ space }) => `${inbox}/w/${space}` }) },
			[mount],
		);

		/** A preflight from the inbox's origin to `url`, for a PUT that sends `If-None-Match`. */
		const preflight = async (url: string) =>
			fetchEdge(
				url,
				{
					method: "OPTIONS",
					headers: {
						Origin: inbox,
						"Access-Control-Request-Method": "PUT",
						"Access-Control-Request-Headers": "authorization,if-none-match",
					},
				},
				edge,
			);

		const allowed = await preflight(AT);

		expect(allowed.status).toBe(204);
		expect(listed(allowed, "Access-Control-Allow-Headers")).toEqual([
			"Authorization",
			"Content-Type",
			"Fixture-Revision",
			"If-None-Match",
			"Fixture-Path",
		]);

		const read = await fetchEdge(AT, { headers: { ...OWNER, Origin: inbox } }, edge);

		expect(read.status).toBe(200);
		expect(listed(read, "Access-Control-Expose-Headers")).toEqual([
			"Retry-After",
			"Fixture-Revision",
			"ETag",
			"Content-Disposition",
		]);
		// Each is the mount's own to write, or the client's: the edge names only what the mount declares.
		expect(read.headers.get("Fixture-Revision")).toBe("3");

		for (const header of ["If-None-Match", "Fixture-Path", "ETag", "Content-Disposition"]) {
			expect(read.headers.get(header), header).toBeNull();
		}

		// The control: the inbox's API lets the same origin send none of them.
		expect(listed(await preflight(`${BASE}/whoami`), "Access-Control-Allow-Headers")).toEqual([
			"Authorization",
			"Content-Type",
			REVISION_HEADER,
		]);
	});
});

/** A path of the fixture mount's that takes the body it is sent as it comes. */
const STREAMED = `${ORIGIN}/fixture/notes/a.md`;

/** A mount on the fixture's paths that takes a PUT's body under `/fixture/notes/` itself, as it comes. */
const streaming = (answer: (request: Request) => Promise<Response>): Mount<Env> => ({
	...fixture(() => true, answer).mount,
	streams: (method, pathname) => method === "PUT" && pathname.startsWith("/fixture/notes/"),
});

/** The size of each piece a test's body comes in. */
const PIECE = 64 * 1024;

/** A body of `pieces` pieces, each sent as it is read, and how many have been read so far. */
const counted = (pieces: number) => {
	let read = 0;

	const body = new ReadableStream<Uint8Array>({
		pull: (controller) => {
			if (read === pieces) {
				controller.close();

				return;
			}

			read += 1;
			controller.enqueue(new Uint8Array(PIECE).fill(read % 251));
		},
	});

	return { body, read: () => read };
};

/** A body whose client sends a piece and then nothing more, and how often it was let go of. */
const stalled = () => {
	let cancels = 0;
	let sent = false;

	const body = new ReadableStream<Uint8Array>({
		pull: async (controller) => {
			if (!sent) {
				sent = true;
				controller.enqueue(new Uint8Array(PIECE));

				return;
			}

			await new Promise(() => {});
		},
		cancel: () => {
			cancels += 1;
		},
	});

	return { body, cancels: () => cancels };
};

describe("a body a mount takes as it comes", () => {
	it("arrives whole and unread, past the most the edge takes in, at the paths and methods the mount says", async () => {
		/** 5 MiB: more than the edge takes in of any other body. */
		const pieces = (5 * 1024 * 1024) / PIECE;
		let sent = counted(pieces);

		const mount = streaming(async (request) => {
			const before = sent.read();
			const bytes = new Uint8Array(await request.arrayBuffer());

			return Response.json({ before, size: bytes.byteLength, last: bytes.at(-1) });
		});

		const edge = deploy({}, [mount]);
		const put = { method: "PUT", headers: OWNER, body: sent.body };
		const response = await fetchEdge(STREAMED, put, edge);

		expect(response.status).toBe(200);

		const answer: { readonly before: number; readonly size: number; readonly last: number } =
			await response.json();

		expect(answer.size).toBe(pieces * PIECE);
		expect(answer.last).toBe(pieces % 251);
		// The mount was handed the request before the edge had read its body.
		expect(answer.before).toBeLessThan(pieces);

		// The control: the same body to a path, or with a method, the mount doesn't stream is the edge's
		// to take in, and is too large for it.
		for (const [method, url] of [
			["PUT", `${ORIGIN}/fixture/other`],
			["POST", STREAMED],
		] as const) {
			sent = counted(pieces);

			// oxlint-disable-next-line no-await-in-loop -- each is sent once the one before it was answered, so a failure names the request it was for
			const refused = await fetchEdge(url, { method, headers: OWNER, body: sent.body }, edge);

			expect(refused.status, `${method} ${url}`).toBe(413);
		}
	});

	it("is let go of where nobody read it: refused by the gate, by a mount that serves the caller nothing, or by the mount without reading it", async () => {
		const refusing = streaming(async () =>
			Response.json({ code: "note.too_large", message: "Too large." }, { status: 413 }),
		);

		const answers: Array<readonly [string, number, number]> = [];

		for (const [what, mount, headers] of [
			["the gate", refusing, {}],
			["serves nothing", { ...refusing, serves: () => () => false }, OWNER],
			["the mount", refusing, OWNER],
		] as const) {
			const sent = stalled();

			// oxlint-disable-next-line no-await-in-loop -- each is sent once the one before it was answered, so a failure names the request it was for
			const response = await fetchEdge(
				STREAMED,
				{ method: "PUT", headers, body: sent.body },
				deploy({}, [mount]),
			);

			answers.push([what, response.status, sent.cancels()]);
		}

		expect(answers).toEqual([
			["the gate", 401, 1],
			["serves nothing", 404, 1],
			["the mount", 413, 1],
		]);

		// The control: a body the mount read is the mount's, and isn't let go of.
		let cancelled = false;

		const whole = new ReadableStream<Uint8Array>({
			start: (controller) => {
				controller.enqueue(new TextEncoder().encode("the note"));
				controller.close();
			},
			cancel: () => {
				cancelled = true;
			},
		});

		const reading = streaming(async (request) => new Response(await request.text()));

		const response = await fetchEdge(
			STREAMED,
			{ method: "PUT", headers: OWNER, body: whole },
			deploy({}, [reading]),
		);

		expect(response.status).toBe(200);
		expect(await response.text()).toBe("the note");
		expect(cancelled).toBe(false);
	});
});

describe("a mount's answer", () => {
	it("is kept by no cache, whatever it says itself: a browser goes back to what it kept without asking", async () => {
		const answering = fixture(
			() => true,
			async (request) => {
				const status = Number(new URL(request.url).searchParams.get("status"));

				return new Response(status === 304 ? null : "the note", {
					status,
					headers: { "Cache-Control": "private, no-cache", ETag: '"1"' },
				});
			},
		).mount;

		const edge = deploy({}, [answering]);

		for (const status of [200, 304, 404]) {
			// oxlint-disable-next-line no-await-in-loop -- each is asked once the one before it was answered
			const response = await fetchEdge(`${AT}?status=${status}`, { headers: OWNER }, edge);

			expect(response.status).toBe(status);
			expect(response.headers.get("Cache-Control")).toBe("no-store");
			expect(response.headers.get("ETag")).toBe('"1"');
		}
	});
});

/** A gate that lets callers in until `over`, when their credential runs out. */
const ending = () => {
	let expiresAt = Number.POSITIVE_INFINITY;

	const gate: EdgePorts<Env>["gate"] = (env) => {
		const own = PORTS.gate(env);

		return {
			...own,
			authenticate: (request) =>
				Effect.map(own.authenticate(request), (admitted) => ({
					...admitted,
					get expiresAt() {
						return expiresAt;
					},
				})),
		};
	};

	return {
		gate,
		over: () => {
			expiresAt = Date.now();
		},
	};
};

/** What a caller is told whose credential has run out, as a JWT gate tells one who comes with it. */
const RUN_OUT = { code: "auth.unauthorized", message: "The token has expired." };

/** Answers with what the caller's core says. */
const saying = async (_request: Request, call: MountCall<FixtureCore>) =>
	Response.json(await (await call.core()).say("hello"));

/** A gate whose credential runs out as it lets the caller in, as one long in answering would. */
const runningOut: EdgePorts<Env>["gate"] = (env) => {
	const own = PORTS.gate(env);

	return {
		...own,
		authenticate: (request) =>
			Effect.map(own.authenticate(request), (admitted) => ({ ...admitted, expiresAt: Date.now() })),
	};
};

describe("a mount's core", () => {
	it("isn't handed to a caller whose credential ran out before the mount was handed their call: they're answered the edge's 401, and the mount is asked nothing", async () => {
		const { mount, asked, calls } = fixture();

		const response = await fetchEdge(AT, { headers: OWNER }, deploy({ gate: runningOut }, [mount]));

		expect({
			status: response.status,
			body: await response.json(),
			asked: asked.length,
			handed: calls.length,
		}).toEqual({ status: 401, body: RUN_OUT, asked: 0, handed: 0 });
	});

	it("is refused once the caller's credential has run out, with the edge's 401, and isn't reached", async () => {
		const { gate, over } = ending();
		let reached = 0;

		const { mount } = fixture(
			undefined,
			async (request, call) => {
				over();

				return saying(request, call);
			},
			undefined,
			() => () => {
				reached += 1;

				return fixtureCore();
			},
		);

		const response = await fetchEdge(AT, { headers: OWNER }, deploy({ gate }, [mount]));

		expect({ status: response.status, body: await response.json(), reached }).toEqual({
			status: 401,
			body: RUN_OUT,
			reached: 0,
		});
	});

	it("takes a call only while the caller's credential lasts, however long the mount has held it", async () => {
		const { gate, over } = ending();
		const told: Array<string> = [];

		const { mount } = fixture(
			undefined,
			async (_request, call) => {
				const core = await call.core();
				await core.say("while it lasts");
				over();

				return Response.json(await core.say("after"));
			},
			undefined,
			() => () => fixtureCore(told),
		);

		const response = await fetchEdge(AT, { headers: OWNER }, deploy({ gate }, [mount]));

		expect({ status: response.status, body: await response.json(), told }).toEqual({
			status: 401,
			body: RUN_OUT,
			told: ["while it lasts"],
		});
	});

	it("is for the workspace the gate let the caller in to, and the request they came with", async () => {
		const asked: Array<readonly [string, string]> = [];
		const ray = "8f1c2d3e4a5b6c7d-LHR";

		const { mount } = fixture(undefined, saying, undefined, () => ({ workspace }, requestId) => {
			asked.push([workspace, requestId]);

			return fixtureCore();
		});

		const { edge, token } = await jwtDeployment({}, {}, [mount]);

		const headers = {
			Authorization: `Bearer ${await token({ workspace: "acme" })}`,
			"CF-Ray": ray,
		};

		const response = await fetchEdge(AT, { headers }, edge);

		expect(await response.json()).toBe("hello");
		expect(asked).toEqual([["acme", ray]]);
	});

	it("is reached once for a request, however often its calls need it, and again where it couldn't be", async () => {
		const reached: Array<string> = [];

		const { mount } = fixture(
			undefined,
			async (request, call) => {
				await expect(call.core()).rejects.toThrow(RetryLater);
				await saying(request, call);

				return saying(request, call);
			},
			undefined,
			() => (_access, requestId) => {
				reached.push(requestId);

				if (reached.length === 1) {
					throw new RetryLater("Being made.");
				}

				return fixtureCore();
			},
		);

		const response = await fetchEdge(AT, { headers: OWNER }, deploy({}, [mount]));

		expect(await response.json()).toBe("hello");
		expect(reached).toHaveLength(2);
	});

	it("is read from the environment once, as whom the mount serves is, and not before a call needs it", async () => {
		const read = { serves: 0, cores: 0 };

		const { mount } = fixture(
			undefined,
			async (request, call) =>
				new URL(request.url).pathname === "/fixture/idle" ? new Response() : saying(request, call),
			undefined,
			() => {
				read.cores += 1;

				return () => fixtureCore();
			},
		);

		const edge = deploy({}, [
			{
				...mount,
				serves: () => {
					read.serves += 1;

					return () => true;
				},
			},
		]);

		const ask = async (path: string) => {
			expect((await fetchEdge(`${ORIGIN}${path}`, { headers: OWNER }, edge)).status).toBe(200);

			return { ...read };
		};

		expect(await ask("/fixture/idle")).toEqual({ serves: 1, cores: 0 });
		expect(await ask("/fixture/hello")).toEqual({ serves: 1, cores: 1 });
		expect(await ask("/fixture/hello")).toEqual({ serves: 1, cores: 1 });
	});

	it("that can't be read fails the calls that need it and nothing else, and is read again by the next", async () => {
		let lacking = true;

		const { mount } = fixture(undefined, saying, undefined, () => {
			if (lacking) {
				throw new NotConfigured("The fixture's core isn't set.");
			}

			return () => fixtureCore();
		});

		const edge = deploy({}, [mount]);
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const ask = async (url: string) => (await fetchEdge(url, { headers: OWNER }, edge)).status;

		expect(await ask(AT)).toBe(500);
		expect(await ask(`${BASE}/whoami`)).toBe(200);
		lacking = false;
		expect(await ask(AT)).toBe(200);
		errors.mockRestore();
	});

	it("is every caller's the gate lets in, where the mount doesn't say whom it serves", async () => {
		const { serves: _, ...everyone } = fixture(undefined, saying).mount;
		const response = await fetchEdge(AT, { headers: OWNER }, deploy({}, [everyone]));

		expect(await response.json()).toBe("hello");
	});
});

describe("the edge's paths, with a mount", () => {
	it("include the mount's, in the edge's isEdgePath and workerFirst, as the platform reads them", async () => {
		const { mount, asked } = fixture();
		const bare = createEdge(PORTS);
		const edge = createEdge(PORTS, [mount]);

		expect(edge.workerFirst).toEqual([...bare.workerFirst, "/fixture/*"]);
		expect(bare.workerFirst).not.toContain("/fixture/*");

		for (const path of ["/fixture/hello", "/fixture/a/b", "/fixture/"]) {
			expect(edge.isEdgePath(path), path).toBe(true);
			expect(bare.isEdgePath(path), path).toBe(false);
		}

		for (const path of ["/fixture", "/fixtures/hello", "/"]) {
			expect(edge.isEdgePath(path), path).toBe(false);
		}

		expect(edge.isEdgePath("/mcp")).toBe(true);

		// The edge serves exactly what its router says: `/fixture` is no path of the mount's.
		const outside = await fetchEdge(`${ORIGIN}/fixture`, { headers: OWNER }, deploy({}, [mount]));
		expect(outside.status).toBe(404);
		expect(asked).toEqual([]);
	});

	it("are a list no one can change under the router, and a predicate that works handed on alone", () => {
		const edge = createEdge(PORTS, [fixture().mount]);
		const { isEdgePath } = edge;

		expect(Object.isFrozen(edge.workerFirst)).toBe(true);
		expect(isEdgePath("/fixture/hello")).toBe(true);
		expect(isEdgePath("/fixture")).toBe(false);
		expect(["/fixture/a", "/fixture", "/mcp", "/w/default"].filter(edge.isEdgePath)).toEqual([
			"/fixture/a",
			"/mcp",
		]);
	});

	it("refuses two mounts with one name, a path in another form, and one a route of the edge's or another mount's takes", () => {
		const { mount } = fixture();

		const at = (paths: ReadonlyArray<string>, name = "other"): Mount<Env> => ({
			...mount,
			name,
			paths,
		});

		const refused: ReadonlyArray<ReadonlyArray<Mount<Env>>> = [
			[mount, at(["/other/*"], "fixture")],
			[at(["other/*"])],
			[at(["/other*"])],
			[at(["/*/other"])],
			[at(["/mcp"])],
			[at(["/llms.txt"])],
			[at(["/api/v1/fixture"])],
			[at(["/api/*"])],
			[at(["/.well-known/*"])],
			[mount, at(["/fixture/x"])],
			[mount, at(["/fixture/*"])],
			[at(["/other/*", "/other/x"])],
		];

		for (const mounts of refused) {
			const paths = mounts.map((each) => `${each.name}: ${each.paths.join(", ")}`).join("; ");
			expect(() => createEdge(PORTS, mounts), paths).toThrow(NotConfigured);
		}

		expect(() => createEdge(PORTS, [mount, at(["/other/*", "/fixtures"])])).not.toThrow();
	});

	it("refuses a mount's header that is no field name, has no field value, is one HTTP frames or routes an answer by, or is the edge's own or another mount's", () => {
		const { mount } = fixture();

		const declaring = (headers: Readonly<Record<string, string>>, name = "other"): Mount<Env> => ({
			...mount,
			name,
			paths: [`/${name}/*`],
			headers,
		});

		const refused: ReadonlyArray<readonly [ReadonlyArray<Mount<Env>>, string]> = [
			[[declaring({ "Other Revision": "1" })], "Other Revision, which is no header's name"],
			[[declaring({ "Other-Revision:": "1" })], "Other-Revision:, which is no header's name"],
			[[declaring({ "": "1" })], ", which is no header's name"],
			[[declaring({ "Other-Révision": "1" })], "Other-Révision, which is no header's name"],
			[[declaring({ "Other-Revision": "" })], "Other-Revision with a value no header carries"],
			[[declaring({ "Other-Revision": "1\r\nSet-Cookie: a=b" })], "with a value no header carries"],
			[[declaring({ "Other-Revision": " 1" })], "with a value no header carries"],
			[[declaring({ "Other-Revision": "ünë" })], "with a value no header carries"],
			[[declaring({ authorization: "1" })], "authorization, which the edge uses itself"],
			[[declaring({ "Content-Type": "1" })], "which the edge uses itself"],
			[[declaring({ DPoP: "1" })], "which the edge uses itself"],
			[[declaring({ "Retry-After": "1" })], "which the edge uses itself"],
			[[declaring({ "Cache-Control": "1" })], "which the edge uses itself"],
			[[declaring({ Vary: "1" })], "which the edge uses itself"],
			[[declaring({ Origin: "1" })], "which the edge uses itself"],
			[[declaring({ "WWW-Authenticate": "1" })], "which the edge uses itself"],
			[[declaring({ "X-Content-Type-Options": "1" })], "which the edge uses itself"],
			[[declaring({ "Referrer-Policy": "1" })], "which the edge uses itself"],
			[[declaring({ [REVISION_HEADER]: "1" })], "which the edge uses itself"],
			[[declaring({ [BUILD_HEADER.toUpperCase()]: "1" })], "which the edge uses itself"],
			[[declaring({ "Access-Control-Allow-Origin": "*" })], "which the edge uses itself"],
			[[declaring({ "access-control-max-age": "1" })], "which the edge uses itself"],
			[[declaring({ "Content-Length": "1" })], "Content-Length, which HTTP reads"],
			[[declaring({ "transfer-encoding": "chunked" })], "transfer-encoding, which HTTP reads"],
			[[declaring({ "Content-Encoding": "gzip" })], "which HTTP reads"],
			[[declaring({ "Content-Range": "bytes 0-1/2" })], "which HTTP reads"],
			[[declaring({ Trailer: "Other-Revision" })], "which HTTP reads"],
			[[declaring({ Connection: "close" })], "which HTTP reads"],
			[[declaring({ "Keep-Alive": "timeout=5" })], "which HTTP reads"],
			[[declaring({ "Proxy-Connection": "close" })], "which HTTP reads"],
			[[declaring({ TE: "trailers" })], "which HTTP reads"],
			[[declaring({ Upgrade: "websocket" })], "which HTTP reads"],
			[[declaring({ "Set-Cookie": "a=b" })], "which HTTP reads"],
			[[declaring({ Location: "/elsewhere" })], "which HTTP reads"],
			[
				[declaring({ "Other-Revision": "1", "other-revision": "2" })],
				`The mount "other" declares the header other-revision, which the mount "other" declares too`,
			],
			[
				[
					declaring({ "Shared-Revision": "1" }, "one"),
					declaring({ "shared-revision": "1" }, "two"),
				],
				`The mount "two" declares the header shared-revision, which the mount "one" declares too`,
			],
		];

		for (const [mounts, refusal] of refused) {
			const declared = mounts.map((each) => JSON.stringify(each.headers)).join("; ");
			expect(() => createEdge(PORTS, mounts), declared).toThrow(NotConfigured);
			expect(() => createEdge(PORTS, mounts), declared).toThrow(refusal);
		}

		// Each declares its own, as a header's name and value are written.
		expect(() =>
			createEdge(PORTS, [
				declaring({ "One-Revision": "1", "One-Build": "2026-12-06T10:00:00.000Z" }, "one"),
				declaring({ "Two_Revision.v2": "a b\tc" }, "two"),
			]),
		).not.toThrow();
	});

	it("refuses a header a mount lists for a browser that is no field name, or one HTTP reads itself or the edge uses", () => {
		const { mount } = fixture();

		const listing = (
			sent: ReadonlyArray<string>,
			read: ReadonlyArray<string> = [],
		): Mount<Env> => ({
			...mount,
			cors: { sent, read },
		});

		const refused: ReadonlyArray<readonly [Mount<Env>, string]> = [
			[listing(["If None Match"]), "send the header If None Match, which is no header's name"],
			[listing([], ["ETag:"]), "read the header ETag:, which is no header's name"],
			[listing([""]), "send the header , which is no header's name"],
			[listing(["Authorization"]), "send the header Authorization, which the edge uses itself"],
			[listing(["DPoP"]), "send the header DPoP, which the edge uses itself"],
			[listing(["origin"]), "send the header origin, which the edge uses itself"],
			[listing([], ["Cache-Control"]), "read the header Cache-Control, which the edge uses itself"],
			[
				listing([], ["WWW-Authenticate"]),
				"read the header WWW-Authenticate, which the edge uses itself",
			],
			[listing([], [BUILD_HEADER]), `read the header ${BUILD_HEADER}, which the edge uses itself`],
			[
				listing(["Access-Control-Request-Headers"]),
				"send the header Access-Control-Request-Headers, which the edge uses itself",
			],
			[
				listing([], ["access-control-allow-origin"]),
				"read the header access-control-allow-origin, which the edge uses itself",
			],
			[listing(["Transfer-Encoding"]), "send the header Transfer-Encoding, which HTTP reads"],
			[listing([], ["Content-Length"]), "read the header Content-Length, which HTTP reads"],
			[listing([], ["Set-Cookie"]), "read the header Set-Cookie, which HTTP reads"],
			[listing([], ["Location"]), "read the header Location, which HTTP reads"],
			[listing(["Upgrade"]), "send the header Upgrade, which HTTP reads"],
		];

		for (const [each, refusal] of refused) {
			const lists = JSON.stringify(each.cors);
			expect(() => createEdge(PORTS, [each]), lists).toThrow(NotConfigured);
			expect(() => createEdge(PORTS, [each]), lists).toThrow(
				`The mount "fixture" lets a browser ${refusal}`,
			);
		}

		// Headers only one side writes each of, and none of them twice.
		expect(() =>
			createEdge(PORTS, [
				listing(
					["If-None-Match", "Loopback-Fixture-Path", "Loopback-Fixture-Last-Modified"],
					["ETag", "Content-Disposition"],
				),
			]),
		).not.toThrow();
	});
});

/** The lines a console method was handed, each its first argument. */
const lines = (method: MockInstance): Array<JsonObject> =>
	method.mock.calls.map((args) => {
		const first: JsonObject | undefined = args[0];

		return Predicate.isObjectOrArray(first) ? first : {};
	});

/**
 * A request to the fixture mount's path, on a deployment whose mount fails with `failure`: what it
 * was answered, and the incident its answer names.
 */
const failing = async (failure: Error) => {
	const { mount } = fixture(
		() => true,
		async () => {
			throw failure;
		},
	);

	const response = await fetchEdge(AT, { headers: OWNER }, deploy({}, [mount]));
	const body: { readonly code: string; readonly message: string } = await response.json();

	return { status: response.status, body, incident: /Incident (\S+)\.$/.exec(body.message)?.[1] };
};

describe("a mount's failure", () => {
	let errors: MockInstance;
	let warnings: MockInstance;

	beforeEach(() => {
		errors = vi.spyOn(console, "error").mockImplementation(() => {});
		warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("is answered and logged as a route's: a defect, 500 with an incident", async () => {
		const failed = await failing(new Error("The fixture mount broke."));

		expect(failed.status).toBe(500);
		expect(failed.body.code).toBe("server.defect");
		expect(failed.incident).toBeDefined();
		expect(lines(errors)).toEqual([
			expect.objectContaining({
				event: "edge.request_died",
				"loopback.request.id": failed.incident,
			}),
		]);
	});

	it("is a warning naming only the request when it came back over RPC, which the Worker it reached logged", async () => {
		const words = `tulip-${crypto.randomUUID()}`;

		const failed = await failing(
			Object.assign(new Error(`The mount's service failed: ${words}`), { remote: true }),
		);

		expect(failed.status).toBe(500);
		expect(failed.body.code).toBe("server.defect");
		expect(lines(errors)).toEqual([]);
		expect(lines(warnings)).toEqual([
			{
				message: "A call over RPC failed, which the Worker it reached logged",
				event: "edge.remote_failed",
				"service.name": "loopback-edge",
				"service.version": expect.any(String),
				"loopback.request.id": failed.incident,
			},
		]);
		expect(JSON.stringify(warnings.mock.calls)).not.toContain(words);
	});
});

/** The audience of a token for the fixture mount alone. */
const FIXTURE_ONLY = `${ORIGIN}/fixture`;

/** A second audience of tokens for the fixture mount alone. */
const FIXTURE_ALSO = `${ORIGIN}/fixture/also`;

/** The audience of a token for another mount alone. */
const OTHER_ONLY = `${ORIGIN}/other`;

/**
 * A deployment gated by a login's JWTs, as `jwtDeployment`'s is, whose gate takes tokens for the
 * inbox's audience and for the fixture mount's own, which are good for that mount alone (`mountAudiences`),
 * and a signer of either for `person-1` in `acme`, bound to `jkt` where it is given, with `claims`
 * besides. The gate names a token's device by `deviceClaim`, where one is given.
 */
const onlyDeployment = async (mounts: ReadonlyArray<Mount<Env>>, deviceClaim?: string) => {
	const login = await generateKeyPair("EdDSA", { extractable: true });
	const keys = { keys: [{ ...(await exportJWK(login.publicKey)), kid: "login-1", alg: "EdDSA" }] };

	const edge = deploy(
		{
			gate: () =>
				jwtGate({
					jwksUrl: `${ISSUER}/.well-known/jwks.json`,
					fetcher: { fetch: async () => Response.json(keys) },
					issuer: ISSUER,
					audience: AUDIENCE,
					mountAudiences: {
						[FIXTURE_ONLY]: "fixture",
						[FIXTURE_ALSO]: "fixture",
						[OTHER_ONLY]: "other",
					},
					spaceClaim: "workspace",
					as: (claims) => (claims["kind"] === "person" ? "person" : "agent"),
					...(deviceClaim !== undefined && { deviceClaim }),
					maxLifetimeSeconds: MAX_LIFETIME_SECONDS,
				}),
		},
		mounts,
	);

	const token = (
		audience: string | Array<string>,
		jkt?: string,
		claims: Readonly<JWTPayload> = {},
	) => {
		const issued = Math.floor(Date.now() / 1000);

		return new SignJWT({
			workspace: "acme",
			name: "Ada",
			kind: "person",
			...(jkt !== undefined && { cnf: { jkt } }),
			...claims,
		})
			.setProtectedHeader({ alg: "EdDSA", kid: "login-1" })
			.setIssuer(ISSUER)
			.setAudience(audience)
			.setSubject("person-1")
			.setIssuedAt(issued)
			.setExpirationTime(issued + MAX_LIFETIME_SECONDS)
			.sign(login.privateKey);
	};

	return { edge, token };
};

/** The headers of a request sent with `token` as DPoP, with a proof of `device` made for it. */
const asDpop = async (device: DpopKey, token: string, method: string, url: string) => ({
	Authorization: `DPoP ${token}`,
	DPoP: await dpopProof(device, { htm: method, htu: url, accessToken: token }),
});

describe("a credential for one mount alone", () => {
	it("gets the edge's 401 at the inbox's API, its event socket, /mcp and another mount, and is let in at its own, as its device", async () => {
		const { mount, asked } = fixture();
		const other = { ...fixture().mount, name: "other", paths: ["/other/*"] };
		const { edge, token } = await onlyDeployment([mount, other]);
		const device = await createDpopKey();
		const only = await token(FIXTURE_ONLY, device.jkt);

		const MCP_INIT = JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: "2025-06-18",
				capabilities: {},
				clientInfo: { name: "test", version: "1" },
			},
		});

		const MCP_HEADERS = {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
		};

		const elsewhere: ReadonlyArray<
			readonly [string, string, Readonly<Record<string, string>>, string | null]
		> = [
			["GET", `${BASE}/whoami`, {}, null],
			["GET", `${BASE}/events`, { Upgrade: "websocket" }, null],
			["POST", `${ORIGIN}/mcp`, MCP_HEADERS, MCP_INIT],
			["GET", `${ORIGIN}/other/hello`, {}, null],
		];

		const answers: Array<readonly [string, number, string | undefined]> = [];

		for (const [method, url, headers, body] of elsewhere) {
			// oxlint-disable-next-line no-await-in-loop -- each proof is made for its own request, sent once the one before it was answered
			const proven = await asDpop(device, only, method, url);

			// oxlint-disable-next-line no-await-in-loop -- each is sent once the one before it was answered, so a failure names the request it was for
			const response = await fetchEdge(
				url,
				{ method, body, headers: { ...headers, ...proven } },
				edge,
			);

			// oxlint-disable-next-line no-await-in-loop -- read before the next is sent
			const answered: { readonly code?: string } = await response.json();

			answers.push([url, response.status, answered.code]);
		}

		expect(answers).toEqual(elsewhere.map(([, url]) => [url, 401, "auth.unauthorized"]));

		const own = await fetchEdge(AT, { headers: await asDpop(device, only, "GET", AT) }, edge);

		expect(own.status).toBe(200);
		expect(await own.json()).toEqual({
			workspace: "acme",
			actor: "person-1",
			path: "/fixture/hello",
		});
		// Its device is the key it is bound to, and it is the fixture's alone.
		expect(asked.map(({ only: one, device: by }) => [one, by])).toEqual([["fixture", device.jkt]]);

		// The control: the person's token for the inbox's audience, with the same key, is let in at
		// the inbox's API and at the other mount, and is no device's.
		const whole = await token(AUDIENCE, device.jkt);

		for (const url of [`${BASE}/whoami`, `${ORIGIN}/other/hello`]) {
			// oxlint-disable-next-line no-await-in-loop -- each proof is made for its own request, sent once the one before it was answered
			const proven = await asDpop(device, whole, "GET", url);
			// oxlint-disable-next-line no-await-in-loop -- each is sent once the one before it was answered, so a failure names the request it was for
			const response = await fetchEdge(url, { headers: proven }, edge);

			expect(response.status, url).toBe(200);
		}

		const inFixture = await fetchEdge(
			AT,
			{ headers: await asDpop(device, whole, "GET", AT) },
			edge,
		);

		expect(inFixture.status).toBe(200);
		expect(asked.at(-1)).not.toHaveProperty("only");
		expect(asked.at(-1)).not.toHaveProperty("device");
	});

	it("is for its mount alone whatever else it is for, in any order, and refused where it is for two mounts", async () => {
		const { mount, asked } = fixture();
		const other = { ...fixture().mount, name: "other", paths: ["/other/*"] };
		const { edge, token } = await onlyDeployment([mount, other]);
		const device = await createDpopKey();

		const answered = async (audience: Array<string>, url: string) => {
			const credential = await token(audience, device.jkt);
			const proven = await asDpop(device, credential, "GET", url);

			return (await fetchEdge(url, { headers: proven }, edge)).status;
		};

		for (const audience of [
			[AUDIENCE, FIXTURE_ONLY],
			[FIXTURE_ONLY, AUDIENCE],
			[FIXTURE_ONLY, FIXTURE_ALSO],
		]) {
			// oxlint-disable-next-line no-await-in-loop -- each is sent once the one before it was answered, so a failure names the audiences it was for
			const statuses = [await answered(audience, `${BASE}/whoami`), await answered(audience, AT)];

			expect(statuses, audience.join(" ")).toEqual([401, 200]);
		}

		expect(asked.map(({ only }) => only)).toEqual(["fixture", "fixture", "fixture"]);

		for (const url of [`${BASE}/whoami`, AT, `${ORIGIN}/other/hello`]) {
			// oxlint-disable-next-line no-await-in-loop -- each is sent once the one before it was answered, so a failure names the path it was for
			expect(await answered([FIXTURE_ONLY, OTHER_ONLY], url), url).toBe(401);
		}

		expect(asked).toHaveLength(3);
	});

	it("is its device by the claim the deployment names, and refused without one there", async () => {
		const { mount, asked } = fixture();
		const { edge, token } = await onlyDeployment([mount], "grant_id");
		const device = await createDpopKey();

		const sent = async (credential: string) =>
			await fetchEdge(AT, { headers: await asDpop(device, credential, "GET", AT) }, edge);

		const named = await sent(await token(FIXTURE_ONLY, device.jkt, { grant_id: "grant-1" }));

		expect(named.status).toBe(200);
		expect(asked.map(({ only, device: by }) => [only, by])).toEqual([["fixture", "grant-1"]]);

		// Without a name there, it is refused, and never taken for the device its key would name.
		for (const claims of [{}, { grant_id: "" }, { grant_id: 7 }, { grant_id: ["grant-1"] }]) {
			// oxlint-disable-next-line no-await-in-loop -- each is sent once the one before it was answered, so a failure names the claims it was for
			const response = await sent(await token(FIXTURE_ONLY, device.jkt, claims));
			// oxlint-disable-next-line no-await-in-loop -- read before the next is sent
			const answered: { readonly message?: string } = await response.json();

			expect(response.status, JSON.stringify(claims)).toBe(401);
			expect(answered.message, JSON.stringify(claims)).toContain("grant_id");
		}

		expect(asked).toHaveLength(1);

		// The control: a token that is good for everything needs none, and is no device's.
		const whole = await sent(await token(AUDIENCE, device.jkt));

		expect(whole.status).toBe(200);
		expect(asked.at(-1)).not.toHaveProperty("device");
	});

	it("is refused as a bearer token, bound to no device's key", async () => {
		const { mount, asked } = fixture();
		const { edge, token } = await onlyDeployment([mount]);

		const response = await fetchEdge(
			AT,
			{ headers: { Authorization: `Bearer ${await token(FIXTURE_ONLY)}` } },
			edge,
		);

		expect(response.status).toBe(401);
		expect(asked).toEqual([]);

		// The control: the inbox's token, bound to no key, is let in as a bearer token.
		const whole = await fetchEdge(
			AT,
			{ headers: { Authorization: `Bearer ${await token(AUDIENCE)}` } },
			edge,
		);

		expect(whole.status).toBe(200);
	});
});

/** A path of the fixture mount's that a browser opens a socket at. */
const LIVE = `${ORIGIN}/fixture/live`;

/** What a socket upgrade sends besides its subprotocols, as a browser sends them. */
const UPGRADE = {
	Upgrade: "websocket",
	Connection: "Upgrade",
	"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
	"Sec-WebSocket-Version": "13",
};

/** What the fixture's `opens` was handed: the ticket, and the request's URL, headers and id. */
interface Opened {
	readonly ticket: string;
	readonly url: string;
	readonly headers: ReadonlyArray<readonly [string, string]>;
	readonly requestId: string;
}

/**
 * The fixture mount, opening its sockets for a ticket's holder: each it is handed is kept in
 * `opened`, and answered as `answer` says, 200 unless told; how often it was read from an
 * environment in `reads`.
 */
const opening = (answer: (ticket: string) => Promise<Response> = async () => Response.json({})) => {
	const { mount, asked } = fixture();
	const opened: Array<Opened> = [];
	let reads = 0;

	const opens: Mount<Env> = {
		...mount,
		opens: () => {
			reads += 1;

			return async (ticket, request, requestId) => {
				opened.push({ ticket, url: request.url, headers: [...request.headers], requestId });

				return answer(ticket);
			};
		},
	};

	return { mount: opens, asked, opened, reads: () => reads };
};

describe("a browser's socket at a mount's path", () => {
	it("reaches the mount's opens with its ticket and the upgrade's own headers, without a cookie or a token, even where it came with both", async () => {
		const { mount, asked, opened, reads } = opening();
		const edge = deploy({}, [mount]);
		const ray = "8f1c2d3e4a5b6c7d-LHR";
		const protocols = "loopback.fixture.v1, loopback.ticket.acme.secret, other.v2";

		const bare = await fetchEdge(
			LIVE,
			{ headers: { ...UPGRADE, "Sec-WebSocket-Protocol": protocols, "CF-Ray": ray } },
			edge,
		);

		const withBoth = await fetchEdge(
			`${LIVE}?at=3`,
			{
				headers: {
					...UPGRADE,
					"Sec-WebSocket-Protocol": protocols,
					"CF-Ray": ray,
					Cookie: "session=s3cret",
					...OWNER,
				},
			},
			edge,
		);

		expect([bare.status, withBoth.status]).toEqual([200, 200]);

		const handed = [
			["connection", "Upgrade"],
			["sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ=="],
			["sec-websocket-protocol", "loopback.fixture.v1, other.v2"],
			["sec-websocket-version", "13"],
			["upgrade", "websocket"],
		];

		expect(opened).toEqual([
			{ ticket: "acme.secret", url: LIVE, headers: handed, requestId: ray },
			{ ticket: "acme.secret", url: `${LIVE}?at=3`, headers: handed, requestId: ray },
		]);
		// No gate was asked, and the mount's opens was read from the environment once.
		expect(asked).toEqual([]);
		expect(reads()).toBe(1);
	});

	it("answers a ticket it can't read as one whose workspace has no core, and any other fault as a route's, 500 with an incident", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

		const { mount, opened } = opening(async (ticket) => {
			if (ticket.startsWith("gone.")) {
				throw new NoCore("No workspace is called gone.");
			}

			throw new Error("The fixture's socket broke.");
		});

		const edge = deploy({}, [mount]);

		const answer = async (ticket: string) => {
			const response = await fetchEdge(
				LIVE,
				{ headers: { ...UPGRADE, "Sec-WebSocket-Protocol": `loopback.ticket.${ticket}` } },
				edge,
			);

			return {
				status: response.status,
				headers: [...response.headers],
				body: await response.text(),
			};
		};

		const unreadable = await answer("nodot");
		const noCore = await answer("gone.secret");

		expect(unreadable.status).toBe(401);
		expect(JSON.parse(unreadable.body)).toEqual({
			code: "auth.unauthorized",
			message: "The event ticket is not valid, or was already used.",
		});
		expect(noCore).toEqual(unreadable);
		// The one it couldn't read never reached the mount.
		expect(opened.map(({ ticket }) => ticket)).toEqual(["gone.secret"]);

		const broken = await answer("acme.secret");
		const body: { readonly code: string; readonly message: string } = JSON.parse(broken.body);

		expect(broken.status).toBe(500);
		expect(body.code).toBe("server.defect");
		expect(lines(errors)).toEqual([expect.objectContaining({ event: "edge.request_died" })]);
		vi.restoreAllMocks();
	});

	it("is the gate's to answer where it is no GET, or no upgrade, or offers no ticket", async () => {
		const { mount, opened } = opening();
		const edge = deploy({}, [mount]);
		const ticket = { "Sec-WebSocket-Protocol": "loopback.ticket.acme.secret" };

		const answers = [];

		for (const init of [
			{ method: "POST", headers: { ...UPGRADE, ...ticket } },
			{ headers: ticket },
			{ headers: { ...UPGRADE, Upgrade: "h2c", ...ticket } },
			{ headers: UPGRADE },
		] satisfies ReadonlyArray<RequestInit>) {
			// oxlint-disable-next-line no-await-in-loop -- each is sent once the one before it was answered, so a failure names the request it was for
			const response = await fetchEdge(LIVE, init, edge);

			answers.push([response.status, response.headers.get("WWW-Authenticate")]);
		}

		expect(answers).toEqual(Array.from({ length: 4 }, () => [401, 'Bearer realm="loopback"']));
		expect(opened).toEqual([]);

		// The control: the same GET upgrade with a ticket reaches it.
		const upgrade = await fetchEdge(LIVE, { headers: { ...UPGRADE, ...ticket } }, edge);

		expect(upgrade.status).toBe(200);
		expect(opened.map(({ ticket: one }) => one)).toEqual(["acme.secret"]);
	});

	it("is refused, as any request the gate refuses, at a mount without opens", async () => {
		const { mount, asked } = fixture();

		const upgrade = {
			headers: { ...UPGRADE, "Sec-WebSocket-Protocol": "loopback.ticket.acme.secret" },
		};

		const response = await fetchEdge(LIVE, upgrade, deploy({}, [mount]));

		expect(response.status).toBe(401);
		expect(response.headers.get("WWW-Authenticate")).toBe('Bearer realm="loopback"');
		expect(asked).toEqual([]);

		// The control: the same upgrade reaches a mount that opens its sockets.
		const { mount: opens, opened } = opening();

		expect((await fetchEdge(LIVE, upgrade, deploy({}, [opens]))).status).toBe(200);
		expect(opened).toHaveLength(1);
	});
});
