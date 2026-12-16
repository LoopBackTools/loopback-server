// What Messages' core RPC answers, and what it is called with, across releases, held by the
// compiler as the server's is (packages/server/test/core/answers.types.ts): `pnpm typecheck` checks
// this file, and a directive below that nothing needs fails it as unused (TS2578). The older release
// is its published declarations, frozen (./older/messages-0.10.0/SOURCE).
//
// - No answer of the 0.10.0 core has a top-level `rpc`, so its adapter's reader (`answerOf`) tells
//   the envelope from an older core's bare answer by that key alone.
// - `rpc`, a host's call's last argument, lands after every argument the older core reads.
// - Every call but the raw ones of the class a binding reaches, `MessagesCore`, answers a
//   `ServiceResult` of the core's own error.
import type { MessagesError, ServiceResult } from "@loopbacktools/server/rpc";
import type { MessagesCore } from "../../src/core/core.ts";
import { MESSAGES_HOST_ARITY } from "../../src/rpc/calls.ts";
import type { MessagesHostCall, MessagesRawCall } from "../../src/rpc/types.ts";
import type { MessagesCoreRpc } from "../../src/rpc/wire.ts";
import type { MessagesCoreRpc as MessagesCoreRpc0100 } from "./older/messages-0.10.0/rpc.d.ts";

/** Whether a value of type `A` can have a top-level `rpc` key, distributed over a union. */
type HasTopLevelRpc<A> = A extends unknown
	? A extends object
		? "rpc" extends keyof A
			? A
			: string extends keyof A
				? A
				: never
		: never
	: never;

/** Every answer a core's methods give that could have a top-level `rpc`. */
type AnswersOf<Rpc> = {
	[Method in keyof Rpc]: Rpc[Method] extends (...args: never) => infer Answer
		? HasTopLevelRpc<Awaited<Answer>>
		: never;
}[keyof Rpc];

/** True when `A` is `never`. */
type IsNever<A> = [A] extends [never] ? true : false;

const noRpcIn0100: IsNever<AnswersOf<MessagesCoreRpc0100>> = true;

// @ts-expect-error An answer naming `rpc` at its top level is found.
const rpcFound: IsNever<AnswersOf<{ call: () => Promise<{ rpc: 1 }> }>> = true;

/**
 * Whether a host call's parameters, `Older`, the older core's, sit position by position under what
 * the new one passes before `rpc` (`Newer`): `true`, or the first position that collides.
 */
type Positions<
	Newer extends ReadonlyArray<unknown>,
	Older extends ReadonlyArray<unknown>,
	At extends ReadonlyArray<unknown> = [],
> = At["length"] extends Required<Older>["length"]
	? true
	: At["length"] extends Required<Newer>["length"]
		? At["length"]
		: Required<Newer>[At["length"]] extends Required<Older>[At["length"]]
			? Positions<Newer, Older, [...At, unknown]>
			: At["length"];

/** The new host call's arguments before `rpc`, at its full arity, as the adapter passes them. */
type Passed<Call extends MessagesHostCall> =
	Required<Parameters<MessagesCoreRpc[Call]>> extends [...infer Args, number] ? Args : never;

/** For each host call the older core has, whether the older core's parameters sit under the new call's (`Positions`). */
type HostPositions = {
	readonly [Call in Extract<MessagesHostCall, keyof MessagesCoreRpc0100>]: Positions<
		Passed<Call>,
		Parameters<MessagesCoreRpc0100[Call]>
	>;
};

const positions0100: HostPositions = { erase: true, removePerson: true, ready: true };

// @ts-expect-error The new call stops at one argument, so `rpc` lands where the older core reads two.
const lands: Positions<[string], [string, string]> = true;

/** The adapter places `rpc` after as many arguments as the wire's host call passes before it. */
const arities: { readonly [Call in MessagesHostCall]: Passed<Call>["length"] } =
	MESSAGES_HOST_ARITY;

/**
 * Every call but the raw ones of `Impl`, the class a binding reaches, answers a `ServiceResult` of the
 * core's own error: what the adapter reads with `answerOf`. A call `Impl` hasn't is `false`.
 */
type AnswersResults<Impl> = {
	readonly [Call in Exclude<keyof MessagesCoreRpc, MessagesRawCall>]: Call extends keyof Impl
		? Impl[Call] extends (...args: never) => infer Answer
			? Awaited<Answer> extends ServiceResult<unknown, MessagesError>
				? true
				: false
			: false
		: false;
};

// The class a binding reaches is what crosses the wire.
const wired: MessagesCore extends MessagesCoreRpc ? true : false = true;

const results: AnswersResults<MessagesCore> = {
	claim: true,
	release: true,
	post: true,
	read: true,
	follow: true,
	boards: true,
	removeEntry: true,
	wait: true,
	startWait: true,
	checkWait: true,
	waitResult: true,
	cancelWait: true,
	erase: true,
	removePerson: true,
	pause: true,
	ready: true,
};

// The check can fail: the same record, held to a core whose `ready` answers bare, is wrong at `ready`.
// @ts-expect-error A class answering one call bare fails the record.
const bare: AnswersResults<Omit<MessagesCore, "ready"> & { readonly ready: () => Promise<void> }> =
	results;

// `cancelCall` is no call of the RPC any more: the class keeps it one release, answering bare.
// @ts-expect-error The wire has no cancelCall.
const cancelled: MessagesCoreRpc["cancelCall"] = undefined;

void [noRpcIn0100, rpcFound, positions0100, lands, arities, wired, results, bare, cancelled];
