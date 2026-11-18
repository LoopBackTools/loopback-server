import type { ServerEvent } from "@loopbacktools/contract";
import { Context, type Effect } from "effect";

/** What the space's operations need from the object that hosts them. */
export class Host extends Context.Service<
	Host,
	{
		/** Sends an event to every connected inbox. */
		readonly broadcast: (event: ServerEvent) => Effect.Effect<void>;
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
		/** The DO id, which upload URLs name the space by. */
		readonly spaceId: string;
	}
>()("loopback/Host") {}
