import {
	askKey,
	EVERYONE,
	groupPrincipal,
	peopleOf,
	permissionsOf,
	personPrincipal,
	principalsOf,
	readerPrincipals,
} from "@loopbacktools/contract";
import type {
	Actor,
	Ask,
	Audience,
	List,
	Position,
	Reply,
	ServerEvent,
} from "@loopbacktools/contract";
import { Effect, Option, Predicate } from "effect";
import { EVENTS } from "../../log/events.ts";
import { closedBy, epochOf, heardBy, marked } from "../domain/ask.ts";
import type { AskRecord, Marks } from "../domain/ask.ts";
import type { SocketEnd } from "../domain/ends.ts";
import {
	AskClosed,
	AskNotFound,
	AskOpen,
	HookUndecidable,
	SignInStale,
	SnoozeInvalid,
	SpaceErasing,
	SpacePaused,
	UploadNotFound,
} from "../domain/errors.ts";
import { mergeNewest } from "../domain/pages.ts";
import type { Paged } from "../domain/pages.ts";
import { marksFor, Reader } from "../domain/reader.ts";
import type { Sharee } from "../domain/reader.ts";
import { announce, askOwner, findAsk, markedFor, now, view } from "./asks.ts";
import { outboxDue, recordChanges } from "./events.ts";
import { attentionDue, peopleUnder } from "./attention.ts";
import { GroupStore, PeopleStore } from "./groups-store.ts";
import { relayChange, relayDue } from "./relay-queue.ts";
import { pauseInForce, tellShared } from "./paused-feed.ts";
import { roomReshared } from "./rooms.ts";
import { Host, Owners, SpaceUnreachable } from "./services.ts";
import type { LetGo, Mark, RelayedAsk } from "./services.ts";
import { SharedMarkStore, SharedStore } from "./shared-store.ts";
import type { Pointer } from "./shared-store.ts";
import { transaction } from "./storage.ts";
import { AskStore } from "./store.ts";

/**
 * An ask's audience: who its asker shares it with beyond themselves, and how the people it reaches
 * find it. The asker sets it in their own store, which relays each shared ask to the workspace's
 * store; there a pointer for each principal it reaches lists it, and the asker's store, fetched
 * from as the reader, says whether they may see it. A sharee reads it, replies to it, reads its
 * files and keeps their own snooze and archive of it through the workspace's store. See
 * docs/architecture.md, "An ask's audience".
 */

/**
 * The principals whose holders an audience lets give the ask a final answer, beside its owner, who
 * always may: the workspace, its groups and its people when it says `canDecide`, and no one when it
 * doesn't.
 */
const decidersOf = (audience: Audience): ReadonlySet<string> =>
	new Set(
		audience.canDecide
			? [
					...(audience.workspace ? [EVERYONE] : []),
					...audience.groups.map(groupPrincipal),
					...peopleOf(audience).map(personPrincipal),
				]
			: [],
	);

/** Whether two audiences let the same people give an ask a final answer. */
const sameDeciders = (before: Audience, after: Audience): boolean => {
	const was = decidersOf(before);
	const is = decidersOf(after);

	return was.size === is.size && [...was].every((principal) => is.has(principal));
};

/**
 * An audience as an ask keeps it: each group and each person once, in order, and never `owner`
 * among its people, as an owner is never their own sharee. `people` is left out when it names no
 * one, so an audience of no one person reads as it did before people.
 */
const keptAs = (audience: Audience, owner: string): Audience => {
	const people = [...new Set(peopleOf(audience))].filter((id) => id !== owner).toSorted();

	const kept: Audience = {
		workspace: audience.workspace,
		groups: [...new Set(audience.groups)].toSorted(),
		canDecide: audience.canDecide,
	};

	if (people.length > 0) {
		kept.people = people;
	}

	return kept;
};

/**
 * What each person `kept` names is stamped with (`AskRecord.audienceEpochs`): how many times they
 * had left the workspace as it was shared with them. One `found` named already keeps what it was
 * stamped with, as leaving someone in an audience shares nothing with them anew; one named anew is
 * stamped with the count the core read for them (`epochs`), 0 when it read none, as a core on older
 * code reads none.
 */
const stampsOf = (
	found: AskRecord,
	kept: Audience,
	epochs: Readonly<Record<string, number>>,
): Readonly<Record<string, number>> => {
	const named = peopleOf(found.audience);

	return Object.fromEntries(
		peopleOf(kept).map((person) => [
			person,
			named.includes(person) ? epochOf(found.audienceEpochs, person) : epochOf(epochs, person),
		]),
	);
};

