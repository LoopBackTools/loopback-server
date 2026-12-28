// The Worker the edge's tests run against: the development edge (dev/worker.ts), and beside its two
// cores, the inbox's core as a host builds it with Messages, its readiness readying the workspace's
// Messages, and its pauses and its removals passed on to them, through Messages' adapter (`HookedCore`),
// over this Worker's real Messages core, and over
// one whose deployment set no `MESSAGES_KEY` (`KeylessHookedCore`).
import { Core, corePauseHook, coreReadyHook, coreRemovalHook } from "@loopbacktools/server/core";
import type { PauseWord, Removal } from "@loopbacktools/server/rpc";
import { env } from "cloudflare:workers";
import { Effect } from "effect";
import { MessagesCore } from "../../src/core/index.ts";
import { messagesCoreOf } from "../../src/edge/index.ts";
import { messagesCalls } from "../../src/rpc/index.ts";

export {
	default,
	Board,
	Core,
	Directory,
	MessagesCore,
	Person,
	Room,
	Space,
} from "../../dev/worker.ts";

/**
 * Messages' core behind `binding`, as a host's core calls it for `space` inside a call of its own:
 * through Messages' adapter, quiet, as the core's own Worker isn't alerted.
 */
const messagesOf = (binding: Fetcher, space: string) =>
	messagesCalls(messagesCoreOf(binding), {
		service: { name: "hosted-core" },
		event: "core.messages_failed",
		space,
		quiet: true,
	}).effect;

/**
 * The inbox's core whose readiness readies the workspace's Messages too, and whose pauses and removals it
 * passes on to them, over the real Messages core. Each dies of any failure, which the core's boundary answers as
 * its own.
 */
export class HookedCore extends Core {
	protected override [coreReadyHook](space: string) {
		return messagesOf(env.MESSAGES_CORE, space).ready(space).pipe(Effect.orDie);
	}

	protected override [corePauseHook](
		space: string,
		said: ReadonlyArray<PauseWord>,
		revision: number,
	) {
		return messagesOf(env.MESSAGES_CORE, space).pause(space, said, revision).pipe(Effect.orDie);
	}

	protected override [coreRemovalHook](
		space: string,
		person: string,
		removal: Removal | undefined,
	) {
		return messagesOf(env.MESSAGES_CORE, space)
			.removePerson(space, person, removal)
			.pipe(Effect.orDie);
	}
}

/** Messages' core of a deployment that set no `MESSAGES_KEY`. */
export class KeylessMessagesCore extends MessagesCore {
	constructor(ctx: ExecutionContext, bound: Env) {
		super(ctx, { ...bound, MESSAGES_KEY: "" });
	}
}

/** The inbox's core whose readiness readies the workspace's Messages too, over the keyless one. */
export class KeylessHookedCore extends Core {
	protected override [coreReadyHook](space: string) {
		return messagesOf(env.KEYLESS_MESSAGES_CORE, space).ready(space).pipe(Effect.orDie);
	}
}
