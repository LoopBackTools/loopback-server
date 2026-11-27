/**
 * A whole core Worker: `export { Core, Space, Person } from "@loopbacktools/server/core"`, with
 * `Space` and `Person` declared as SQLite Durable Objects, `FILES` bound to R2 and
 * `CF_VERSION_METADATA` declared, and `LOOPBACK_STORE_LOCATION` set where the stores should be
 * made. It has no default export, so no route reaches it: an edge calls it through a service binding
 * that names its `Core` entrypoint.
 */
export { Core } from "./core.ts";

export { AskEvents, AskEventsUnavailable, type ChangeDraft } from "./domain/events.ts";

export type { CoreBindings } from "./env.ts";

export { Space } from "./space/object.ts";

/**
 * The hooks a store's kind overrides, and the runner they use, each named by a symbol, which no
 * binding can name, so none is a call (SC-RPC-4). A deployment's subclass of `Space` or `Person`
 * overrides one as `protected override [readyHook]()`, as it overrode the protected method before.
 */
export {
	admitHook,
	clockHook,
	forgetHook,
	groupsOfHook,
	jobsHook,
	readingHook,
	readyHook,
	refusesInboxHook,
	runInStore,
} from "./space/object.ts";

/**
 * Where a deployment may have its stores made, as `LOOPBACK_STORE_LOCATION` names one: the core
 * refuses any other, so a deployment that chooses a location offers one of these.
 */
export { isStoreLocation, STORE_LOCATIONS, type StoreLocation } from "./space/rpc.ts";

export { Person, withAskEvents } from "./space/person.ts";
