import type { AskEvent, ServerEvent } from "@loopbacktools/contract";
import { Context, type Effect } from "effect";
import type { SpaceErasing } from "../domain/errors.ts";

/** What a store's operations need from the object that hosts them. */
export class Host extends Context.Service<
	Host,
	{
		/**
		 * Sends an ask's change to every inbox socket that may see the ask: those held under one of
		 * its principals whose reader `permissionsOf` lets see it, each as its own person is to hear
		 * it. `eventFor` is given the person each socket was opened for, by their actor's id, and
		 * `undefined` for the change as no one in particular reads it, which says who may see it.
		 */
		readonly broadcast: (eventFor: (reader: string | undefined) => AskEvent) => Effect.Effect<void>;
		/** Sends the event to the inboxes opened for the person `reader` names, and to no other. */
		readonly tell: (reader: string, event: ServerEvent) => Effect.Effect<void>;
		/**
		 * Closes the inbox sockets opened for each of `people`, whose groups changed, with 4001: each
		 * reconnects holding the groups its person is in now, and starts afresh from its first frame.
		 */
		readonly regrouped: (people: readonly string[]) => Effect.Effect<void>;
		/** Tells every agent waiting on the ask that a reply landed, for it to take. */
		readonly wake: (askId: string) => Effect.Effect<void>;
		/**
		 * Tells every wait of the blocking call `call` names that its caller cancelled it, so it stops:
		 * `call` is a hash of who called and the name its edge gave the call.
		 */
		readonly leave: (call: string) => Effect.Effect<void>;
		/** How many agents hold a wait on the ask right now. */
		readonly waiters: (askId: string) => number;
		/**
		 * Says when the job `job` next must run, in ms since the epoch, or null for not until asked.
		 * The store's one alarm is set for the earliest of its jobs' times, later as well as earlier.
		 */
		readonly due: (job: string, at: number | null) => Effect.Effect<void>;
		/**
		 * Until when, in ms since the epoch, each ask's task is followed by a poll the store has heard
		 * since it started. A follow's end is kept here and written to storage only now and then, so it
		 * survives the store hibernating without a write for every poll. Empty after a restart.
		 */
		readonly leases: Map<string, number>;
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
		/**
		 * Whether the store keeps a search index of its asks (`ask_text`): a person's store does, as
		 * their agents and their inbox search it; the workspace's doesn't, as nothing searches it.
		 */
		readonly searched: boolean;
	}
>()("loopback/Host") {}

/** What a person's store reaches of its workspace's store. */
export class Workspace extends Context.Service<
	Workspace,
	{
		/**
		 * Adds the person to the workspace's registry of its people's stores. Safe to send again.
		 * Refused once the workspace's erasure has begun.
		 */
		readonly register: (person: string) => Effect.Effect<void, SpaceErasing>;
	}
>()("loopback/Workspace") {}
