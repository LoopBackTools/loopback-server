/**
 * The revision being built: emitted and read, never frozen. `pnpm freeze` skips it and the
 * revisions test lets only the latest revision be open. Set it to `undefined` when it is released
 * and frozen. None is open: r1 is released with the release that mounts Messages, r2 with 0.10.0,
 * and both are frozen. The spec names revision `n` `r<n>`. Loopback's contract keeps its own the
 * same way (packages/contract/scripts/open-revision.ts).
 */
export const OPEN_REVISION: number | undefined = undefined;

/** A revision's name as the spec declares it, `r<n>`, where there is one. */
const named = (revision: number | undefined): string | undefined =>
	revision === undefined ? undefined : `r${revision}`;

/** The open revision's name as the spec declares it, where one is open. */
export const openRevision = named(OPEN_REVISION);
