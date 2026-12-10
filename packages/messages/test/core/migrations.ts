// The migrations the test Worker's boards apply, which a test holds for its own workspace alone, as
// it holds their clock (clock.ts).

/**
 * The newest migration each held workspace's boards apply, by workspace: a board of the test Worker
 * reads its workspace's here, through its migrations seam (`migrationsHook`), and applies every
 * migration while its workspace isn't held. Kept here, not in the board, so a board evicted and
 * started again reads the same.
 */
const held = new Map<string, string>();

/** Holds every board of `space` at the migration `newest`, or lets them apply every one for none. */
export const holdMigrations = (space: string, newest: string | undefined): void => {
	if (newest === undefined) {
		held.delete(space);
	} else {
		held.set(space, newest);
	}
};

/** The newest migration the boards of `space` apply; none while every one applies. */
export const heldMigration = (space: string | undefined): string | undefined =>
	space === undefined ? undefined : held.get(space);
