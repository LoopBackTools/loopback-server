// The published 0.11.4 edge in front of this code's Messages core (./cloudflare.config.ts): the
// server's 0.11.4 edge, composed as the development edge composes it (dev/worker.ts), with Messages'
// 0.11.4 mount, the server's 0.11.4 inbox core, and this code's core, its Board the core's tests' own
// (test/core/worker.ts).
import {
	APP_INBOX,
	budgetsFor,
	createEdge,
	rpcOf,
	tokensGate,
	tokensPeople,
} from "@loopbacktools/server-0114/edge";
import type { Budgets, EdgeEnv, EdgePorts } from "@loopbacktools/server-0114/edge";
import { messagesCoreOf, messagesMount } from "@loopbacktools/messages-0114/edge";

/** The Worker's environment, as 0.11.4's edge reads it. */
export type Env0114 = Env & EdgeEnv;

/** 0.11.4's edge, as a deployment composes it, with `budgets`, its Messages mount on this code's core. */
export const edge0114 = (budgets: Budgets) =>
	createEdge<Env0114>(
		{
			gate: (env) => tokensGate(env.LOOPBACK_TOKENS),
			cores: (env) => ({ of: () => rpcOf(env.CORE) }),
			budgets: () => budgets,
			inbox: () => APP_INBOX,
			people: (env) => tokensPeople(env.LOOPBACK_TOKENS),
		} satisfies EdgePorts<Env0114>,
		[messagesMount<Env0114>({ cores: (env) => ({ of: () => messagesCoreOf(env.MESSAGES_CORE) }) })],
	);

const edge = edge0114(budgetsFor("free"));

export default {
	fetch: async (request, env, ctx) => edge.fetch(request, env, ctx),
} satisfies ExportedHandler<Env0114>;

export { Core, Person, Room, Space } from "@loopbacktools/server-0114/core";

export { Board, BoardCaller, Directory, MessagesCore } from "../core/worker.ts";
