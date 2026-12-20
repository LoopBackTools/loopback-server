/** Connect's limits, each in one place. Times are in milliseconds. */
const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const DAY = 24 * 60 * MINUTE;

/** A name's length, in Unicode code points, as it came. */
export const NAME_MAX = 64;

/**
 * A request's body, in bytes, and how long all of it may take to arrive, so that nobody holds our calls
 * open. Nothing else rests on that time: the store judges a call as it acts on it.
 */
export const BODY_MAX = 64 * 1024;
export const BODY_WITHIN = 30 * SECOND;

/** How far a signature's time may be from ours, and how long its number is refused again. */
export const SIGNED_WITHIN = 60 * SECOND;
export const NONCE_KEPT = 5 * MINUTE;

/** Devices a person may register. */
export const MACS_MAX = 10;
export const OTHERS_MAX = 10;

/**
 * Macs one sign-in may register in a day. Each gets a pass, and a pass outlives its Mac, so somebody with
 * an unlocked phone could otherwise collect any number of them.
 */
export const MACS_A_DAY = 20;

/** Removed devices still listed, waiting for a Mac to answer, before another may be registered. */
export const LEAVING_MAX = 50;

/** A pairing window: how long it is open, how many are open at once, and what passes through one. */
export const WINDOW_OPEN = 5 * MINUTE;
export const WINDOWS_MAX = 10;
export const MESSAGE_MAX = 64 * 1024;
export const MESSAGES_EACH = 4;

/** A Mac says `ping` every 30 seconds, and is online while heard from in the last 75. */
export const HEARD_WITHIN = 75 * SECOND;

/** What a Mac may say in a minute on its connection, beside its answers to removals and its `ping`s. */
export const SAID_A_MINUTE = 120;

/** How long a Mac may be updating before it counts as offline. */
export const UPDATING_FOR = 5 * MINUTE;

/**
 * How long a finished removal is listed, how many devices that aren't registered may wait to be removed at
 * one Mac, and how many orders for one device may wait there.
 */
export const REMOVAL_KEPT = 30 * DAY;
export const STRANGERS_MAX = 50;
export const ORDERS_EACH_MAX = 8;

/**
 * How long the number of a removal is known again at least, though no order of it is left: well past the 2
 * minutes for which one is sent again.
 */
export const ASK_KEPT = 10 * MINUTE;

/** How long a Mac that owes us an answer on its connection may say nothing, before that is closed. */
export const ANSWERS_WITHIN = MINUTE;

/** How often one removal is sent again on one connection, when the Mac's answer doesn't finish it. */
export const AGAIN_MAX = 5;

/**
 * The finished removals that are kept, newest first: so many that shut somebody out, as many that shut out
 * nobody, and the last few that shut somebody out for each Mac the person still has. One that waits is
 * never dropped.
 *
 * Anybody can make up what to remove, but then it shuts out nobody, and a Mac of a thief's can make up whom
 * it shut out, but for itself alone. Each answer may be 64 KB, as a message may.
 */
export const FINISHED_MAX = 100;
export const FINISHED_EACH_MAC = 10;

/**
 * Tunnels of ours: new ones an hour, how many may still be going before another is made, how often a
 * Mac's key changes in an hour, how often those of all the person's Macs do together, how often a change is
 * tried for one Mac, and how long a tunnel goes unused before it rests.
 */
export const TUNNELS_AN_HOUR = 5;
export const TUNNELS_GOING_MAX = 5;
export const KEY_CHANGES_AN_HOUR = 10;
export const KEY_CHANGES_OF_ALL_AN_HOUR = 20;
export const KEY_TRIES_AN_HOUR = 30;
export const TUNNEL_RESTS_AFTER = 30 * DAY;

/**
 * What may wait for the person at once on one Mac, how many new ones it has an hour, how long telling them is tried, and how long one they
 * were told of is remembered, should its Mac never say that it was settled.
 */
export const WAITING_MAX = 50;
export const WAITING_AN_HOUR = 30;
export const TELL_FOR = 60 * MINUTE;
export const TOLD_KEPT = 7 * DAY;

/**
 * How long a person's call may act after it was let in, whatever its token says, as one may never end. It is
 * less than `REFUSED_AT_LEAST`, so what is refused then is over before that is forgotten.
 */
export const ACTS_WITHIN = 5 * MINUTE;

/**
 * How long a store refuses an account that was deleted, or a sign-in that was ended, beyond the time that a
 * token may still be let in for, and at the least. So no call that was let in before outlives it.
 */
export const REFUSED_BEYOND = 5 * MINUTE;
export const REFUSED_AT_LEAST = 10 * MINUTE;

/** The platform sets no alarm for after this, so a store could never forget what it keeps for longer. */
export const LAST_ALARM = Date.UTC(2189, 0, 1);

/**
 * How long opening a Mac's connection may take, all of it. Well under the 10 seconds after which a Mac
 * that has heard nothing takes the service to be out of reach, and goes by its own list.
 */
export const LIVE_WITHIN = 5 * SECOND;
