/**
 * Messages' contract as a reader decodes it: Effect schemas for every message at the latest
 * revision, generated from the spec (scripts/schemas.ts). `Entry` and `LiveFrame` each have an
 * `unknown` member, so a reader that meets an entry of a kind, or a frame of a type, from a newer
 * revision passes over it, its cursor moving on, instead of failing the page or the socket around it.
 * Decode what you receive with these; never cast it. See
 * docs/versioned-messages.md. Loopback's contract publishes its own the same way
 * (packages/contract/src/schema.ts).
 */
export * from "./generated/schemas.gen.ts";

export type { UnknownEntry, UnknownFrame } from "./unknown.ts";
