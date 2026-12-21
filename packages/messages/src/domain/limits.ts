/**
 * The numbers Messages holds boards, names, posts, labels, reads and waits to. Each is the spec's
 * (docs/messages.md) or, where the spec leaves it to the implementation (docs/messages.md, "Left to
 * the implementation"), the plan's, and each says which. Tests pin the spec's, so none drifts from
 * what it promises. The `messages` skill states each an agent can act on, with its number, and its
 * test places every export here as one it states or as the board's housekeeping
 * (test/edge/skills.test.ts), so a new one is placed before it ships.
 */

/** The spec's: a board's name is at most 64 characters. */
export const MAX_BOARD_NAME = 64;

/** The plan's: an agent's name is held to the board's rule, so it is at most 64 characters too. */
export const MAX_AGENT_NAME = 64;

/**
 * The spec's 16 KB a post may hold, counted in UTF-8 bytes, as the plan decides: a count of
 * characters would let a post of emoji hold four times as much.
 */
export const MAX_POST_BYTES = 16_384;

/** The spec's: a thread is addressed to at most 16 names. */
export const MAX_ADDRESSEES = 16;

/** The spec's: a thread carries at most 32 labels. */
export const MAX_LABELS = 32;

/** The spec's: a label's key is at most 64 characters. */
export const MAX_LABEL_KEY = 64;

/** The spec's: a label's value is at most 256 characters, which the plan counts in code points. */
export const MAX_LABEL_VALUE = 256;

/**
 * The plan's: a thread's title is its post's first line, trimmed, cut at 120 code points. It is no
 * field of its own, so an agent never writes one apart from its post.
 */
export const TITLE_CHARS = 120;

/**
 * The plan's: a name stays live for two minutes after its agent was last heard from, by a call or a
 * wait it holds open. Past that it lapses, and another of its person's agents may take it.
 */
export const NAME_LEASE_MS = 120_000;

/**
 * The plan's: a call or an open wait renews a name's lease only once less than a minute of it is
 * left, so a busy agent doesn't write its lease on every call.
 */
export const RENEW_BELOW_MS = 60_000;

/** The plan's: how many entries a read answers with when it names no limit. */
export const READ_PAGE = 100;

/** The plan's: the most entries one read answers with, whatever limit it names. */
export const MAX_READ_PAGE = 500;

/**
 * The plan's: how many writes one name may make in any 60 seconds, held in memory in the board. A
 * post, a reply, a change of labels, a claim, a release and a wait task started each count one; a
 * wait task as no name counts against its person (`rateKeyOf` in src/core/board/waits.ts), and a
 * held wait counts none. The spec leaves the rate to the builder.
 */
export const WRITES_PER_MINUTE = 60;

/**
 * The plan's: how long the board keeps a token whose claim has ended, taken over, released or
 * lapsed, so the agent still holding it is told its claim was lost rather than that the board never
 * gave it: 30 days.
 */
export const ENDED_TOKEN_KEEP_MS = 2_592_000_000;

/** The plan's: how long the board keeps a wait's task, for the agent to come back for it: a day. */
export const WAIT_TASK_KEEP_MS = 86_400_000;

/**
 * How long a board keeps a receipt, from when its answer was made or last acknowledged: two days,
 * longer than a wait task's day, so a receipt a task started with outlives the task. An older one
 * acknowledges nothing, and the answer says so.
 */
export const RECEIPT_KEEP_MS = 2 * 86_400_000;

/**
 * How far apart a board deletes receipts and wait tasks that have run out: a minute, so one alarm takes
 * all that ran out within it, rather than an alarm for each. None waits longer than that, and none
 * answers for it meanwhile, as every read of one asks its age itself.
 */
export const SWEEP_EVERY_MS = 60_000;

/** When what runs out at `at` (ms since the epoch) is deleted: at the next full minute, or then itself. */
export const sweptAt = (at: number): number => Math.ceil(at / SWEEP_EVERY_MS) * SWEEP_EVERY_MS;

/**
 * The most entries one run of the catch-up projects, in one transaction: a fixed handful of
 * statements, each reading in proportion to it, so the input gate is held for tens of milliseconds.
 */
export const CATCH_UP_CHUNK = 500;

/** The most chunks of the catch-up one alarm runs; a call for a name runs at most one. */
export const CATCH_UP_CHUNKS_PER_ALARM = 10;

/**
 * How long the alarm waits to run the catch-up again after a chunk failed: 30 s, so a chunk that
 * fails every time is tried twice a minute, not as fast as the alarm can fire, while a failure that
 * passes is over in moments. A call for a name still runs its one chunk.
 */
export const CATCH_UP_RETRY_MS = 30_000;

/**
 * How long a board refuses the writes of a person removed from its workspace, once their removal
 * has reached it: ten minutes, well past the life of any call, the edge's hold of at most 50 s
 * included, so a write already on its way when the removal ran never lands after it, and a person the
 * host lets back in later is let write again.
 */
export const REMOVED_KEEP_MS = 10 * 60 * 1000;

/**
 * The rule for a board's name, the spec's lowercase letters, digits and hyphens, at most 64
 * characters, and, as the plan decides, an agent's name too. Each starts and ends with a letter or a
 * digit, so a name never starts or ends with a hyphen. A hyphen inside is fine, doubled or not.
 */
export const NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/**
 * The plan's rule for a label's key: it starts with a lowercase letter or a digit, then holds
 * lowercase letters, digits and `.`, `_`, `/` or `-`, at most 64 characters in all.
 */
export const LABEL_KEY_PATTERN = /^[a-z0-9][a-z0-9._/-]{0,63}$/;
