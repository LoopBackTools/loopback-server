// What the core's RPC answers, and what it is called with, across releases, held by the compiler:
// `pnpm typecheck` checks this file, and a directive below that nothing needs fails it as unused
// (TS2578). The older releases are their published declarations, frozen (./older/*/SOURCE).
//
// - No answer of an older core has a top-level `rpc`, so a caller's reader (`answerOf`) tells the
//   envelope from an older core's bare answer by that key alone, never by sniffing.
// - `rpc`, a host's call's last argument, lands after every argument an older core reads: each older
//   host call's parameters, position by position, take what the new one passes there.
// - Every call but the raw ones of the class a binding reaches, `Core`, answers a `ServiceResult` of
//   the core's own error.
import type { Core } from "../../src/core/core.ts";
import type { CoreError, ServiceResult } from "../../src/log/service.ts";
import { HOST_ARITY } from "../../src/rpc/calls.ts";
import type { HostCall, RawCall } from "../../src/rpc/types.ts";
import type { CoreRpc } from "../../src/rpc/wire.ts";
import type { CoreRpc as CoreRpc0100 } from "./older/server-0.10.0/rpc.d.ts";
import type { CoreRpc as CoreRpc087 } from "./older/server-0.8.7/rpc.d.ts";

/**
 * Whether a value of type `A` can have a top-level `rpc` key, distributed over a union, `never` for
 * none: an object naming it, or one with a string index signature, which could hold it.
 */
type HasTopLevelRpc<A> = A extends unknown
	? A extends object
		? "rpc" extends keyof A
			? A
			: string extends keyof A
				? A
				: never
		: never
	: never;

/** Every answer a core's methods give, each method's settled answer, as a union over its methods. */
type AnswersOf<Rpc> = {
	[Method in keyof Rpc]: Rpc[Method] extends (...args: never) => infer Answer
		? HasTopLevelRpc<Awaited<Answer>>
		: never;
}[keyof Rpc];

/** True when `A` is `never`. */
type IsNever<A> = [A] extends [never] ? true : false;

// No answer of the published 0.10.0 core, nor of 0.8.7, the oldest build of a core a host wants, has
// a top-level `rpc`.
const noRpcIn0100: IsNever<AnswersOf<CoreRpc0100>> = true;
const noRpcIn087: IsNever<AnswersOf<CoreRpc087>> = true;

// The check can fail: an answer naming `rpc`, or one with an index signature, is one it finds.
// @ts-expect-error An answer naming `rpc` at its top level is found.
const rpcFound: IsNever<AnswersOf<{ call: () => Promise<{ rpc: 1 } | undefined> }>> = true;

// @ts-expect-error So is one that could hold it, a record of any keys.
const indexFound: IsNever<AnswersOf<{ call: () => Promise<Record<string, number>> }>> = true;

/**
 * Whether a host call's parameters, `Older`, an older core's, sit position by position under what
 * the new one passes before `rpc` (`Newer`, at its full arity): `true`, or the first position that
 * collides. Every position the older core reads takes what the new call passes there, and the older
 * core reads none at or past `Newer`'s end, where `rpc` lands.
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
type Passed<Call extends HostCall> =
	Required<Parameters<CoreRpc[Call]>> extends [...infer Args, number] ? Args : never;

/** True when `A` and `B` are the same union. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** The host calls a core serves: its methods whose first argument is the space, by name. */
type HostCallsOf<Rpc> = {
	[Method in keyof Rpc]: Rpc[Method] extends (...args: infer Args) => object
		? Args extends readonly [string, ...ReadonlyArray<unknown>]
			? Method
			: never
		: never;
}[keyof Rpc];

// Read so of this core, they are exactly its host calls.
const hostCallsRead: Same<HostCallsOf<CoreRpc>, HostCall> = true;

// No host call an older core served is taken away: an older host, after a rollback of it, makes it.
const keptFrom0100: IsNever<Exclude<HostCallsOf<CoreRpc0100>, HostCall>> = true;
const keptFrom087: IsNever<Exclude<HostCallsOf<CoreRpc087>, HostCall>> = true;

// The check can fail: a host call of an older core's that this one doesn't serve is found.
// @ts-expect-error An older core's `gone`, which this one doesn't serve, is found.
const takenAway: IsNever<Exclude<HostCallsOf<{ gone(space: string): Promise<void> }>, HostCall>> =
	true;

/**
 * `true` when `Newer` is exactly the host calls an older core lacks, and `false` otherwise: a host
 * call taken from the core, or a new one renamed, shows as a gap no list names.
 */
type NewerThan<Older, Newer extends HostCall> = Same<Exclude<HostCall, keyof Older>, Newer>;

