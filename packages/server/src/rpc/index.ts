/**
 * The core's RPC, as a caller reads it: `@loopbacktools/server/rpc`. Its calls and their answers
 * (./types.ts), the adapter every caller reaches a core through (`coreCalls`, ./calls.ts), and the
 * treaty its answers are carried in, from the log line's leaf (`@loopbacktools/server/log`), values
 * and all, for a part that imports nothing but this, as Messages' RPC does. What crosses the binding
 * is `@loopbacktools/server/wire` (./wire.ts), which few import.
 */
export * from "./types.ts";

export {
	type Adapted,
	adapter,
	type AdapterSpec,
	type CallingAs,
	type CoreAdapter,
	coreCalls,
	type CoreEffects,
	failedCallOf,
	type FullArity,
	HOST_ARITY,
	page,
	type Settled,
	upgradeFailureOf,
	wasPaged,
	wiredBy,
} from "./calls.ts";

export {
	answerOf,
	type CallDied,
	type CallInvalid,
	CallFailed,
	CODE_TEXT,
	type Coded,
	CORE_CODES,
	type CoreBehind,
	type CoreBeingMade,
	type CoreError,
	type CoreHeld,
	type ErrorOf,
	fromResult,
	isCallFailed,
	MESSAGES_CODES,
	type MessagesError,
	newIncident,
	type NotConfigured,
	notConfiguredOf,
	type NotRecorded,
	type Read,
	RPC_FLOOR,
	RPC_REVISION,
	type RpcRevision,
	type ServiceError,
	type ServiceResult,
	type StoreUnreachable,
} from "../log/service.ts";

export {
	bareProblems,
	type LegacyBare,
	type LegacyProblem,
	legacyRejection,
} from "../log/legacy.ts";
