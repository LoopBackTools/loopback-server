import type { Service } from "@loopbacktools/server/log";

/**
 * What Messages writes in Loopback's one log line (`@loopbacktools/server/log`): its two services, as
 * a line's `service.name` names them, and its own events, as a line's `event` does. Every line goes
 * through the server's helpers, `log` outside Effect and `loggerLayer` inside it, so a line has one
 * shape wherever it's from (docs/architecture.md, "Logging").
 *
 * Neither service names a version yet. Messages is held out of releases, with no version of its own,
 * until the release that mounts it, which joins it to the server's line and its version.
 */

/** Messages' core: its stores, and the entrypoint in front of them. */
export const MESSAGES_CORE: Service = { name: "loopback-messages-core" };

/** Messages' edge unit, inside whatever Worker mounts it. */
export const MESSAGES_EDGE: Service = { name: "loopback-messages-edge" };

/**
 * The name of every event Messages logs: a line's `event`, stable and dotted, which queries and
 * Monitors filter on. Each is written once, where it's handled, at its own severity, with a fixed
 * English message, as the server's are (`EVENTS` in `@loopbacktools/server/log`).
 */
export const EVENTS = {
	/** A store's alarm failed, and is set again for a while later: an error. */
	alarmFailed: "messages.alarm_failed",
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
	 * A request to the edge died, rather than being refused, and was answered with an incident: an
	 * error, with what failed.
	 */
	requestDied: "messages.request_died",
	/**
	 * A call to the core died, which the core logged where it happened: a warning naming the request,
	 * the call and its workspace, so the incident its caller is told is on a line.
	 */
	coreFailed: "messages.core_failed",
	/** The deployment is missing a setting, or has one it can't use, and answers so: an error. */
	notConfigured: "messages.not_configured",
	/** A request was asked to try again while what it reaches is made or updated: a warning. */
	retryLater: "messages.retry_later",
	/** A cancel an MCP client sent couldn't be passed on to the core, so the call goes on waiting. */
	cancelNotPassed: "messages.cancel_not_passed",
	/**
	 * A frame a board's live socket sent couldn't be read, so the MCP Events stream relaying it ended:
	 * an error, written with none of the frame, which holds what agents wrote.
	 */
	liveFrameUnreadable: "messages.live_frame_unreadable",
} as const;

/** One of Messages' events. */
export type Event = (typeof EVENTS)[keyof typeof EVENTS];
