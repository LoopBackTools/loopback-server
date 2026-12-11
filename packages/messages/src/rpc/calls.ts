import {
	adapter,
	CODE_TEXT,
	MESSAGES_CODES,
	RPC_REVISION,
	wiredBy,
} from "@loopbacktools/server/rpc";
import type {
	Adapted,
	CallFailed,
	CallingAs,
	FullArity,
	MessagesError,
	Settled,
} from "@loopbacktools/server/rpc";
import { Predicate } from "effect";
import type { Effect } from "effect";
import { MESSAGES_CORE_CALLS, MESSAGES_RAW_CALLS } from "./types.ts";
import type {
	MessagesCoreCall,
	MessagesCoreCalls,
	MessagesHostCall,
	MessagesRawCall,
} from "./types.ts";
import type { MessagesCoreRpc } from "./wire.ts";

/**
 * The one code that calls Messages' core: its adapter over a binding to the `MessagesCore`
 * entrypoint (`MessagesCoreRpc`), which every caller reads through, as `MessagesCoreCalls`, as the
 * server's core is read (`coreCalls` in `@loopbacktools/server/rpc`, whose adapter it is). It names
 * `rpc` in the caller, or as a host's call's last argument at its full arity (`MESSAGES_HOST_ARITY`);
 * reads each answer, raising what the core answered it failed with as `CallFailed`; reads a 0.10.0
 * core's thrown `StoreUnreachable` and `CallDied`, and its bare `NotConfigured` and `CoreBehind`
 * answers, as the same failures; and pages for a failure, as the first alerted Worker to read it,
 * unless the caller is the core's own Worker (`quiet`).
 */

/**
 * The full arity of each of the core's host calls, held to `MessagesCoreCalls` by the compiler: `rpc`
 * is named after them all, so it never lands where an older core reads something else.
 */
export const MESSAGES_HOST_ARITY = {
	erase: 1,
	removePerson: 2,
	ready: 1,
} as const satisfies {
	readonly [Call in MessagesHostCall]: FullArity<Parameters<MessagesCoreCalls[Call]>>;
};

/** Whether a 0.10.0 core's bare answer is a problem of `code` at `status`: its 500 or its 503 arm. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- an older core's answer is whatever it answered bare, read for its old shape alone
const problemAt = (data: unknown, status: number, code: string): string | undefined => {
	if (!Predicate.isObject(data) || !("status" in data) || data.status !== status) {
		return undefined;
	}

	const body: unknown = "body" in data ? data.body : undefined;

	return Predicate.isObject(body) &&
		"code" in body &&
		body.code === code &&
		"message" in body &&
		Predicate.isString(body.message)
		? body.message
		: undefined;
};

/**
 * A 0.10.0 core's bare answer in the current form: a person's or an agent's call answered 500
 * `server.not_configured` as data then, and 503 `CoreBehind`, each now a failure of its own.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- as for problemAt
const bareOf = (_call: MessagesCoreCall, data: unknown): Settled => {
	const unconfigured = problemAt(data, 500, "server.not_configured");

	if (unconfigured !== undefined) {
		return {
			rpc: RPC_REVISION,
			ok: false,
			error: { code: "NotConfigured", message: unconfigured },
		};
	}

	if (problemAt(data, 503, "CoreBehind") !== undefined) {
		return {
			rpc: RPC_REVISION,
			ok: false,
			error: { code: "CoreBehind", message: CODE_TEXT.CoreBehind },
		};
	}

	return { rpc: RPC_REVISION, ok: true, data };
};

/**
 * The failure the adapter read, and paged, of a live socket's upgrade the core answered 5xx, by the
 * answer, for the mount to raise as it is, so the edge writes no second line of it.
 */
export { upgradeFailureOf } from "@loopbacktools/server/rpc";

/** Each of the core's calls but the raw ones, as an Effect: its data, or `CallFailed`; a platform fault dies. */
export type MessagesCoreEffects = {
	readonly [Call in Exclude<MessagesCoreCall, MessagesRawCall>]: (
		...args: Parameters<MessagesCoreCalls[Call]>
	) => Effect.Effect<Awaited<ReturnType<MessagesCoreCalls[Call]>>, CallFailed>;
};

/** Messages' core as `messagesCalls` reads it: the view, each call as an Effect too, and its reader. */
export interface MessagesCoreAdapter
	extends
		MessagesCoreCalls,
		Adapted<MessagesCoreEffects, MessagesCoreCall, MessagesError["code"]> {}

const messagesAdapter = adapter({
	calls: MESSAGES_CORE_CALLS,
	raw: MESSAGES_RAW_CALLS,
	codes: MESSAGES_CODES,
	wire: wiredBy(MESSAGES_HOST_ARITY),
	legacyNames: { StoreUnreachable: "StoreUnreachable", CallDied: "CallDied" },
	bare: bareOf,
	pages: true,
});

/**
 * Messages' core behind `stub`, read as `MessagesCoreCalls` (`MessagesCoreAdapter`): every call names
 * `rpc`, reads its answer, raises what the core answered it failed with as `CallFailed`, and pages for
 * it as `as` says.
 */
export const messagesCalls = (stub: MessagesCoreRpc, as: CallingAs): MessagesCoreAdapter =>
	// SAFETY: the adapter answers each of `MessagesCoreCalls`' names with the call it makes, which
	// answers what `MessagesCoreCalls` answers for it (`adapter`), and `effect` and `fromResult` with its
	// own.
	// oxlint-disable-next-line anti-slop/no-chained-type-assertions, quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- a proxy's type is its target's, which it reads as the view: no type relates the two
	messagesAdapter(stub, as) as unknown as MessagesCoreAdapter;
