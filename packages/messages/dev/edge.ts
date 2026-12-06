// The development edge's ports (./worker.ts), for its Worker and for the edge's tests, which build
// edges of their own from them: the server's edge behind the token gate, with Messages mounted, in
// front of the core this Worker exports, which it reaches through its own binding.
import {
	APP_INBOX,
	budgetsFor,
	NO_PEOPLE,
	NotConfigured,
	tokensGate,
} from "@loopbacktools/server/edge";
import type { EdgeEnv, EdgePorts } from "@loopbacktools/server/edge";
import { messagesCoreOf } from "../src/edge/index.ts";
import type { MessagesMountPorts } from "../src/edge/index.ts";

/** The Worker's environment, as the edge reads it: its own bindings, and the platform's version. */
export type DevEnv = Env & EdgeEnv;

/** What the inbox's calls are answered with: this edge serves Messages alone. */
const NO_INBOX_CORE = "The development edge serves Messages alone: it holds no inbox core.";

/**
 * The edge's ports: the token gate, the free plan's budgets, and no inbox core, so an inbox tool's
 * call answers that the deployment isn't configured for it, while every tool is listed.
 */
export const DEV_PORTS: EdgePorts<DevEnv> = {
	gate: (env) => tokensGate(env.LOOPBACK_TOKENS),
	cores: () => ({
		of: () => {
			throw new NotConfigured(NO_INBOX_CORE);
		},
	}),
	budgets: () => budgetsFor("free"),
	inbox: () => APP_INBOX,
	people: () => NO_PEOPLE,
};

/** Messages' mount's port: the core this Worker exports, through its own binding. */
export const DEV_MESSAGES: MessagesMountPorts<DevEnv> = {
	cores: (env) => ({ of: () => messagesCoreOf(env.MESSAGES_CORE) }),
};
