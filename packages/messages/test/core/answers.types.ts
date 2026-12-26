// What Messages' core RPC answers, and what it is called with, across releases, held by the
// compiler as the server's is (packages/server/test/core/answers.types.ts): `pnpm typecheck` checks
// this file, and a directive below that nothing needs fails it as unused (TS2578). The older release
// is 0.11.4 as it was published (`@loopbacktools/messages-0114`), the oldest this core's callers and
// callees can be (`RPC_FLOOR`).
//
// - `rpc`, a host's call's last argument, lands where the older core reads it.
// - Every call but the raw ones of the class a binding reaches, `MessagesCore`, answers a
//   `ServiceResult` of the core's own error.
import type { MessagesError, ServiceResult } from "@loopbacktools/server/rpc";
import type { MessagesCore } from "../../src/core/core.ts";
import { MESSAGES_HOST_ARITY } from "../../src/rpc/calls.ts";
import type { MessagesHostCall, MessagesRawCall } from "../../src/rpc/types.ts";
import type { MessagesCoreRpc } from "../../src/rpc/wire.ts";
import type { MessagesCoreRpc as MessagesCoreRpc0114 } from "@loopbacktools/messages-0114/wire";

/**
 * Whether a host call's parameters, `Older`, the older core's, sit position by position under what
 * the new one passes (`Newer`), each at its full arity, `rpc` last, both ending together: `true`, or
 * the first position that collides.
 */
type Positions<
	Newer extends ReadonlyArray<unknown>,
	Older extends ReadonlyArray<unknown>,
	At extends ReadonlyArray<unknown> = [],
> = At["length"] extends Required<Older>["length"]
	? At["length"] extends Required<Newer>["length"]
		? true
		: At["length"]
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
	readonly [Call in Extract<MessagesHostCall, keyof MessagesCoreRpc0114>]: Positions<
		Parameters<MessagesCoreRpc[Call]>,
		Parameters<MessagesCoreRpc0114[Call]>
	>;
};

/**
 * The older core reads `rpc` where a removal's number now stands, as its third argument: it reads an
 * object there as no revision, so it removes them by no number, as for a caller that names none.
 */
const positions0114: HostPositions = { erase: true, removePerson: 2, ready: true };

// @ts-expect-error The new call stops at two arguments, so `rpc` lands where the older core reads a revision.
const lands: Positions<[string, number], [string, number, number]> = true;

// @ts-expect-error The new call passes a number before `rpc`, which the older core reads as `rpc`.
const added: Positions<[string, number, number], [string, number]> = true;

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

void [positions0114, lands, added, arities, wired, results, bare];
