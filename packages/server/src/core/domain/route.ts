/**
 * Which store holds the ask a single-ask call names. The owner is a routing hint, never a
 * credential: the store it leads to decides who may see the ask.
 */
export type AskRoute =
	/** The caller's own store: they named themselves. */
	| { readonly to: "own" }
	/** Another person's store, reached through the workspace's, which knows who may see it. */
	| { readonly to: "theirs"; readonly owner: string };

/** Where a call by `me` naming `owner` goes. */
export const routeOf = (me: string, owner: string): AskRoute =>
	owner === me ? { to: "own" } : { to: "theirs", owner };