/**
 * Inside a change's transaction: gives the ask `found` the audience `kept`, as `keptAs` keeps it,
 * each person it names stamped as `stampsOf` stamps them from `epochs`, and queues its relay with
 * the principals it no longer reaches, with its changes for the host's ask-events port, made by
 * `by` at `at`, each carrying the audience the ask now has and never what anyone was stamped with:
 * `shared` with the principals it now reaches that it didn't, then `unshared` with those it no
 * longer does, each only when there are some; and a change to `canDecide` alone, which moves no
 * principal, as `shared` with none. An audience set as it was records nothing. It sets the alarm
 * that sends the relay and hands the changes over, and answers the ask's record as it now stands.
 */
const writeAudience = Effect.fnUntraced(function* (
	found: AskRecord,
	kept: Audience,
	by: Actor,
	at: string,
	epochs: Readonly<Record<string, number>>,
) {
	const person = yield* askOwner;
	const reaches = principalsOf({ owner: person, audience: kept });
	const reached = new Set(reaches);
	const before = principalsOf({ owner: person, audience: found.audience });
	const added = reaches.filter((principal) => !before.includes(principal));
	const dropped = before.filter((principal) => !reached.has(principal));

	// Who may decide changed, and no one came or went: the record still hears of it.
	const decidesOnly =
		added.length === 0 && dropped.length === 0 && kept.canDecide !== found.audience.canDecide;

	const stamps = stampsOf(found, kept, epochs);
	yield* (yield* AskStore).setAudience(found.id, kept, stamps);
	const change = { at, askId: found.id, actor: by, audience: kept } as const;

	const changes = [
		...(added.length === 0 && !decidesOnly
			? []
			: [{ ...change, type: "shared" as const, principals: added }]),
		...(dropped.length === 0
			? []
			: [{ ...change, type: "unshared" as const, principals: dropped }]),
	];

	yield* recordChanges(changes);
	const shared: AskRecord = { ...found, audience: kept, audienceEpochs: stamps };

	if (yield* relayChange(shared, dropped)) {
		yield* relayDue;
	}

	if (changes.length > 0) {
		yield* outboxDue;
	}

	return shared;
});

/**
 * Sets who one of the store's person's asks is shared with, kept as `keptAs` keeps it, and records
 * and relays the change (`writeAudience`), made by `by`, in one transaction, each person it names
 * anew stamped with how many times they had left the workspace as the core read it (`epochs`),
 * before it called. Then it tells the person's own inboxes, and answers it as they read it. Only
 * the store's person shares (`ownerOnly`), so it is never anyone else's ask; `by` is them, and must
 * be the call's reader. The groups and the people are the core's to check before it calls, the
 * people as it reads their counts, so a removal that begins after that read leaves the share
 * stamped with the count they had until it began. An ask a hook opened, a permission prompt or a
 * plan's review, is shared only for others to see (`permissionsOf`): an audience with `canDecide`
 * on one fails `HookUndecidable`, writing nothing, as only the person decides what their Claude
 * Code does. Who may give an ask a final answer is authority over it: an audience that would change
 * it (`decidersOf`), set by someone whose sign-in the core found no longer recent enough
 * (`signedInRecently` false), fails `SignInStale`, writing nothing. One that changes only who sees
 * the ask, or leaves it as it was, is set whatever their sign-in.
 */
export const setAudience = Effect.fn("Space.setAudience")(function* (
	askId: string,
	audience: Audience,
	by: Actor,
	signedInRecently: boolean,
	epochs: Readonly<Record<string, number>> = {},
) {
	yield* marksFor(by.id);
	const kept = keptAs(audience, yield* askOwner);
	const at = yield* now;

	const { before, record } = yield* transaction(
		Effect.gen(function* () {
			const found = yield* findAsk(askId);

			if (found.hook !== null && kept.canDecide) {
				return yield* new HookUndecidable({ askId: found.id });
			}

			if (!signedInRecently && !sameDeciders(found.audience, kept)) {
				return yield* new SignInStale({ askId: found.id });
			}

			return { before: found.audience, record: yield* writeAudience(found, kept, by, at, epochs) };
		}),
	);

	// Whoever it took anything from has their sockets in its room closed, to be admitted anew.
	yield* roomReshared(record.id, before, record.audience);
	const ask = yield* view(record);
	yield* announce("ask.updated", ask, record);

	return yield* markedFor(ask, by.id);
});

