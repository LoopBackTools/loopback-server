import {
	EVENTS_PROTOCOL,
	RELOAD_CODE,
	REVISION_HEADER,
	TICKET_PROTOCOL_PREFIX,
} from "@loopbacktools/contract";
import type { AgentReply, Group, ServerEvent, UploadTicket } from "@loopbacktools/contract";
import { openApiDocument } from "@loopbacktools/contract/document";
import { REVISION } from "@loopbacktools/contract/schema";
import { env } from "cloudflare:workers";
import { Predicate } from "effect";
import { describe, expect, it, vi } from "vitest";
import { budgetsFor, rpcOf } from "../../src/edge/index.ts";
import type { EdgePorts, Mount } from "../../src/edge/index.ts";
import type { Json, JsonObject } from "../json.ts";
import { TEST_BUDGETS } from "./deployment.ts";
import { fixture } from "./fixture-mount.ts";
import {
	BASE,
	breakingPorts,
	core,
	deployServing,
	fetchEdge,
	json,
	ORIGIN,
	OWNER,
	question,
	TOKENS,
} from "./helpers.ts";
import type { Edge } from "./helpers.ts";

/**
 * A client on an older revision than the edge's latest, as an app installed before a release is after
 * it (docs/versioned-messages.md, "The server answers a client in the revision it names"). It takes a
 * later number, wherever it reads one, for the end of its own revision, and has no page to reload. So
 * the edge says the client's own revision on every answer, whoever makes it, and in the one body that
 * names one, and says it is another only where it refuses the client.
 */

/** The edge's latest: one later than this client's, as after the next release that adds something. */
const LATEST = REVISION + 1;

/** An edge on the next revision, which still serves this one, with some of its ports replaced. */
const later = (ports: Partial<EdgePorts<Env>> = {}, mounts: ReadonlyArray<Mount<Env>> = []) =>
	deployServing({ oldest: REVISION, latest: LATEST }, ports, mounts);

const NAMING = { [REVISION_HEADER]: String(REVISION) };

describe("an edge that serves an older revision than its latest", () => {
	const edge = later();

	const versionFor = async (headers: HeadersInit) => {
		const answer = await fetchEdge(`${BASE}/version`, { headers }, edge);
		const body: { readonly revision?: number } = await answer.json();

		return { status: answer.status, named: answer.headers.get(REVISION_HEADER), body };
	};

	it("tells a client the revision it names, in the header and the version alike", async () => {
		for (const revision of [REVISION, LATEST]) {
			// oxlint-disable-next-line no-await-in-loop -- each revision is named once the one before it was answered, so a failure names the revision it was for
			expect(await versionFor({ [REVISION_HEADER]: String(revision) })).toMatchObject({
				status: 200,
				named: String(revision),
				body: { revision },
			});
		}
	});

	it("tells a client that names none the latest", async () => {
		expect(await versionFor({})).toMatchObject({
			status: 200,
			named: String(LATEST),
			body: { revision: LATEST },
		});
	});

	it("refuses one it doesn't serve, or one written as no code writes it, with reload and the latest, before anything runs", async () => {
		const askId = await question("Refused before anything runs?");

		for (const named of [
			String(REVISION - 1),
			String(LATEST + 1),
			`0${REVISION}`,
			`${REVISION}.0`,
		]) {
			// oxlint-disable-next-line no-await-in-loop -- each revision is named once the one before it was refused, so a failure names the revision it was for
			const refused = await fetchEdge(
				`${BASE}/asks/${askId}/reply?owner=owner`,
				{
					...json({ outcome: "dismissed" }),
					headers: {
						"Content-Type": "application/json",
						Authorization: `Bearer ${TOKENS.owner.inbox}`,
						[REVISION_HEADER]: named,
					},
				},
				edge,
			);

			expect(refused.status, named).toBe(409);
			expect(refused.headers.get(REVISION_HEADER), named).toBe(String(LATEST));
			// oxlint-disable-next-line no-await-in-loop -- read as its request is refused, above
			expect(await refused.json(), named).toMatchObject({ code: RELOAD_CODE });
		}

		expect((await core().Asks_read(OWNER, { id: askId, owner: "owner" })).body).toMatchObject({
			status: "awaiting_human",
		});
	});
});

