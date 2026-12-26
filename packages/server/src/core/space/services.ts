import type {
	Actor,
	Ask,
	Audience,
	Me,
	Reply,
	ServerEvent,
	UploadReceipt,
} from "@loopbacktools/contract";
import { Context, Schema } from "effect";
import type { Effect } from "effect";
import { SafeMessage } from "../../log/index.ts";
import type { SocketEnd } from "../domain/ends.ts";
import type {
	AskChanged,
	AskClosed,
	AskDenied,
	AskNotFound,
	NotYourTurn,
	ReplyInvalid,
	ReplyTooLarge,
	SpaceErasing,
	SpacePaused,
	UploadNotFound,
} from "../domain/errors.ts";
import type { KeptWord } from "../domain/pause.ts";
import type { Sharee } from "../domain/reader.ts";

/** What every store's operations need from the object that hosts them. */
export class Host extends Context.Service<
	Host,
	{
		/**
		 * Sends each inbox socket held under one of `principals` what `heard` says its reader hears,
		 * once each, and keeps it for each such socket being accepted: nothing, for a reader `heard`
		 * gives nothing. A change to an ask goes to its principals (`principalsOf`), each reader hearing
		 * it as they read it (`heardBy`), or to those of the people it was dropped from. Each event
		 * `heard` answers is written once, so the readers it gives the one event share one frame.
		 */
		readonly broadcast: (
			principals: ReadonlyArray<string>,
			heard: (reader: Me) => ServerEvent | undefined,
		) => Effect.Effect<void>;
		/**
		 * Sends the event to the inboxes opened for the person `reader` names, and to no other, and
		 * keeps it for each of theirs being accepted.
		 */
		readonly tell: (reader: string, event: ServerEvent) => Effect.Effect<void>;
		/**
		 * Closes the inbox sockets opened for each of `people`, whose groups changed, with 4001: each
		 * reconnects holding the groups its person is in now, and starts afresh from its first frame.
		 */
		readonly regrouped: (people: ReadonlyArray<string>) => Effect.Effect<void>;
		/**
		 * The store meets the edge build `build`, as it meets the one each call names: one later than any
		 * it has met is sent, as a version frame, to each inbox socket that heard an earlier build, and
		 * closes none (`Inboxes.meet`).
		 */
		readonly meetEdge: (build: string) => Effect.Effect<void>;
		/**
		 * Says when the job `job` next must run, in ms since the epoch, or null for not until asked.
		 * The store's one alarm is set for the earliest of its jobs' times, later as well as earlier.
		 */
		readonly due: (job: string, at: number | null) => Effect.Effect<void>;
		/**
		 * Inside a change's transaction, as its last write: the job `job` must run by `at`. The alarm
		 * is moved no later than `at` in the same transaction, so it commits with the rows the job is
		 * for, or neither does (`Alarm.arm`).
		 */
		readonly arm: (job: string, at: number) => Effect.Effect<void>;
		/**
		 * A storage transaction failed, and an alarm `arm` set in it went back with its rows: the next
		 * `arm` reads the alarm from storage again, rather than trust the time it last set.
		 */
		readonly rolledBack: Effect.Effect<void>;
		/**
		 * The store's ref, which upload addresses and event tickets name it by: `p` and its object id
		 * for a person's store, its object id for the workspace's.
		 */
		readonly ref: string;
		/**
		 * The person whose store this is, whom every ask it holds names as its owner; none for the
		 * workspace's store.
		 */
		readonly owner: () => string | undefined;
	}
>()("loopback/Host") {}

/**
 * Until when each ask's task is followed by an older edge's plain poll, one that holds no wait socket,
 * as this store has heard them since it started, in ms since the epoch. Kept in memory alone, so it
 * writes nothing: it is lost as the store hibernates or restarts, and after an erasure, which builds
 * the store's runtime afresh, and the next poll takes it again. Only an older edge polls so, between
 * a core's deploy and its edge's, and storing it would write a row for every poll, as this release
 * stopped doing.
 */
export interface Leases {
	/** Until when a poll this store heard follows the ask's task; none if no poll followed it. */
	readonly until: (askId: string) => number | undefined;
	/** A poll follows the ask's task until `until`. */
	readonly take: (askId: string, until: number) => void;
	/** No poll follows the ask's task any more: its follow ended, or its agent took its reply. */
	readonly end: (askId: string) => void;
}