/**
 * Takes `person`, who is leaving the workspace or has left it, out of the audience of each of the
 * asks named whose people include them and of which `still` holds, as it stands in the transaction
 * that takes them out. Each is kept and written as `setAudience` keeps and writes it, everyone else
 * keeping what they were stamped with, in a transaction of its own, by the store's person, whose
 * ask it is and who is the change's actor, named as their agent was when it raised the ask, as
 * every change of theirs not made in person is: an `unshared` change of the leaver's principal
 * alone, and the relay that drops their pointer. Then the store's person's own inboxes hear it.
 * Taking someone out never needs a recent sign-in, whatever they could do with the ask, and is done
 * while the store is paused too, as it moves nothing an agent follows. An ask the store doesn't
 * hold, or whose audience no longer names them, is left as it is, so it is safe to run again.
 */
const takeOut = Effect.fnUntraced(function* (
	person: string,
	askIds: ReadonlyArray<string>,
	still: (found: AskRecord) => boolean,
) {
	const owner = yield* askOwner;
	const store = yield* AskStore;

	for (const askId of new Set(askIds)) {
		const at = yield* now;

		const taken = yield* transaction(
			Effect.gen(function* () {
				const found = yield* store.find(askId);

				if (
					Option.isNone(found) ||
					!peopleOf(found.value.audience).includes(person) ||
					!still(found.value)
				) {
					return undefined;
				}

				const { audience } = found.value;
				const people = peopleOf(audience).filter((id) => id !== person);

				const record = yield* writeAudience(
					found.value,
					keptAs({ ...audience, people }, owner),
					found.value.raisedBy,
					at,
					{},
				);

				return { before: audience, record };
			}),
		);

		if (taken !== undefined) {
			const { before, record } = taken;
			// They have their sockets in its room closed, and are refused if they come back.
			yield* roomReshared(record.id, before, record.audience);
			yield* announce("ask.updated", yield* view(record), record);
		}
	}

	return null;
});

/**
 * Takes `person`, whose removal from the workspace has begun, out of the audience of each of the
 * asks named whose people include them (`takeOut`), as `Spaces.removePerson` asks, naming the asks
 * the workspace's store points them at, but only from an ask that stamps them below `epoch`, the
 * count of departures the removal began at (`beginRemoval`): a share made before it. One made with
 * them since, once the removal was done and they had come back, is stamped with that count or
 * above, and stands, however late the call lands. Safe to run again.
 */
export const removeSharee = Effect.fn("Space.removeSharee")(function* (
	person: string,
	askIds: ReadonlyArray<string>,
	epoch: number,
) {
	return yield* takeOut(person, askIds, (found) => epochOf(found.audienceEpochs, person) < epoch);
});

/**
 * Lets `person` go from the asks of a relayed batch the workspace's store set no pointer of theirs
 * for, as they are being removed or were shared each before they last left (`relayJob`), taking
 * them out as `removeSharee` does (`takeOut`), but only from an ask that still stamps them as the
 * batch carried it (`stamped`, by ask id): one its owner unshared and shared with them again since,
 * as the owner may while the batch is sent, is a share made anew, and stands. Safe to run again.
 */
export const letGo = Effect.fn("Space.letGo")(function* (
	person: string,
	stamped: ReadonlyMap<string, number>,
) {
	return yield* takeOut(
		person,
		[...stamped.keys()],
		(found) => epochOf(found.audienceEpochs, person) === stamped.get(found.id),
	);
});

/**
 * Moves the pointers of the person's asks named, each to where it now stands, as its store relayed
 * it: one for each principal it reaches, its owner's own aside, whose own feed has it, a group the
 * workspace no longer has aside, whose pointers went with it and no one holds, a person whose
 * removal from the workspace has begun aside, whose pointers go as it ends, and a person it was
 * shared with before they last left aside, whose stamp in it isn't how many times they have left
 * now (`departures`), as that share is never theirs again, whoever joins by their id; and none for
 * each it was dropped from that it no longer reaches, as a share undone and done again before the
 * relay ran must keep its pointer. Only the person's own store relays their asks, as them. Refused
 * as `SpaceErasing` once the workspace's erasure has begun, or the person's removal, writing
 * nothing: a removed person's relay keeps its rows until their store is erased. The check and every
 * pointer the batch moves are one transaction, which nothing else in the store interleaves with, so
 * a removal that begins as a batch lands finds it all written or none of it; a batch that fails
 * partway writes nothing.
 *
 * A head is taken only from a read numbered at or above the latest of its ask's taken before
 * (`RelayedAsk.head.version`, `SharedStore.versions`), whose number it then keeps, in the same
 * transaction: one numbered below it, as a batch whose wait ran out before it landed, after the
 * batch sent in its place, moves nothing, tells no one and names no one, and is answered as taken,
 * so its relay, if it still waits, forgets it. One of the same number is the same batch tried again,
 * and is taken again, so its answer names whom to let go as the first did.
 *
 * Then it tells the workspace sockets of the people each reaches (`tellSharees`): those who may see
 * it hear it changed, and those it was dropped from who no longer may see it hear it is gone. It
 * answers each person named whom it set no pointer for, being removed or shared it before they last
 * left, with the asks of the batch that name them so, for the relay to let them go from those asks'
 * audiences, as their removal does (`letGo`).
 */
