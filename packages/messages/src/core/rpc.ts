import { SafeMessage } from "@loopbacktools/server/log";
import { Outdated, restartReason } from "@loopbacktools/server/restart";
import type { Calling } from "@loopbacktools/server/restart";
import { Schema } from "effect";
import type { Exit } from "effect";
import { readRevision, REVISION_HEADER, writeRevision } from "../contract/index.ts";
import type { Person } from "../contract/index.ts";
import {
	BoardInvalid,
	ClaimLost,
	CursorAhead,
	EntryNotRemovable,
	LabelInvalid,
	NameHeld,
	NameInvalid,
	NameNotHeld,
	NameOwned,
	Paused,
	PostEmpty,
	PostTooLarge,
	RateLimited,
	ThreadHeld,
	ThreadNotFound,
	PostToWithoutText,
	TooManyAddressees,
	TooManyLabels,
	WatchOnly,
} from "../domain/errors.ts";
import type { Refusal as DomainRefusal } from "../domain/errors.ts";

/**
 * How the core and Messages' stores, its boards and its directories, call one another, inside the one
 * Worker that serves the core: what a call to a store carries, what it answers with, and how a store
 * on older code refuses it. The server's stores' own (packages/server/src/core/space/rpc.ts) is the
 * model, and how a store meets newer code is the server's, imported (`@loopbacktools/server/restart`).
 * The edge never sees any of it: it reaches the core alone (src/rpc/).
 */

/**
 * What every call to a board carries beside its arguments: the workspace and the board it is for,
 * which name the board's object, and who is calling, as the gate let them in. The core has
 * established all of it. A board refuses as a defect, running nothing, a call meant for another.
 *
 * Never whether the call came through the person's own credential or one of their agents': the edge
 * decides what that allows, before the core (docs/architecture.md, "The ports"), so the core and its
 * boards never see it.
 */
export interface BoardEnvelope {
	readonly space: string;
	readonly board: string;
	/** The person calling, or whose agent is. */
	readonly person: Person;
	/**
	 * The revision of Messages' contract the calling code writes (`REVISION`), and the deploy it is
	 * part of (`buildOf`), absent where there is none, as in local tests: a board on older code than
	 * either refuses the call as `Outdated`, running nothing, and restarts onto the new code, by the
	 * server's stores' own rule (`restarter` in `@loopbacktools/server/restart`).
	 */
	readonly revision: number;
	readonly build?: string | undefined;
	/**
	 * The revision of Messages' contract the call's caller reads, which the board answers at, beside
	 * `revision`, the core's own, which the `Outdated` check reads. The core names it for every caller,
	 * 1 for a host that names none (`MessagesCaller.revision`), and leaves it out of the calls a host
	 * makes for itself, a removal's and a pause's, which answer no entry. Absent, it is read as 1.
	 */
	readonly reads?: number;
}

/**
 * What one of Messages' stores, a board or a directory, that has refused newer code aborts with when
 * it restarts onto it, and so the message of the error a call that reaches it as it restarts is
 * rejected with (`restartReason`).
 */
export const RESTART_REASON = restartReason("store");

/**
 * The header a socket's upgrade names the build of the code that opened it in, from the core to a
 * board, beside the revision of Messages' contract it writes (`REVISION_HEADER`), as a call's envelope
 * names both. The server's stores read theirs the same way (`BUILD_HEADER` in
 * packages/contract/src/versions.ts).
 */
export const BUILD_HEADER = "Loopback-Messages-Build";

/**
 * `request`, a socket's upgrade the core hands a board, naming the revision of Messages' contract
 * and the build of the code handing it on, as a call's envelope names them (`BoardEnvelope`), for
 * the board to refuse it while it is on older code (`handedBy`).
 */
export const handedOn = (request: Request, { revision, build }: Calling): Request => {
	const headers = new Headers(request.headers);
	headers.delete(REVISION_HEADER);
	headers.delete(BUILD_HEADER);

	if (revision !== undefined) {
		headers.set(REVISION_HEADER, writeRevision(revision));
	}

	if (build !== undefined) {
		headers.set(BUILD_HEADER, build);
	}

	return new Request(request.url, { headers });
};

/**
 * What a socket's upgrade names of the code that handed it to a board (`handedOn`): its revision, as
 * the contract reads one (`readRevision`), so one written as no code writes it is none, and never
 * taken for newer code; and its build.
 */
export const handedBy = (request: Request): Calling => ({
	revision: readRevision(request.headers.get(REVISION_HEADER)),
	build: request.headers.get(BUILD_HEADER) ?? undefined,
});

/**
 * What a board answers a socket's upgrade with while it restarts onto newer code: a 503, which the
 * core takes as a board it can't reach yet, and opens again (`boardSocket`).
 */
export const RESTARTING_STATUS = 503;

/** Everything a board serves through its `call`, by name. */
export type BoardOperation =
	| "claimName"
	| "claimThread"
	| "release"
	| "post"
	| "read"
	| "follow"
	| "head"
	| "waited"
	| "startWait"
	| "checkWait"
	| "waitResult"
	| "cancelWait"
	| "removeEntry"
	| "removePerson"
	| "keepWords";

