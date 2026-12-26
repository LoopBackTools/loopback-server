import type { SettingsChange } from "@loopbacktools/contract";
import {
	askKey,
	askPosition,
	cursorOf,
	needsMe,
	wakesAt,
	IMAGE_MAX_BYTES,
	LIMITS,
	mayManageGroups,
	NO_ROUTE,
	peopleOf,
	PAGE_SIZE,
	positionOf,
	problem,
	TICKET_REFUSED,
	UPGRADE_REQUIRED,
	UPLOAD_NOT_FOUND,
} from "@loopbacktools/contract";
import type {
	Ask,
	AskRef,
	Audience,
	Feed,
	List,
	Me,
	Position,
	Problem,
	ProblemCode,
	Reply,
	Snapshot,
} from "@loopbacktools/contract";
import { Cause, Clock, Effect, Option, Predicate, Result } from "effect";
import { ASK_UNAVAILABLE, AskNotFound, ERASING_MESSAGE } from "./domain/errors.ts";
import type { AskClosed, AskDenied, AskOpen, SnoozeInvalid, SpacePaused } from "./domain/errors.ts";
import { fileKey, Files, PART_BYTES } from "./files.ts";
import { CORE_EVENTS_PATH, MAX_BODY_MS } from "../rpc/types.ts";
import type {
	Answer,
	AskSearch,
	Caller,
	FileAnswer,
	PausesTaken,
	PauseWord,
	Refusal,
	YourTurn,
} from "../rpc/types.ts";
import type { SocketEnd } from "./domain/ends.ts";
import { mergeNewest } from "./domain/pages.ts";
import type { Merged, Paged } from "./domain/pages.ts";
import { peerName } from "./domain/room.ts";
import { routeOf } from "./domain/route.ts";
import { searchTerms } from "./domain/search.ts";
import { MAX_GROUPS_PER_PERSON, MAX_GROUPS_PER_WORKSPACE } from "./space/groups.ts";
import { uploadMaxBytes, VIDEO_MAX_BYTES } from "./space/operations.ts";
import type { AskClient, SpaceClient } from "./space/rpc.ts";
import { SpaceUnreachable } from "./space/services.ts";
import type { IssuedTicket, Mark } from "./space/services.ts";
import { NO_READER, Spaces } from "./spaces.ts";

/**
 * The inbox's operations, each answering with a response the contract declares: every error a space
 * operation fails with becomes its status and problem here, once, for every edge.
 */

/** How many asks a page of the inbox's search holds when the caller does not say. */
const DEFAULT_PAGE = 20;

const answer = <Status extends number, Body>(status: Status, body: Body): Answer<Status, Body> => ({
	status,
	body,
});

/** A refusal at `status`, with a code the contract declares and what the caller is told. */
export const refusal = <Status extends number>(
	status: Status,
	code: ProblemCode,
	message: string,
): Refusal<Status> => answer(status, problem(code, message));

const notFound = (message: string) => Effect.succeed(refusal(404, "not_found", message));

/**
 * A thread that isn't there, as far as the caller may know; or one that is kept and can't be shown
 * them now, as it holds something from a later release than this one (`AskNotFound.heldBack`).
 */
const noThread = ({ askId, heldBack }: AskNotFound) =>
	Effect.succeed(
		heldBack === undefined
			? refusal(404, "not_found", `No thread ${askId}.`)
			: answer(404, {
					code: ASK_UNAVAILABLE,
					message:
						"This thread can't be shown right now: it holds something from a later release of Loopback. It is kept as it is, and comes back with that release.",
				}),
	);

/**
 * An upload that isn't there, answered as the edge answers one for a workspace with no core
 * (`UPLOAD_NOT_FOUND`), so the answer says nothing of whether the workspace has one.
 */
const noUpload = () => Effect.succeed(answer(404, UPLOAD_NOT_FOUND));

/**
 * A call refused as `SpaceErasing`, as the caller's removal from the workspace, or its erasure, is
 * under way: one of their own, which their store can no longer take, and a read, reply or file of
 * someone else's ask, which the workspace's store refuses them before it reaches that person's
 * store. Answered 401, as a credential that no longer lets them in is. A mark of someone else's ask
 * is answered as no ask instead (`marking`).
 */
const unauthorized = () => Effect.succeed(refusal(401, "auth.unauthorized", ERASING_MESSAGE));

/** What anyone but its own person hears of a move on a paused ask: that it is, and never why. */
const OTHERS_PAUSED = "This thread is paused for now.";

/**
 * A move on an ask whose asks are paused by their host (`SpacePaused`), the caller's own or the person's
 * it is shared from: 403 `ask.paused`, in the host's words to the caller whose asks they are, and to
 * anyone else in words that say nothing of why, whatever status an agent's is answered.
 */
const paused = ({ pause: word }: SpacePaused) =>
	Effect.succeed(refusal(403, "ask.paused", word === null ? OTHERS_PAUSED : word.message));

/**
 * Whether the caller's sign-in is recent enough for an operation that deletes, or changes who holds
 * authority, by the core's own clock as the operation runs (`Caller.freshUntil`): always when it is
 * unbounded, before the instant when it is a finite one, and never otherwise: `"never"`, and
 * anything the core can't read, as a caller across RPC on other code might carry, missing included.
 * At the instant itself it is no longer recent, so a sign-in exactly the most age old is stale, as
 * a login that holds its own routes to a recent sign-in counts it.
 */