export const applyShares = Effect.fn("Space.applyShares")(function* (
	person: string,
	asks: ReadonlyArray<RelayedAsk>,
) {
	const reader = yield* Reader;

	if (reader.id !== person) {
		return yield* Effect.die(
			new Error(
				`Only a person's own store relays their asks: ${JSON.stringify(reader.id)} relayed ${JSON.stringify(person)}'s.`,
			),
		);
	}

	const registry = yield* PeopleStore;
	const shared = yield* SharedStore;

	const moved = yield* transaction(
		Effect.gen(function* () {
			if ((yield* registry.erasing) || (yield* registry.removing(person))) {
				return yield* new SpaceErasing();
			}

			// One read for the latest read of each ask a head was taken from: a head read before it is
			// passed over.
			const kept = yield* shared.versions(
				person,
				asks.map(({ head }) => head.id),
			);

			const behind = ({ head }: RelayedAsk) => head.version < (kept.get(head.id) ?? 0);

			// One read for every group the batch names: those removed since an ask was shared with them.
			const gone = new Set(
				(yield* (yield* GroupStore).unknown([
					...new Set(asks.flatMap(({ head }) => head.audience.groups)),
				])).map(groupPrincipal),
			);

			// And two for every person it names: those whose removal has begun since, as it was relayed,
			// and how many times each has left the workspace.
			const sharees = [...new Set(asks.flatMap(({ head }) => peopleOf(head.audience)))];
			const leaving = new Set(yield* registry.leaving(sharees));
			const epochs = yield* registry.epochs(sharees);
			const toLetGo = new Map<string, Array<string>>();

			const told: Array<{
				relayed: RelayedAsk;
				reached: Array<string>;
				/** Those reached whose pointer this batch made, moved or let decide anew. */
				repointed: Array<string>;
				lost: Array<string>;
				/** Those lost that held a pointer: a share undone before it was relayed reached no one. */
				left: Array<string>;
			}> = [];

			for (const relayed of asks) {
				const { head, dropped } = relayed;

				if (head.owner !== person) {
					return yield* Effect.die(
						new Error(
							`${JSON.stringify(person)} relayed an ask of ${JSON.stringify(head.owner)}'s.`,
						),
					);
				}

				if (behind(relayed)) {
					continue;
				}

				const createdAt = Date.parse(head.createdAt);
				const closedAt = head.closedAt === null ? null : Date.parse(head.closedAt);
				const own = personPrincipal(head.owner);
				const stamps = head.epochs ?? {};

				// Whether it was shared with them since they last left.
				const since = (sharee: string) => epochOf(epochs, sharee) === epochOf(stamps, sharee);

				// Whom it names that its pointers leave out: those being removed, and those it was shared
				// with before they last left.
				const unpointed = peopleOf(head.audience).filter(
					(sharee) => leaving.has(sharee) || !since(sharee),
				);

				const skipped = new Set(unpointed.map(personPrincipal));

				for (const sharee of unpointed) {
					const ids = toLetGo.get(sharee);

					if (ids === undefined) {
						toLetGo.set(sharee, [head.id]);
					} else {
						ids.push(head.id);
					}
				}

				const reached = principalsOf({ owner: head.owner, audience: head.audience }).filter(
					(principal) => principal !== own && !gone.has(principal) && !skipped.has(principal),
				);

				// Those whose pointer it made, moved or let decide anew: their Your turn moved, whatever the
				// relay says its changes were.
				const repointed: Array<string> = [];

				for (const principal of reached) {
					const changed = yield* shared.set({
						principal,
						askId: head.id,
						owner: head.owner,
						createdAt,
						closedAt,
						canDecide: head.audience.canDecide,
					});

					if (changed) {
						repointed.push(principal);
					}
				}

				const lost = [...new Set(dropped)].filter(
					(principal) => principal !== own && !reached.includes(principal),
				);

				const left: Array<string> = [];

				for (const principal of lost) {
					if (yield* shared.drop(principal, head.id, head.owner, createdAt, closedAt)) {
						left.push(principal);
					}
				}

				told.push({ relayed, reached, repointed, lost, left });
			}

			yield* shared.took(
				person,
				told.map(({ relayed: { head } }) => [head.id, head.version] as const),
			);

			// Everyone each ask reaches, and everyone it no longer does, may have a new Your turn: its
			// owner's store made its owner due as the change was made. A relay that only tells of an
			// agent following hints no one it still reached as it did, but those whose pointer it made,
			// moved or let decide anew, as after a relay row dropped for good, are hinted all the same.
			yield* attentionDue(
				yield* peopleUnder(
					told.flatMap(({ relayed, reached, repointed, left }) =>
						relayed.turns === false ? [...repointed, ...left] : [...reached, ...left],
					),
				),
			);

			const unshared: ReadonlyArray<LetGo> = [...toLetGo].map(([sharee, ids]) => ({
				person: sharee,
				asks: ids,
			}));

			return { told, unshared };
		}),
	);

	for (const { relayed, reached, lost } of moved.told) {
		yield* tellSharees(relayed, reached, lost);
	}

	// Shared or unshared before its person's pause, and relayed after it: whom it reaches now hear of
	// the pause, and whom it no longer does that there is none.
	if ((yield* pauseInForce(person)) !== null) {
		const reached = yield* (yield* SharedStore).reaching([person]);
		const touched = moved.told.flatMap((one) => [...one.reached, ...one.left]);
		yield* tellShared(person, [...new Set(touched)], reached.get(person) ?? []);
	}

	return moved.unshared;
});

