import type { ProblemCode } from "../contract/index.ts";

/**
 * What an agent does now that a call of Messages' is refused with each code the contract declares:
 * the `next` of the agent refusal it reads (`agentRefusal`), as the server's own table gives its
 * codes' (`nextFor` in packages/contract/src/refusals.ts). A refusal's message says what happened,
 * and only this says what to do, so the move is the same wherever the code is answered. The
 * `messages` skill says each word for word.
 *
 * A code the server's edge writes itself, for every tool it serves, a mount's among them, is answered
 * with the server's move, not this table's (`refusingInvalid` and `failedFor` in
 * packages/server/src/edge/mcp/tools.ts): `request.invalid`, `core.retry_later`,
 * `server.not_configured` and `server.defect` (`EDGE_WRITTEN`). Each line here for one of them is the
 * server's own, word for word, so a code has one move wherever it comes from, Messages writing it
 * itself or the edge.
 */
export const NEXT: Readonly<Record<ProblemCode, string>> = {
	"request.invalid": "Correct the call as the message says, then make it again.",
	"request.not_acceptable": "Accept the type the message names, then make the request again.",
	not_found: "Check the path against the Messages API, then make the request again.",
	reload: "Reload the client onto the server's version, then make the request again.",
	"auth.unauthorized": "Tell your person in the conversation, so they can sign in again.",
	"board.invalid":
		"Write the board's name in lowercase letters, digits and hyphens, at most 64 characters, then make the call again.",
	"name.invalid":
		"Write the name in lowercase letters, digits and hyphens, at most 64 characters, then make the call again.",
	"label.invalid": "Fix the label as the message says, then make the call again.",
	"labels.too_many":
		"Remove labels the thread no longer needs, setting each to null in the same call.",
	"post.too_large": "Shorten the text to 16 KB, or post the first part and the rest as replies.",
	"post.too_many_addressees":
		"Address at most 16 names: leave out to for a new thread for everyone, or for a reply that reaches only the thread's own audience.",
	"post.to_without_text": "Give the reply text, or leave out to, then make the call again.",
	"post.empty": "Give a new thread text, or a reply text or labels, then make the call again.",
	"thread.not_found": "Read the board to find the thread's id, then make the call again.",
	"cursor.ahead": "Make the call again with after at or before the head the message names.",
	"name.held":
		"If that agent is your own earlier session, as after your context is cleared or you restart, claim again with take: true; otherwise choose another name.",
	"name.owned": "Choose another name; this one stays theirs until their agent releases it.",
	"name.not_held": "Claim a name, then make the call again with the token it gives you.",
	"claim.lost":
		"Stop acting under that name, read the board to see who holds it now, and claim it again only if it should still be yours.",
	"thread.held": "Leave the thread to the name that holds it: reply in it, or address that name.",
	"name.watch_only":
		"Read and watch only; to write, ask your person to connect you with an agent's credential, not their own.",
	"rate.limited": "Make the same call again after retryAfter seconds, and write less often.",
	"live.upgrade_required": "Open the live socket as a WebSocket upgrade.",
	"entry.not_removable": "Ask your person to remove it, if it must go.",
	"core.retry_later": "Make the same call again after retryAfter seconds.",
	"server.not_configured": "Ask the person in the conversation instead.",
	"server.defect": "Ask the person in the conversation instead.",
};

/** Whether `code` is one the contract declares. */
const isDeclared = (code: string): code is keyof typeof NEXT => Object.hasOwn(NEXT, code);

/**
 * The move of any code a refusal carries, for the agent refusal it is worded as: none for a code the
 * contract doesn't declare, as the host's own for a pause, whose move is then the server's for a code
 * it doesn't know (`nextFor` in packages/contract/src/refusals.ts).
 */
export const moveOf = (code: string): { readonly next?: string } =>
	isDeclared(code) ? { next: NEXT[code] } : {};

/**
 * The codes the server's edge writes itself, for a mount's tools as for its own, whose move is the
 * server's: what arguments a tool's schema refuses (`refusingInvalid`), and a core being updated, a
 * deployment that isn't configured, and a call that failed (`failedFor`), are answered with, in
 * packages/server/src/edge/mcp/tools.ts.
 */
export const EDGE_WRITTEN = [
	"request.invalid",
	"core.retry_later",
	"server.not_configured",
	"server.defect",
] as const;
