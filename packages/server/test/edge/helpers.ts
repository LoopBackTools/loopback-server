import type { Ask, Reply } from "@loopbacktools/contract";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { Core } from "../../src/core/index.ts";
import { personName, personRef } from "../../src/core/space/rpc.ts";
import type { Caller } from "../../src/rpc.ts";
import { createEdge, type EdgePorts, jwtGate } from "../../src/edge/index.ts";
import { PORTS } from "./deployment.ts";

export const ORIGIN = "https://loopback.test";
export const BASE = `${ORIGIN}/api/v1`;

/** The two people the test deployment's `LOOPBACK_TOKENS` lets in, by their tokens. */
export const TOKENS = JSON.parse(env.LOOPBACK_TOKENS) as {
	readonly owner: string;
	readonly ada: string;
};

/** The core as the edge reaches it, for setting up and looking at what the edge did. */
export const core = () => env.CORE as Service<Core>;

/** Who the owner's token calls as, as the core is told. */
export const OWNER = {
	space: "default",
	actor: { id: "owner", name: "owner" },
	role: "owner",
} as const;

/** The space the owner's token opens, by the object id the core names its own store with. */
export const spaceId = exports.Space.idFromName("default").toString();

/** The owner's store in that space, by the ref the core names it with: where their asks live. */
export const ownerRef = personRef(
	exports.Person.idFromName(personName("default", "owner")).toString(),
);

/** Whose each test token is. */
const PERSON_OF: Readonly<Record<string, string>> = {
	[TOKENS.owner]: "owner",
	[TOKENS.ada]: "ada",
};

/** An edge as a deployment exports it. */
export type Edge = ReturnType<typeof createEdge<Env>>;

/** Another deployment of the edge: the test Worker's own, with some of its ports replaced. */
export const deploy = (ports: Partial<EdgePorts<Env>>): Edge => createEdge({ ...PORTS, ...ports });

/** The login a JWT-gated deployment trusts, and the audience its tokens are for. */
export const ISSUER = "https://login.test";
export const AUDIENCE = `${ORIGIN}/mcp`;

/**
 * A deployment gated by a login's JWTs over a key set of its own, served locally, with a token
 * signer for `sub` in `workspace`. Any other port it is given replaces the test Worker's.
 */
export const jwtDeployment = async (ports: Partial<EdgePorts<Env>> = {}) => {
	const login = await generateKeyPair("EdDSA", { extractable: true });
	const keys = { keys: [{ ...(await exportJWK(login.publicKey)), kid: "login-1", alg: "EdDSA" }] };
	const edge = deploy({
		...ports,
		gate: () =>
			jwtGate({
				jwksUrl: `${ISSUER}/.well-known/jwks.json`,
				fetcher: { fetch: async () => Response.json(keys) },
				issuer: ISSUER,
				audience: ["https://app.login.test", AUDIENCE],
				spaceClaim: "workspace",
			}),
	});
	const token = (claims: Record<string, unknown> = {}, subject = "person-1") =>
		new SignJWT({ workspace: "acme", name: "Ada", ...claims })
			.setProtectedHeader({ alg: "EdDSA", kid: "login-1" })
			.setIssuer(ISSUER)
			.setAudience(AUDIENCE)
			.setSubject(subject)
			.setIssuedAt()
			.setExpirationTime("5m")
			.sign(login.privateKey);
	return { edge, token };
};

/**
 * Calls an edge through its real `fetch`: the test Worker's own default export, or another
 * deployment's edge, given the test Worker's environment.
 */
export const fetchEdge = async (url: string, init: RequestInit = {}, edge?: Edge) => {
	if (edge === undefined) return exports.default.fetch(url, init);
	const ctx = createExecutionContext();
	const response = await edge.fetch(new Request(url, init), env, ctx);
	await waitOnExecutionContext(ctx);
	return response;
};

/** An API call, with the owner's token unless another, or none, is given. */
export const api = (
	path: string,
	init: RequestInit & { readonly token?: string | null; readonly edge?: Edge } = {},
) => {
	const { token = TOKENS.owner, edge, ...rest } = init;
	const headers = new Headers(rest.headers);
	if (token !== null) headers.set("Authorization", `Bearer ${token}`);
	return fetchEdge(`${BASE}${path}`, { ...rest, headers }, edge);
};

export const json = (body: unknown, method = "POST") => ({
	method,
	body: JSON.stringify(body),
	headers: { "Content-Type": "application/json" },
});

/**
 * The person replies to an ask through the API, as the inbox does: naming its owner, the person
 * whose token it is, as their agents' asks are theirs.
 */
export const reply = (askId: string, body: Reply, token: string = TOKENS.owner) =>
	api(`/asks/${askId}/reply?owner=${PERSON_OF[token] ?? ""}`, { ...json(body), token });

/** Clients speak either protocol era: the 2025 handshake, or 2026-07-28 with a per-request envelope. */
export type Era = "legacy" | "auto";

