import { budgetsFor } from "@loopbacktools/server/edge";
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Option, Schema } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { edgeNow } from "./worker.ts";
import type { InboxCore, MessagesReached, Space } from "./worker.ts";

/**
 * This code's edge in front of the published 0.10.0 cores, the server's and Messages', as production
 * runs from the edge's deploy until each workspace's cores are moved: every call is read through this
 * code's adapters, which read a 0.10.0 core's bare answers and thrown refusals as this code's core
 * answers them, so each failure reaches the client, and the logs, as it does from this code's core:
 * a store that didn't answer, a call that died, and a core that can't run any call.
 */

afterEach(async () => {
	vi.restoreAllMocks();
	await steer({ refusing: false, refusingSockets: false, garbling: false });
});

/** Where the edge is reached. */
const ORIGIN = "https://loopback.test";

/** The people the token gate lets in (./cloudflare.config.ts). */
const TOKENS = {
	inbox: "ada-inbox-0123456789abcdef0123456789abcdef01",
	agents: "ada-agents-0123456789abcdef0123456789abcdef01",
} as const;

/** Steers every workspace's store (`Steered`, ./worker.ts), through one of them. */
const steer = async (to: {
	readonly refusing: boolean;
	readonly refusingSockets: boolean;
	readonly garbling: boolean;
}) => {
	await runInDurableObject(exports.Space.getByName("steering"), (instance: Space) => {
		Object.assign(instance.steered, to);
	});
};

/** A line as the logger writes it: an object of fields. */
const Line = Schema.Record(Schema.String, Schema.Json);

/** One line the edge wrote: the console method, and the line. */
interface Written {
	readonly method: string;
	readonly line: typeof Line.Type;
}

/** What a request answered: its status, its body as JSON, and every line written meanwhile. */
interface Through {
	readonly status: number;
	readonly body: Schema.Json;
	readonly written: ReadonlyArray<Written>;
}

/**
 * Sends `path` through this code's edge in front of `inbox` and `messages`, with `token`, as JSON
 * `body` when given, and answers what it came to (`Through`).
 */
const through = async (
	path: string,
	token: string,
	{
		inbox,
		messages,
		body,
		headers = {},
	}: {
		readonly inbox?: InboxCore;
		readonly messages?: MessagesReached;
		readonly body?: Schema.Json;
		readonly headers?: Readonly<Record<string, string>>;
	} = {},
): Promise<Through> => {
	const written: Array<Written> = [];

	for (const method of ["debug", "info", "log", "warn", "error"] as const) {
		vi.spyOn(console, method).mockImplementation((...args: Array<unknown>) => {
			const line = Schema.decodeUnknownOption(Line)(args[0]);

			if (Option.isSome(line)) {
				written.push({ method, line: line.value });
			}
		});
	}

	const edge = edgeNow(budgetsFor("free", { waitMs: 2000 }), inbox, messages);

	const init: RequestInit = {
		method: body === undefined ? "GET" : "POST",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...headers },
	};

	if (body !== undefined) {
		init.body = JSON.stringify(body);
	}

	const response = await edge.fetch(
		new Request(`${ORIGIN}${path}`, init),
		env,
		createExecutionContext(),
	);

	const text = await response.text();
	vi.restoreAllMocks();

	return {
		status: response.status,
		body: text === "" ? null : Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(text),
		written,
	};
};

/** The lines of `event`, each as its console method and the fields a test reads. */
const linesOf = (written: ReadonlyArray<Written>, event: string) =>
	written.flatMap(({ method, line }) =>
		line["event"] === event
			? [
					{
						method,
						call: line["loopback.call"],
						code: line["error.type"],
						request: line["loopback.request.id"],
						incident: line["loopback.incident.id"],
					},
				]
			: [],
	);

/** The incident a 500 `server.defect` names, the request's id; none for any other answer. */
const incidentOf = (body: Schema.Json) =>
	Option.match(Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String }))(body), {
		onNone: () => undefined,
		onSome: ({ message }) => /Incident (\S+)\.$/.exec(message)?.[1],
	});