/**
 * For each host call an older core has, whether its parameters sit under the new call's
 * (`Positions`): every host call but `Newer`, those newer than it, which a host never makes of it,
 * and `Newer` exactly those (`NewerThan`), or the record is `never`, which nothing satisfies.
 */
type HostPositions<Older, Newer extends HostCall> =
	NewerThan<Older, Newer> extends true
		? {
				readonly [Call in Exclude<HostCall, Newer>]: Call extends keyof Older
					? Older[Call] extends (...args: infer Args) => object
						? Positions<Passed<Call>, Args>
						: never
					: never;
			}
		: never;

/** The host calls newer than the 0.10.0 core: a host never makes them of it. */
type Newer0100 = "attention";

/** The host calls newer than the 0.8.7 core. */
type Newer087 = "attention";

// The check can fail: a gap the list leaves out is found, and so is a call it names that isn't one.
// @ts-expect-error The 0.10.0 core lacks `attention`, which this list doesn't name.
const undeclared: NewerThan<CoreRpc0100, never> = true;

// @ts-expect-error The 0.10.0 core has `pause`, which this list names as newer.
const misnamed: NewerThan<CoreRpc0100, "attention" | "pause"> = true;

const positions0100: HostPositions<CoreRpc0100, Newer0100> = {
	erase: true,
	removePerson: true,
	pause: true,
	ready: true,
	edgeBuild: true,
	setPicture: true,
	keepPicture: true,
	readPicture: true,
	removePicture: true,
};

const positions087: HostPositions<CoreRpc087, Newer087> = {
	erase: true,
	removePerson: true,
	pause: true,
	ready: true,
	edgeBuild: true,
	setPicture: true,
	keepPicture: true,
	readPicture: true,
	removePicture: true,
};

// The check can fail: a call whose second argument an older core reads as something else collides
// there, and one shorter than an older core's lands `rpc` in the older core's last argument.
// @ts-expect-error The new call passes a number where the older core reads a person's id.
const collides: Positions<[string, number], [string, string]> = true;

// @ts-expect-error The new call stops at one argument, so `rpc` lands where the older core reads two.
const lands: Positions<[string], [string, string]> = true;

/** The adapter places `rpc` after as many arguments as the wire's host call passes before it. */
const arities: { readonly [Call in HostCall]: Passed<Call>["length"] } = HOST_ARITY;

/**
 * Every call but the raw ones of `Impl`, the class a binding reaches, answers a `ServiceResult` of the
 * core's own error: what the adapter reads with `answerOf`. A call `Impl` hasn't is `false`.
 */
type AnswersResults<Impl> = {
	readonly [Call in Exclude<keyof CoreRpc, RawCall>]: Call extends keyof Impl
		? Impl[Call] extends (...args: never) => infer Answer
			? Awaited<Answer> extends ServiceResult<unknown, CoreError>
				? true
				: false
			: false
		: false;
};

// The class a binding reaches is what crosses the wire.
const wired: Core extends CoreRpc ? true : false = true;

const results: AnswersResults<Core> = {
	Session_whoami: true,
	EventTickets_issue: true,
	RoomTickets_issue: true,
	Snapshots_read: true,
	Asks_list: true,
	Asks_read: true,
	Asks_reply: true,
	Asks_snooze: true,
	Asks_wake: true,
	Asks_archive: true,
	Asks_unarchive: true,
	Asks_setAudience: true,
	Files_read: true,
	Settings_read: true,
	Settings_update: true,
	Groups_list: true,
	Groups_create: true,
	Groups_rename: true,
	Groups_remove: true,
	Groups_setMembers: true,
	Uploads_store: true,
	askQuestion: true,
	requestReview: true,
	requestAction: true,
	sendUpdate: true,
	reviewPlan: true,
	askPermission: true,
	permissionDenied: true,
	terminalAnswered: true,
	elicitationAnswered: true,
	sessionProject: true,
	updateAsk: true,
	closeAsk: true,
	searchAsks: true,
	readAsk: true,
	followTask: true,
	cancelTask: true,
	cancelCall: true,
	createUpload: true,
	pausedNow: true,
	erase: true,
	removePerson: true,
	pause: true,
	attention: true,
	ready: true,
	edgeBuild: true,
	setPicture: true,
	keepPicture: true,
	readPicture: true,
	removePicture: true,
};

// The check can fail: the same record, held to a core whose `ready` answers bare, is wrong at `ready`.
// @ts-expect-error A class answering one call bare fails the record.
const bare: AnswersResults<Omit<Core, "ready"> & { readonly ready: () => Promise<void> }> = results;

void [
	noRpcIn0100,
	noRpcIn087,
	rpcFound,
	indexFound,
	hostCallsRead,
	keptFrom0100,
	keptFrom087,
	takenAway,
	undeclared,
	misnamed,
	positions0100,
	positions087,
	collides,
	lands,
	arities,
	wired,
	results,
	bare,
];
