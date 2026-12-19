import type { Problem, ProblemCode } from "./generated/requests.gen.ts";
import { SPEC_VOCABULARIES } from "./generated/vocabularies.gen.ts";

/**
 * Connect's contract, as code: the types its TypeSpec definition (spec/main.tsp) generates, and its
 * wire. The Effect schemas a reader decodes with are `@loopbacktools/connect/contract/schema`, and the
 * OpenAPI document `@loopbacktools/connect/contract/document`. It imports nothing but Effect, so it
 * loads in any runtime.
 */

export * from "./generated/requests.gen.ts";

export * from "./generated/vocabularies.gen.ts";

export * from "./wire.ts";

/** Every code Connect refuses a request with. */
export const CODES = SPEC_VOCABULARIES.ProblemCode;

/** A refusal: a code the contract declares, and what the caller is told. */
export const problem = (
	code: ProblemCode,
	message: string,
	more: Pick<Problem, "retryAfterSeconds" | "now"> = {},
): Problem => ({ code, message, ...more });