export const signedInRecently = Effect.fnUntraced(function* (caller: Caller) {
	// Read as whatever arrived: the type says what an edge sends, not what reached the core.
	const freshUntil: unknown = caller.freshUntil;

	if (freshUntil === "unbounded") {
		return true;
	}

	if (!Predicate.isNumber(freshUntil) || !Number.isFinite(freshUntil)) {
		return false;
	}

	return (yield* Clock.currentTimeMillis) < freshUntil;
});

/**
 * What a caller whose sign-in isn't recent enough is told, with 403 `auth.reauthenticate`: to sign
 * in again to do what they tried.
 */
const reauthenticate = (doing: string) =>
	refusal(403, "auth.reauthenticate", `Sign in again to ${doing}: it needs a recent sign-in.`);

/**
 * An operation that deletes, or changes who holds authority, run only for a caller whose sign-in is
 * recent enough (`signedInRecently`): anyone else is refused with 403 `auth.reauthenticate`, saying
 * what they tried to do, and the store never hears of it. Like `managing`, it is an extra argument
 * to `Effect.fn`, handed the operation's effect and then its caller.
 */
const freshly =
	(doing: string) =>
	<A, E, R>(
		change: Effect.Effect<A, E, R>,
		caller: Caller,
	): Effect.Effect<A | Refusal<403>, E, R> =>
		Effect.flatMap(signedInRecently(caller), (recent): Effect.Effect<A | Refusal<403>, E, R> =>
			recent ? change : Effect.succeed(reauthenticate(doing)),
		);

/**
 * What someone an ask is shared with is told when its audience doesn't let them make a move, by the
 * permission it needed: a question back on an ask a hook opened, which they may only see; a final
 * answer they weren't let give; or a dismissal or a share, which are the asker's alone.
 */
const DENIED: Readonly<Record<AskDenied["action"], string>> = {
	askBack:
		"Only the asker can ask back on a permission prompt or a plan: it's shared with you to see.",
	decide: "Only the asker, or someone they let decide, can answer this thread.",
	dismiss: "Only the asker can dismiss this thread.",
	share: "Only the asker can share this thread.",
};

/** Who is reading: the caller, in no group yet. */
const readerOf = (caller: Caller): Me => ({ id: caller.actor.id, groups: [] });

/** The caller's own store and the workspace's, each read by the caller. */
const storesOf = Effect.fnUntraced(function* (caller: Caller) {
	const spaces = yield* Spaces;

	return {
		own: spaces.person(caller.space, caller.actor.id, readerOf(caller)),
		workspace: spaces.workspace(caller.space, readerOf(caller)),
	};
});

/**
 * Where the ask a single-ask call names is held, and the ref of the store its files are kept under:
 * the caller's own store, which they read it in directly; or another person's, reached through the
 * workspace's store, which reads it from its owner's as the caller.
 */
type Holder =
	| { readonly to: "store"; readonly store: AskClient; readonly ref: string }
	| {
			readonly to: "theirs";
			readonly workspace: SpaceClient;
			readonly owner: string;
			readonly ref: string;
	  };

/**
 * The store that holds the ask a single-ask call names by `owner`: the caller's own when they name
 * themselves, and another person's, through the workspace's store, when they name someone else
 * (RV-23). The owner is a routing hint: the owner's store says whether the caller may see the ask.
 */
const holderOf = Effect.fnUntraced(function* (caller: Caller, owner: string) {
	const spaces = yield* Spaces;
	const route = routeOf(caller.actor.id, owner);

	switch (route.to) {
		case "own":
			return {
				to: "store",
				store: spaces.person(caller.space, caller.actor.id, readerOf(caller)),
				ref: spaces.refOf(caller.space, caller.actor.id),
			} satisfies Holder;
		case "theirs":
			return {
				to: "theirs",
				workspace: spaces.workspace(caller.space, readerOf(caller)),
				owner: route.owner,
				ref: spaces.refOf(caller.space, route.owner),
			} satisfies Holder;
	}
});

/**
 * The caller's own mark on the ask the holder holds, answered as they now read it: in its store,
 * or, for another person's ask, in the workspace's store (RV-3), which keeps none once its erasure
 * has begun, when the ask is no ask the caller can reach (RV-33).
 */
const marking = (caller: Caller, holder: Holder, id: string, mark: Mark) => {
	if (holder.to === "theirs") {
		return holder.workspace
			.markShared(holder.owner, id, mark)
			.pipe(Effect.catchTag("SpaceErasing", () => Effect.fail(new AskNotFound({ askId: id }))));
	}

	const { store } = holder;
	const reader = caller.actor.id;

	if (mark === "wake") {
		return store.wake(id, reader);
	}

	if (mark === "archive") {
		return store.archive(id, reader);
	}

	if (mark === "unarchive") {
		return store.unarchive(id, reader);
	}

	return store.snooze(id, reader, mark.snooze);
};

/** A refusal a mark can't meet, as the mark it is: a defect, if it ever came. */
const never = (error: AskClosed | AskOpen | SnoozeInvalid) => Effect.die(error);

/**
 * A page of a list, merged from the caller's store and the workspace's, each read in parallel:
 * up to `limit` asks before `before`, newest first, and where the list carries on. The workspace's
 * holds those its people share with the caller. Each ask carries the caller's own marks, and the
 * closed list leaves out the asks they archived.
 */
