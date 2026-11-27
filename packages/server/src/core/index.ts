/**
 * A whole core Worker: `export { Core, Space, Person } from "@loopbacktools/server/core"`, with
 * `Space` and `Person` declared as SQLite Durable Objects, `FILES` bound to R2 and
 * `CF_VERSION_METADATA` declared, `IMAGES` bound to Cloudflare Images for it to take pictures, and
 * `LOOPBACK_STORE_LOCATION` set where the stores should be made. It has no default export, so no
 * route reaches it: an edge calls it through a service binding that names its `Core` entrypoint.
 */
export { Core } from "./core.ts";

export { AskEvents, AskEventsUnavailable, type ChangeDraft } from "./domain/events.ts";

export type { CoreBindings } from "./env.ts";

/**
 * Where the workspace's picture and each person's are kept in `FILES`, and the shape of a picture's
 * id, which the platform picks, so a host can check one before it records it.
 */
export { isPictureId, pictureKey, picturesOf } from "./pictures.ts";

export type { PictureHolder } from "../rpc.ts";

export { Space } from "./space/object.ts";

/**
 * Where a deployment may have its stores made, as `LOOPBACK_STORE_LOCATION` names one: the core
 * refuses any other, so a deployment that chooses a location offers one of these.
 */
export { isStoreLocation, STORE_LOCATIONS, type StoreLocation } from "./space/rpc.ts";

export { Person, withAskEvents } from "./space/person.ts";
