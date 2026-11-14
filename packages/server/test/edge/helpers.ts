import type { Ask, Reply } from "@loopbacktools/contract";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import type { Core } from "../../src/core/index.ts";
import { createEdge, type EdgePorts } from "../../src/edge/index.ts";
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
export const OWNER = { space: "default", actor: { id: "owner", name: "owner" } } as const;

/** The space the owner's token opens, by the object id the core names it with. */
export const spaceId = exports.Space.idFromName("default").toString();

/** An edge as a deployment exports it. */
export type Edge = ReturnType<typeof createEdge<Env>>;

/** Another deployment of the edge: the test Worker's own, with some of its ports replaced. */
export const deploy = (ports: Partial<EdgePorts<Env>>): Edge => createEdge({ ...PORTS, ...ports });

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

/** The person replies to an ask through the API, as the inbox does. */
export const reply = (askId: string, body: Reply, token: string = TOKENS.owner) =>
	api(`/asks/${askId}/reply`, { ...json(body), token });

/** The open ask in the owner's space matching `test`, once it appears. */
export const opened = async (
	test: (ask: Ask) => boolean,
	caller: { readonly space: string; readonly actor: { readonly id: string } } = OWNER,
): Promise<Ask> => {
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
		question: text,
		options: [{ label: "Yes" }, { label: "No" }],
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