/** A store's leases, none taken yet. */
export const noLeases = (): Leases => {
	const leases = new Map<string, number>();

	return {
		until: (askId) => leases.get(askId),
		take: (askId, until) => {
			leases.set(askId, until);
		},
		end: (askId) => {
			leases.delete(askId);
		},
	};
};

/**
 * The agents waiting on a person's store's asks, which only a person's store has: those holding a
 * wait socket on one of its asks, and those polling one as a task (`leases`).
 */
export class Waiting extends Context.Service<
	Waiting,
	{
		/** Tells every agent waiting on the ask that a reply landed, for it to take. */
		readonly wake: (askId: string) => Effect.Effect<void>;
		/** Tells every agent waiting on any ask to look again, as the store's asks are paused. */
		readonly wakeEvery: Effect.Effect<void>;
		/**
		 * Tells every wait of the blocking call `call` names that its caller cancelled it, so it stops:
		 * `call` is a hash of who called and the name its edge gave the call.
		 */
		readonly leave: (call: string) => Effect.Effect<void>;
		/** How many agents hold a wait on the ask right now. */
		readonly waiters: (askId: string) => number;
		/** Until when each ask's task is followed by a poll the store heard since it started. */
		readonly leases: Leases;
	}
>()("loopback/Waiting") {}

/**
 * An ask as a person's store relays it to its workspace's store, as it stands when the relay reads
 * it, for the pointers the people it is shared with find it by.
 */
export interface RelayedAsk {
	/**
	 * What the pointers need: the ask's id, owner, audience, and when it opened and closed; and
	 * whether a hook opened it and whether no agent hears a question back on it, which what its
	 * sharees may do with it reads (`permissionsOf`), and which the ask's wire shape may not show.
	 * And what each person its audience names was stamped with (`epochs`,
	 * `AskRecord.audienceEpochs`), left out when it names no one person. And the number of the
	 * relay's read it was sent from (`version`, `RelayStore.readNumber`): each read of the person's
	 * store's asks is numbered above every one before it, so of two heads of an ask, the one with the
	 * higher number says where it stood later, and the workspace's store takes no head below the
	 * highest it took of that ask (`applyShares`). One batch's heads share their read's number.
	 */
	readonly head: {
		readonly id: string;
		readonly owner: string;
		readonly audience: Audience;
		readonly epochs?: Readonly<Record<string, number>>;
		readonly hook: boolean;
		readonly unheard: boolean;
		readonly createdAt: string;
		readonly closedAt: string | null;
		readonly version: number;
	};
	/**
	 * The ask whole, for its sharees' frames; null when it is too large to send whole
	 * (`RELAY_ASK_BYTES`), when its pointers move and its sharees see it on their next page.
	 */
	readonly ask: Ask | null;
	/** The principals it was dropped from since the last relay. */
	readonly dropped: ReadonlyArray<string>;
	/**
	 * `false` when no change since the last relay may move anyone's Your turn, as an agent starting or
	 * stopping following it, so the workspace's store hints no one it reaches; left out otherwise,
	 * which hints them.
	 */
	readonly turns?: false;
}

/**
 * Someone the asks of a relayed batch name, for whom the workspace's store set no pointer, as their
 * removal has begun or the share predates their leaving, and those asks of the batch, for the relay
 * to take them out of (`letGo`).
 */
export interface LetGo {
	readonly person: string;
	readonly asks: ReadonlyArray<string>;
}

/**
 * A reader's snooze or archive of an ask in another person's store (`markShared`): the ask is the
 * owner's, and the mark the reader's, kept in the workspace's store.
 */
export type Mark = { readonly snooze: string } | "wake" | "archive" | "unarchive";

/**
 * A call to a store that never answered on its merits: every try at it was rejected before an
 * answer came, as the store's object was reset or overloaded, or the transport failed; or the store
 * refused it as `Outdated` until the client gave up waiting for it to move onto the caller's code.
 * The store may or may not have run it, as a try rejected may have, and said nothing of it.
 * `callSpace` dies with it once its tries are spent, with what the platform last rejected the call
 * with as its `cause`, and the store client once a store stays `Outdated`, so a caller that must
 * tell a store's silence from its answer can, as the relay does. A defect the store returns in its
 * answer, or any other failure it gives, is its answer, never this.
 *
 * It crosses a store's RPC as itself, the defect of the store that called the one that never
 * answered (`rpc.ts`'s exit codec), so the core tells it by its class from a store away as it does
 * from where it died. Its message is fixed text, whatever the platform said, and what the platform
 * rejected the call with, its `cause`, is read by its type alone.
 */
