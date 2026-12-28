/**
 * A whole core Worker: `export { Core, Space, Person, Room } from "@loopbacktools/server/core"`,
 * with `Space`, `Person` and `Room` declared as SQLite Durable Objects, `FILES` bound to R2 and
 * `CF_VERSION_METADATA` declared, `IMAGES` bound to Cloudflare Images for it to take pictures, and
 * `LOOPBACK_STORE_LOCATION` set where the stores should be made. It has no default export, so no
 * route reaches it: an edge calls it through a service binding that names its `Core` entrypoint.
 */
export { Core } from "./core.ts";

/**
 * The hook a deployment's subclass of `Core` overrides to run its own readiness after the core's,
 * inside the same `ready` call, named by a symbol, which no binding can name, so it is no call: as
 * `protected override [coreReadyHook](space)`, an Effect that needs no service and fails only by
 * dying, a `CallFailed` an adapter raised among them (`Effect.orDie`).
 */
export { coreReadyHook } from "./core.ts";

/**
 * The hook a deployment's subclass of `Core` overrides to hear each of the host's words on people
 * once the core has taken them, inside the same `pause` call: as
 * `protected override [corePauseHook](space, said, revision)`, an Effect as `coreReadyHook`'s is.
 */
export { corePauseHook } from "./core.ts";

/**
 * The hook a deployment's subclass of `Core` overrides to remove a person from what it serves beside the
 * inbox, inside the same `removePerson` call: as
 * `protected override [coreRemovalHook](space, person, removal)`, an Effect as `coreReadyHook`'s is.
 */
export { coreRemovalHook } from "./core.ts";

export { AskEvents, AskEventsUnavailable, type ChangeDraft } from "./domain/events.ts";

export { Attention, AttentionUnavailable } from "./domain/attention.ts";

export type { CoreBindings } from "./env.ts";

/**
 * Where the workspace's picture and each person's are kept in `FILES`, and the shape of a picture's
 * id, which the host picks, so a host can check one before it records it.
 */
export { isPictureId, pictureKey, picturesOf } from "./pictures.ts";

export type { PictureHolder } from "../rpc/types.ts";

export { Space, type HostPorts } from "./space/object.ts";

/** A live thread's room, which a person's store holds as a facet of its own (`Person`). */
export { Room } from "./space/room.ts";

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
export { isStoreLocation, STORE_LOCATIONS, type StoreLocation } from "../runtime.ts";

export { Person } from "./space/person.ts";

export { withPorts } from "./space/ports.ts";
