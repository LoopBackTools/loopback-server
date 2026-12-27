import { EVENTS_PROTOCOL, REVISION_HEADER, TICKET_PROTOCOL_PREFIX } from "@loopbacktools/contract";
import type { Ask, Reply, ServedRevisions } from "@loopbacktools/contract";
import type { ServerFrame } from "@loopbacktools/contract/room";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { personName, personRef } from "../../src/core/space/rpc.ts";
import type { Caller } from "../../src/rpc/index.ts";
import { edgeServing } from "../../src/edge/edge.ts";
import { createEdge, jwtGate, rpcOf } from "../../src/edge/index.ts";
import { coreCalls } from "../../src/rpc/calls.ts";
import type { CoreAdapter } from "../../src/rpc/calls.ts";
import type { EdgePorts, JwtGateOptions, Mount } from "../../src/edge/index.ts";
import { PORTS } from "./deployment.ts";
import { ok } from "../core/answered.ts";
import type { JWTPayload } from "jose";
import { Predicate } from "effect";
import { expect } from "vitest";
import type { JsonObject } from "../json.ts";

export const ORIGIN = "https://loopback.test";
export const BASE = `${ORIGIN}/api/v1`;

/** A person's two tokens: the one their inbox holds, which answers, and the one their agents hold. */
interface Tokens {
	readonly inbox: string;
	readonly agents: string;
}

/**
 * The two people the test deployment's `LOOPBACK_TOKENS` lets in, by their tokens.
 *
 * SAFETY: the test project's config sets LOOPBACK_TOKENS to the JSON of these two people's tokens.
 */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the setting is read as the test's config writes it: checking it would add a refusal no test makes today
export const TOKENS = JSON.parse(env.LOOPBACK_TOKENS) as {
	readonly owner: Tokens;
	readonly ada: Tokens;
};

/**
 * The core as the edge reaches it, for setting up and looking at what the edge did: through the
 * adapter every caller reads a core through (`coreCalls`), as a caller of the tests' own, so no line
 * it writes is taken for the edge's.
 */
export const core = (): CoreAdapter =>
	coreCalls(rpcOf(env.CORE), {
		service: { name: "loopback-edge-test" },
		event: "test.core_failed",
	});

/**
 * Who either of the owner's tokens calls as, as the core is told: a token says nothing of a sign-in,
 * so the token gate's freshness is unbounded.
 */
export const OWNER = {
	space: "default",
	actor: { id: "owner", name: "owner" },
	role: "owner",
	freshUntil: "unbounded",
} as const;

/**
 * The store of the workspace the owner's token opens, by the ref the core names it with: its object
 * id.
 */
export const workspaceRef = exports.Space.idFromName("default").toString();

/** The owner's store in that space, by the ref the core names it with: where their asks live. */
export const ownerRef = personRef(
	exports.Person.idFromName(personName("default", "owner")).toString(),
);

/** People, by a token of theirs. */
interface People {
	readonly [token: string]: string;
}

/** Whose each test token is, the inbox's and the agents'. */
const PERSON_OF: People = {
	[TOKENS.owner.inbox]: "owner",
	[TOKENS.owner.agents]: "owner",
	[TOKENS.ada.inbox]: "ada",
	[TOKENS.ada.agents]: "ada",
};

/** An edge as a deployment exports it. */
export type Edge = ReturnType<typeof createEdge<Env>>;

/**
 * Another deployment of the edge: the test Worker's own, with some of its ports replaced, and the
 * mounts given, none unless told.
 */
export const deploy = (
	ports: Partial<EdgePorts<Env>>,
	mounts: ReadonlyArray<Mount<Env>> = [],
): Edge => createEdge({ ...PORTS, ...ports }, mounts);

/**
 * `deploy`'s edge, serving `revisions` of the inbox's contract: one whose latest is later than a
 * client's is what an app installed before a release meets after it.
 */
export const deployServing = (
	revisions: ServedRevisions,
	ports: Partial<EdgePorts<Env>> = {},
	mounts: ReadonlyArray<Mount<Env>> = [],
): Edge => edgeServing(revisions, { ...PORTS, ...ports }, mounts);

/** The login a JWT-gated deployment trusts, and the audience its tokens are for. */
export const ISSUER = "https://login.test";
export const AUDIENCE = `${ORIGIN}/mcp`;

/** The most a JWT-gated test deployment lets a token live, as hosted's Auth issues them. */
export const MAX_LIFETIME_SECONDS = 300;

