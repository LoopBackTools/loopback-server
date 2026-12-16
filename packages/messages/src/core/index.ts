/**
 * Messages' core: the stores, each a SQLite Durable Object, which a deployment declares by these
 * names, and the entrypoint in front of them. Each board is a `Board`, one append-only history of its
 * entries (docs/messages.md, "The history"); each workspace has a `Directory` of its boards; and
 * `MessagesCore` is what an edge and a host call, over a service binding. A deployment that counts its
 * boards' new threads exports the `Board` `withThreadCounts` makes, over its own count port
 * (`ThreadCounts`).
 */
export { Board } from "./board/object.ts";

export { withThreadCounts } from "./board/ports.ts";

export { ThreadCounts, type ThreadsPublished } from "./thread-counts.ts";

export { MessagesCore } from "./core.ts";

export type { MessagesBindings } from "./core.ts";

export { Directory } from "./directory.ts";
