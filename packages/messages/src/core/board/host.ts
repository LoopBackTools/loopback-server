import { Context } from "effect";
import type { Effect } from "effect";

/**
 * What a board's names need of the object they are kept in: its one alarm, which their leases set,
 * and how long a lease runs, as the server's stores' `Host` gives theirs
 * (packages/server/src/core/space/services.ts). Its agents' open waits, which keep their names heard
 * from, are `Waiting`'s.
 */
export class Host extends Context.Service<
	Host,
	{
		/**
		 * Inside the transaction of a change the alarm is for, a lease or a wait task, as one of its
		 * writes: the alarm must fire by `at`, in ms since the epoch. It is moved there when it is set
		 * later or not at all, never later, which would put off a job due sooner, and the write joins the
		 * transaction, so the alarm commits with the change it is for or neither does.
		 */
		readonly arm: (at: number) => Effect.Effect<void>;
		/**
		 * Inside the alarm's own transaction, once it has fired: it fires next at `at`, earlier or later
		 * than it was, or, for none, not until a change sets it again.
		 */
		readonly schedule: (at: number | null) => Effect.Effect<void>;
		/**
		 * How long a name's lease runs, in ms: `NAME_LEASE_MS`, unless the deployment shortens it for a
		 * test (`MESSAGES_NAME_LEASE_MS`). Every lease the board writes, and every check of one, reads it
		 * here.
		 */
		readonly lease: number;
	}
>()("loopback/messages/Host") {}
