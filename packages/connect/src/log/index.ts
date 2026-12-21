import type { Service } from "@loopbacktools/server/log";
import { VERSION } from "./generated/version.gen.ts";

/**
 * What Connect writes in Loopback's one log line (`@loopbacktools/server/log`): its service, and its
 * own events. Every line goes through the server's helpers. No line names a person, a device, a store,
 * an address or a tunnel, and none holds a message.
 */
export const CONNECT: Service = { name: "loopback-connect", version: VERSION };

/** The name of every event Connect logs, each written once, where it's handled, in fixed words. */
export const EVENTS = {
	/**
	 * The deployment has no `CONNECT_KEY` it can use, and answers every call so. Or it can't check a
	 * signature, and answers so each call that has one. Either is an error.
	 */
	notConfigured: "connect.not_configured",
	/** A call died, and was answered with fixed text: an error. */
	callFailed: "connect.call_failed",
	/** A store's alarm failed, and is set again for a while later: an error. */
	alarmFailed: "connect.alarm_failed",
	/** A Mac's answers to a removal don't finish it, so it waits for the Mac's next connection: an error. */
	removalStuck: "connect.removal_stuck",
	/**
	 * A Mac didn't answer something it was sent, as where that was lost on the way, so it was cut off: a
	 * warning, once until it answers something.
	 */
	unanswered: "connect.unanswered",
	/** A Mac said too much in a minute, as one caught in a loop would, so it was cut off: a warning. */
	saidTooMuch: "connect.said_too_much",
	/**
	 * A socket refused a message while open, as one too large, so it was closed for whoever it is of
	 * to connect again: an error.
	 */
	frameRefused: "connect.frame_refused",
	/** A tunnel hasn't become what it should for a day, and is still being tried: an error, once. */
	tunnelStuck: "connect.tunnel_stuck",
	/**
	 * A tunnel was asked for something since, or removed, that its store doesn't know of, as where the store
	 * was put back to an earlier time: an error. It is asked again for what the store wants, or given up.
	 */
	tunnelOvertaken: "connect.tunnel_overtaken",
	/** A call to the tunnels died, and is tried again as one that was unavailable: an error. */
	tunnelDied: "connect.tunnel_died",
	/** A call to the person's phone died, and is tried again as one that was unavailable: an error. */
	phoneDied: "connect.phone_died",
	/** The person's phone couldn't be told something for an hour, and won't be: an error. */
	phoneUntold: "connect.phone_untold",
} as const;

/** One of Connect's events. */
export type Event = (typeof EVENTS)[keyof typeof EVENTS];
