/**
 * Who a post reaches, decided once, as it is written (docs/messages.md, "Who a post reaches"): the
 * recipients of an entry, from the entry and its thread as the thread stood when the entry was
 * written, each with one reason. The board writes them as it appends the entry (src/core/board/
 * projection.ts), and every answer for a name reads what it is owed of them, so whom a post reached
 * never changes after the fact. And the reasons each revision of Messages' contract knows, which every
 * reader of the board's rows answers by.
 */

/** Why an entry reached a name, by precedence: the first that applies is the one it reached it by. */
export type Reason = "addressed" | "holds" | "started" | "took_part";

/** The reasons, in precedence order: one reason per name, the earliest that applies. */
const PRECEDENCE: ReadonlyArray<Reason> = ["addressed", "holds", "started", "took_part"];

/**
 * The reasons a caller reading `revision` of Messages' contract knows, and is answered rows of: every
 * reader of who an entry reached takes its set from here, by the caller's revision, never by what the
 * running code knows. Revisions 1 and 2 know the four this release writes; a later revision adds its
 * own, ranked below every earlier one, so a row a caller can't see never carries a reason it knows.
 */
export const reasonsAt = (revision: number): ReadonlyArray<Reason> =>
	revision >= 1 ? PRECEDENCE : [];

/** A name's standing in a thread: it replied there, or stopped following it since. */
export type Standing = "took_part" | "unfollowed";

/** A thread as it stood when an entry was written, as far as who the entry reaches depends on it. */
export interface ThreadAt {
	/** The name that started it, which a thread's post sets once. */
	readonly startedBy: string;
	/** The names the thread's post addressed: none for a thread for everyone. */
	readonly to: ReadonlyArray<string>;
	/** The name holding it then, lapsed or not; none when no name did. */
	readonly heldBy: string | null;
	/** Each name's standing in it then, by name. */
	readonly followers: ReadonlyMap<string, Standing>;
}

/** What `recipientsOf` reads of an entry: its kind, the name that wrote it, and whom it addressed. */
export interface EntryAt {
	readonly kind: string;
	readonly author: string | null;
	/** A post's addressees, or a reply's own: none for one that addressed no one. */
	readonly to: ReadonlyArray<string>;
}

/** A name an entry reached, and why. */
export interface Recipient {
	readonly name: string;
	readonly reason: Reason;
}

/**
 * Who `entry` reaches, written in `thread` as it stood then (none for a post, which starts its
 * thread), oldest reason first: a post its addressees; a reply the thread's addressees and its own,
 * the name holding the thread, the name that started it, and every name that took part, minus its
 * author always, and minus any name that stopped following the thread unless the reply's own `to`
 * names it or it holds the thread. Nothing else reaches anyone: not a label change, a claim, a
 * release, a lapse, a removal notice, the board's opening, a leave, or a name's own entry.
 */
export const recipientsOf = (
	entry: EntryAt,
	thread: ThreadAt | undefined,
): ReadonlyArray<Recipient> => {
	const reached = new Map<string, Reason>();

	const reach = (name: string, reason: Reason) => {
		if (name !== entry.author && !reached.has(name)) {
			reached.set(name, reason);
		}
	};

	if (entry.kind === "post") {
		for (const name of entry.to) {
			reach(name, "addressed");
		}
	} else if (entry.kind === "reply" && thread !== undefined) {
		const following = (name: string) => thread.followers.get(name) !== "unfollowed";

		for (const name of entry.to) {
			reach(name, "addressed");
		}

		for (const name of thread.to) {
			if (following(name)) {
				reach(name, "addressed");
			}
		}

		if (thread.heldBy !== null) {
			reach(thread.heldBy, "holds");
		}

		if (following(thread.startedBy)) {
			reach(thread.startedBy, "started");
		}

		for (const [name, standing] of thread.followers) {
			if (standing === "took_part") {
				reach(name, "took_part");
			}
		}
	}

	return PRECEDENCE.flatMap((reason) =>
		[...reached].flatMap(([name, given]) => (given === reason ? [{ name, reason }] : [])),
	);
};