const pageOf = Effect.fnUntraced(function* (
	caller: Caller,
	list: List,
	before: Position | null,
	limit: number,
) {
	const { own, workspace } = yield* storesOf(caller);

	const pages = yield* Effect.all(
		[
			own.page(list, before, limit, caller.actor.id),
			workspace.page(list, before, limit, caller.actor.id),
		],
		{ concurrency: "unbounded" },
	);

	// Two people's asks can share an id: each is kept by its owner and id (RV-1).
	const merged = mergeNewest(pages, (ask: Ask) => askPosition(ask, list), askKey, limit);

	return { items: merged.items, next: merged.next === null ? undefined : cursorOf(merged.next) };
});

export const whoami = Effect.fn("Inbox.whoami")((caller: Caller) =>
	Effect.succeed(answer(200, { space: caller.space, actor: caller.actor, role: caller.role })),
);

/** The caller's own settings, from their store (`Settings_read`). */
export const readSettings = Effect.fn("Inbox.readSettings")(
	function* (caller: Caller) {
		const { own } = yield* storesOf(caller);

		return answer(200, yield* own.settings());
	},
	(effect) => Effect.catchTags(effect, { SpaceErasing: unauthorized }),
);

/** Changes the caller's own settings, each `change` names, and answers them (`Settings_update`). */
export const updateSettings = Effect.fn("Inbox.updateSettings")(
	function* (caller: Caller, change: SettingsChange) {
		const { own } = yield* storesOf(caller);

		return answer(200, yield* own.changeSettings(change));
	},
	(effect) => Effect.catchTags(effect, { SpaceErasing: unauthorized }),
);

/**
 * An inbox's event ticket, as the core issues it: the ref of the store that issued it, which spends
 * it, then its secret. Only the core reads it (`ticketParts`): every other part carries it as it
 * came, an edge's wrapping of it included.
 */
const ticketOf = (ref: string, secret: string) => `${ref}.${secret}`;

/** The answer 201 to a request for a ticket a store issued. */
const issuedAnswer = (issued: IssuedTicket) =>
	answer(201, {
		ticket: ticketOf(issued.storeRef, issued.secret),
		expiresAt: issued.expiresAt,
	});

/** A ticket's store ref and secret, or none for a string `ticketOf` could not have written. */
const ticketParts = (ticket: string) => {
	const dot = ticket.indexOf(".");

	if (dot <= 0 || dot === ticket.length - 1) {
		return undefined;
	}

	return { ref: ticket.slice(0, dot), secret: ticket.slice(dot + 1) };
};

/**
 * A ticket onto one of the caller's two feeds: `own`, their store's asks, or `workspace`, the asks
 * the workspace's people share with them. An inbox follows both. The store it names spends it as
 * the socket opens, and keeps who the socket is for, and until when: `until`, as the caller's
 * credential runs out (`SocketEnd`), or none from an edge that doesn't say (`socketEnd`). Someone
 * whose removal from the workspace has
 * begun is refused one onto its feed with 401; and onto their own, once their store is erased and
 * can't join the registry again (`SpaceErasing`), with 401 as well.
 */
export const issueTicket = Effect.fn("Inbox.issueTicket")(
	function* (caller: Caller, feed: Feed, until: SocketEnd | undefined) {
		const stores = yield* storesOf(caller);
		const issued = yield* stores[feed].issueTicket(caller.actor.id, until);

		return issuedAnswer(issued);
	},
	Effect.catchTag("SpaceErasing", unauthorized),
);

/**
 * A ticket into the room of the thread `owner` holds, for the caller, by the name they go by there:
 * their actor's, or their id when the gate gave none, cut to as many characters as a room shows
 * (`peerName`), as a deployment's own gate may give more than whom a room admits can hold; the room
 * holds their pointers and selections to `hz` a second, as the edge budgets them, and their socket
 * ends at `until`, as a feed's does (`issueTicket`). The store that
 * holds the thread issues it, and spends it as the socket opens, onto the room: the caller's own
 * for their own thread, and for
 * another person's that person's store, reached through the workspace's (`holderOf`), each of which
 * issues one only to someone who may see the thread, and to anyone else answers that there is no
 * such thread. A closed thread has no room. Refused with 401, as a read is, once the caller's
 * removal or the workspace's erasure has begun.
 */
export const issueRoomTicket = Effect.fn("Inbox.issueRoomTicket")(
	function* (caller: Caller, id: string, owner: string, hz: number, until: SocketEnd | undefined) {
		const holder = yield* holderOf(caller, owner);
		const name = peerName(caller.actor.name ?? caller.actor.id);

		// A person's own store knows nothing of the workspace's erasure until it is erased, so the
		// workspace's store says, as it does for a sharee, whose pass it refuses at once.
		if (holder.to === "store") {
			yield* (yield* storesOf(caller)).workspace.readerStands();
		}

		const issued =
			holder.to === "theirs"
				? yield* holder.workspace.roomTicketTheirs(holder.owner, id, name, hz, until)
				: yield* holder.store.roomTicket(id, name, hz, until);

		return issuedAnswer(issued);
	},
	Effect.catchTags({
		AskNotFound: noThread,
		AskClosed: () =>
			Effect.succeed(refusal(409, "ask.closed", "This thread is closed, so it has no room.")),
		SpaceErasing: unauthorized,
	}),
);

