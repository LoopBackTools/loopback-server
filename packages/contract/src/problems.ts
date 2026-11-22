import type { Problem, ProblemCode } from "./generated/requests.gen.ts";
import { SPEC_VOCABULARIES } from "./generated/vocabularies.gen.ts";

/**
 * How the server refuses a request, one writer for every part of it: the codes it may name, as the
 * spec declares them, and the refusals more than one part answers, each written once, so a client
 * matching one matches it wherever it comes from.
 */

/**
 * Every code the server refuses a request with (`ProblemCode`). A client matches a refusal by one
 * of these, and takes any other as a refusal it can't name: a deployment's admission refuses with
 * codes of its own, and a later release may add to these.
 */
export const CODES = SPEC_VOCABULARIES.ProblemCode;

/** A refusal: a code the contract declares, and what the caller is told. */
export const problem = (code: ProblemCode, message: string): Problem => ({ code, message });

/** What the edge and the core answer a path neither serves. */
export const NO_ROUTE: Readonly<Problem> = problem("not_found", "No such route.");

/** What the event socket answers a request that isn't a WebSocket upgrade. */
export const UPGRADE_REQUIRED: Readonly<Problem> = problem(
	"events.upgrade_required",
	"Connect with a WebSocket.",
);

/**
 * What an event ticket the server won't take is refused with, whichever part refuses it and why: one
 * it can't read, one naming a workspace with no core, or a store that didn't issue it, and one spent
 * or past its minute. One answer for them all, so it tells no one which.
 */
export const TICKET_REFUSED: Readonly<Problem> = problem(
	"auth.unauthorized",
	"The event ticket is not valid, or was already used.",
);

/**
 * What an upload's bytes are refused with when there is no upload at the address they were sent to:
 * one no store issued, at a store that takes none, or for a workspace with no core, alike, so the
 * answer tells a stranger nothing of which.
 */
export const UPLOAD_NOT_FOUND: Readonly<Problem> = problem("upload.not_found", "No such upload.");
