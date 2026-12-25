/**
 * The name of every event the server's core and edge log: the `event` of a line, stable and dotted,
 * which queries, Monitors and a deployment's own tooling filter on. Each names one thing that
 * happened, written once, where it's handled, at its own severity, and its line's message is fixed
 * English for it.
 */
export const EVENTS = {
	// The core, as every deployment runs it.
	/** A call to the core died, rather than failing with a declared error: an error. */
	callDied: "core.call_died",
	/**
	 * The core can't run any call, as a setting it reads can't be used: a `LOOPBACK_STORE_LOCATION`
	 * that is no location. An error, which a person must fix, and every call fails as `CallDied`.
	 */
	coreNotConfigured: "core.not_configured",
	/**
	 * A store didn't answer a call to the core, as a new core's don't for its first seconds: a
	 * warning, and the call fails as `StoreUnreachable`. Or it stayed away from an agent's wait until
	 * the wait ended: a warning, naming the ask, and the call is told to be made again.
	 */
	storeUnreachable: "core.store_unreachable",
	/**
	 * R2 failed every try at a file: a warning, with R2's code for the last (`loopback.r2.code`), as the
	 * call dies of `FilesUnavailable`, which the core logs as a call that died.
	 */
	r2Failed: "core.r2_failed",
	/** The caller of a wait on an ask left it, so a reply that lands waits for its retry: a fact. */
	callerLeft: "core.caller_left",
	/** An inbox socket refused a frame, as one too large, so it's closed for its inbox to reconnect. */
	frameRefused: "core.frame_refused",
	/**
	 * An inbox socket couldn't keep the edge build it was to be told of, as the platform refused its
	 * attachment, so it's closed for its inbox to reconnect: an error.
	 */
	attachmentRefused: "core.attachment_refused",
	/** A store couldn't open a socket it was asked for, and answered with a 500. */
	socketFailed: "core.socket_failed",
	/**
	 * A store was reset as it opened a socket, which the platform says may be tried again: a warning,
	 * and it answered with a 503 asking for a retry.
	 */
	socketReset: "core.socket_reset",
	/**
	 * A store couldn't tell its inboxes that an agent's wait closed, and threw nothing to the runtime:
	 * an error, or a warning when the platform says what failed may be tried again, as a reset of the
	 * store, which closes its sockets too.
	 */
	socketCloseFailed: "core.socket_close_failed",
	/**
	 * A store couldn't answer a socket's Close with one of its own, and threw nothing to the runtime:
	 * an error. The client's socket closes once its connection drops.
	 */
	socketAnswerFailed: "core.socket_answer_failed",
	/**
	 * A store couldn't encode its answer to a call, as an operation answering with something JSON
	 * can't carry: an error, and the call dies of `AnswerUnencodable`, which the core logs as a call
	 * that died.
	 */
	answerUnencodable: "core.answer_unencodable",
	/** A store's alarm failed, and is set again for a while later. */
	alarmFailed: "core.alarm_failed",
	/** One of a store's alarm jobs died, and is due again a while later. */
	alarmJobDied: "core.alarm_job_died",
	/** The deployment's ask-events port didn't take a batch of changes, which is handed over again. */
	askEventsRefused: "core.ask_events_refused",
	/**
	 * The deployment's attention port didn't take a batch of people, or some of one, who are handed
	 * over again: a warning, or an error where the port died, with how many (`loopback.people`) and
	 * how often in a row, the most of any of them (`loopback.attempt`).
	 */
	attentionRefused: "core.attention_refused",
	/** An ask couldn't be read for now to relay it to the people it's shared with: the relay waits. */
	relayAskUnavailable: "core.relay_ask_unavailable",
	/** The workspace's store didn't answer the relay: it waits. */
	relayUnanswered: "core.relay_unanswered",
	/** The workspace's store didn't take the relay's batch: it waits. */
	relayNotTaken: "core.relay_not_taken",
	/** An ask can't be read by this code, so it's dropped from the relay. */
	relayAskUnreadable: "core.relay_ask_unreadable",
	/** The workspace's store refused an ask sent on its own, so it's dropped from the relay. */
	relayAskRefused: "core.relay_ask_refused",
	/** The principals an ask was dropped from can't be read, so its relay drops none. */
	relayPrincipalsUnreadable: "core.relay_principals_unreadable",
	/** An ask a store holds can't be read by this code, so a read leaves it out. */
	askUnreadable: "core.ask_unreadable",
	/** An ask's thread can't be read by this code, so a read leaves the ask out. */
	threadUnreadable: "core.thread_unreadable",
	/** The asks a person shares couldn't be read for someone's page, so the page leaves them out. */
	sharedAsksUnreadable: "core.shared_asks_unreadable",
	/**
	 * A person's store didn't answer the workspace's for someone's page, so the page leaves out the
	 * asks they share: a warning, as it passes.
	 */
	sharedAsksUnreachable: "core.shared_asks_unreachable",
	/** That an agent started or stopped following an ask couldn't be told to its inboxes. */
	followingUnannounced: "core.following_unannounced",

	/** A room couldn't read or answer a client's frame, which is its sender's alone: an error. */
	roomFrameFailed: "core.room_frame_failed",
	/** A room couldn't send a frame to a socket, which is closing: a warning. */
	roomSendFailed: "core.room_send_failed",
	/** A room couldn't tell the others who is in it, or close a socket that left: a warning. */
	roomTellFailed: "core.room_tell_failed",
	/** A room found a row it stored that it can't read, in the table its field names: a warning. */
	roomRowUnreadable: "core.room_row_unreadable",
	/** A room's caller sent an admit it can't read, so the room answered 403: a warning. */
	roomAdmitUnreadable: "core.room_admit_unreadable",
	/**
	 * A store couldn't move a thread's room on as the thread moved, or close someone's sockets in it as
	 * their access changed: the change to the thread stands, and the room is behind it. Or it couldn't
	 * read what people are editing in it for an agent's read, which answers without it. A warning.
	 */
	roomUnmoved: "core.room_unmoved",
	/**
	 * The workspace's store couldn't have an owner's store close the room sockets of people a group
	 * change moved, as the owner's store never answered: a warning, and the leave is kept and
	 * delivered again (`leavesJob`).
	 */
	roomsUnreached: "core.rooms_unreached",
	/**
	 * A store couldn't end its threads' rooms as it was erased, as its storage or a room's deletion
	 * failed: an error naming the store (`loopback.store.ref`), and the erasure fails, erasing
	 * nothing, to be run again (`loopback.erasure.retries`).
	 */
	roomsUnfinished: "core.rooms_unfinished",
	/**
	 * What a store was doing didn't end within 10 seconds as it was erased, so it reset itself, with
	 * nothing deleted: an error naming the store (`loopback.store.ref`), and the erasure fails, to be
	 * run again (`loopback.erasure.retries`).
	 */
	eraseStuck: "core.erase_stuck",
	/**
	 * A store couldn't hand all its attention hints to the port as it was erased, as the port refused,
	 * couldn't take some, or died, or the hand-over's time ran out, so it erased them with the rest: a
	 * warning, or an error where the port died, naming the store (`loopback.store.ref`), its workspace
	 * (`loopback.space.id`) and how many it dropped (`loopback.attention.dropped`), written once they
	 * are gone. Their people learn of it at their port's own next read.
	 */
	attentionDropped: "core.attention_dropped",

	// The edge, as every deployment serves it.
	/** A request died, rather than failing with a declared error, and was answered with an incident. */
	requestDied: "edge.request_died",
	/**
	 * A request was asked to try again later: a warning, naming the reason it was told
	 * (`loopback.retry.reason`), as its workspace's core being made or updated, or the key set out of reach.
	 */
	retryLater: "edge.retry_later",
	/** The deployment is missing a setting, or has one it can't use, and answers every request so. */
	notConfigured: "edge.not_configured",
	/** A cancel an MCP client sent couldn't be passed on to the core, so the call goes on waiting. */
	cancelNotPassed: "edge.cancel_not_passed",
	/**
	 * A call to the core failed over RPC, which the core logged where it happened: a warning naming
	 * the request, the call and its workspace, so the incident the caller is told is on a line.
	 */
	coreFailed: "edge.core_failed",
	/**
	 * A call over RPC failed that was no call to the core, as a deployment's port reaching a Worker
	 * of its own: a warning naming the request, and nothing of the failure, which the Worker it
	 * reached logged.
	 */
	remoteFailed: "edge.remote_failed",
	/**
	 * A core didn't say whether a caller's asks are paused, in time or at all, and their inbox's address
	 * was answered without: a warning.
	 */
	pauseUnsaid: "edge.pause_unsaid",

	// Any Worker's boundary, as a deployment answers a call at it (`answeredAt`).
	/**
	 * A call failed at the boundary it was answered at, by a failure of the Worker's own, and was
	 * answered with fixed text: an error.
	 */
	callFailed: "boundary.call_failed",
} as const;

/** One of the server's events. */
export type Event = (typeof EVENTS)[keyof typeof EVENTS];
