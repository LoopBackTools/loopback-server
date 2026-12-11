/**
 * Whose move an ask is, as the person reading it sees it: what an inbox lists as Your turn, counts
 * and notifies of, and what a workspace's core answers of a person's Your turn (`attention`, a host
 * call), so a front end and a push to a phone can't disagree. Each rule reads only an ask's kind,
 * status and snooze, and the reader's permissions, as the server stamps them for that reader.
 */
import type { Ask } from "./generated/schemas.gen.ts";

/** What the rules read of an ask. */
export type AttentionOf = Pick<Ask, "kind" | "status" | "snoozedUntil" | "permissions">;

/** Whether the person reading an ask snoozed it and it hasn't woken at `now`, in ms. */
export const isSnoozed = (ask: Pick<Ask, "status" | "snoozedUntil">, now: number): boolean =>
	ask.status !== "closed" && ask.snoozedUntil !== undefined && Date.parse(ask.snoozedUntil) > now;

/**
 * Whether an ask only tells its owner of something no one hears them on: an update they can't ask
 * back on, as an auto-mode block's, where someone an update is shared with may not for other reasons.
 */
export const isNotice = (ask: AttentionOf): boolean =>
	ask.kind === "update" &&
	ask.status !== "closed" &&
	ask.permissions?.askBack !== true &&
	ask.permissions?.dismiss === true;

/**
 * Whether an ask is the reader's to answer, snoozed or not: it needs a person, it isn't one that only
 * tells them something (`isNotice`), and they may give it a final answer. The server stamps `decide`
 * for the reader, always true for their own asks; an ask that says nothing of it, as one of a kind
 * the reader doesn't know, is not theirs.
 */
const isTheirs = (ask: AttentionOf): boolean =>
	ask.status === "awaiting_human" && !isNotice(ask) && ask.permissions?.decide === true;

/**
 * Whether an ask needs the person reading it at `now`, in ms: theirs to answer, and not snoozed. What
 * Your turn lists, the tab counts and notifies of, and the inbox opens by itself.
 */
export const needsMe = (ask: AttentionOf, now: number): boolean =>
	isTheirs(ask) && !isSnoozed(ask, now);

/**
 * When an ask the reader snoozed starts to need them, in ms: its `snoozedUntil`, for one that is
 * theirs to answer and still asleep at `now`, and otherwise none. Nothing fires as a snooze ends, so
 * whoever counts Your turn reads it again then.
 */
export const wakesAt = (ask: AttentionOf, now: number): number | undefined =>
	isTheirs(ask) && isSnoozed(ask, now) && ask.snoozedUntil !== undefined
		? Date.parse(ask.snoozedUntil)
		: undefined;
