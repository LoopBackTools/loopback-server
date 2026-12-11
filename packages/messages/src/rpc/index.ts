/**
 * Messages' core RPC, as a caller reads it: `@loopbacktools/messages/rpc`. Its calls and their
 * answers (./types.ts), and the adapter every caller reaches the core through (`messagesCalls`,
 * ./calls.ts), as the server's own is (`@loopbacktools/server/rpc`). What crosses the binding is
 * `@loopbacktools/messages/wire` (./wire.ts), which few import.
 */
export * from "./types.ts";

export {
	MESSAGES_HOST_ARITY,
	type MessagesCoreAdapter,
	type MessagesCoreEffects,
	messagesCalls,
	upgradeFailureOf,
} from "./calls.ts";
