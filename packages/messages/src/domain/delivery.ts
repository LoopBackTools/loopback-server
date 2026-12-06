/**
 * What reaches a name: the set its wait wakes on, what `read_messages` answers for it, and what is
 * counted as waiting for it when an agent claims it. docs/messages.md ("Threads, replies and
 * addressing") names the set: threads addressed to the name, replies in threads it holds, and replies
 * in threads it started. The build plan decides the rest: only posts and replies reach a name, never
 * a label change or a claim, and never an entry the name wrote itself.
 */

/** What delivery reads of an entry's thread, as the board keeps it. */
export interface ThreadFacts {
	/** The name that posted it. */
	readonly startedBy: string;
	/** The name that holds it, or null when none does. */
	readonly heldBy: string | null;
	/** The names it is addressed to; none when it is for everyone on the board. */
	readonly to: ReadonlyArray<string>;
}

/**
 * What delivery reads of an entry: its kind and the name that wrote it, which a board keeps plain, so
 * an entry is matched as it is stored, what was written in it sealed.
 */
export interface EntryFacts {
	readonly kind: string;
	/** The name that wrote it; none for an entry no name wrote. */
	readonly author?: string | null;
}

/**
 * Whether `entry`, in `thread`, reaches `name`: a post or a reply of a thread addressed to it, or a
 * reply in a thread it holds or started, written by another name. An entry of a kind this release
 * can't read reaches nobody.
 */
export const reaches = (entry: EntryFacts, name: string, thread: ThreadFacts): boolean => {
	if ((entry.kind !== "post" && entry.kind !== "reply") || entry.author === name) {
		return false;
	}

	if (thread.to.includes(name)) {
		return true;
	}

	return entry.kind === "reply" && (thread.heldBy === name || thread.startedBy === name);
};
