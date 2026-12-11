import type { MessagesError, ServiceResult } from "@loopbacktools/server/rpc";
import type { MessagesCaller, MessagesCoreCalls, MessagesRawCall } from "./types.ts";

/**
 * Messages' core RPC as it crosses the binding to the `MessagesCore` entrypoint, as the server's
 * does (`@loopbacktools/server/wire`): every call but the raw ones (`MESSAGES_RAW_CALLS`) names the
 * revision of the answer it reads, `rpc`, and answers a `ServiceResult` at that revision, its
 * failures among them, never a throw. Published as `@loopbacktools/messages/wire` for the few that
 * read it: the adapter that turns it into what callers read (`messagesCalls`), the core that answers
 * it, the mount's ports that hand a binding over, and the mount that builds its adapter. Everything
 * else calls the core through `messagesCalls`, whose view is `MessagesCoreCalls`.
 *
 * A caller naming no `rpc`, as every 0.10.0 caller does, is answered as it was: the value bare, or
 * the failure thrown (`legacyAnswer`), for one release.
 */

/**
 * A caller as the wire carries it: the caller, and the revision of the answer it reads, beside the
 * revision of Messages' contract it reads (`revision`). An older core ignores the field.
 */
export interface MessagesWireCaller extends MessagesCaller {
	readonly rpc?: number;
}

/**
 * A call as it crosses the binding: one that takes a caller carries `rpc` in it; a host's call names
 * it as its last argument, at the method's full arity. Each answers a `ServiceResult` of what it
 * answers in `MessagesCoreCalls`.
 */
type Wired<Call> = Call extends (
	caller: MessagesCaller,
	...rest: infer Rest
) => Promise<infer Answer>
	? (caller: MessagesWireCaller, ...rest: Rest) => Promise<ServiceResult<Answer, MessagesError>>
	: Call extends (...args: infer Args) => Promise<infer Answer>
		? (...args: [...Args, rpc?: number]) => Promise<ServiceResult<Answer, MessagesError>>
		: never;

/** Everything Messages' `MessagesCore` entrypoint serves, as the binding carries it. */
export type MessagesCoreRpc = {
	readonly [Call in keyof MessagesCoreCalls]: Call extends MessagesRawCall
		? MessagesCoreCalls[Call]
		: Wired<MessagesCoreCalls[Call]>;
};