/**
 * Tells the workspace sockets of the people a relayed ask reaches where it now stands. One sent
 * whole goes as `ask.updated` to each socket under the principals it reaches (`reached`) whose
 * reader may see it, each as that reader reads it (`heardBy`): with what they may do with it, by
 * whether a hook opened it and whether no agent hears a question back on it, as its head says, the
 * ask as the relay read it as its owner, and with their own marks on it (`shared_marks`). One sent
 * by its head alone (RV-24) is too large for a frame: its readers see the change on their next page.
 * Whole or not, each socket under a principal it was dropped from (`lost`) whose reader may no
 * longer see it hears `ask.removed`, which names it by its owner and id and needs only its head. Its
 * owner hears neither here: they may always see it, and their own feed tells them of their ask.
 */
const tellSharees = Effect.fnUntraced(function* (
	{ head, ask }: RelayedAsk,
	reached: ReadonlyArray<string>,
	lost: ReadonlyArray<string>,
) {
	const host = yield* Host;

	if (ask !== null && reached.length > 0) {
		const marks = yield* (yield* SharedMarkStore).on({ id: head.id, owner: head.owner });
		const heard = heardBy("ask.updated", ask, head, (reader) => marks.get(reader));
		yield* host.broadcast(reached, (reader) =>
			reader.id === head.owner ? undefined : heard(reader),
		);
	}

	if (lost.length > 0) {
		const removed: ServerEvent = { type: "ask.removed", askId: head.id, owner: head.owner };
		yield* host.broadcast(lost, (reader) =>
			permissionsOf(head, reader).see ? undefined : removed,
		);
	}
});

/**
 * Whether `owner`, as a caller names them, is someone the workspace's registry holds, a person
 * whose store has taken a call, and not someone being removed. Their store is the one `Owners` may
 * reach. Any other name, an empty one among them, is no owner: reaching it would make a store,
 * which would register itself as it learned its name.
 */
const registered = (owner: string) =>
	Effect.gen(function* () {
		return yield* (yield* PeopleStore).has(owner);
	});

/**
 * Whether the call's reader may reach other people's asks as a sharee: refused as `SpaceErasing`
 * once the workspace's erasure has begun, or the reader's removal. Every sharee path checks it
 * before it reaches an owner's store: a read, a reply and a file, which the core answers 401; a
 * mark, which it answers as no ask; and a page, which shares the reader nothing. The registry isn't
 * asked whether it holds the reader: someone who has never called their own store isn't in it, and
 * still reads what is shared with them. Once a removal is done, a call by the same id is someone
 * joining, whom only the gate keeps out.
 */
const readerAllowed = Effect.gen(function* () {
	const registry = yield* PeopleStore;
	const reader = yield* Reader;

	if ((yield* registry.erasing) || (yield* registry.removing(reader.id))) {
		return yield* new SpaceErasing();
	}
});

/**
 * Whether the call's reader still stands in the workspace: answers null, or refuses as
 * `SpaceErasing` once the workspace's erasure has begun, or the reader's removal. The core asks it
 * before it has an owner's own store issue them a pass onto the room of a thread of theirs, as that
 * store knows nothing of the workspace's erasure until it is erased, and a sharee's pass is
 * refused at once (`roomTicketTheirs`). Safe to run twice.
 */
export const readerStands = Effect.fn("Space.readerStands")(function* () {
	yield* readerAllowed;

	return null;
});

