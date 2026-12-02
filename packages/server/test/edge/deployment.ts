import {
	APP_INBOX,
	budgetsFor,
	NoCore,
	rpcOf,
	tokensGate,
	tokensPeople,
} from "../../src/edge/index.ts";
import type { Cores, EdgePorts, FeedbackSink } from "../../src/edge/index.ts";
import { Effect } from "effect";

/**
 * The test Worker's deployment of the edge: one space for each person `LOOPBACK_TOKENS` names, one
 * core for every workspace, the inbox `@loopbacktools/app` serves, the people the setting names
 * for groups to hold, and somewhere to send feedback. Tests that need another deployment replace some
 * of these ports.
 */

/** What the tests' deployment spends on a waiting agent: little, so a test that waits ends soon. */
export const TEST_BUDGETS = budgetsFor("free", { waitMs: 10_000, keepAliveMs: 1000, holdMs: 200 });

/**
 * Cores as a router that never creates one for an address holds them: `missing` has no core, and the
 * core of `gone` is there to be found and then says it is not. Both only for an address no gate
 * vouched for. A vouched call to either is a defect, and gets the core an ordinary workspace does.
 */
export const strangerCores = (env: Env): Cores => ({
	of: (workspace, access) => {
		if (access === null && workspace === "missing") {
			throw new NoCore("No core for missing.");
		}

		const core = rpcOf(env.CORE);

		if (access !== null || workspace !== "gone") {
			return core;
		}

		return new Proxy(core, {
			get: (target, name) => {
				if (name === "revision") {
					return async () => {
						throw new NoCore("The core of gone is gone.");
					};
				}

				// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers, as an RPC stub answers any; no typed access names them all
				const value: unknown = Reflect.get(target, name);

				return value;
			},
		});
	},
});

/**
 * A feedback sink that takes every report and keeps none: the test Worker has somewhere to send
 * feedback, so it lists every tool the contract declares.
 */
export const TAKING_FEEDBACK: FeedbackSink = {
	reporterKey: "test-reporter-key",
	submit: () => Effect.succeed({}),
};

export const PORTS: EdgePorts<Env> = {
	gate: (env) => tokensGate(env.LOOPBACK_TOKENS),
	cores: (env) => ({ of: () => rpcOf(env.CORE) }),
	budgets: () => TEST_BUDGETS,
	inbox: () => APP_INBOX,
	people: (env) => tokensPeople(env.LOOPBACK_TOKENS),
	feedback: () => TAKING_FEEDBACK,
};