describe("this code's edge in front of the published 0.10.0 inbox core", () => {
	it("serves an answered call as the core answered it", async () => {
		const answered = await through("/api/v1/snapshot", TOKENS.inbox);

		expect(answered.status).toBe(200);
		expect(answered.body).toMatchObject({ open: expect.any(Array) });
	});

	it("answers a call whose store didn't answer 500 server.defect, paged once as a warning, as from this code's core", async () => {
		await steer({ refusing: true, refusingSockets: false, garbling: false });
		const refused = await through("/api/v1/snapshot", TOKENS.inbox);

		expect(refused.status).toBe(500);
		expect(refused.body).toEqual({
			code: "server.defect",
			message: expect.stringMatching(/^Something went wrong in Loopback\. Incident \S+\.$/),
		});
		expect(linesOf(refused.written, "edge.core_failed")).toEqual([
			{
				method: "warn",
				call: "Snapshots_read",
				code: "StoreUnreachable",
				request: incidentOf(refused.body),
				incident: undefined,
			},
		]);
		expect(refused.written.filter(({ method }) => method === "error")).toEqual([]);
	});

	it("answers a call that died 500 server.defect, paged once as an error naming the client's incident, as from this code's core", async () => {
		await steer({ refusing: false, refusingSockets: false, garbling: true });
		const died = await through("/api/v1/snapshot", TOKENS.inbox);

		expect(died.status).toBe(500);
		expect(died.body).toMatchObject({ code: "server.defect" });
		expect(linesOf(died.written, "edge.core_failed")).toEqual([
			{
				method: "error",
				call: "Snapshots_read",
				code: "CallDied",
				request: incidentOf(died.body),
				incident: expect.any(String),
			},
		]);
		expect(linesOf(died.written, "edge.request_died")).toEqual([]);
	});

	it("answers a core that can't run any call 500 server.defect, paged as a call that died: 0.10.0 can't say it isn't configured", async () => {
		const unset = await through("/api/v1/snapshot", TOKENS.inbox, { inbox: "MISPLACED_CORE" });

		// 0.10.0 throws CallDied for it, after its own core.not_configured line, so the edge answers
		// what 0.10.0's edge answered, where this code's core answers server.not_configured.
		expect(unset.status).toBe(500);
		expect(unset.body).toMatchObject({ code: "server.defect" });
		expect(linesOf(unset.written, "edge.core_failed")).toEqual([
			{
				method: "error",
				call: "Snapshots_read",
				code: "CallDied",
				request: incidentOf(unset.body),
				incident: expect.any(String),
			},
		]);
	});

	it("answers a socket whose store didn't answer 503 core.retry_later, paged once as a warning, as from this code's core", async () => {
		await steer({ refusing: false, refusingSockets: true, garbling: false });

		const refused = await through("/api/v1/events?feed=workspace", TOKENS.inbox, {
			headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": "loopback.v1" },
		});

		expect(refused.status).toBe(503);
		expect(refused.body).toMatchObject({ code: "core.retry_later" });
		expect(linesOf(refused.written, "edge.core_failed")).toEqual([
			{
				method: "warn",
				call: "fetch",
				code: "StoreUnreachable",
				request: expect.any(String),
				incident: undefined,
			},
		]);
		expect(refused.written.filter(({ method }) => method === "error")).toEqual([]);
	});

	it("answers a socket a core that can't run any call died opening 500 server.defect, paged once as an error", async () => {
		const unset = await through("/api/v1/events?feed=workspace", TOKENS.inbox, {
			inbox: "MISPLACED_CORE",
			headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": "loopback.v1" },
		});

		// Its ticket's issue dies first, as every call of such a core does.
		expect(unset.status).toBe(500);
		expect(unset.body).toMatchObject({ code: "server.defect" });
		expect(
			linesOf(unset.written, "edge.core_failed").map(({ method, code }) => [method, code]),
		).toEqual([["error", "CallDied"]]);
	});
});

describe("this code's Messages mount in front of the published 0.10.0 Messages core", () => {
	it("serves an answered call as the core answered it", async () => {
		const claimed = await through("/messages/v1/claim", TOKENS.agents, {
			body: { board: `board-${crypto.randomUUID().slice(0, 8)}`, name: "reviewer" },
		});

		expect(claimed.status).toBe(200);
		expect(claimed.body).toMatchObject({ name: "reviewer", token: expect.any(String) });
	});

	it("answers a call whose store didn't answer 500 server.defect, paged once as a warning, as from this code's core", async () => {
		const refused = await through("/messages/v1/claim", TOKENS.agents, {
			messages: "UNANSWERED_MESSAGES_CORE",
			body: { board: "alpha", name: "reviewer" },
		});

		expect(refused.status).toBe(500);
		expect(refused.body).toMatchObject({ code: "server.defect" });
		expect(linesOf(refused.written, "messages.core_failed")).toEqual([
			{
				method: "warn",
				call: "claim",
				code: "StoreUnreachable",
				request: incidentOf(refused.body),
				incident: undefined,
			},
		]);
		expect(refused.written.filter(({ method }) => method === "error")).toEqual([]);
	});

	it("answers a call that died 500 server.defect, paged once as an error naming the client's incident, as from this code's core", async () => {
		const died = await through("/messages/v1/claim", TOKENS.agents, {
			messages: "GARBLED_MESSAGES_CORE",
			body: { board: "alpha", name: "reviewer" },
		});

		expect(died.status).toBe(500);
		expect(died.body).toMatchObject({ code: "server.defect" });
		expect(linesOf(died.written, "messages.core_failed")).toEqual([
			{
				method: "error",
				call: "claim",
				code: "CallDied",
				request: incidentOf(died.body),
				incident: expect.any(String),
			},
		]);
	});

	it("answers a core that can't run any call 500 server.not_configured, saying what the key must be, paged once, as from this code's core", async () => {
		const unset = await through("/messages/v1/claim", TOKENS.agents, {
			messages: "KEYLESS_MESSAGES_CORE",
			body: { board: "alpha", name: "reviewer" },
		});

		expect(unset.status).toBe(500);
		expect(unset.body).toEqual({
			code: "server.not_configured",
			message: expect.stringContaining("MESSAGES_KEY must be set"),
		});
		expect(linesOf(unset.written, "messages.core_failed")).toEqual([
			{
				method: "error",
				call: "claim",
				code: "NotConfigured",
				request: expect.any(String),
				incident: undefined,
			},
		]);
	});
});
