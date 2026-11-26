import { Predicate } from "effect";
import type { Schema } from "effect";
import type { Answered, PermissionRequest } from "./generated/schemas.gen.ts";

/**
 * A permission prompt, as the Loopback plugin's hook opens one: a question about a tool call,
 * offering Allow and Deny, carrying the call it is about (`Ask.permission`). The server words the
 * question from the call's parts and reads the person's answer by these, and an inbox draws the call
 * and offers the choices by the same, so the two cannot disagree. See docs/agent-tools.md, "Plan mode
 * and permission prompts".
 */

/** The choice of a permission prompt that allows its call, as the server offers it. */
export const ALLOW = "Allow";

/** The choice of a permission prompt that denies its call. */
export const DENY = "Deny";

/**
 * Whether an answer to a permission prompt allows its call: Allow picked, alone. Words alone, or
 * Deny, never do.
 */
export const allowsCall = (reply: Pick<Answered, "answers">): boolean => {
	const [answer] = reply.answers;

	return answer?.selected.length === 1 && answer.selected[0] === ALLOW;
};

/**
 * What a tool call shows, as a permission prompt asks it: the parts of its input drawn on their own,
 * each only where it is a string, then every other field. The person's Allow covers the whole input,
 * so every part of it is among these.
 */
export interface ToolCallParts {
	/** A Bash call's `command`. */
	readonly command: string | undefined;
	/** What a Bash call is for, in Claude Code's words: its `description`, beside a command. */
	readonly description: string | undefined;
	/** The file an Edit or a Write acts on: its `file_path`. */
	readonly file: string | undefined;
	/** What an Edit replaces, its `old_string`, and what with, its `new_string`, beside its file. */
	readonly before: string | undefined;
	readonly after: string | undefined;
	/** What a Write writes, its `content`, beside its file. */
	readonly content: string | undefined;
	/** The page a WebFetch fetches: its `url`. */
	readonly url: string | undefined;
	/**
	 * Every other field of the input, in its order: all of it where no part is drawn on its own, and
	 * none where the input isn't a JSON object.
	 */
	readonly rest: Schema.JsonObject;
	/** The input as the hook passed it, where it isn't a JSON object, which shows whole. */
	readonly whole: string | undefined;
}

/**
 * A character that draws nothing: a control, a format character (bidi's controls among them, which
 * reorder the words around them without drawing themselves) or one Unicode says to ignore. Tab, line
 * breaks and the like are not among them here: they are whitespace, which runs into one space. Nor
 * are the joiners and the emoji selectors words need, as the inbox draws them: the zero-width
 * non-joiner and joiner, which join or part letters and make one emoji of several, and the selectors
 * that draw a character as text or as an emoji.
 */
const DRAWS_NOTHING =
	/(?![\t\n\v\f\r]|\u200C|\u200D|\uFE0E|\uFE0F)[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

/** How long the agent's words for a call are drawn, in characters, before they are cut. */
const AGENT_WORDS_MAX = 120;

/**
 * What the agent says a Bash call is for, as an inbox draws it beside the call, marked as the
 * agent's: its `description` on one line, with every character that draws nothing taken out but the
 * joiners and emoji selectors its words need (`DRAWS_NOTHING`), cut at
 * 120 characters keeping its start, "…" marking the cut. Characters are code points, so a cut never
 * splits one. `undefined` for a call with no description, or one that is blank once those are out:
 * nothing is drawn beside it. Its question names the call itself, and its context keeps the
 * description whole.
 */
export const agentWords = (description: string | undefined): string | undefined => {
	if (description === undefined) {
		return undefined;
	}

	const line = description.replaceAll(DRAWS_NOTHING, "").replaceAll(/\s+/g, " ").trim();
	const characters = Array.from(line);

	if (characters.length === 0) {
		return undefined;
	}

	return characters.length <= AGENT_WORDS_MAX
		? line
		: `${characters.slice(0, AGENT_WORDS_MAX - 1).join("")}…`;
};

/** Whether a JSON value is an object, not an array, a string, a number, a boolean or null. */
const isJsonObject = (value: Schema.Json): value is Schema.JsonObject => Predicate.isObject(value);

/** A tool's input, parsed from the JSON the hook passes it as, when it is a JSON object. */
const fieldsOf = (input: string): Schema.JsonObject | undefined => {
	try {
		// oxlint-disable-next-line typescript/no-unsafe-assignment -- conflict: JSON.parse returns any, and what it parses is JSON
		const parsed: Schema.Json = JSON.parse(input);

		return isJsonObject(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
};

/**
 * What a tool call shows (`ToolCallParts`): Bash's `command`, and its `description` where it has
 * one; Edit's `file_path`, then its `old_string` and `new_string`; Write's `file_path`, then its
 * `content`; WebFetch's `url`; and every other field as the rest, in the input's order.
 */
export const toolCallParts = (
	request: Pick<PermissionRequest, "tool" | "input">,
): ToolCallParts => {
	const { tool } = request;
	const fields = fieldsOf(request.input);

	if (fields === undefined) {
		return {
			command: undefined,
			description: undefined,
			file: undefined,
			before: undefined,
			after: undefined,
			content: undefined,
			url: undefined,
			rest: {},
			whole: request.input,
		};
	}

	const taken = new Set<string>();

	/** A string field of the input, taken out of the rest where it is one. */
	const take = (name: string): string | undefined => {
		const value = fields[name];

		if (!Predicate.isString(value)) {
			return undefined;
		}

		taken.add(name);

		return value;
	};

	const command = tool === "Bash" ? take("command") : undefined;
	const description = command === undefined ? undefined : take("description");
	const file = tool === "Edit" || tool === "Write" ? take("file_path") : undefined;
	const content = tool === "Write" && file !== undefined ? take("content") : undefined;
	const before = tool === "Edit" && file !== undefined ? take("old_string") : undefined;
	const after = tool === "Edit" && file !== undefined ? take("new_string") : undefined;
	const url = tool === "WebFetch" ? take("url") : undefined;

	return {
		command,
		description,
		file,
		before,
		after,
		content,
		url,
		rest: Object.fromEntries(Object.entries(fields).filter(([name]) => !taken.has(name))),
		whole: undefined,
	};
};
