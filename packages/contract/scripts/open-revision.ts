/**
 * The revision being built: emitted and read, never frozen. `pnpm freeze` skips it and the
 * revisions test lets only the latest revision be open. Set it to `undefined` when it is released
 * and frozen.
 */
export const OPEN_REVISION: number | undefined = undefined;
