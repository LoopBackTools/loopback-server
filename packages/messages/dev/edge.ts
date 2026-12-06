// The development edge's ports (./worker.ts), for its Worker and for the edge's tests, which build
// edges of their own from them: the server's edge behind the token gate, in front of the inbox's
// core, with Messages mounted in front of Messages' core, each reached through the Worker's own
// binding to its entrypoint.
import { APP_INBOX, budgetsFor, rpcOf, tokensGate, tokensPeople } from "@loopbacktools/server/edge";
import type { EdgeEnv, EdgePorts } from "@loopbacktools/server/edge";
import { messagesCoreOf } from "../src/edge/index.ts";
import type { MessagesMountPorts } from "../src/edge/index.ts";

/** The Worker's environment, as the edge reads it: its own bindings, and the platform's version. */
export type DevEnv = Env & EdgeEnv;

/**
 * The edge's ports, as a self-hosted deployment's are (packages/server/README.md, "The edge"): the
 * token gate, the free plan's budgets, the one inbox core that holds every workspace, and the people
 * `LOOPBACK_TOKENS` names.
 */
export const DEV_PORTS: EdgePorts<DevEnv> = {
	gate: (env) => tokensGate(env.LOOPBACK_TOKENS),
	cores: (env) => ({ of: () => rpcOf(env.CORE) }),
	budgets: () => budgetsFor("free"),
	inbox: () => APP_INBOX,
	people: (env) => tokensPeople(env.LOOPBACK_TOKENS),
};

/** Messages' mount's port: Messages' core, which this Worker exports, through its own binding. */
export const DEV_MESSAGES: MessagesMountPorts<DevEnv> = {
	cores: (env) => ({ of: () => messagesCoreOf(env.MESSAGES_CORE) }),
};