/**
 * What an inbox starts from: the newest open asks and the most recently closed, of the caller's own
 * and the workspace's merged, and where each list carries on.
 */
export const snapshot = Effect.fn("Inbox.snapshot")(
	function* (caller: Caller) {
		const [opened, recent] = yield* Effect.all(
			[pageOf(caller, "open", null, PAGE_SIZE), pageOf(caller, "recent", null, PAGE_SIZE)],
			{ concurrency: "unbounded" },
		);

		const lists = { open: opened.items, recent: recent.items };
		const opens = opened.next === undefined ? lists : { ...lists, nextOpen: opened.next };

		const current: Snapshot =
			recent.next === undefined ? opens : { ...opens, nextRecent: recent.next };

		return answer(200, current);
	},
	Effect.catchTag("SpaceErasing", unauthorized),
);

/**
 * The inbox's lists, and its search. With words to look for, or a project, it is the search an
 * agent's `search_asks` makes, of the caller's own store alone, the newest first, by when each last
 * changed, a page at a time: by words, those holding every one of them. Otherwise it
 * is a page of one of the inbox's lists, the caller's store's and the workspace's merged: the closed
 * asks, or with `open` the open ones. Each ask carries the caller's own marks. The cursor is decoded
 * once, here, and one this API did not write is refused; a search reads it as the moment it names,
 * and carries on from the moment its page ends at.
 */
export const list = Effect.fn("Inbox.list")(
	function* (
		caller: Caller,
		input: AskSearch & { readonly before?: string; readonly limit?: number },
	) {
		const { query, project, open, before, limit } = input;
		const position = before === undefined ? null : positionOf(before);

		if (position === undefined) {
			return refusal(422, "asks.cursor_invalid", "That is not a cursor this API gave out.");
		}

		if (searchTerms(query ?? "") !== undefined || project !== undefined) {
			const { own } = yield* storesOf(caller);

			const search = { query, project, open, limit: limit ?? DEFAULT_PAGE };

			const found = yield* own.search(
				before === undefined ? search : { ...search, before },
				caller.actor.id,
			);

			return answer(
				200,
				found.nextBefore === undefined
					? { items: found.items }
					: { items: found.items, nextBefore: found.nextBefore },
			);
		}

		const which = open === true ? "open" : "recent";
		const paged = yield* pageOf(caller, which, position, limit ?? PAGE_SIZE);

		return answer(
			200,
			paged.next === undefined
				? { items: paged.items }
				: { items: paged.items, nextBefore: paged.next },
		);
	},
	Effect.catchTag("SpaceErasing", unauthorized),
);

export const read = Effect.fn("Inbox.read")(
	function* (caller: Caller, id: string, owner: string) {
		const holder = yield* holderOf(caller, owner);

		return answer(
			200,
			holder.to === "theirs"
				? yield* holder.workspace.readTheirs(holder.owner, id)
				: yield* holder.store.get(id, caller.actor.id),
		);
	},
	Effect.catchTags({
		AskNotFound: noThread,
		SpaceErasing: unauthorized,
	}),
);

/**
 * The caller replies to an ask, as its audience lets them: someone it is shared with who may not
 * give that reply is refused with 403 `ask.denied`, which says why: a question back on an ask a hook
 * opened, shared with them only to see; a dismissal; or a final answer they weren't let give.
 */
export const reply = Effect.fn("Inbox.reply")(
	function* (caller: Caller, id: string, owner: string, given: Reply) {
		const holder = yield* holderOf(caller, owner);

		return answer(
			200,
			holder.to === "theirs"
				? yield* holder.workspace.replyTheirs(holder.owner, id, given, caller.actor)
				: yield* holder.store.reply(id, given, caller.actor),
		);
	},
	Effect.catchTags({
		AskNotFound: noThread,
		AskClosed: () =>
			Effect.succeed(refusal(409, "ask.closed", "This thread has already been answered.")),
		NotYourTurn: () =>
			Effect.succeed(
				refusal(409, "ask.agent_turn", "The agent owes an answer before you can reply."),
			),
		AskChanged: () =>
			Effect.succeed(
				refusal(
					409,
					"ask.changed",
					"This thread changed while you were answering. Read it again and answer what it asks now.",
				),
			),
		ReplyInvalid: (error) => Effect.succeed(refusal(422, "reply.invalid", error.reason)),
		ReplyTooLarge: (error) => Effect.succeed(refusal(422, "reply.too_large", error.reason)),
		AskDenied: (error) => Effect.succeed(refusal(403, "ask.denied", DENIED[error.action])),
		SpaceErasing: unauthorized,
		SpacePaused: paused,
	}),
);

/**
 * The caller snoozes an open ask until `until`, for themselves alone: their inbox hides it until
 * then, and the agent still waits. `owner` names the ask's store, as `read` does; a snooze of
 * another person's ask is kept in the workspace's store.
 */
export const snooze = Effect.fn("Inbox.snooze")(
	function* (caller: Caller, id: string, owner: string, until: string) {
		const holder = yield* holderOf(caller, owner);

		return answer(200, yield* marking(caller, holder, id, { snooze: until }));
	},
	Effect.catchTags({
		AskNotFound: noThread,
		AskClosed: () =>
			Effect.succeed(refusal(409, "ask.closed", "Only an open thread can be snoozed.")),
		SnoozeInvalid: (error) => Effect.succeed(refusal(422, "snooze.invalid", error.reason)),
		AskOpen: never,
		SpaceErasing: unauthorized,
		SpacePaused: paused,
	}),
);

