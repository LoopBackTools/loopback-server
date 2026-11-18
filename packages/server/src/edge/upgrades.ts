import {
	type Ask,
	type AskPage,
	type Feed,
	positionOf,
	REVISION_HEADER,
} from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import type { Caller } from "../rpc.ts";

/**
 * What a caller on an older revision sends and reads, served in that revision's shapes
 * (docs/versioned-messages.md, rule 3). The core speaks the current revision only; a request is
 * upgraded on its way in and an answer downgraded on its way out, here.
 */

/** The revision a request names in `Loopback-Revision`; the current one when it names none. */
export const revisionOf = (request: Request): number => {
	const named = Number(request.headers.get(REVISION_HEADER));
	return Number.isInteger(named) && named > 0 ? named : REVISION;
};

/** The revision from which `before` is a cursor and `nextBefore` one: before it, each is a date. */
const CURSOR_REVISION = 4;

/**
 * A history page's `before` as the core reads it. Up to revision 3 it is a date, "only asks closed
 * before this moment", which is the cursor `<ms>_`; from revision 4 it is the cursor as sent. A date
 * that is not one is left as sent, and the core refuses it.
 */
export const historyBefore = (before: string | undefined, revision: number): string | undefined => {
	if (before === undefined || revision >= CURSOR_REVISION) return before;
	const at = Date.parse(before);
	return Number.isNaN(at) ? before : `${at}_`;
};

/**
 * A history page as a caller on `revision` reads it. Up to revision 3 its `nextBefore` is the date
 * its next page starts before, which is its position's moment.
 */
export const historyPage = (page: AskPage, revision: number): AskPage => {
	if (revision >= CURSOR_REVISION || page.nextBefore === undefined) return page;
	const position = positionOf(page.nextBefore);
	if (position === undefined) return page;
	return { ...page, nextBefore: new Date(position.at).toISOString() };
};

/** The revision from which a single-ask call names the ask's owner. */
const OWNER_REVISION = 4;

/**
 * The owner a single-ask call names, as the core reads it. Up to revision 3 a caller names none, and
 * means its own asks, where everything it reads now lives; from revision 4 it is the owner as sent,
 * and none means an ask from before people had stores of their own.
 */
export const ownerFor = (
	owner: string | undefined,
	revision: number,
	caller: Caller,
): string | undefined =>
	owner === undefined && revision < OWNER_REVISION ? caller.actor.id : owner;

/**
 * The asks a caller on `revision` is listed: from revision 4 every ask it may see; up to revision 3
 * only its own. Such a caller names no owner on a single-ask call, which reaches its own store
 * (`ownerFor`), so an ask another person shares with it, and one from before people had stores of
 * their own, in the workspace's store, are asks it could never open, and aren't listed (RV-31):
 * history from before launch can be reset (C8).
 */
export const ownedFor = (asks: readonly Ask[], revision: number, caller: Caller): readonly Ask[] =>
	revision >= OWNER_REVISION ? asks : asks.filter((ask) => ask.owner === caller.actor.id);

/** The revision from which an event ticket, and a socket opened with a token, names its feed. */
const FEED_REVISION = 4;

/**
 * The feed an event ticket opens, or a socket a caller opens with its token, as the core reads it:
 * `own` or `workspace` as named. Up to revision 3 a caller names none, and means its own, the feed
 * there was; from revision 4 none, or one that is no feed, is `undefined`, which the edge refuses.
 */
export const feedFor = (feed: string | null, revision: number): Feed | undefined => {
	if (feed === "own" || feed === "workspace") return feed;
	return feed === null && revision < FEED_REVISION ? "own" : undefined;
};