/**
 * The call's reader as the workspace's store reaches an owner's store for them (`Owners`): in the
 * groups it found them in, and at how many times they have left the workspace now (`departures`),
 * read here, whichever path reaches the owner's store, a call or an inbox socket's first frame.
 */
const asSharee = Effect.gen(function* () {
	const { id, groups } = yield* Reader;
	const epochs = yield* (yield* PeopleStore).epochs([id]);
	const sharee: Sharee = { id, groups, epoch: epochOf(epochs, id) };

	return sharee;
});

/** The ask as the person `reader` names reads it, with their marks on it from `shared_marks`. */
const theirMarks = Effect.fnUntraced(function* (ask: Ask, reader: string) {
	const ref = { id: ask.id, owner: ask.owner };
	const marks = yield* (yield* SharedMarkStore).of(reader, [ref]);

	return marked(ask, marks.get(askKey(ref)));
});

/**
 * Another person's ask, read from their store as the call's reader, whose groups it holds: one they
 * may not see is no ask, as is one of someone the workspace's registry doesn't hold
 * (`registered`), whose store is never reached. It carries the reader's own marks. Refused as
 * `SpaceErasing` once the workspace's erasure has begun, or the reader's removal
 * (`readerAllowed`). Safe to run twice. So do `replyTheirs`, `fileTheirs` and `markShared` refuse
 * such a reader, and an owner the registry doesn't hold.
 */
export const readTheirs = Effect.fn("Space.readTheirs")(function* (owner: string, askId: string) {
	yield* readerAllowed;

	if (!(yield* registered(owner))) {
		return yield* new AskNotFound({ askId });
	}

	const reader = yield* asSharee;
	const ask = yield* (yield* Owners).of(owner, reader).get(askId);

	return yield* theirMarks(ask, reader.id);
});

/**
 * A pass onto the room of another person's thread for the call's reader, by the name they go by
 * there, at the rate the room holds their presence to (`hz`) and until their socket ends (`until`),
 * issued by its owner's store, which
 * reads them in the groups this store found them in and at how many times they have left the
 * workspace (`asSharee`), as `readTheirs` does: one they may not see is no thread (`AskNotFound`),
 * as is one of someone the workspace's registry doesn't hold (`registered`), and a closed one has
 * no room (`AskClosed`), as its owner is told. So is one this store holds no pointer to under any
 * principal of the reader's, open or closed: their owner's store reads its audience, but the room
 * sockets of someone whose groups change, or who is removed, are closed by this store's pointers
 * (`leaveRoomsOf`), so a socket is opened only onto a room they can be found in, and a pointer
 * there once the thread closed leaves its owner's store to say it is closed to someone who may see
 * it. A sharee waits out the relay, as their inbox doesn't list the thread until it lands. Refused
 * as `SpaceErasing` once the workspace's erasure has begun, or the reader's removal
 * (`readerAllowed`). Not safe to run twice: a second run issues another.
 */
export const roomTicketTheirs = Effect.fn("Space.roomTicketTheirs")(function* (
	owner: string,
	askId: string,
	name: string,
	hz: number,
	until?: SocketEnd,
) {
	yield* readerAllowed;

	if (!(yield* registered(owner))) {
		return yield* new AskNotFound({ askId });
	}

	const reader = yield* asSharee;

	if (!(yield* (yield* SharedStore).pointsAt(readerPrincipals(reader), { owner, id: askId }))) {
		return yield* new AskNotFound({ askId });
	}

	return yield* (yield* Owners).of(owner, reader).roomTicket(askId, name, hz, until);
});

/**
 * The call's reader replies to another person's ask in its owner's store, which holds the reply to
 * the ask's audience (`allows`) and to whose turn it is. `by` is the reader. It answers the ask
 * with the reader's own marks. Not safe to run twice, as no reply is.
 */
export const replyTheirs = Effect.fn("Space.replyTheirs")(function* (
	owner: string,
	askId: string,
	answer: Reply,
	by: Actor,
) {
	yield* marksFor(by.id);
	yield* readerAllowed;

	if (!(yield* registered(owner))) {
		return yield* new AskNotFound({ askId });
	}

	const reader = yield* asSharee;
	const ask = yield* (yield* Owners).of(owner, reader).reply(askId, answer, by);

	return yield* theirMarks(ask, reader.id);
});

/**
 * An upload in another person's store, for the call's reader: its type and size, if they may see an
 * ask there that shows it. The core reads its file under the owner's store's ref. Safe to run
 * twice.
 */