/** The caller wakes an ask they snoozed. */
export const wake = Effect.fn("Inbox.wake")(
	function* (caller: Caller, id: string, owner: string) {
		const holder = yield* holderOf(caller, owner);

		return answer(200, yield* marking(caller, holder, id, "wake"));
	},
	Effect.catchTags({
		AskNotFound: noThread,
		AskClosed: never,
		AskOpen: never,
		SnoozeInvalid: never,
		SpaceErasing: unauthorized,
		SpacePaused: paused,
	}),
);

/**
 * The caller archives a closed ask, for themselves alone: it is left out of their inbox's closed
 * asks, and can still be read.
 */
export const archive = Effect.fn("Inbox.archive")(
	function* (caller: Caller, id: string, owner: string) {
		const holder = yield* holderOf(caller, owner);

		return answer(200, yield* marking(caller, holder, id, "archive"));
	},
	Effect.catchTags({
		AskNotFound: noThread,
		AskOpen: () =>
			Effect.succeed(refusal(409, "ask.open", "Only a closed thread can be archived.")),
		AskClosed: never,
		SnoozeInvalid: never,
		SpaceErasing: unauthorized,
		SpacePaused: paused,
	}),
);

/** The caller unarchives an ask they archived. */
export const unarchive = Effect.fn("Inbox.unarchive")(
	function* (caller: Caller, id: string, owner: string) {
		const holder = yield* holderOf(caller, owner);

		return answer(200, yield* marking(caller, holder, id, "unarchive"));
	},
	Effect.catchTags({
		AskNotFound: noThread,
		AskClosed: never,
		AskOpen: never,
		SnoozeInvalid: never,
		SpaceErasing: unauthorized,
		SpacePaused: paused,
	}),
);

/**
 * An image or a video, from the store of the ask that shows it, named by its `owner` as `read`
 * names one: another person's is found through the workspace's store, for a caller who may see an
 * ask there that shows it, and read from under that person's store's ref.
 */
export const readFile = Effect.fn("Inbox.readFile")(
	function* (caller: Caller, uploadId: string, owner: string) {
		const files = yield* Files;
		const holder = yield* holderOf(caller, owner);

		const upload =
			holder.to === "theirs"
				? yield* holder.workspace.fileTheirs(holder.owner, uploadId)
				: yield* holder.store.findUpload(uploadId);

		const body = yield* files.get(fileKey(holder.ref, uploadId));

		if (Option.isNone(body)) {
			return yield* notFound(`No file ${uploadId}.`);
		}

		const found: FileAnswer = { status: 200, contentType: upload.contentType, body: body.value };

		return found;
	},
	(effect, _caller, uploadId) =>
		Effect.catchTags(effect, {
			UploadNotFound: () => notFound(`No file ${uploadId}.`),
			SpaceErasing: unauthorized,
		}),
);

/**
 * The caller shares one of their own asks: sets who it is shared with beyond them, in their own
 * store, which relays it to the workspace's. The ask is named by its owner and id, as every ask is
 * outside its store, and only the caller's own can be shared: any other owner is no ask, and no
 * store is reached, so an ask of someone else's that shares its id with one of the caller's never
 * shares theirs. The groups are checked next: more than the contract allows is refused with 422
 * `audience.too_many_groups`, and one the workspace doesn't have with 422 `audience.unknown_group`,
 * naming it, and more people than the contract allows with 422 `audience.too_many_people`. Then the
 * people, when it names any, in one read of the workspace's store (`sharingWith`): someone whose
 * removal from the workspace has begun is refused with 422 `audience.unknown_person`, naming them,
 * as the asks shared with them are being taken out of their audiences; and how many times each
 * other has left the workspace is what the owner's store stamps their share with, so it never
 * reaches anyone joining by their id after a removal that begins once it is read. Whether anyone
 * else is a member is the edge's to check, as only the deployment's list of people knows. An ask a
 * hook opened, a permission prompt or a plan's review, is shared only for others to see:
 * `canDecide` on one is refused with 422 `audience.hook_undecidable`. Who may give an ask a final
 * answer is authority over it: an audience that would change it is refused with 403
 * `auth.reauthenticate` to a caller whose sign-in isn't recent enough (`signedInRecently`), which
 * the owner's store judges, as only it knows the audience the ask has. That the caller is the
 * person, and not one of their agents, is the edge's to check.
 */
