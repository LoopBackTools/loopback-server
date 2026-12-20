import {
	BUILD_HEADER,
	NO_ROUTE,
	REVISION_HEADER,
	SOCKET_LASTS_HEADER,
} from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { Predicate } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import { createEdge, NotConfigured } from "../../src/edge/index.ts";
import type { Admit, Mount } from "../../src/edge/index.ts";
import { PORTS, TEST_BUDGETS } from "./deployment.ts";
import { fixture } from "./fixture-mount.ts";
import { BASE, deploy, fetchEdge, jwtDeployment, ORIGIN, TOKENS } from "./helpers.ts";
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

	it("hands the mount the deployment's budgets with each caller it asks about", async () => {
		const { mount, budgets } = fixture();

		const response = await fetchEdge(AT, { headers: OWNER }, deploy({}, [mount]));

		expect(response.status).toBe(200);
		expect(budgets).toEqual([TEST_BUDGETS]);
	});

	it("answers 404 NO_ROUTE when the mount serves nobody for this caller", async () => {
		const { mount, asked } = fixture(() => false);

		const response = await fetchEdge(AT, { headers: OWNER }, deploy({}, [mount]));

		expect(response.status).toBe(404);
		expect(await response.json()).toEqual(NO_ROUTE);
		// It was asked, for the caller the gate let in, and said it serves them nothing.
		expect(asked.map(({ access }) => access.actor.id)).toEqual(["owner"]);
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
