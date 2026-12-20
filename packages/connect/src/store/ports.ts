import { Data } from "effect";
import type { Effect } from "effect";

/**
 * What a deployment may give the store. Both are optional: without `Tunnels` a Mac is reached in one of
 * the person's own ways, and without `Phone` nothing is told.
 */

/** There is no room for another tunnel. */
export class TunnelsFull extends Data.TaggedError("TunnelsFull") {}

/** It couldn't be done now. */
export class TunnelsUnavailable extends Data.TaggedError("TunnelsUnavailable") {}

/** Something else was asked of this tunnel since (`Turn`). Nothing was done. */
export class TunnelsOvertaken extends Data.TaggedError("TunnelsOvertaken") {}

/** This tunnel was removed, and is never made again by that name. Nothing was done. */
export class TunnelsGone extends Data.TaggedError("TunnelsGone") {}

/** Why a call isn't taken that came by a tunnel's turn. */
type NotTaken = TunnelsGone | TunnelsOvertaken;

/**
 * Which tunnel, by the name the store made for it, and which of its turns: a number that goes up whenever
 * something else is wanted of that tunnel. The store stops listening to a call that takes too long, and
 * makes another, so an earlier one may come late. One with a lower `turn` than was taken before is to change
 * nothing, and answer `TunnelsOvertaken`. The same one comes again with each try.
 */
export interface Turn {
	readonly name: string;
	readonly turn: number;
}

/** Our tunnels. A name is never used again once its tunnel was removed, so nothing makes that one again. */
export interface Tunnels {
	/**
	 * Makes a tunnel, or answers the one there is. The same name always has the same address, a host name
	 * with no `https://`.
	 */
	readonly make: (
		of: Turn,
	) => Effect.Effect<
		{ readonly address: string; readonly key: string },
		TunnelsFull | NotTaken | TunnelsUnavailable
	>;
	/**
	 * Gives it another key, after which no new connection reaches whoever held the old one. One that is open
	 * may go on, for as long as the devices at its ends let it.
	 */
	readonly replaceKey: (
		of: Turn,
	) => Effect.Effect<{ readonly key: string }, NotTaken | TunnelsUnavailable>;
	/** Lets go of the tunnel and keeps its address, until `make`. */
	readonly rest: (of: Turn) => Effect.Effect<void, NotTaken | TunnelsUnavailable>;
	/**
	 * Removes both, for good. It waits for no other call, so a `make` of the same tunnel may be under way
	 * still. Removing one that isn't there succeeds, and no `turn` is too low to remove one.
	 */
	readonly remove: (
		of: Turn & {
			/**
			 * Whether the person's account is stopped as this is asked (`stopAccount`). A removal that is tried
			 * again says it afresh, and the newest counts. Where all removals share what may be asked at once,
			 * those of a stopped account are to leave the last of it to everybody else's.
			 */
			readonly isStopped: boolean;
		},
	) => Effect.Effect<void, TunnelsUnavailable>;
}

/** The phone couldn't be told now. */
export class PhoneUnavailable extends Data.TaggedError("PhoneUnavailable") {}

/**
 * Telling a person's phones that something on a Mac needs them. No name leaves here, as a Mac picks its
 * own: a phone that was paired with the Mac knows it by its id.
 */
export interface Phone {
	readonly waiting: (of: {
		readonly person: string;
		/**
		 * The sign-ins that registered the person's phones, by the ids the deployment gave them
		 * (`Caller.signIn`). Only a phone signed in by one of these is told, so one that was removed from
		 * Connect hears no more, though it is signed in still. None of them is nobody to tell.
		 */
		readonly signIns: ReadonlyArray<string>;
		/**
		 * The sign-in that registered the Mac. Count by it how much may make a sound, and put the rest
		 * together by it: whoever holds a stolen sign-in can register one Mac after another, and by a count
		 * for each Mac, or for the person, they could flood the phone or use up what the person's own need.
		 */
		readonly by: string;
		/** The Mac's own id. */
		readonly mac: string;
		readonly id: string;
	}) => Effect.Effect<void, PhoneUnavailable>;
	readonly settled: (of: {
		readonly person: string;
		/** Told with the id, as each Mac makes its own: two Macs may use the same one. */
		readonly mac: string;
		readonly id: string;
	}) => Effect.Effect<void, PhoneUnavailable>;
}