const isObject = (value: Json | undefined): value is JsonObject => Predicate.isObject(value);

const objectOf = (value: Json | undefined): JsonObject => (isObject(value) ? value : {});

const isList = (value: Json | undefined): value is ReadonlyArray<Json> => Array.isArray(value);

const listOf = (value: Json | undefined): ReadonlyArray<Json> => (isList(value) ? value : []);

const textOf = (value: Json | undefined): string => (Predicate.isString(value) ? value : "");

/** The contract's document as the routes serve it, read as the JSON it is. */
const DOCUMENT: JsonObject = structuredClone(openApiDocument);
const PATHS = objectOf(DOCUMENT["paths"]);
const SCHEMAS = objectOf(objectOf(DOCUMENT["components"])["schemas"]);

/** Where a move on an ask's thread is made, the person's or the agent's. */
const on = (id: string, move = "") => `/asks/${id}${move}?owner=owner`;

/** Every route the contract declares: its method and its path, whose parameters take any one part. */
const ROUTES = Object.entries(PATHS).flatMap(([path, item]) =>
	Object.keys(objectOf(item)).map((method) => ({
		name: `${method.toUpperCase()} ${path}`,
		method: method.toUpperCase(),
		at: new RegExp(`^/api/v1${path.replaceAll(/\{[^}]+\}/gu, "[^/]+")}$`, "u"),
		answers: objectOf(objectOf(objectOf(item)[method])["responses"]),
	})),
);

/** The schema an answer's body is written by, where it is JSON. */
const bodyOf = (answer: Json | undefined) =>
	objectOf(objectOf(objectOf(answer)["content"])["application/json"])["schema"];

/** The kinds of ask, whose times are the ask's: met on one kind, a field is met. */
const ASKS = new Set(
	listOf(objectOf(SCHEMAS["Ask"])["anyOf"]).map((member) =>
		textOf(objectOf(member)["$ref"]).split("/").at(-1),
	),
);

const REF = "#/components/schemas/";

/** The schema a reference names, with its name, or the schema itself under the name it was met by. */
const resolved = (schema: Json | undefined, name: string) => {
	const own = objectOf(schema);
	const ref = own["$ref"];

	if (!Predicate.isString(ref)) {
		return { schema: own, name };
	}

	const to = ref.slice(REF.length);

	return { schema: objectOf(SCHEMAS[to]), name: ASKS.has(to) ? "Ask" : to };
};

/** Whether `value` is of the kind `schema` declares, by what tells a union's members apart. */
const fits = (part: Json, value: Json): boolean => {
	const { schema } = resolved(part, "");
	const { const: only, enum: some, type, properties } = schema;

	if (only !== undefined) {
		return only === value;
	}

	if (some !== undefined) {
		return listOf(some).includes(value);
	}

	if (schema["anyOf"] !== undefined) {
		return listOf(schema["anyOf"]).some((member) => fits(member, value));
	}

	if (type === "object") {
		return (
			isObject(value) &&
			listOf(schema["required"]).every((key) => textOf(key) in value) &&
			Object.entries(objectOf(properties)).every(([key, property]) => {
				const held = value[key];

				return held === undefined || fits(property, held);
			})
		);
	}

	if (type === "array") {
		return Array.isArray(value);
	}

	if (type === "null") {
		return value === null;
	}

	return type === undefined || (type === "integer" ? "number" : type) === typeNamed(value);
};

const typeNamed = (value: Json) =>
	Predicate.isString(value) ? "string" : Predicate.isNumber(value) ? "number" : "boolean";