/**
 * A deployment gated by a login's JWTs over a key set of its own, served locally, with a token
 * signer for `sub` in `workspace`, as the person unless its claims say otherwise: a token is a
 * person's only when its `kind` claim says so, and an agent's otherwise. Its `role` claim is the
 * person's role in the workspace alone, `member` when absent. A token lives five minutes, the most
 * the gate takes (`MAX_LIFETIME_SECONDS`), unless `lives` says how many seconds, and `null` signs one
 * with no `exp`. Any other port it is given replaces the test Worker's, and the gate takes the
 * most age of a sign-in it is given (`maxAuthAgeSeconds`), and asks for none without it. It reads
 * a token's client as a website's where it is given how (`website`), and none as one without. It
 * serves the mounts it is given, none unless told.
 */
export const jwtDeployment = async (
	ports: Partial<EdgePorts<Env>> = {},
	gate: Pick<JwtGateOptions, "maxAuthAgeSeconds" | "website"> = {},
	mounts: ReadonlyArray<Mount<Env>> = [],
) => {
	const login = await generateKeyPair("EdDSA", { extractable: true });
	const keys = { keys: [{ ...(await exportJWK(login.publicKey)), kid: "login-1", alg: "EdDSA" }] };

	const edge = deploy(
		{
			...ports,
			gate: () =>
				jwtGate({
					jwksUrl: `${ISSUER}/.well-known/jwks.json`,
					fetcher: { fetch: async () => Response.json(keys) },
					issuer: ISSUER,
					audience: ["https://app.login.test", AUDIENCE],
					spaceClaim: "workspace",
					as: (claims) => (claims["kind"] === "person" ? "person" : "agent"),
					maxLifetimeSeconds: MAX_LIFETIME_SECONDS,
					...gate,
				}),
		},
		mounts,
	);

	const token = (
		claims: JWTPayload = {},
		subject = "person-1",
		lives: number | null = MAX_LIFETIME_SECONDS,
	) => {
		// Both its ends from one reading of the clock: from two, the second can turn in between, and the
		// token would live a second longer than the gate takes.
		const issued = Math.floor(Date.now() / 1000);

		const signed = new SignJWT({ workspace: "acme", name: "Ada", kind: "person", ...claims })
			.setProtectedHeader({ alg: "EdDSA", kid: "login-1" })
			.setIssuer(ISSUER)
			.setAudience(AUDIENCE)
			.setSubject(subject)
			.setIssuedAt(issued);

		return (lives === null ? signed : signed.setExpirationTime(issued + lives)).sign(
			login.privateKey,
		);
	};

	return { edge, token };
};

/**
 * Calls an edge through its real `fetch`: the test Worker's own default export, or another
 * deployment's edge, given the test Worker's environment.
 */
export const fetchEdge = async (url: string, init: RequestInit = {}, edge?: Edge) => {
	if (edge === undefined) {
		return exports.default.fetch(url, init);
	}

	const ctx = createExecutionContext();
	const response = await edge.fetch(new Request(url, init), env, ctx);
	await waitOnExecutionContext(ctx);

	return response;
};

/**
 * An API call, with the owner's token for whoever the route is for unless another, or none, is given:
 * their agents' on an agent's route, `/agent/*`, and their inbox's on the rest.
 */
export const api = (
	path: string,
	init: RequestInit & { readonly token?: string | null; readonly edge?: Edge } = {},
) => {
	const {
		token = path.startsWith("/agent/") ? TOKENS.owner.agents : TOKENS.owner.inbox,
		edge,
		...rest
	} = init;

	const headers = new Headers(rest.headers);

	if (token !== null) {
		headers.set("Authorization", `Bearer ${token}`);
	}

	return fetchEdge(`${BASE}${path}`, { ...rest, headers }, edge);
};

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- conflict: no-unknown-parameters refuses unknown and no-object-parameters object for a value JSON.stringify takes as it comes, and no declared type takes every caller's
export const json = <A>(body: A, method = "POST") => ({
	method,
	body: JSON.stringify(body),
	headers: { "Content-Type": "application/json" },
});

/**
 * The person replies to an ask through the API, as the inbox does, with their inbox's token: naming
 * its owner, the person whose token it is, as their agents' asks are theirs.
 */
export const reply = (askId: string, body: Reply, token: string = TOKENS.owner.inbox) =>
	api(`/asks/${askId}/reply?owner=${PERSON_OF[token] ?? ""}`, { ...json(body), token });

/** Clients speak either protocol era: the 2025 handshake, or 2026-07-28 with a per-request envelope. */
export type Era = "legacy" | "auto";

