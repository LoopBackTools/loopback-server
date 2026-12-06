/**
 * The revision being built: emitted and read, never frozen. `pnpm freeze` skips it and the
 * revisions test lets only the latest revision be open. Set it to `undefined` when it is released
 * and frozen: the release that mounts Messages does that. The spec names revision `n` `r<n>`.
 * Loopback's contract keeps its own the same way (packages/contract/scripts/open-revision.ts).
 */
export const OPEN_REVISION: number | undefined = 1;

/** The open revision's name as the spec declares it, where one is open. */
export const openRevision = OPEN_REVISION === undefined ? undefined : `r${OPEN_REVISION}`;
