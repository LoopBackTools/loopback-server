/**
 * The revision being built: emitted and read, never frozen. `pnpm freeze` skips it and the revisions
 * test lets only the latest be open. Set it to `undefined` when it is released and frozen. None is
 * open: r1 is released with 0.13.0, and frozen.
 */
export const OPEN_REVISION: number | undefined = undefined;

/** A revision's name as the spec declares it, `r<n>`, where there is one. */
const named = (revision: number | undefined): string | undefined =>
	revision === undefined ? undefined : `r${revision}`;

/** The open revision's name as the spec declares it, where one is open. */
export const openRevision = named(OPEN_REVISION);
