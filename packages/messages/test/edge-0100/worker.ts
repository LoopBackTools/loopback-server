// This code's edge in front of the published 0.10.0 cores (./cloudflare.config.ts): the server's
// edge, composed as the development edge composes it (dev/worker.ts), with Messages' mount, both this
// code's, in front of the server's 0.10.0 inbox core and Messages' 0.10.0 core, as production runs
// from the edge's deploy until each workspace's cores are moved.
import {
	APP_INBOX,
	budgetsFor,
	createEdge,
	rpcOf,
	tokensGate,
	tokensPeople,
} from "@loopbacktools/server/edge";
import type { Budgets, EdgeEnv, EdgePorts } from "@loopbacktools/server/edge";
import { MessagesCore as MessagesCore0100 } from "@loopbacktools/messages-0100/core";
import { Core as Core0100, Space as Space0100 } from "@loopbacktools/server-0100/core";
import { messagesCoreOf, messagesMount } from "../../src/edge/index.ts";

/** The Worker's environment, as this code's edge reads it. */
export type Env0100 = Env & EdgeEnv;

/** Which 0.10.0 inbox core the edge reaches. */
export type InboxCore = "CORE" | "MISPLACED_CORE";

/** Which 0.10.0 Messages core the mount reaches. */
export type MessagesReached =
	| "MESSAGES_CORE"
	| "UNANSWERED_MESSAGES_CORE"
	| "GARBLED_MESSAGES_CORE"
	| "KEYLESS_MESSAGES_CORE";

/**
 * This code's edge, as a deployment composes it, with `budgets`, in front of the 0.10.0 inbox core
 * `inbox` binds, its Messages mount in front of the 0.10.0 Messages core `messages` binds.
 */
export const edgeNow = (
	budgets: Budgets,
	inbox: InboxCore = "CORE",
	messages: MessagesReached = "MESSAGES_CORE",
) =>
	createEdge<Env0100>(
		{
			gate: (env) => tokensGate(env.LOOPBACK_TOKENS),
			cores: (env) => ({ of: () => rpcOf(env[inbox]) }),
			budgets: () => budgets,
			inbox: () => APP_INBOX,
			people: (env) => tokensPeople(env.LOOPBACK_TOKENS),
		} satisfies EdgePorts<Env0100>,
		[messagesMount<Env0100>({ cores: (env) => ({ of: () => messagesCoreOf(env[messages]) }) })],
	);

const edge = edgeNow(budgetsFor("free"));

export default {
	fetch: async (request, env, ctx) => edge.fetch(request, env, ctx),
} satisfies ExportedHandler<Env0100>;

export { Core, Person, Room } from "@loopbacktools/server-0100/core";

export { Board, Directory, MessagesCore } from "@loopbacktools/messages-0100/core";

/**
 * What every workspace's store does, one for every such store in this runtime, so a test sets it
 * through one store: refuse every call, or every socket's upgrade, as the platform refuses one it
 * couldn't deliver; or answer every call with what no store answers, which the core can't read.
 */
interface Steered {
	refusing: boolean;
	refusingSockets: boolean;
	garbling: boolean;
}

const steered: Steered = { refusing: false, refusingSockets: false, garbling: false };

/** 0.10.0's workspace store, steered (`Steered`). */
export class Space extends Space0100 {
	readonly steered = steered;

	override async call(...args: Parameters<Space0100["call"]>) {
		if (steered.refusing) {
			throw reset();
		}

		if (steered.garbling) {
			return { garbled: true };
		}

		return super.call(...args);
	}

	override async fetch(request: Request) {
		if (steered.refusingSockets) {
			throw reset();
		}

		return super.fetch(request);
	}
}

/** What a misplaced core's `LOOPBACK_STORE_LOCATION` is set to: no location at all. */
const MISPLACED = "the-moon";

/** 0.10.0's inbox core, deployed with a `LOOPBACK_STORE_LOCATION` that is no location. */
export class MisplacedCore extends Core0100 {
	constructor(ctx: ExecutionContext, env: Env) {
		super(ctx, { ...env, LOOPBACK_STORE_LOCATION: MISPLACED });
	}
}

/**
 * What the platform rejects a call to an object it reset with, as one updated to new code: marked
 * `durableObjectReset`, and the store never answered (test/core/worker.ts).
 */
const reset = (): Error =>
	Object.assign(new Error("Durable Object reset because its code was updated."), {
		durableObjectReset: true,
	});

/**
 * `ctx` as a core's entrypoint is given it, but with stores whose every call answers as `answer`
 * does, as the platform or a store would.
 */
const storesThat = (ctx: ExecutionContext, answer: () => Promise<object>): ExecutionContext => {
	// Every member of a store's stub is a call; but `then`, so the stub is no promise.
	const stub = new Proxy({}, { get: (_stub, member) => (member === "then" ? undefined : answer) });
	const namespace = { getByName: () => stub };

	// SAFETY: the context is `ctx` in every member but its exports, which the core reads its stores off.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Object.create types what it makes as any
	return Object.create(ctx, {
		exports: { value: { Board: namespace, Directory: namespace } },
	}) as ExecutionContext;
};

/** 0.10.0's Messages core over stores that never answer, each call rejected as one to a reset store. */
export class UnansweredCore extends MessagesCore0100 {
	constructor(ctx: ExecutionContext, env: Env) {
		super(
			storesThat(ctx, async () => {
				throw reset();
			}),
			env,
		);
	}
}

/** 0.10.0's Messages core over stores whose every call answers what no store answers, so it dies. */
export class GarbledCore extends MessagesCore0100 {
	constructor(ctx: ExecutionContext, env: Env) {
		super(
			storesThat(ctx, async () => ({ garbled: true })),
			env,
		);
	}
}

/** 0.10.0's Messages core of a deployment that set no `MESSAGES_KEY`. */
export class KeylessCore extends MessagesCore0100 {
	constructor(ctx: ExecutionContext, env: Env) {
		super(ctx, { ...env, MESSAGES_KEY: "" });
	}
}
