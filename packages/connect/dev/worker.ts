// Self-hosted Loopback with Connect in it, as one Worker: the server's edge behind the token gate, in
// front of the inbox's core in this Worker, and Connect beside it, which takes every path under
// `/connect/`. A person's own devices find their Macs through it, with no tunnels of ours and no phone
// to tell, so each Mac is reached at an address of the person's own.
import {
	APP_INBOX,
	budgetsFor,
	createEdge,
	rpcOf,
	tokensGate,
	tokensPeople,
} from "@loopbacktools/server/edge";
import { exports } from "cloudflare:workers";
import { createConnect } from "../src/edge/index.ts";
import { connectStore } from "../src/store/index.ts";
import { callersOf } from "./callers.ts";

const edge = createEdge<Env>({
	gate: (env) => tokensGate(env.LOOPBACK_TOKENS),
	cores: () => ({ of: () => rpcOf(exports.Core) }),
	budgets: () => budgetsFor("free"),
	inbox: () => APP_INBOX,
	people: (env) => tokensPeople(env.LOOPBACK_TOKENS),
});

const connect = createConnect<Env>({
	store: () => exports.ConnectStore,
	callers: (env) => callersOf(tokensGate(env.LOOPBACK_TOKENS)),
});

export default {
	fetch: async (request, env, ctx) =>
		connect.isConnectPath(new URL(request.url).pathname)
			? connect.fetch(request, env, ctx)
			: edge.fetch(request, env, ctx),
} satisfies ExportedHandler<Env>;

/** Each person's devices. */
export class ConnectStore extends connectStore<Env>({}) {}

export { Core, Person, Room, Space } from "@loopbacktools/server/core";