/**
 * An MCP client connected to an edge's `/mcp`, as an agent connects, with the owner's agents' token
 * unless given another: the test Worker's own, or another deployment's. It names the contract
 * revision it writes on every request when given one, as the Loopback plugin does.
 */
export const connect = async (
	options: {
		readonly token?: string;
		readonly mode?: Era;
		readonly name?: string;
		readonly edge?: Edge;
		readonly revision?: string;
	} = {},
) => {
	const client = new Client(
		{ name: options.name ?? "loopback-test", version: "1.0.0" },
		{ versionNegotiation: { mode: options.mode ?? "auto" } },
	);

	await client.connect(
		new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
			fetch: (url, init) => fetchEdge(String(url), init, options.edge),
			requestInit: {
				headers:
					options.revision === undefined
						? { Authorization: `Bearer ${options.token ?? TOKENS.owner.agents}` }
						: {
								Authorization: `Bearer ${options.token ?? TOKENS.owner.agents}`,
								[REVISION_HEADER]: options.revision,
							},
			},
		}),
	);

	return client;
};

/** The protocol revision a raw MCP request speaks, with its per-request envelope. */
const PROTOCOL = "2026-07-28";

/** The MCP Tasks extension, as a client declares it. */
export const TASKS = "io.modelcontextprotocol/tasks";

type Result = JsonObject;

/** A JSON-RPC answer, and every message the response streamed before it. */
export interface Answer {
	readonly result?: Result;
	readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
	readonly streamed: ReadonlyArray<Result>;
}

/**
 * One MCP request to an edge's `/mcp`, sent as a 2026-07-28 client sends it, with its envelope and
 * the owner's agents' token unless given another, declaring the Tasks extension unless told not to:
 * an interactive client may, and one running unattended may not.
 */
export const rpc = async (
	method: string,
	params: JsonObject,
	options: {
		readonly declare?: boolean;
		readonly token?: string;
		readonly edge?: Edge;
		readonly progressToken?: number;
	} = {},
): Promise<Answer> => {
	// What the request names in its `Mcp-Name` header, as a 2026-07-28 client does: the task, the
	// tool, or the resource it reads.
	const named = Predicate.isString(params["taskId"])
		? params["taskId"]
		: method === "resources/read"
			? params["uri"]
			: params["name"];

	const headers = {
		Authorization: `Bearer ${options.token ?? TOKENS.owner.agents}`,
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
		"MCP-Protocol-Version": PROTOCOL,
		"Mcp-Method": method,
	};

	const meta = {
		"io.modelcontextprotocol/protocolVersion": PROTOCOL,
		"io.modelcontextprotocol/clientInfo": { name: "tasks-test", version: "1.0.0" },
		"io.modelcontextprotocol/clientCapabilities":
			options.declare === false ? {} : { extensions: { [TASKS]: {} } },
	};

	const response = await fetchEdge(
		`${ORIGIN}/mcp`,
		{
			method: "POST",
			headers: Predicate.isString(named) ? { ...headers, "Mcp-Name": named } : headers,
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method,
				params: {
					...params,
					_meta:
						options.progressToken === undefined
							? meta
							: { ...meta, progressToken: options.progressToken },
				},
			}),
		},
		options.edge,
	);

	const text = await response.text();

	const sent = text.startsWith("{")
		? [text]
		: text
				.split("\n")
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5).trim());

	const messages = sent.map(
		// SAFETY: an answer to `/mcp` is a JSON-RPC message, or a stream of them, each a JSON object.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a message is read as it came: checking it's an object would add a refusal, in words of its own, of one each test reads today
		(message) => JSON.parse(message) as Result,
	);

	const answer = messages.find((message) => message["id"] === 1);

	if (answer === undefined) {
		throw new Error(`No answer to ${method}: HTTP ${response.status} ${text}`);
	}

	// SAFETY: a JSON-RPC answer holds the result of the call or the error it failed with.
	return { ...(answer as Omit<Answer, "streamed">), streamed: messages };
};

/** A tool call, sent as `rpc` sends it, declaring the Tasks extension unless told not to. */
export const callTool = (name: string, args: JsonObject, options: Parameters<typeof rpc>[2] = {}) =>
	rpc("tools/call", { name, arguments: args }, options);

/** What a result says, without the `_meta` the SDK adds to every 2026-07-28 answer. */
export const withoutMeta = (result: Result | undefined): Result => {
	const { _meta: _ignored, ...rest } = result ?? {};

	return rest;
};