export const setAudience = Effect.fn("Inbox.setAudience")(
	function* (caller: Caller, id: string, owner: string, audience: Audience) {
		if (owner !== caller.actor.id) {
			return yield* notFound(`No thread ${id}.`);
		}

		if (audience.groups.length > LIMITS.audienceGroups) {
			return refusal(
				422,
				"audience.too_many_groups",
				`Share a thread with at most ${LIMITS.audienceGroups} groups.`,
			);
		}

		if (peopleOf(audience).length > LIMITS.audiencePeople) {
			return refusal(
				422,
				"audience.too_many_people",
				`Share a thread with at most ${LIMITS.audiencePeople} people.`,
			);
		}

		const { own, workspace } = yield* storesOf(caller);
		const unknown = yield* workspace.unknownGroups(audience.groups);

		if (unknown.length > 0) {
			return refusal(
				422,
				"audience.unknown_group",
				`This workspace has no group ${unknown.join(", ")}.`,
			);
		}

		const { leaving, epochs } =
			peopleOf(audience).length === 0
				? { leaving: [], epochs: {} }
				: yield* workspace.sharingWith(peopleOf(audience));

		if (leaving.length > 0) {
			return refusal(
				422,
				"audience.unknown_person",
				`This workspace has no person ${leaving.join(", ")}.`,
			);
		}

		const recent = yield* signedInRecently(caller);

		return answer(200, yield* own.setAudience(id, audience, caller.actor, recent, epochs));
	},
	Effect.catchTags({
		AskNotFound: noThread,
		SignInStale: () => Effect.succeed(reauthenticate("change who may decide this thread")),
		HookUndecidable: () =>
			Effect.succeed(
				refusal(
					422,
					"audience.hook_undecidable",
					"Only you can decide a permission prompt or a plan: share it for others to see, without canDecide.",
				),
			),
		SpaceErasing: unauthorized,
		SpacePaused: paused,
	}),
);

/** The workspace's store, read by the caller. */
const workspaceOf = Effect.fnUntraced(function* (caller: Caller) {
	return (yield* Spaces).workspace(caller.space, readerOf(caller));
});

const noGroup = (id: string) => refusal(404, "not_found", `No group ${id}.`);

/**
 * A change to the workspace's groups, for a caller whose role lets them manage them
 * (`mayManageGroups`); anyone else is refused with 403 `groups.not_allowed`, and the store never
 * hears of it. It is a group operation's last extra argument to `Effect.fn`, which hands it the
 * operation's effect and then the operation's own arguments: the change, and then its caller.
 */
const managing = <A, E, R>(
	change: Effect.Effect<A, E, R>,
	caller: Caller,
): Effect.Effect<A | Refusal<403>, E, R> =>
	mayManageGroups(caller.role)
		? change
		: Effect.succeed(
				refusal(403, "groups.not_allowed", "Only the workspace's owners and admins manage groups."),
			);

/** Every group in the caller's workspace, by name, with the people in it: anyone may list them. */
export const listGroups = Effect.fn("Inbox.listGroups")(function* (caller: Caller) {
	const groups = yield* (yield* workspaceOf(caller)).listGroups();

	return answer(200, { groups: [...groups] });
});

/**
 * Makes a group with no one in it. One past the most a workspace may hold
 * (`MAX_GROUPS_PER_WORKSPACE`) is refused with 422 `groups.workspace_full`, and makes nothing.
 */
export const createGroup = Effect.fn("Inbox.createGroup")(
	function* (caller: Caller, name: string) {
		return answer(201, yield* (yield* workspaceOf(caller)).createGroup(name));
	},
	Effect.catchTag("WorkspaceGroupsFull", () =>
		Effect.succeed(
			refusal(
				422,
				"groups.workspace_full",
				`This workspace has ${MAX_GROUPS_PER_WORKSPACE} groups, the most it may hold.`,
			),
		),
	),
	managing,
);

export const renameGroup = Effect.fn("Inbox.renameGroup")(function* (
	caller: Caller,
	id: string,
	name: string,
) {
	const renamed = yield* (yield* workspaceOf(caller)).renameGroup(id, name);

	return renamed === null ? noGroup(id) : answer(200, renamed);
}, managing);

/**
 * Removes a group: the workspace's store closes the sockets of everyone who was in it. A delete, so
 * only on a recent sign-in (`freshly`).
 */
export const removeGroup = Effect.fn("Inbox.removeGroup")(
	function* (caller: Caller, id: string) {
		const removed = yield* (yield* workspaceOf(caller)).removeGroup(id);

		return removed ? answer(204, undefined) : noGroup(id);
	},
	freshly("remove a group"),
	managing,
);

/**
 * Sets who is in a group: the workspace's store closes the sockets of the people it moved. One
 * that would put anyone in more than `MAX_GROUPS_PER_PERSON` groups is refused with 422
 * `groups.too_many`, naming them, and changes nothing. Who is in a group is who holds what the
 * asks shared with it grant, so only on a recent sign-in (`freshly`).
 */
export const setMembers = Effect.fn("Inbox.setMembers")(
	function* (caller: Caller, id: string, members: ReadonlyArray<string>) {
		const set = yield* (yield* workspaceOf(caller)).setMembers(id, members);

		return set === null ? noGroup(id) : answer(200, set);
	},
	Effect.catchTag("TooManyGroups", (error) =>
		Effect.succeed(
			refusal(
				422,
				"groups.too_many",
				`These people are already in ${MAX_GROUPS_PER_PERSON} groups: ${error.people.join(", ")}.`,
			),
		),
	),
	freshly("change who is in a group"),
	managing,
);

/**
 * Whether a call to a store failed by the store's own answer: a failure it gave, or a defect it
 * returned, never a call it didn't answer (`SpaceUnreachable`), nor one given up on.
 */
const refusedBy = (cause: Cause.Cause<unknown>) => {
	if (Option.isSome(Cause.findErrorOption(cause))) {
		return true;
	}

	const defect = Cause.findDefect(cause);

	// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
	return Result.isSuccess(defect) && !(defect.success instanceof SpaceUnreachable);
};

