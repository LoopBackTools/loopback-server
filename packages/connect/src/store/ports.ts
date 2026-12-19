import { Data } from "effect";
import type { Effect } from "effect";

/**
 * What a deployment may give the store. Both are optional: without `Tunnels` a Mac is reached in one of
 * the person's own ways, and without `Phone` nothing is told.
 */

/** There is no room for another tunnel. */
export class TunnelsFull extends Data.TaggedError("TunnelsFull") {}

/** It couldn't be done now, or a later `rest` or `remove` of the same tunnel won. */
export class TunnelsUnavailable extends Data.TaggedError("TunnelsUnavailable") {}

/** Our tunnels, each by a name the store made, which is never used again once removed. */
export interface Tunnels {
	/**
	 * Makes a tunnel, or answers the one there is. The same name always has the same address, a host name
	 * with no `https://`.
	 */
	readonly make: (of: {
		readonly name: string;
	}) => Effect.Effect<
		{ readonly address: string; readonly key: string },
		TunnelsFull | TunnelsUnavailable
	>;
	/** Gives it another key, and cuts off whoever held the old one. */
	readonly replaceKey: (of: {
		readonly name: string;
	}) => Effect.Effect<{ readonly key: string }, TunnelsUnavailable>;
	/** Lets go of the tunnel and keeps its address, until `make`. */
	readonly rest: (of: { readonly name: string }) => Effect.Effect<void, TunnelsUnavailable>;
	/** Removes both. Removing one that isn't there succeeds. */
	readonly remove: (of: { readonly name: string }) => Effect.Effect<void, TunnelsUnavailable>;
}

/** The phone couldn't be told now. */
export class PhoneUnavailable extends Data.TaggedError("PhoneUnavailable") {}

/** Telling a person's phone that something on a Mac needs them. Only the Mac's name leaves here. */
export interface Phone {
	readonly waiting: (of: {
		readonly person: string;
		readonly mac: { readonly id: string; readonly name: string };
		readonly id: string;
	}) => Effect.Effect<void, PhoneUnavailable>;
	readonly settled: (of: {
		readonly person: string;
		readonly id: string;
	}) => Effect.Effect<void, PhoneUnavailable>;
}