/** A hook's call that decides nothing answered nothing: nothing to tell. Never an error. */
export const NOTHING = { resultType: "complete", content: [{ type: "text", text: "" }] };

/**
 * A deciding hook's call, `review_plan`'s or `ask_permission`'s, answered no decision: exactly `{}`,
 * which every harness's hook reads as none. Never an error.
 */
export const NO_DECISION = { resultType: "complete", content: [{ type: "text", text: "{}" }] };

/** What a hook's quiet call is answered: no decision from a deciding hook, nothing from another. */
export const quietFor = (tool: string) =>
	tool === "review_plan" || tool === "ask_permission" ? NO_DECISION : NOTHING;

/** The text a tool answered with, its blocks joined. */
export const textOf = (result: { readonly content?: unknown }) =>
	Array.isArray(result.content)
		? result.content.map((part: { readonly text?: string }) => part.text ?? "").join("\n")
		: "";

/** The refusal a tool call was answered with: its error's one block of text, read as JSON. */
export const refusedIn = (
	result: { readonly content?: unknown; readonly isError?: unknown } | undefined,
): JsonObject => {
	expect(result?.isError).toBe(true);
	expect(result?.content).toHaveLength(1);

	// SAFETY: a refusal's text is AgentRefusal as JSON, an object: text that isn't JSON fails here.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the refusal is read as JSON, and each test says what it holds
	return JSON.parse(textOf(result ?? {})) as JsonObject;
};

/** Ports whose core throws `error` at one call, a question's unless named, and answers everything else. */
export const breakingPorts = (
	error: Error,
	broken = "askQuestion",
): Pick<EdgePorts<Env>, "cores"> => ({
	cores: (bound) => ({
		of: () =>
			new Proxy(rpcOf(bound.CORE), {
				get(target, name) {
					if (name === broken) {
						return async () => {
							throw error;
						};
					}

					// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers, as an RPC stub answers any; no typed access names them all
					const value: unknown = Reflect.get(target, name);

					if (!Predicate.isFunction(value)) {
						return value;
					}

					return (...args: Array<unknown>) => {
						// oxlint-disable-next-line anti-slop/no-reflect-apply, quality/no-reflect-apply -- calls the method on its own target; a typed value.call would be read off an RPC stub as a remote method
						const result: unknown = Reflect.apply(value, target, args);

						return result;
					};
				},
			}),
	}),
});

/** A deployment on `breakingPorts`. */
export const breaking = (error: Error, broken?: string) => deploy(breakingPorts(error, broken));

/** The open ask in the owner's space matching `test`, once it appears. */
export const opened = async (test: (ask: Ask) => boolean, caller: Caller = OWNER): Promise<Ask> => {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		const snapshot = ok(await core().Snapshots_read(caller, {}));
		const found = snapshot.body.open.find(test);

		if (found !== undefined) {
			return found;
		}

		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		await new Promise((resolve) => {
			setTimeout(resolve, 50);
		});
	}

	throw new Error("The ask never opened.");
};

/** A question opened through the core, not waited on, for tests about everything after. */
export const question = async (text: string) => {
	const outcome = await core().askQuestion(
		OWNER,
		{
			questions: [{ question: text, options: [{ label: "Yes" }, { label: "No" }] }],
			project: "edge-test",
		},
		undefined,
		undefined,
		undefined,
	);

	if (outcome.outcome !== "started") {
		throw new Error(`The question was ${outcome.outcome}.`);
	}

	return outcome.askId;
};

/** A core that counts the calls made on it, and passes each one on. */
export const counted = <T extends object>(counting: T, calls: Pick<Array<string>, "push">): T =>
	new Proxy(counting, {
		get(target, name) {
			// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers, as an RPC stub answers any; no typed access names them all
			const value: unknown = Reflect.get(target, name);

			if (!Predicate.isFunction(value) || !Predicate.isString(name)) {
				return value;
			}

			return (...args: Array<unknown>) => {
				calls.push(name);

				// oxlint-disable-next-line anti-slop/no-reflect-apply, quality/no-reflect-apply -- calls the method on its own target; a typed value.call would be read off an RPC stub as a remote method
				const result: unknown = Reflect.apply(value, target, args);

				return result;
			};
		},
	});

/**
 * A WebSocket class for the client that opens its socket through an edge's own `fetch`, the test
 * Worker's unless another is given, as a browser's would reach the edge's `/api/v1/events`. A
 * socket closes as its server closed it, with the code it was closed with (`closedWith`), and one
 * refused at the upgrade closes as a browser's does, with 1006. Each socket the class opens is kept
 * in `opened`.
 */
