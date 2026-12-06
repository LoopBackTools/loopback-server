import type { Problem, ProblemCode } from "./generated/requests.gen.ts";
import { SPEC_VOCABULARIES } from "./generated/vocabularies.gen.ts";

/**
 * Messages' contract, as code: the types its TypeSpec definition (spec/main.tsp) generates, which
 * the domain, the stores, the edge and the client are all written against, and how a refusal is
 * written. The Effect schemas a reader decodes with are `@loopbacktools/messages/contract/schema`
 * (schema.ts), and the OpenAPI document `@loopbacktools/messages/contract/document`. The contract
 * imports nothing but Effect, so it loads in any runtime. The validators the edge serves with are
 * generated into the edge, never here.
 */

export * from "./generated/requests.gen.ts";

export * from "./generated/vocabularies.gen.ts";

export { API_PATH, FOR_HEADER, LABEL_HEADER, NO_ROUTE, PREFIX, REVISION_HEADER } from "./wire.ts";

export { readRevision, RELOAD_CODE, writeRevision } from "./versions.ts";

/**
 * Every code Messages refuses a request with (`ProblemCode`). A client matches a refusal by one of
 * these, and takes any other as a refusal it can't name: a deployment's gate refuses with codes of
 * its own.
 */
export const CODES = SPEC_VOCABULARIES.ProblemCode;

/** A refusal: a code the contract declares, and what the caller is told. */
export const problem = (code: ProblemCode, message: string): Problem => ({ code, message });
