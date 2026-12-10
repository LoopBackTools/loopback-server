// The published 0.9.1 edge in front of this code's Messages core (./cloudflare.config.ts): the
// server's 0.9.1 edge, composed as the development edge composes it (dev/worker.ts), with Messages'
// 0.9.1 mount, the server's 0.9.1 inbox core, and this code's core, its Board the core's tests' own,
// whose clock a test holds (test/core/worker.ts).
import {
	APP_INBOX,
	budgetsFor,
	createEdge,
	rpcOf,
	tokensGate,
	tokensPeople,
} from "@loopbacktools/server-091/edge";
import type { Budgets, EdgeEnv, EdgePorts } from "@loopbacktools/server-091/edge";
import { MessagesCore as MessagesCore091Code } from "@loopbacktools/messages-091/core";
import { messagesCoreOf, messagesMount } from "@loopbacktools/messages-091/edge";
import { reset, unanswering } from "../core/worker.ts";

/** The Worker's environment, as 0.9.1's edge reads it. */
export type Env091 = Env & EdgeEnv;

/** Which core 0.9.1's Messages mount reaches: this code's, over its stores or over none that answer, or 0.9.1's over none. */
export type Reached = "MESSAGES_CORE" | "UNANSWERED_CORE" | "UNANSWERED_CORE_091";

/**
 * 0.9.1's edge, as a self-hosted 0.9.1 deployment composes it, with `budgets`, its Messages mount
 * reaching the core `reached` binds.
 */
export const edge091 = (budgets: Budgets, reached: Reached = "MESSAGES_CORE") =>
	createEdge<Env091>(
		{
			gate: (env) => tokensGate(env.LOOPBACK_TOKENS),
			cores: (env) => ({ of: () => rpcOf(env.CORE) }),
			budgets: () => budgets,
			inbox: () => APP_INBOX,
			people: (env) => tokensPeople(env.LOOPBACK_TOKENS),
		} satisfies EdgePorts<Env091>,
		[
			messagesMount<Env091>({
				cores: (env) => ({
					of: () => messagesCoreOf(env[reached]),
				}),
			}),
		],
	);

const edge = edge091(budgetsFor("free"));

export default {
	fetch: async (request, env, ctx) => edge.fetch(request, env, ctx),
} satisfies ExportedHandler<Env091>;

export { Core, Person, Room, Space } from "@loopbacktools/server-091/core";

export { Board, BoardCaller, Directory, MessagesCore, UnansweredCore } from "../core/worker.ts";

/** 0.9.1's core over stores that never answer, as `UnansweredCore` is this code's (test/core/worker.ts). */
export class UnansweredCore091 extends MessagesCore091Code {
	constructor(ctx: ExecutionContext, env: Env) {
		super(unanswering(ctx, reset), env);
	}
}
