/**
 * A whole core Worker: `export { default, Core, Space, Person } from "@loopbacktools/server/core"`,
 * with `Space` and `Person` declared as SQLite Durable Objects, `FILES` bound to R2 and
 * `CF_VERSION_METADATA` declared, and `LOOPBACK_STORE_LOCATION` set where the stores should be
 * made. It has no public routes.
 *
 * `Core` is also the default export: a Workers for Platforms dispatch can't name an entrypoint, so a
 * core uploaded per workspace is reached only through its default export. A service binding may name
 * either.
 */
export { Core, Core as default } from "./core.ts";

export { AskEvents, AskEventsUnavailable, type ChangeDraft } from "./domain/events.ts";

export type { CoreBindings } from "./env.ts";

export { Space } from "./space/object.ts";

/**
 * Where a deployment may have its stores made, as `LOOPBACK_STORE_LOCATION` names one: the core
 * refuses any other, so a deployment that chooses a location offers one of these.
 */
export { isStoreLocation, STORE_LOCATIONS, type StoreLocation } from "./space/rpc.ts";

export { Person, withAskEvents } from "./space/person.ts";
