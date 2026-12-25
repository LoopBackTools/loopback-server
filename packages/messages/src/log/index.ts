import type { Service } from "@loopbacktools/server/log";
import { VERSION } from "./generated/version.gen.ts";

/**
 * What Messages writes in Loopback's one log line (`@loopbacktools/server/log`): its two services, as
 * a line's `service.name` names them, and its own events, as a line's `event` does. Every line goes
 * through the server's helpers, `log` outside Effect and `loggerLayer` inside it, so a line has one
 * shape wherever it's from (docs/architecture.md, "Logging").
 *
 * Both services name the release Messages ships in as their version, as the server's do: the server
 * line's, generated from its package.json into `generated/` by `pnpm generate`.
 */

/** Messages' core: its stores, and the entrypoint in front of them. */
export const MESSAGES_CORE: Service = { name: "loopback-messages-core", version: VERSION };

/**
 * Messages' mount, inside the edge that serves it. A request that died is the edge's to log, as it
 * logs its own; the mount writes only what the edge can't know, as a live frame it couldn't read.
 */
export const MESSAGES_EDGE: Service = { name: "loopback-messages-edge", version: VERSION };

/**
 * The name of every event Messages logs: a line's `event`, stable and dotted, which queries and
 * Monitors filter on. Each is written once, where it's handled, at its own severity, with a fixed
 * English message, as the server's are (`EVENTS` in `@loopbacktools/server/log`).
 */
export const EVENTS = {
	/** A store's alarm failed, and is set again for a while later: an error. */
	alarmFailed: "messages.alarm_failed",
	/**
	 * What a store was doing didn't end within 10 seconds as it was erased, so it reset itself, with
	 * nothing deleted: an error, and the erasure fails, to be run again.
	 */
	eraseStuck: "messages.erase_stuck",
	/** A store couldn't open a socket it was asked for, and answered with a 500: an error. */
	socketFailed: "messages.socket_failed",
	/**
	 * A store couldn't encode its answer to a call, as an operation answering with something JSON
	 * can't carry: an error, and the call dies of `AnswerUnencodable`, which the core's boundary logs
	 * as a call that failed, `boundary.call_failed` (`answeredAt` in `@loopbacktools/server/log`).
	 */
	answerUnencodable: "messages.answer_unencodable",
	/**
	 * A board couldn't wake the waits a write matched, after the write was made: an error. The write
	 * stands; a wait it missed answers what came once its budget runs out.
	 */
	wakeFailed: "messages.wake_failed",
	/**
	 * A wait's caller left before it was answered, as the edge's `progress` said: a fact, at info.
	 * What came is left for its next wait.
	 */
	callerLeft: "messages.caller_left",
	/**
	 * A board couldn't send its live sockets what a write added, after the write was made: an error.
	 * The write stands; each socket is sent it with the next write's.
	 */
	liveFailed: "messages.live_failed",
	/**
	 * A board's live socket refused a frame while open, as one too large, so it's closed for its client
	 * to reconnect: an error.
	 */
	frameRefused: "messages.frame_refused",
	/**
	 * A board's projection passed over an entry it can't decode (a claim's holder, a post's or a
	 * reply's addressees), named by its seq and kind alone, never its content: a warning, once, and
	 * the checkpoint moves past it.
	 */
	projectionSkipped: "messages.projection_skipped",
	/** A chunk of a board's catch-up failed, and the call answered the prefix it had: an error. */
	catchUpFailed: "messages.catch_up_failed",
	/**
	 * A board's host didn't take the new threads the board handed it to count: a warning, naming how
	 * many and the try. They stay on the board, and are handed over again after a back-off.
	 */
	threadCountsRefused: "messages.thread_counts_refused",
	/**
	 * A frame a board's live socket sent couldn't be read, so the MCP Events stream relaying it ended:
	 * an error, written with none of the frame, which holds what agents wrote.
	 */
	liveFrameUnreadable: "messages.live_frame_unreadable",
	/**
	 * A store didn't answer a call of the core's, whatever the platform rejected the call with, as one
	 * it reset or overloaded, or one not bound yet, and nothing else died beside it: a warning, as the
	 * server's `core.store_unreachable` is, since it passes, and isn't the operator's to fix. The call
	 * fails as `StoreUnreachable`.
	 */
	storeUnreachable: "messages.store_unreachable",
	/**
	 * A call to Messages' core failed, as the core answered, read by the mount's adapter
	 * (`messagesCalls`), the first alerted Worker to read it: an error for a defect or a setting the
	 * deployment lacks, naming the core's incident, which pages, and a warning for a store that didn't
	 * answer, as the server's edge writes `edge.core_failed` for its own core.
	 */
	coreFailed: "messages.core_failed",
} as const;

/** One of Messages' events. */
export type Event = (typeof EVENTS)[keyof typeof EVENTS];