/** A time a message declares, by its message and field, and as an answer wrote it. */
interface Time {
	readonly field: string;
	readonly written: Json;
}

/** Every time in `value`, by the fields `part` says are times. */
const timesIn = (part: Json | undefined, value: Json, met: string): ReadonlyArray<Time> => {
	const { schema, name } = resolved(part, met);

	if (schema["format"] === "date-time") {
		return [{ field: name, written: value }];
	}

	if (schema["anyOf"] !== undefined) {
		return listOf(schema["anyOf"])
			.filter((member) => fits(member, value))
			.flatMap((member) => timesIn(member, value, name));
	}

	if (Array.isArray(value)) {
		return value.flatMap((item) => timesIn(schema["items"], item, name));
	}

	const properties = objectOf(schema["properties"]);

	return isObject(value)
		? Object.entries(value).flatMap(([key, held]) =>
				timesIn(properties[key] ?? schema["additionalProperties"], held, `${name}.${key}`),
			)
		: [];
};

/** Every field `part` declares as a time, whatever holds it, each message read once. */
const declaredIn = (
	part: Json | undefined,
	met: string,
	read: Set<string> = new Set(),
): ReadonlyArray<string> => {
	const { schema, name } = resolved(part, met);
	const ref = objectOf(part)["$ref"];

	if (Predicate.isString(ref)) {
		if (read.has(ref)) {
			return [];
		}

		read.add(ref);
	}

	if (schema["format"] === "date-time") {
		return [name];
	}

	return [
		...listOf(schema["anyOf"]).flatMap((member) => declaredIn(member, name, read)),
		...(schema["items"] === undefined ? [] : declaredIn(schema["items"], name, read)),
		...Object.entries(objectOf(schema["properties"])).flatMap(([key, property]) =>
			declaredIn(property, `${name}.${key}`, read),
		),
	];
};

/** How every time the server writes is written: to the millisecond, in UTC. */
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

/**
 * Whether a time is written as it should be. A build is the platform's own word, which Cloudflare
 * writes to the microsecond: it is passed on as it is, so every place that names it names the same.
 */
const wellWritten = ({ field, written }: Time) =>
	field.endsWith(".build")
		? written === env.CF_VERSION_METADATA.timestamp
		: TIME.test(textOf(written));

/**
 * A walk through an edge as a client that names this revision on every request, and what it was
 * answered: each answer's status and the revision it says, each route the contract declares that it
 * reached, and each time it read.
 */
const walking = () => {
	const answers: Array<{ readonly what: string; readonly says: string | null }> = [];
	const statuses = new Set<number>();
	const reached = new Set<string>();
	const times: Array<Time> = [];

	const visit = async (
		path: string,
		init: RequestInit & { readonly token?: string | null; readonly edge: Edge },
	): Promise<Response> => {
		const {
			token = path.startsWith("/api/v1/agent/") || path === "/mcp"
				? TOKENS.owner.agents
				: TOKENS.owner.inbox,
			edge,
			...rest
		} = init;

		const headers = new Headers({ ...NAMING, ...Object.fromEntries(new Headers(rest.headers)) });

		if (token !== null) {
			headers.set("Authorization", `Bearer ${token}`);
		}

		const response = await fetchEdge(`${ORIGIN}${path}`, { ...rest, headers }, edge);
		const method = rest.method ?? "GET";
		const { pathname } = new URL(`${ORIGIN}${path}`);
		const route = ROUTES.find((each) => each.method === method && each.at.test(pathname));
		statuses.add(response.status);

		answers.push({
			what: `${response.status} ${method} ${path}`,
			says: response.headers.get(REVISION_HEADER),
		});

		if (route !== undefined && response.ok) {
			reached.add(route.name);
			const written = bodyOf(route.answers[String(response.status)]);

			if (written !== undefined) {
				const body: Json = await response.clone().json();
				times.push(...timesIn(written, body, route.name));

				if (pathname === "/api/v1/version") {
					answers.push({
						what: "the version's body",
						says: JSON.stringify(objectOf(body)["revision"]),
					});
				}
			}
		}

		return response;
	};

	return { visit, answers, statuses, reached, times };
};

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

