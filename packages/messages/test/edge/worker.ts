// The Worker the edge's tests run against: the development edge (dev/worker.ts), and beside its two
// cores, the inbox's core as a host builds it with Messages, its readiness readying the workspace's
// Messages through Messages' adapter (`HookedCore`), over this Worker's real Messages core, and over
// one whose deployment set no `MESSAGES_KEY` (`KeylessHookedCore`).
import { Core, coreReadyHook } from "@loopbacktools/server/core";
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
 * Messages' readiness of `space`, as a host's core runs it inside its own `ready`: through Messages'
 * adapter over `binding`, quiet, as the core's own Worker, which isn't alerted, dying of any failure,
 * which the core's boundary answers as its own.
 */
const messagesReady = (binding: Fetcher, space: string) =>
	messagesCalls(messagesCoreOf(binding), {
		service: { name: "hosted-core" },
		event: "core.messages_failed",
		space,
		quiet: true,
	})
		.effect.ready(space)
		.pipe(Effect.orDie);

/** The inbox's core whose readiness readies the workspace's Messages too, over the real Messages core. */
export class HookedCore extends Core {
	protected override [coreReadyHook](space: string) {
		return messagesReady(env.MESSAGES_CORE, space);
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
		return messagesReady(env.KEYLESS_MESSAGES_CORE, space);
	}
}