export const socketsThrough = (edge?: Edge) =>
	class EdgeSocket extends EventTarget {
		static readonly OPEN = 1;
		static readonly opened: Array<EdgeSocket> = [];
		readyState = 0;
		closedWith: number | undefined;
		#socket: WebSocket | null = null;
		#lost = false;

		constructor(url: string, protocols: Array<string>) {
			super();
			EdgeSocket.opened.push(this);
			void fetchEdge(
				url.replace(/^ws/, "http"),
				{ headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": protocols.join(", ") } },
				edge,
			).then((response) => {
				const socket = response.webSocket;

				if (socket === null) {
					this.#closed(1006);

					return;
				}

				// A feed and a room send text alone, as the client reads them.
				socket.addEventListener("message", (event) => {
					if (Predicate.isString(event.data)) {
						this.dispatchEvent(new MessageEvent("message", { data: event.data }));
					}
				});
				socket.addEventListener("close", (event) => {
					this.#closed(event.code);
				});
				socket.accept();
				this.readyState = 1;
				this.#socket = socket;
			});
		}

		send(data: string) {
			this.#socket?.send(data);
		}

		close() {
			this.#socket?.close();
		}

		/**
		 * Loses the connection, as a network does: the server's end is closed, and the client is told
		 * 1006, as a browser tells it of a connection lost, and nothing after.
		 */
		drop() {
			this.#socket?.close(1000, "Lost.");
			this.#closed(1006);
			this.#lost = true;
		}

		#closed(code: number) {
			if (this.#lost) {
				return;
			}

			this.readyState = 3;
			this.closedWith = code;
			this.dispatchEvent(new CloseEvent("close", { code }));
		}
	};

/**
 * The owner's inbox in the room of their thread `askId`, through the test Worker's edge, as the
 * inbox joins one: a pass from `POST /asks/{id}/room`, offered on the event socket, and admitted.
 * `edit` replaces the whole working source of a diagram of `version`, `from`, with `to`, as an edit
 * at the room's revision `rev`, and waits for the room to order it at `rev + 1`.
 */
export const roomOf = async (askId: string) => {
	const issued = await api(`/asks/${askId}/room?owner=owner`, {
		method: "POST",
		token: TOKENS.owner.inbox,
	});

	expect(issued.status).toBe(201);
	const pass: { readonly ticket: string } = await issued.json();

	const upgraded = await fetchEdge(`${BASE}/events`, {
		headers: {
			Upgrade: "websocket",
			"Sec-WebSocket-Protocol": `${EVENTS_PROTOCOL}, ${TICKET_PROTOCOL_PREFIX}${pass.ticket}`,
		},
	});

	const { webSocket: socket } = upgraded;

	if (socket === null) {
		throw new Error(`Not upgraded: ${upgraded.status}`);
	}

	const frames: Array<ServerFrame> = [];
	const waiting = new Set<() => void>();

	socket.addEventListener("message", (event) => {
		// SAFETY: a room sends the frames the contract declares, each as JSON.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a test reads what the room under test wrote
		frames.push(JSON.parse(String(event.data)) as ServerFrame);

		for (const wake of waiting) {
			wake();
		}
	});
	socket.accept();

	/** The first frame the room sent that matches, once it has sent one. */
	const heard = (matches: (frame: ServerFrame) => boolean) =>
		new Promise<ServerFrame>((resolve) => {
			const check = () => {
				const found = frames.find(matches);

				if (found !== undefined) {
					waiting.delete(check);
					resolve(found);
				}
			};

			waiting.add(check);
			check();
		});

	await heard((frame) => frame.t === "admitted");

	const edit = async (block: number, rev: number, from: string, to: string, version = 1) => {
		socket.send(
			JSON.stringify({
				v: 1,
				t: "edit",
				at: { version, block, rev },
				changes: [{ from: 0, to: from.length, insert: to }],
				says: "an edit",
			}),
		);

		await heard(
			(frame) =>
				frame.t === "edited" &&
				frame.at.version === version &&
				frame.at.block === block &&
				frame.at.rev === rev + 1,
		);
	};

	return { edit, close: () => socket.close() };
};

/** A stand-in for the platform's `WebSocket`: a class whose sockets have some of a WebSocket's members. */
export type SocketClass = new (url: string, protocols: Array<string>) => Partial<WebSocket>;

/** The sockets through `edge`, as a stand-in. */
export const standInFor = (edge?: Edge): SocketClass => socketsThrough(edge);
