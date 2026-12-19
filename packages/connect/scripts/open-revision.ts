/**
 * The revision being built: emitted and read, never frozen. `pnpm freeze` skips it and the revisions
 * test lets only the latest be open. Set it to `undefined` when it is released and frozen.
 */
export const OPEN_REVISION: number | undefined = 1;

/** A revision's name as the spec declares it, `r<n>`, where there is one. */
const named = (revision: number | undefined): string | undefined =>
	revision === undefined ? undefined : `r${revision}`;

/** The open revision's name as the spec declares it, where one is open. */
export const openRevision = named(OPEN_REVISION);