const tooLarge = () =>
	refusal(
		413,
		"upload.too_large",
		`Images may be up to ${IMAGE_MAX_BYTES} bytes and videos up to ${VIDEO_MAX_BYTES} bytes.`,
	);

/** What the sender of a file that took too long is told: its URL is spent, so it needs another. */
const TOO_SLOW = `The file took too long to arrive: each ${PART_BYTES / 1024 / 1024} MB of it may take ${MAX_BODY_MS / 1000} seconds. Ask for a new upload URL, then send the file again.`;

/**
 * Stores an image or video against an upload ticket. The store is named by its ref, as the upload
 * URL does: a person's store, which issued the ticket. A ref this core did not mint, or the
 * workspace's, which takes no uploads, is no upload. A body refused before it is read is let go,
 * so the stream the edge is sending it from ends instead of hanging. A file put whose store then
 * answers that it won't record it, as one erased while the bytes came, is deleted: no store would
 * ever list it, nor any erasure find it. One whose store never answered (`SpaceUnreachable`) is
 * kept, as the store may have recorded it before it was reset: recording it is tried again then,
 * and answers the receipt if it was.
 */
export const storeUpload = Effect.fn("Inbox.storeUpload")(
	function* (input: {
		readonly storeRef: string;
		readonly token: string;
		readonly contentType: string;
		readonly length: number;
		readonly body: ReadableStream<Uint8Array> | null;
	}) {
		const { length, body } = input;
		let handed = false;

		yield* Effect.addFinalizer(() =>
			handed || body === null ? Effect.void : Effect.promise(() => body.cancel().catch(() => {})),
		);

		const spaces = yield* Spaces;
		const files = yield* Files;
		const found = spaces.byRef(input.storeRef);

		if (Option.isNone(found) || found.value.kind !== "person") {
			return yield* noUpload();
		}

		const space = found.value.client;

		if (!Number.isSafeInteger(length) || length <= 0 || body === null) {
			return refusal(422, "upload.length_required", "Send the file with a Content-Length.");
		}

		// Refused before the ticket is claimed, by the type the sender declares, so it stays good
		// for a file that fits.
		if (length > uploadMaxBytes(input.contentType)) {
			return tooLarge();
		}

		const claimed = yield* space.claimUpload(input.token, input.contentType);

		if (length > claimed.maxBytes) {
			return tooLarge();
		}

		handed = true;
		const key = fileKey(input.storeRef, claimed.uploadId);
		yield* files.put(key, body, length, claimed);

		const completed = yield* space
			.completeUpload(claimed.uploadId, length)
			.pipe(Effect.onError((cause) => (refusedBy(cause) ? files.delete(key) : Effect.void)));

		return answer(201, completed);
	},
	// The body is let go as the upload's scope closes, before its refusal is answered.
	Effect.scoped,
	Effect.catchTags({
		UploadNotFound: noUpload,
		UploadExpired: () =>
			Effect.succeed(
				refusal(410, "upload.expired", "This upload URL has expired or was already used."),
			),
		UploadRejected: (error) => Effect.succeed(refusal(422, "upload.rejected", error.reason)),
		UploadIncomplete: () =>
			Effect.succeed(
				refusal(
					422,
					"upload.incomplete",
					"The file ended before, or ran past, its Content-Length.",
				),
			),
		// The code a file that didn't all arrive has: its words say which it was.
		UploadTooSlow: () => Effect.succeed(refusal(422, "upload.incomplete", TOO_SLOW)),
	}),
);

/** An upgrade the core refuses, at `status`, with the contract's words for why. */
const refused = (status: number, why: Readonly<Problem>) => Response.json(why, { status });

/**
 * Hands an inbox's WebSocket upgrade, at `CORE_EVENTS_PATH` with its ticket, to the store the
 * ticket names by ref, with the ticket's secret. The store spends it itself, keeps who it was issued
 * to with the socket, and answers with itself as they see it; it refuses a secret it did not issue,
 * as the core refuses a ticket it can't read or that names no store of its own, each alike
 * (`TICKET_REFUSED`). Nothing else reaches a store from outside.
 */
export const connect = Effect.fn("Inbox.connect")(function* (request: Request) {
	if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
		return refused(426, UPGRADE_REQUIRED);
	}

	const url = new URL(request.url);

	if (url.pathname !== CORE_EVENTS_PATH) {
		return refused(404, NO_ROUTE);
	}

	const spaces = yield* Spaces;
	const ticket = ticketParts(url.searchParams.get("ticket") ?? "");

	if (ticket === undefined || Option.isNone(spaces.byRef(ticket.ref))) {
		return refused(401, TICKET_REFUSED);
	}

	return yield* spaces.connect(ticket.ref, ticket.secret, request);
});

/**
 * Answers once the workspace's store answers and the core can reach its people's stores, making no
 * person's store and registering no one: what a host waits on before a new core's first call.
 */
export const ready = Effect.fn("Inbox.ready")(function* (space: string) {
	yield* (yield* Spaces).ready(space);
});

/**
 * The edge in front of a workspace is at `build` (`CoreCalls.edgeBuild`): its own store meets it, and
 * tells each of its inbox sockets that heard an earlier build. Every inbox follows the workspace's
 * feed, so no person's store is reached.
 */
