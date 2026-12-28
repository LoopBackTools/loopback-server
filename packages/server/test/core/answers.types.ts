// What the core's RPC answers, and what it is called with, across releases, held by the compiler:
// `pnpm typecheck` checks this file, and a directive below that nothing needs fails it as unused
// (TS2578). The older release is 0.11.4 as it was published (`@loopbacktools/server-0114`), the oldest
// this core's callers and callees can be, as it is the first line to read and answer `rpc: 2` alone
// (`RPC_FLOOR`).
//
// - `rpc`, a host's call's last argument, lands where the older core reads it: each older host call's
//   parameters, position by position to the last, take what the new one passes there.
// - Every call but the raw ones of the class a binding reaches, `Core`, answers a `ServiceResult` of
//   the core's own error.
import type { Core } from "../../src/core/core.ts";
import type { CoreError, ServiceResult } from "../../src/log/service.ts";
import { HOST_ARITY } from "../../src/rpc/calls.ts";
import type { HostCall, RawCall } from "../../src/rpc/types.ts";
import type { CoreRpc } from "../../src/rpc/wire.ts";
import type { CoreRpc as CoreRpc0114 } from "@loopbacktools/server-0114/wire";

/** True when `A` is `never`. */
type IsNever<A> = [A] extends [never] ? true : false;

/**
 * Whether a host call's parameters, `Older`, an older core's, sit position by position under what
 * the new one passes (`Newer`), each at its full arity, `rpc` last: `true`, or the first position that
 * collides. Every position the older core reads takes what the new call passes there, and both end
 * together, so the `rpc` one passes is the `rpc` the other reads.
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
const keptFrom0114: IsNever<Exclude<HostCallsOf<CoreRpc0114>, HostCall>> = true;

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
						? Positions<Parameters<CoreRpc[Call]>, Args>
						: never
					: never;
			}
		: never;

// The check can fail: a gap the list leaves out is found, and so is a call it names that isn't one.
// @ts-expect-error A core without `attention` lacks it, which this list doesn't name.
const undeclared: NewerThan<Omit<CoreRpc0114, "attention">, "groupsOf"> = true;

// @ts-expect-error The 0.11.4 core has `pause`, which this list names as newer.
const misnamed: NewerThan<CoreRpc0114, "pause"> = true;

/**
 * Every host call but `groupsOf` is one the 0.11.4 core has. That core
 * reads `rpc` where a removal's number now stands, as its third argument: it reads an object there as
 * no revision, so it removes them by no number and answers as it answers a caller that names none. Nor does
 * its `pause` know a word on a kind of work, which it refuses.
 */
const positions0114: HostPositions<CoreRpc0114, "groupsOf"> = {
	erase: true,
	removePerson: 2,
	pause: 1,
	attention: true,
	ready: true,
	edgeBuild: true,
	setPicture: true,
	keepPicture: true,
	readPicture: true,
	removePicture: true,
};

// The check can fail: a call whose second argument an older core reads as something else collides
// there, and one longer or shorter than the older core's lands `rpc` where it reads something else.
// @ts-expect-error The new call passes a number where the older core reads a person's id.
const collides: Positions<[string, number, number], [string, string, number]> = true;

// @ts-expect-error The new call stops at two arguments, so `rpc` lands where the older core reads a revision.
const lands: Positions<[string, number], [string, number, number]> = true;

// @ts-expect-error The new call passes a number before `rpc`, which the older core reads as `rpc`.
const added: Positions<[string, number, number], [string, number]> = true;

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
	groupsOf: true,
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
	hostCallsRead,
	keptFrom0114,
	takenAway,
	undeclared,
	misnamed,
	positions0114,
	collides,
	lands,
	added,
	arities,
	wired,
	results,
	bare,
];