export const fileTheirs = Effect.fn("Space.fileTheirs")(function* (
	owner: string,
	uploadId: string,
) {
	yield* readerAllowed;

	if (!(yield* registered(owner))) {
		return yield* new UploadNotFound();
	}

	return yield* (yield* Owners).of(owner, yield* asSharee).findUpload(uploadId);
});

/**
 * The call's reader snoozes, wakes, archives or unarchives an ask in another person's store, for
 * themselves alone: kept in the workspace's store (`shared_marks`), beside the pointers its pages
 * scan, so a page leaves out what they archived without asking the owner. The ask is read from its
 * owner as the reader first: one they may not see is no ask, a snooze needs it open and an archive
 * closed. Their workspace sockets hear it once their marks changed. It answers the ask as they read
 * it. One whose owner's asks are paused is refused as `SpacePaused`. Refused as `SpaceErasing` once
 * the workspace's erasure has begun, or the reader's removal, writing nothing. The owner's store is read with this store open to other calls, so a removal,
 * the owner's or the reader's, may begin meanwhile: both checks are made again in the transaction
 * that writes the mark, and a removed owner's ask is no ask. Safe to run twice, as a person's own
 * marks are.
 */
export const markShared = Effect.fn("Space.markShared")(function* (
	owner: string,
	askId: string,
	mark: Mark,
) {
	const reader = yield* Reader;

	// Whether the mark may be written: the workspace not being erased, the reader not being removed,
	// and the owner someone whose store may be reached.
	const allowed = Effect.gen(function* () {
		yield* readerAllowed;

		if (!(yield* registered(owner))) {
			return yield* new AskNotFound({ askId });
		}
	});

	yield* allowed;
	const marks = yield* SharedMarkStore;
	const theirs = (yield* Owners).of(owner, yield* asSharee);
	const ask = yield* theirs.get(askId);

	// Nothing moves on a paused ask, a sharee's own snooze or archive of it among it.
	if (yield* theirs.pausedOn(askId)) {
		return yield* new SpacePaused({ pause: null });
	}

	const ref = { id: ask.id, owner: ask.owner };
	const at = yield* now;

	if (mark === "archive" && ask.status !== "closed") {
		return yield* new AskOpen({ askId: ask.id });
	}

	let snoozed = "";

	if (Predicate.isObjectOrArray(mark)) {
		if (ask.status === "closed") {
			return yield* new AskClosed({
				askId: ask.id,
				kind: ask.kind,
				closedBy: closedBy(ask.thread),
			});
		}

		const wakes = Date.parse(mark.snooze);

		if (Number.isNaN(wakes) || wakes <= Date.parse(at)) {
			return yield* new SnoozeInvalid({ reason: "Snooze it until a time in the future." });
		}

		snoozed = new Date(wakes).toISOString();
	}

	const changed = yield* transaction(
		Effect.gen(function* () {
			yield* allowed;

			if (mark === "unarchive") {
				return yield* marks.unarchive(reader.id, ref);
			}

			if (mark === "archive") {
				return yield* marks.archive(reader.id, ref, at);
			}

			const moved =
				mark === "wake"
					? yield* marks.wake(reader.id, ref)
					: yield* marks.snooze(reader.id, ref, snoozed);

			// Their Your turn loses it until it wakes, or has it again. Archive and unarchive touch
			// only closed asks, which need no one.
			if (moved) {
				yield* attentionDue([reader.id]);
			}

			return moved;
		}),
	);

	const shown = yield* theirMarks(ask, reader.id);

	if (changed) {
		yield* (yield* Host).tell(reader.id, { type: "ask.updated", ask: shown });
	}

	return shown;
});

/**
 * Logs why an owner's shared asks are left out of `reader`'s page, `cause` being what the read of
 * them from their store died of: a store that never answered (`SpaceUnreachable`) as a warning,
 * since it passes, as a store reset by a deploy answers again within moments; anything else as an
 * error.
 */
const leftOut = (cause: unknown, owner: string, reader: string) => {
	const ids = { "loopback.owner.id": owner, "loopback.reader.id": reader };

	// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
	return cause instanceof SpaceUnreachable
		? Effect.logWarning(
				"A person's store didn't answer for a page, so it leaves their shared asks out",
				cause,
			).pipe(Effect.annotateLogs({ event: EVENTS.sharedAsksUnreachable, ...ids }))
		: Effect.logError(
				"A person's shared asks couldn't be read for a page, so it leaves them out",
				cause,
			).pipe(Effect.annotateLogs({ event: EVENTS.sharedAsksUnreadable, ...ids }));
};

/** One item of the workspace's page as it is merged: a pointer to a shared ask. */
interface Listed {
	readonly position: Position;
	readonly key: string;
	readonly pointer: Pointer;
}