export class SpaceUnreachable extends Schema.TaggedError<SpaceUnreachable>()("SpaceUnreachable", {
	cause: Schema.Defect(),
}) {
	static readonly [SafeMessage] = "A store didn't answer.";

	override get message(): string {
		return SpaceUnreachable[SafeMessage];
	}
}

/**
 * What a person's store is told as it registers with the workspace's store, and keeps: the last word
 * on its pause, no pause at revision 0 where none was said, and the number of its person's last
 * removal, 0 for someone never removed. A store on code before the number reads the word alone.
 */
export interface Registered extends KeptWord {
	readonly removal: number;
}

/** What a person's store reaches of its workspace's store. */
export class Workspace extends Context.Service<
	Workspace,
	{
		/**
		 * Adds the person to the workspace's registry of its people's stores, and answers what their
		 * store keeps from then on (`Registered`). Safe to send again. Refused once the workspace's
		 * erasure has begun, and while the person is being removed.
		 */
		readonly register: (person: string) => Effect.Effect<Registered, SpaceErasing>;
		/**
		 * Moves the pointers of the person's asks named to where each now stands, and answers whom they
		 * name that it set no pointer for, being removed or shared them before they last left, each
		 * with the asks naming them so. A head read before the last one taken of its ask moves nothing
		 * and names no one. Safe to send again. Refused once the workspace's erasure has begun.
		 */
		readonly applyShares: (
			person: string,
			asks: ReadonlyArray<RelayedAsk>,
		) => Effect.Effect<ReadonlyArray<LetGo>, SpaceErasing>;
	}
>()("loopback/Workspace") {}

/**
 * What the workspace's store reaches of a person's store for someone their asks are shared with:
 * the operations a person's store serves beyond its own person, each only as far as the ask's
 * audience lets that reader. `personClient`'s are these, structurally, so this names no client.
 */
export interface OwnerStore {
	/** The asks named that the reader may see, as they read them, with no one's marks. */
	readonly findMany: (ids: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<Ask>>;
	/** One ask, as the reader reads it, with no one's marks, if they may see it. */
	readonly get: (askId: string) => Effect.Effect<Ask, AskNotFound>;
	readonly reply: (
		askId: string,
		answer: Reply,
		by: Actor,
	) => Effect.Effect<
		Ask,
		| AskNotFound
		| AskClosed
		| NotYourTurn
		| AskChanged
		| ReplyInvalid
		| ReplyTooLarge
		| AskDenied
		| SpacePaused
	>;
	/** Whether an ask the reader may see can't be moved on, as its owner's asks are paused. */
	readonly pausedOn: (askId: string) => Effect.Effect<boolean, AskNotFound>;
	/** An upload's type and size, if the reader may see an ask that shows it. */
	readonly findUpload: (uploadId: string) => Effect.Effect<UploadReceipt, UploadNotFound>;
	/**
	 * A pass onto the thread's room for the reader, by the name they go by there, at the rate the room
	 * holds their presence to and until their socket there ends, if they may see the thread and it is
	 * open (`roomTicket`).
	 */
	readonly roomTicket: (
		askId: string,
		name: string,
		hz: number,
		until?: SocketEnd,
	) => Effect.Effect<IssuedTicket, AskNotFound | AskClosed>;
	/**
	 * Closes the room sockets each of `people` holds on the threads named, and voids their passes
	 * onto those rooms, as their access to them changed (`leaveRooms`): called as the store's own
	 * person. Answers null, as JSON can.
	 */
	readonly leaveRooms: (
		people: ReadonlyArray<string>,
		askIds: ReadonlyArray<string>,
	) => Effect.Effect<null>;
}

/**
 * A one-time pass onto a store's event socket or one of its threads' rooms, for the actor named;
 * `storeRef` is the ref of the store that issued it, which alone spends it.
 */
export interface IssuedTicket {
	readonly storeRef: string;
	readonly secret: string;
	readonly expiresAt: string;
}

/**
 * How the workspace's store reaches its people's stores: each by its person, read as `reader`, with
 * the number of the reader's last removal (`Sharee.epoch`), which the owner's store holds
 * them to.
 */
export class Owners extends Context.Service<
	Owners,
	{
		readonly of: (person: string, reader: Sharee) => OwnerStore;
	}
>()("loopback/Owners") {}
