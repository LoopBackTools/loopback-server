/**
 * The one log line every part of Loopback writes, and the helpers that write it:
 * `@loopbacktools/server/log`. The core, the edge and every deployment write through it, so a line
 * has one shape wherever it's from, and travels Cloudflare's own pipe: Workers Logs stores it,
 * Workers Issues raises its errors, and a deployment's OpenTelemetry destinations, if it names any,
 * receive it.
 *
 * - `loggerLayer` is Effect's logger for a service, and `log` the plain writer for code that isn't
 *   Effect.
 * - `lineOf` and `exceptionOf` build a line, and a failure's fields, without writing them.
 * - `SafeMessage` is how an error class declares its message, fixed text a line may keep.
 * - `isRemote` and `local` tell a failure that came back over RPC, which the Worker it came from
 *   logged, from one to log here, and `answeredAt` is the boundary a Worker answers a call at:
 *   what failed there logged once, unless it came back over RPC, and fixed text in its place.
 * - `EVENTS` names every event the server's core and edge log, and the boundary's.
 */
export {
	type Exception,
	exceptionOf,
	type FieldValue,
	type Fields,
	type Line,
	lineOf,
	MAX_STACK,
	type Service,
	type Severity,
} from "./line.ts";

export { answeredAt, type AnsweredWith, isRemote, local } from "./boundary.ts";

export { EVENTS, type Event } from "./events.ts";

export { log, loggerLayer, type Write } from "./logger.ts";

export { SafeMessage, type SafeMessageClass, safeMessage } from "./safe.ts";
