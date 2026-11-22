import type { AskRef } from "./audience.ts";

/**
 * Where an inbox is, one writer for every part of a deployment: the paths a front end serves, as a
 * router declares them, and the paths every link to one is built on, the links an agent hands its
 * person among them (`@loopbacktools/server/edge`'s `APP_INBOX`). A space's inbox, one ask in it by
 * its id, with its owner, the person whose store holds it, as `?owner=` (ids are unique only within
 * a store), and the page on connecting an agent to it.
 */
export const INBOX_ROUTES = {
	space: "/w/:space",
	ask: "/w/:space/asks/:askId",
	connect: "/w/:space/connect",
} as const;

/** A route with its space filled in. */
const inSpace = (route: string, space: string): string =>
	route.replace(":space", () => encodeURIComponent(space));

/** Where a space's inbox is, or one ask in it, named by its owner and id (`INBOX_ROUTES`). */
export const inboxPath = (space: string, ref?: AskRef): string => {
	if (ref === undefined) {
		return inSpace(INBOX_ROUTES.space, space);
	}

	const ask = inSpace(INBOX_ROUTES.ask, space).replace(":askId", () => encodeURIComponent(ref.id));

	return `${ask}?${new URLSearchParams({ owner: ref.owner }).toString()}`;
};

/** Where the page on connecting an agent to a space is. */
export const connectPath = (space: string): string => inSpace(INBOX_ROUTES.connect, space);
