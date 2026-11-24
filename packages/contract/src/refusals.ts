import type { ProblemCode } from "./generated/requests.gen.ts";

/**
 * A refusal as an agent reads it, on MCP: the text of a tool's error, as JSON. Claude Code keeps only
 * an error's text, dropping `structuredContent`, `_meta` and JSON-RPC data, so everything a reader
 * needs is here, and a reader matches `code`, never `message`.
 */
export interface AgentRefusal {
	/** The version of this shape. A later one only adds fields, or takes another number. */
	readonly v: 1;
	/** A stable reason: one of `ProblemCode`, or a deployment's own. */
	readonly code: ProblemCode | (string & {});
	/** Why, in words for the agent, and through it the person. */
	readonly message: string;
	/** How many seconds until the same call may be taken, or `null` when time alone won't change it. */
	readonly retryAfter: number | null;
	/** What the agent does now. */
	readonly next: string;
	/** On `plugin.version_unsupported`: every version this server serves. */
	readonly supported?: ReadonlyArray<number>;
}

/** What is refused, and why, before it is worded for an agent. */
export interface Refused {
	readonly code: string;
	readonly message: string;
	readonly retryAfterSeconds?: number;
	/** What the agent does now, in the refuser's words: the code's own (`nextFor`) when absent. */
	readonly next?: string;
	readonly supported?: ReadonlyArray<number>;
}

/** What an agent does when a call is refused and it can't put the question to the person here. */
const IN_CONVERSATION = "Ask the person in the conversation instead.";

/** What an agent does when the call itself is what's wrong. */
const CORRECT_THE_CALL = "Correct the call as the message says, then make it again.";

/** What an agent does when the ask has moved since it read it. */
const READ_THE_ASK = "Read the ask with read_ask, then make the move it needs now.";

/** What an agent does on a refusal of each code the server has for an agent's own calls. */
const NEXT: ReadonlyMap<string, string> = new Map<ProblemCode, string>([
	["request.invalid", CORRECT_THE_CALL],
	["content.invalid", CORRECT_THE_CALL],
	["not_found", "Find the ask's askId with search_asks, then make the call again."],
	["ask.closed", "Open a new ask if you still need the person."],
	["ask.open", READ_THE_ASK],
	["ask.changed", READ_THE_ASK],
	["ask.agent_turn", READ_THE_ASK],
	["core.retry_later", "Make the same call again after retryAfter seconds."],
	["plugin.version_unsupported", "Tell the person to update the Loopback plugin."],
]);

/** What an agent does now that a call is refused with `code`. */
export const nextFor = (code: string): string => NEXT.get(code) ?? IN_CONVERSATION;

/** A refusal as an agent reads it. */
export const refusalOf = (refused: Refused): AgentRefusal => {
	const told: AgentRefusal = {
		v: 1,
		code: refused.code,
		message: refused.message,
		retryAfter: refused.retryAfterSeconds ?? null,
		next: refused.next ?? nextFor(refused.code),
	};

	return refused.supported === undefined ? told : { ...told, supported: refused.supported };
};

/** A refusal as an agent reads it, as the text of a tool's error. */
export const agentRefusal = (refused: Refused): string => JSON.stringify(refusalOf(refused));