/**
 * The workspace's page of a list for its reader: the asks shared with the reader, newest first.
 * They are one scan of the pointers for each principal the reader holds (`readerPrincipals`): the
 * pointers of asks shared with them by name, the workspace and each of their groups, each a page
 * within RB-I1's bound, leaving out the reader's own asks, which their own feed has, and, on the
 * closed list, those they archived, merged so each ask is kept once (`askKey`). Then each owner's
 * asks it names are read from that owner's store, all owners at once, as the reader: one a stale
 * pointer names, which the owner no longer shows them or which has moved on from this list, is left
 * out, and the page keeps the merge's cursor, so it may come back short (RV-14). An owner whose
 * store fails as it is read has their asks left out the same way, the failure logged (`leftOut`),
 * so one store never fails everyone's page, nor the inbox sockets it opens. So does an owner the
 * registry doesn't hold, or whose removal has begun (`PeopleStore.has`): their store is never
 * called, as calling it would make it learn its name and join the registry again. Each shared ask
 * carries the reader's own marks, when the call names them. A reader whose removal has begun, or in
 * a workspace whose erasure has, is shared nothing: their page is empty, and no owner's store is
 * read for it (`readerAllowed`).
 */
const pageOfShares = (whole: boolean) =>
	Effect.fn(whole ? "Space.wholePage" : "Space.sharedPage")(function* (
		list: List,
		before: Position | null,
		limit: number,
		reader?: string,
	) {
		const me = yield* Reader;
		const person = yield* marksFor(reader);

		if (yield* Effect.isFailure(readerAllowed)) {
			const none: Paged<Ask> = { items: [], more: false };

			return none;
		}

		const pointers = yield* SharedStore;

		const scans = yield* Effect.forEach(readerPrincipals(me), (principal) =>
			pointers.scan(principal, list, before, limit, me.id),
		);

		const sources: Array<Paged<Listed>> = scans.map((scanned) => ({
			...scanned,
			items: scanned.items.map((pointer) => ({
				position: { at: pointer.at, id: pointer.askId },
				key: askKey({ id: pointer.askId, owner: pointer.owner }),
				pointer,
			})),
		}));

		const merged = mergeNewest(
			sources,
			(item) => item.position,
			(item) => item.key,
			limit,
		);

		const byOwner = new Map<string, Array<string>>();

		for (const item of merged.items) {
			const ids = byOwner.get(item.pointer.owner);

			if (ids === undefined) {
				byOwner.set(item.pointer.owner, [item.pointer.askId]);
			} else {
				ids.push(item.pointer.askId);
			}
		}

		const owners = yield* Owners;
		const registry = yield* PeopleStore;
		const sharee = yield* asSharee;
		// A pointer to the ask of someone no longer here, left by a batch that landed as they were
		// removed, is left out unread.
		const reachable: Array<[string, Array<string>]> = [];

		for (const [owner, ids] of byOwner) {
			if (yield* registry.has(owner)) {
				reachable.push([owner, ids]);
			}
		}

		// An owner's store that fails leaves their asks out of the page, as a stale pointer's are: the
		// rest of it, the reader's inbox among them, is never held up by one store. A whole page fails
		// instead, as a store that didn't answer fails a call.
		const fetched = yield* Effect.forEach(
			reachable,
			([owner, ids]) => {
				const read = owners.of(owner, sharee).findMany(ids);

				return whole
					? read
					: read.pipe(Effect.catchDefect((defect) => Effect.as(leftOut(defect, owner, me.id), [])));
			},
			{ concurrency: "unbounded" },
		);

		const found = new Map(fetched.flat().map((ask) => [askKey(ask), ask]));

		const marks =
			person === undefined
				? new Map<string, Marks>()
				: yield* (yield* SharedMarkStore).of(
						person,
						merged.items.map((item) => ({ id: item.pointer.askId, owner: item.pointer.owner })),
					);

		const items = merged.items.flatMap((item) => {
			const ask = found.get(item.key);

			if (ask === undefined || (ask.status === "closed") !== (list === "recent")) {
				return [];
			}

			return [marked(ask, marks.get(item.key))];
		});

		const more = merged.next !== null;

		const shown: Paged<Ask> =
			merged.next === null ? { items, more } : { items, more, stoppedAt: merged.next };

		return shown;
	});

export const sharedPage = pageOfShares(false);

/**
 * The workspace's page of what its people share with the reader, as `sharedPage` reads it, but whole
 * or not at all: an owner whose store fails as it is read fails the page, rather than having their
 * asks left out, for a reader who takes what it answers as the truth (`attention`), to whom an ask
 * left out would read as an ask gone.
 */
export const wholePage = pageOfShares(true);