/**
 * The name a board goes by in its namespace: the workspace and the board, so two workspaces' boards
 * of one name are two objects. The board reads its own back from its object's id.
 */
export const boardName = (space: string, board: string): string => JSON.stringify([space, board]);

/**
 * An operation's outcome as it crosses a binding: its Exit encoded as JSON, since errors don't keep
 * their classes through structured clone. A refusal crosses as itself, a defect as its name, message
 * and stack, and a success value as the contract's JSON it already is.
 */
export type ExitJson = Schema.Json;

/**
 * What the core, or a board, holds to reach one of Messages' stores, a board or a directory: its
 * object's single RPC entry point, which runs `operation` on `args` for the code `envelope` names and
 * answers with its Exit, encoded, as the server's stores' (`StoreStub` in
 * packages/server/src/core/space/rpc.ts).
 */
export interface StoreStub<Operation extends string, Envelope> {
	call(
		operation: Operation,
		// oxlint-disable-next-line anti-slop/no-unknown-parameters -- an operation's arguments cross the binding as they came, for the store to decode by the operation's own schema
		args: unknown,
		envelope: Envelope,
	): Promise<ExitJson>;
}

/**
 * A call to one of Messages' stores that never answered, as the server's `SpaceUnreachable` is one
 * to a space: the platform rejected every try at it, whatever it marked the rejection with, as when
 * the store's object was reset or overloaded, the transport failed, or the call met the store's own
 * restart onto newer code; or the store went on refusing it as `Outdated` until its caller gave up
 * waiting; or the Worker hasn't bound its stores' classes yet, as one created seconds ago
 * (`unanswered` in stores.ts). It passes, and isn't the operator's to fix, so the core's boundary
 * logs it as a warning, and the call fails as `StoreUnreachable` (`answered` in core.ts). What the
 * platform rejected with, `cause`, is logged by its type alone.
 *
 * It crosses a store's RPC as itself, the defect of the board whose call to its directory never
 * answered (the exit codec below), so the core tells it by its class from a store away as it does
 * from where it died, as the server's core tells `SpaceUnreachable`.
 */
export class StoreUnanswered extends Schema.TaggedError<StoreUnanswered>()("StoreUnanswered", {
	cause: Schema.Defect(),
}) {
	static readonly [SafeMessage] = "A store didn't answer.";

	override get message(): string {
		return StoreUnanswered[SafeMessage];
	}
}

/** Every refusal a board or the core answers a call with, each crossing as itself. */
const Refusals = Schema.Union([
	BoardInvalid,
	NameInvalid,
	LabelInvalid,
	TooManyLabels,
	PostTooLarge,
	TooManyAddressees,
	PostToWithoutText,
	PostEmpty,
	ThreadNotFound,
	CursorAhead,
	NameHeld,
	NameOwned,
	NameNotHeld,
	ClaimLost,
	ThreadHeld,
	WatchOnly,
	RateLimited,
	EntryNotRemovable,
	Paused,
]);

/** What a call to a board fails with, each crossing as itself: a refusal, or `Outdated`. */
const BoardFailures = Schema.Union([Refusals, Outdated]);

/** What a call to a board fails with. */
export type BoardFailure = DomainRefusal | Outdated;

/** A refusal the domain declares that the codec above leaves out, which wouldn't cross as itself. */
type Uncrossed = Exclude<DomainRefusal, typeof Refusals.Type>;

/** The compiler's check that every refusal crosses as itself. */
const everyRefusalCrosses: [Uncrossed] extends [never] ? true : Uncrossed = true;

void everyRefusalCrosses;

// Built once, on its first use. It only ever runs between the core and its own stores, or between two
// of them, never towards a client. A store that never answered the one calling it (`StoreUnanswered`)
// crosses as itself, so the core a store away tells it by its class, as the server's codec carries
// `SpaceUnreachable`. Any other defect keeps its stack across the hop, so it is logged where it
// happened.
let boardCodec: Schema.Codec<Exit.Exit<Schema.Json, BoardFailure>, Schema.Json> | undefined;

const exitCodec = () =>
	(boardCodec ??= Schema.toCodecJson(
		Schema.Exit(
			Schema.Json,
			BoardFailures,
			Schema.Union([StoreUnanswered, Schema.Defect({ includeStack: true })]),
		),
	));

/**
 * A store's operation's Exit, encoded for the trip back over a binding to its caller: a board's, or a
 * directory's (src/core/directory.ts), which fails only as `Outdated`, one of a board's failures.
 */
export const encodeExit = (exit: Exit.Exit<unknown, BoardFailure>): ExitJson =>
	// SAFETY: what an operation succeeds with is JSON, as the contract's messages are, and the codec
	// checks it is as it encodes it.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the codec refuses, as it encodes, a result that isn't JSON; a check before it would refuse the same result with another error
	Schema.encodeSync(exitCodec())(exit as Exit.Exit<Schema.Json, BoardFailure>);

/** An Exit a store answered its caller with, decoded: its refusal as itself, its success as JSON. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- an Exit arrives as an RPC result, and the codec reads it as it came
export const decodeExit = (json: unknown): Exit.Exit<Schema.Json, BoardFailure> =>
	Schema.decodeUnknownSync(exitCodec())(json);
