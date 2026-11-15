import { APP_INBOX, budgetsFor, type EdgePorts, rpcOf, tokensGate } from "../../src/edge/index.ts";

/**
 * The test Worker's deployment of the edge: one space for each person `LOOPBACK_TOKENS` names, one
 * core for every workspace, and the inbox `@loopbacktools/app` serves. Tests that need another
 * deployment replace some of these ports.
 */

/** What the tests' deployment spends on a waiting agent: little, so a test that waits ends soon. */
export const TEST_BUDGETS = budgetsFor("free", { waitMs: 10_000, keepAliveMs: 1_000 });

export const PORTS: EdgePorts<Env> = {
	gate: (env) => tokensGate(env.LOOPBACK_TOKENS),
	cores: (env) => ({ of: () => rpcOf(env.CORE) }),
	budgets: () => TEST_BUDGETS,
	inbox: () => APP_INBOX,
};