export const edgeBuild = Effect.fn("Inbox.edgeBuild")(function* (space: string, build: string) {
	yield* (yield* Spaces).workspace(space, NO_READER).edgeBuild(build);
});

/**
 * Deletes everything a workspace holds, every person's store and its own, each with its files,
 * before the workspace's store and its registry of people go. A picture kept for someone the
 * registry doesn't hold, who has no store, isn't reached: their removal takes it. Running it again
 * finishes what a failed run left, wherever it stopped, as the registry stays until the last.
 */
export const erase = Effect.fn("Inbox.erase")(function* (space: string) {
	const spaces = yield* Spaces;
	const files = yield* Files;
	yield* spaces.erase(space, (ref) => files.erase(ref));
});

/**
 * Removes a person from a workspace, erasing everything their agents raised there, their store and
 * its files, their picture, which they may have without a store, and what the workspace's store
 * holds of theirs, while their replies on other people's asks stay. Running it again finishes what a
 * failed run left; running it once it is done changes nothing. It goes by the number its host gives
 * it (`removal`), or one the workspace's store gives, and is `RemovalLate` where it came late
 * (`StoreAccess.removePerson`).
 */
export const removePerson = Effect.fn("Inbox.removePerson")(function* (
	space: string,
	person: string,
	removal?: number,
) {
	const spaces = yield* Spaces;
	const files = yield* Files;
	yield* spaces.removePerson(space, person, removal, (ref, number) => files.erase(ref, number));
});

/** A page that holds nothing, as a store being erased, or not yet made, answers a person's Your turn. */
const NOTHING: Paged<Ask> = { items: [], more: false };

/**
 * A person's Your turn in a space (`CoreCalls.attention`): every page of the open asks they read,
 * their own store's and those the workspace's shares with them, merged as their inbox merges them,
 * each held to the inbox's rule as of the stores' clock (`needsMe`, `wakesAt`). Someone the registry
 * doesn't hold, never registered or with their removal begun, or in a workspace being erased, has
 * none, and no store of theirs is reached: no hint of the workspace's shares reaches them, so an ask
 * they were answered would never be withdrawn. Their store is read without learning whose it is, and
 * one being erased holds nothing for them. The workspace's page is read whole or not at all
 * (`wholePage`): an ask left out would read as an ask gone.
 */
export const attention = Effect.fn("Inbox.attention")(function* (space: string, person: string) {
	const spaces = yield* Spaces;
	const reader: Me = { id: person, groups: [] };
	const workspace = spaces.workspace(space, reader);
	const none: YourTurn = { yours: [] };

	if (!(yield* workspace.holds(person))) {
		return none;
	}

	const own = spaces.person(space, person, reader, false);
	const now = yield* Clock.currentTimeMillis;
	const yours: Array<AskRef> = [];
	let wakes: number | undefined;
	let before: Position | null = null;

	// A page of their own store's open asks that begin before `at`, and of the workspace's shares.
	const ownAt = (at: Position | null) =>
		own
			.page("open", at, PAGE_SIZE, person)
			.pipe(Effect.catchTag("SpaceErasing", () => Effect.succeed(NOTHING)));

	const pagesAt = (at: Position | null) =>
		Effect.all([ownAt(at), workspace.wholePage("open", at, PAGE_SIZE, person)], {
			concurrency: "unbounded",
		});

	do {
		// Each page starts where the one before it ended.
		const pages: ReadonlyArray<Paged<Ask>> = yield* pagesAt(before);

		const merged: Merged<Ask> = mergeNewest(
			pages,
			(ask) => askPosition(ask, "open"),
			askKey,
			PAGE_SIZE,
		);

		for (const ask of merged.items) {
			if (needsMe(ask, now)) {
				yours.push({ owner: ask.owner, id: ask.id });
			}

			const at = wakesAt(ask, now);

			if (at !== undefined && (wakes === undefined || at < wakes)) {
				wakes = at;
			}
		}

		before = merged.next;
	} while (before !== null);

	const turn: YourTurn =
		wakes === undefined ? { yours } : { yours, wakes: new Date(wakes).toISOString() };

	return turn;
});

/** How many of a workspace's people's stores a host's words are said to at once. */
const TELLING = 16;

/**
 * The host's words on a space's people, at one `revision` (`CoreCalls.pause`): the workspace's store
 * keeps them, and then each person's store that there is takes its own. Every one is tried, so one that
 * can't be reached holds back no other, and then the call fails as it did. None is made, nor made to
 * learn whose it is: one being erased, with its person or its workspace, has no asks to pause, and one
 * that stopped as it registered takes the last word as it registers again.
 */
export const pause = Effect.fn("Inbox.pause")(function* (
	space: string,
	said: ReadonlyArray<PauseWord>,
	revision: number,
) {
	const spaces = yield* Spaces;
	const { tell, older } = yield* spaces.workspace(space, NO_READER).setPauses(said, revision);
	const words = new Map(said.map(({ person, pause: word }) => [person, word]));

	const told = yield* Effect.forEach(
		tell,
		(person) =>
			spaces
				.person(space, person, { id: person, groups: [] }, false)
				.setPause(words.get(person) ?? null, revision)
				.pipe(
					Effect.catchTag("SpaceErasing", () => Effect.void),
					Effect.exit,
				),
		{ concurrency: TELLING },
	);

	for (const exit of told) {
		yield* exit;
	}

	const taken: PausesTaken = { older };

	return taken;
});
