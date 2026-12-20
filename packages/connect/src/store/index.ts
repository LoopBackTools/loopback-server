/**
 * Connect's store: one Durable Object for each person. A deployment exports the class `connectStore`
 * answers, with its tunnels and its way of telling a phone if it has them, and hands its namespace to
 * `createConnect` (`@loopbacktools/connect/edge`).
 */
export type { StopWord } from "./calls.ts";

export { endSignIn, eraseFrom, StoreUnreachable } from "./erase.ts";

export { liftStop, stopAccount, StoreNotFound } from "./stop.ts";

export type { Stopping } from "./stop.ts";

export { clockHook } from "./calls.ts";

export { ConnectStore, connectStore } from "./store.ts";

export type { ConnectPorts } from "./store.ts";

/** How long an erased store refuses its person, in ms: longer than any token a deployment takes. */
export { ERASED_KEPT } from "../domain/limits.ts";

/** How long a store refuses a sign-in that was ended, in ms: longer than any token of it lasts. */
export { ENDED_KEPT } from "../domain/limits.ts";

export { MIGRATIONS } from "./migrations.ts";

export {
	PhoneUnavailable,
	TunnelsFull,
	TunnelsGone,
	TunnelsOvertaken,
	TunnelsUnavailable,
} from "./ports.ts";

export type { Phone, Tunnels, Turn } from "./ports.ts";
