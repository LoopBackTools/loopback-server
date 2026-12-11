import type { CoreError, ServiceResult } from "../log/service.ts";
import type { Caller, CoreCalls, RawCall } from "./types.ts";

/**
 * The core's RPC as it crosses the binding to the `Core` entrypoint: every call but the raw ones
 * (`RAW_CALLS`) names the revision of the answer it reads, `rpc`, and answers a `ServiceResult` at
 * that revision, its failures among them, never a throw (`@loopbacktools/server/log`). Published as
 * `@loopbacktools/server/wire` for the few that read it: the adapter that turns it into what callers
 * read (`coreCalls`), the core that answers it, an edge's ports that hand a binding over, and a host's
 * router below the edge. Everything else calls the core through `coreCalls`, whose view is
 * `CoreCalls`, so no call site meets a `ServiceResult`, and none can drop a failure.
 *
 * A caller naming no `rpc`, as every 0.10.0 caller does, is answered as it was: the value bare, or
 * the failure thrown (`legacyAnswer`), for one release.
 */

/**
 * A caller as the wire carries it: the caller, and the revision of the answer it reads. An older
 * core ignores the field; a caller naming none, or anything but a number of 2 or more, is answered
 * at revision 1, bare.
 */
export interface WireCaller extends Caller {
	readonly rpc?: number;
}

/**
 * A call as it crosses the binding: one that takes a caller carries `rpc` in it; a host's call names
 * it as its last argument, after every other at the method's full arity, so it never lands where an
 * older core reads something else. Each answers a `ServiceResult` of what it answers in `CoreCalls`.
 */
type Wired<Call> = Call extends (caller: Caller, ...rest: infer Rest) => Promise<infer Answer>
	? (caller: WireCaller, ...rest: Rest) => Promise<ServiceResult<Answer, CoreError>>
	: Call extends (...args: infer Args) => Promise<infer Answer>
		? (...args: [...Args, rpc?: number]) => Promise<ServiceResult<Answer, CoreError>>
		: never;

/** Everything the core's `Core` entrypoint serves, as the binding carries it. */
export type CoreRpc = {
	readonly [Call in keyof CoreCalls]: Call extends RawCall
		? CoreCalls[Call]
		: Wired<CoreCalls[Call]>;
};