/**
 * An MCP client connected to an edge's `/mcp`, as an agent connects: the test Worker's own, or
 * another deployment's.
 */
export const connect = async (
	options: {
		readonly token?: string;
		readonly mode?: Era;
		readonly name?: string;
		readonly edge?: Edge;
	} = {},
) => {
	const client = new Client(
		{ name: options.name ?? "loopback-test", version: "1.0.0" },
		{ versionNegotiation: { mode: options.mode ?? "auto" } },
	);
	await client.connect(
		new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
			fetch: (url, init) => fetchEdge(String(url), init, options.edge),
			requestInit: { headers: { Authorization: `Bearer ${options.token ?? TOKENS.owner}` } },
		}),
	);
	return client;
};

/** The protocol revision a raw MCP request speaks, with its per-request envelope. */
const PROTOCOL = "2026-07-28";

/** The MCP Tasks extension, as a client declares it. */
export const TASKS = "io.modelcontextprotocol/tasks";

type Result = Record<string, unknown>;

/** A JSON-RPC answer, and every message the response streamed before it. */
export interface Answer {
	readonly result?: Result;
	readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
	readonly streamed: readonly Result[];
}

/**
 * One MCP request to an edge's `/mcp`, sent as a 2026-07-28 client sends it, with its envelope,
 * declaring the Tasks extension unless told not to: an interactive client may, and one running
 * unattended may not.
 */
export const rpc = async (
	method: string,
	params: Record<string, unknown>,
	options: {
		readonly declare?: boolean;
		readonly token?: string;
		readonly edge?: Edge;
		readonly progressToken?: number;
	} = {},
): Promise<Answer> => {
	const named = typeof params["taskId"] === "string" ? params["taskId"] : params["name"];
	const response = await fetchEdge(
		`${ORIGIN}/mcp`,
		{
			method: "POST",
			headers: {
				Authorization: `Bearer ${options.token ?? TOKENS.owner}`,
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				"MCP-Protocol-Version": PROTOCOL,
				"Mcp-Method": method,
				...(typeof named === "string" ? { "Mcp-Name": named } : {}),
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method,
				params: {
					...params,
					_meta: {
						"io.modelcontextprotocol/protocolVersion": PROTOCOL,
						"io.modelcontextprotocol/clientInfo": { name: "tasks-test", version: "1.0.0" },
						"io.modelcontextprotocol/clientCapabilities":
							options.declare === false ? {} : { extensions: { [TASKS]: {} } },
						...(options.progressToken === undefined
							? {}
							: { progressToken: options.progressToken }),
					},
				},
			}),
		},
		options.edge,
	);
	const text = await response.text();
	const messages = text.startsWith("{")
		? [JSON.parse(text) as Result]
		: text
				.split("\n")
				.filter((line) => line.startsWith("data:"))
				.map((line) => JSON.parse(line.slice(5).trim()) as Result);
	const answer = messages.find((message) => message["id"] === 1);
	if (answer === undefined)
		throw new Error(`No answer to ${method}: HTTP ${response.status} ${text}`);
	return { ...(answer as Omit<Answer, "streamed">), streamed: messages };
};

/** A tool call, sent as `rpc` sends it, declaring the Tasks extension unless told not to. */
export const callTool = (
	name: string,
	args: Record<string, unknown>,
	options: Parameters<typeof rpc>[2] = {},
) => rpc("tools/call", { name, arguments: args }, options);

/** What a result says, without the `_meta` the SDK adds to every 2026-07-28 answer. */
export const withoutMeta = (result: Result | undefined): Result => {
	const { _meta: _ignored, ...rest } = result ?? {};
	return rest;
};

/** The text a tool answered with, its blocks joined. */
export const textOf = (result: { readonly content?: unknown }) =>
	Array.isArray(result.content)
		? result.content.map((part: { readonly text?: string }) => part.text ?? "").join("\n")
		: "";

/** The open ask in the owner's space matching `test`, once it appears. */
export const opened = async (test: (ask: Ask) => boolean, caller: Caller = OWNER): Promise<Ask> => {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		const snapshot = await core().Snapshots_read(caller, {});
		const found = snapshot.body.open.find(test);
		if (found !== undefined) return found;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error("The ask never opened.");
};

/** A question opened through the core, not waited on, for tests about everything after. */
export const question = async (text: string) => {
	const outcome = await core().askQuestion(OWNER, {
		questions: [{ question: text, options: [{ label: "Yes" }, { label: "No" }] }],
		project: "edge-test",
	});
	if (outcome.outcome !== "started") throw new Error(`The question was ${outcome.outcome}.`);
	return outcome.askId;
};

/** A core that counts the calls made on it, and passes each one on. */
export const counted = <T extends object>(core: T, calls: string[]): T =>
	new Proxy(core, {
		get(target, name) {
			const value: unknown = Reflect.get(target, name);
			if (typeof value !== "function" || typeof name !== "string") return value;
			return (...args: unknown[]) => {
				calls.push(name);
				return Reflect.apply(value, target, args);
			};
		},
	});