describe("a client on an older revision, walking every answer an edge gives", () => {
	it("reads its own revision on each, and every time written as it should be", async () => {
		const { visit, answers, statuses, reached, times } = walking();
		const project = "older-revisions";

		// An agent's call stops waiting at once, so what it opened stays open.
		const edge = later({ budgets: () => budgetsFor("free", { ...TEST_BUDGETS, waitMs: 1 }) });
		const get = (path: string) => visit(`/api/v1${path}`, { edge });

		const send = (method: string, path: string, body?: JsonObject) =>
			visit(
				`/api/v1${path}`,
				body === undefined ? { method, edge } : { ...json(body, method), edge },
			);

		const opens = async (path: string, body: JsonObject) => {
			const answer: AgentReply = await (await send("PUT", path, { ...body, project })).json();

			return answer.askId;
		};

		/** The feed's frames from here on, each read as the document says a frame is written. */
		const follow = async () => {
			const issued: { readonly ticket: string } = await (
				await send("POST", "/events/tickets?feed=own")
			).json();

			const { webSocket } = await visit("/api/v1/events", {
				headers: {
					Upgrade: "websocket",
					"Sec-WebSocket-Protocol": `${EVENTS_PROTOCOL}, ${TICKET_PROTOCOL_PREFIX}${issued.ticket}`,
				},
				token: null,
				edge,
			});

			const heard = new Set<ServerEvent["type"]>();

			webSocket?.addEventListener("message", ({ data }) => {
				const frame: ServerEvent = JSON.parse(String(data));
				heard.add(frame.type);
				times.push(
					...timesIn({ $ref: `${REF}ServerEvent` }, JSON.parse(String(data)), "ServerEvent"),
				);
			});
			webSocket?.accept();

			return { heard, close: () => webSocket?.close() };
		};

		const feed = await follow();

		// Who is calling, and what is theirs.
		await get("/whoami");
		await get("/version");
		await get("/people");
		await get("/settings");
		await send("PATCH", "/settings", { approvals: { codex: true } });
		const group: Group = await (await send("POST", "/groups", { name: "Walkers" })).json();
		await get("/groups");
		await send("PUT", `/groups/${group.id}`, { name: "Climbers" });
		await send("PUT", `/groups/${group.id}/members`, { members: ["ada"] });

		// An image, sent as an agent sends one, and a thread of each kind.
		const upload: UploadTicket = await (
			await send("POST", "/agent/uploads", { contentType: "image/png" })
		).json();

		const image = {
			method: "PUT",
			body: PNG,
			headers: { "Content-Type": "image/png", "Content-Length": String(PNG.byteLength) },
		};

		const stored = new URL(upload.uploadUrl).pathname;
		await visit(stored, { ...image, token: null, edge });
		await visit(stored, { ...image, token: null, edge });

		const asked = await opens("/agent/questions", { questions: [{ question: "Which way?" }] });

		const reviewed = await opens("/agent/reviews", {
			title: "The route",
			content: [
				{ type: "image", uploadId: upload.uploadId },
				{ type: "diagram", syntax: "mermaid", source: "flowchart LR\n  A --> B" },
			],
		});

		const acted = await opens("/agent/actions", { title: "Pack the bag" });
		await opens("/agent/updates", { title: "Halfway" });
		await get(`/files/${upload.uploadId}?owner=owner`);

		// The plugin's hooks.
		const session = crypto.randomUUID();
		const hook = { session, cwd: "/work/walk" };
		await send("PUT", "/agent/projects", { session, project });
		await send("PUT", "/agent/plans", { ...hook, plan: "# Walk", planFile: "/walk.md" });
		await send("PUT", "/agent/permissions", { ...hook, tool: "Bash", input: "{}" });
		await send("PUT", "/agent/denials", { ...hook, tool: "Bash", input: "{}", reason: "No." });
		await send("PUT", "/agent/terminal", { session, event: "turn" });

		await send("POST", "/agent/feedback", {
			message: "A walk.",
			type: "bug",
			impact: "friction",
		});

		await get("/agent/inbox");

		const soon = new Date(Date.now() + 3_600_000).toISOString();

		// Written as another client may, to the second or in a zone of its own: answered as any time is.
		for (const until of [soon, soon.replace(/\.\d+Z$/u, "Z"), soon.replace("Z", "+02:00")]) {
			// oxlint-disable-next-line no-await-in-loop -- each snooze is read before the next replaces it
			await send("POST", on(asked, "/snooze"), { until });
			// oxlint-disable-next-line no-await-in-loop -- read as its snooze is set, above
			await get(on(asked));
		}

		await send("DELETE", on(asked, "/snooze"));

		await send("PUT", on(asked, "/audience"), {
			workspace: true,
			groups: [group.id],
			canDecide: false,
		});

		// One it is shared with who may only ask back, giving a final answer.
		await visit(`/api/v1${on(asked, "/reply")}`, {
			...json({ outcome: "dismissed" }),
			edge,
			token: TOKENS.ada.inbox,
		});

		await send("POST", on(reviewed, "/room"));
		await send("POST", on(asked, "/reply"), { outcome: "follow_up", question: "Which are there?" });
		await send("PUT", "/agent/moves", { askId: asked, message: "Left, or right." });

		// A check with no wait, as an older edge makes one: a lease holds the ask, which says until when.
		const waited = await core().askQuestion(
			OWNER,
			{ questions: [{ question: "Held by a lease?" }], project },
			undefined,
			undefined,
			undefined,
		);

		if (waited.outcome !== "started") {
			throw new Error(waited.outcome);
		}

		await core().followTask(OWNER, waited.taskId);
		await get(on(waited.askId));
		await send("POST", on(acted, "/reply"), { outcome: "done", version: 1 });
		await send("POST", on(acted, "/archive"));
		await get(on(acted));
		await send("DELETE", on(acted, "/archive"));
		await send("PUT", "/agent/closes", { askId: asked, reason: "Found it." });
		await get("/snapshot");
		await get(`/asks?project=${project}`);
		await get(`/agent/asks?project=${project}`);
		await get(`/agent/asks/${asked}`);
		await send("DELETE", `/groups/${group.id}`);

		// What the edge itself answers, or the core refuses.
		await visit("/api/v1/openapi.json", { edge });
		await visit("/llms.txt", { edge, token: null });
		await visit("/.well-known/oauth-protected-resource", { edge, token: null });
		await get("/nowhere");
		await get("/events");
		await get(on("missing"));
		await send("POST", on(acted, "/reply"), { outcome: "done", version: 1 });
		await send("PUT", "/agent/questions", { questions: [] });
		await send("POST", `/groups`, { name: "" });
		await visit("/api/v1/whoami", { edge, token: null });
		await visit("/mcp", {
			...json({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
			},
			edge,
		});

		await visit("/mcp", { ...json({}), edge, token: null });

		await visit(`/api/v1/asks/${reviewed}/snooze?owner=owner`, {
			...json({ until: "2001-01-01T00:00:00.000Z" }),
			edge,
		});

		const upgrade = { Upgrade: "websocket", "Sec-WebSocket-Protocol": EVENTS_PROTOCOL };
		await visit("/api/v1/events", { headers: upgrade, edge });
		await visit("/api/v1/events", { headers: upgrade, edge, token: null });

		await visit("/api/v1/events", {
			headers: {
				...upgrade,
				"Sec-WebSocket-Protocol": `${EVENTS_PROTOCOL}, ${TICKET_PROTOCOL_PREFIX}no`,
			},
			edge,
			token: null,
		});

		const quick = later({ budgets: () => budgetsFor("free", { ...TEST_BUDGETS, bodyMs: 100 }) });
		const typed = { "Content-Type": "application/json" };

		await visit("/api/v1/agent/questions", {
			method: "PUT",
			headers: typed,
			body: new ReadableStream({ pull: () => new Promise(() => {}) }),
			edge: quick,
		});

		await visit("/api/v1/agent/questions", {
			method: "PUT",
			headers: typed,
			body: " ".repeat(4 * 1024 * 1024 + 1),
			edge,
		});

		const refusing = later({
			admit: () => async () => ({ status: 429, code: "rate_limited", message: "Slow down." }),
		});

		await visit("/api/v1/snapshot", { edge: refusing });
		await visit("/api/v1/events?feed=own", { headers: upgrade, edge: refusing });

		// A core still behind, one that fails, and a mount's own paths.
		await visit("/api/v1/snapshot", {
			edge: later({ cores: () => ({ of: () => rpcOf(env.OLD_CORE) }) }),
		});
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

		await visit("/api/v1/snapshot", {
			edge: later(breakingPorts(new Error("The core failed."), "Snapshots_read")),
		});

		errors.mockRestore();

		// A person whose asks are paused, on every way in, and on their feed.
		const pausedUntil = Date.now() + 86_400_000;

		const pause = {
			until: pausedUntil,
			status: 402,
			code: "plan.subscribe",
			message: "Out of asks.",
		} as const;

		await core().pause("default", [{ person: "owner", pause }], 1);
		await expect.poll(() => feed.heard.has("paused")).toBe(true);
		await send("PUT", "/agent/questions", { questions: [{ question: "Now?" }], project });
		await get("/snapshot");
		const again = await follow();
		await expect.poll(() => again.heard.has("snapshot")).toBe(true);
		await core().pause("default", [{ person: "owner", pause: null }], 2);
		feed.close();
		again.close();

		// Every answer but a socket's own 101, which names nothing, says this client's revision.
		const wrong = answers.filter(
			({ what, says }) => says !== (what.startsWith("101 ") ? null : String(REVISION)),
		);

		expect(wrong).toEqual([]);

		// The walk went everywhere: a route, or an answer of the edge's, added later is walked too.
		expect(ROUTES.map(({ name }) => name).filter((name) => !reached.has(name))).toEqual([]);

		expect([...statuses].toSorted((one, other) => one - other)).toEqual([
			101, 200, 201, 204, 400, 401, 402, 403, 404, 408, 409, 410, 413, 422, 426, 429, 500, 503,
		]);

		// Every time in every answer, by the fields the document says are times, none left unread.
		expect(times.filter((time) => !wellWritten(time))).toEqual([]);

		const read = new Set<string>();

		const declared = [
			...ROUTES.flatMap(({ name, answers: each }) =>
				Object.values(each).flatMap((answer) => declaredIn(bodyOf(answer), name, read)),
			),
			...declaredIn({ $ref: `${REF}ServerEvent` }, "ServerEvent", read),
		];

		const metTimes = new Set(times.map(({ field }) => field));
		expect(declared.length).toBeGreaterThan(0);
		expect([...new Set(declared)].filter((field) => !metTimes.has(field))).toEqual([]);
	}, 60_000);

	it("reads no revision of the inbox's on a mount's paths, whatever it names", async () => {
		const answer = await fetchEdge(
			`${ORIGIN}/fixture/hello`,
			{ headers: { ...NAMING, Authorization: `Bearer ${TOKENS.owner.agents}` } },
			later({}, [fixture().mount]),
		);

		expect(answer.status).toBe(200);
		expect(answer.headers.get(REVISION_HEADER)).toBeNull();
	});
});
