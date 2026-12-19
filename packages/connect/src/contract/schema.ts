/**
 * Connect's contract as a reader decodes it: an Effect schema for every message at the latest
 * revision, generated from the spec (scripts/schemas.ts). Decode what you receive with these; never
 * cast it.
 */
export * from "./generated/schemas.gen.ts";

export type { UnknownMessage } from "./unknown.ts";
