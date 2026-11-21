import type {
	MarkdownBlock,
	PermissionInput,
	PlanReviewInput,
	QuestionPrompt,
	ReviewPrompt,
	TerminalAnsweredInput,
} from "@loopbacktools/contract";
import { Predicate } from "effect";
import type { Schema } from "effect";

/**
 * What the Loopback plugin's hooks open: plan mode's plan as a review, and a permission prompt as a
 * question offering Allow and Deny. The hook passes on what Claude Code gave it, and the server says
 * what the person is shown, so an agent can't word a gate it wants opened. See docs/agent-tools.md,
 * "Plan mode and permission prompts".
 */

/** Which hook opened an ask, when one did: plan mode's, or a permission prompt's. */
export type Hook = "plan" | "permission";

/**
 * How long a hook's ask stays open with nothing waiting on it: an hour. Claude Code neither cancels
 * nor waits for a hook's call once its own prompt has decided, and ignores a late answer. The
 * plugin's hooks say when its own prompt answered first (`terminal_answered`): a plan's review closes
 * as the plan goes ahead, and every other hook's ask when the agent's turn ends. One they never
 * close, and no call has waited on for an hour, is closed then. A late Allow on a permission prompt
 * reaches the next identical call in the same turn, as a retry would, and nothing after: the turn's
 * end closes the prompt, and voids a reply no call took on one closed already. A plan's review can
 * span turns, as a conversation, so the turn's end leaves one that owes its agent a reply open.
 */
export const HOOK_TTL_MS = 60 * 60 * 1000;

/** Why the space closed a hook's ask nothing waited on, as the person sees it. */
export const EXPIRED = "Expired: nothing waited on it for an hour.";

/** Why a plan's review closed when ExitPlanMode went ahead with its plan, as the person sees it. */
export const APPROVED_IN_TERMINAL = "Approved in the terminal.";

/**
 * Why a hook's ask closed at the end of its agent's turn, as the person sees it. All the turn's end
 * says is that the ask's prompt is behind it: answered in the terminal either way, or ended by
 * Loopback's own answer to its call, which no one made again.
 */
export const TURN_ENDED = "Closed when the agent's turn ended.";

/**
 * Why what the plugin's hooks say the terminal answered doesn't fit its event, if it doesn't: a plan
 * names its plan; the main agent's turn names no agent and no plan; a subagent's turn names no plan.
 * A subagent's turn naming no agent fits, and closes nothing.
 */
export const terminalProblem = (answered: TerminalAnsweredInput): string | undefined => {
	switch (answered.event) {
		case "plan":
			return answered.plan === undefined ? 'A "plan" names the plan that went ahead.' : undefined;
		case "turn":
			return answered.agent !== undefined || answered.plan !== undefined
				? `A "turn" is the main agent's: it names no agent and no plan. A subagent's is "subagent_turn".`
				: undefined;
		case "subagent_turn":
			return answered.plan === undefined ? undefined : 'A "subagent_turn" names no plan.';
	}
};

/** The two choices a permission prompt offers. */
export const ALLOW = "Allow";
export const DENY = "Deny";

/**
 * The project a hook's ask is in: the last part of the session's working directory. In a worktree
 * that is the worktree's folder, not its repository's: a known gap.
 */
export const projectOf = (cwd: string): string =>
	cwd.split(/[\\/]+/).findLast((part) => part !== "") ?? cwd;

/** Text cut to at most `max` characters, the cut marked "…". Characters are code points. */
const clipped = (text: string, max: number): string => {
	const characters = Array.from(text);

	return characters.length <= max ? text : `${characters.slice(0, max - 1).join("")}…`;
};

/** Text on one line: every run of whitespace, line breaks among them, one space. */
const oneLine = (text: string): string => text.replaceAll(/\s+/g, " ").trim();

/** A line that opens or closes a fenced code block: its fence, three or more of one mark. */
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * A plan's title: its first heading's words, outside code fences, or "Plan" when it has none. Cut
 * to 200 characters, as a review's title may be.
 */
export const planTitle = (plan: string): string => {
	let fence: string | undefined;

	for (const line of plan.split(/\r?\n/)) {
		const opening = FENCE.exec(line)?.[1];

		if (fence !== undefined) {
			if (opening !== undefined && opening[0] === fence[0] && opening.length >= fence.length) {
				fence = undefined;
			}

			continue;
		}

		if (opening !== undefined) {
			fence = opening;
			continue;
		}

		const heading = /^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line)?.[1];

		if (heading !== undefined && heading.trim() !== "") {
			return clipped(oneLine(heading), 200);
		}
	}

	return "Plan";
};

/**
 * What a plan's review shows: the plan, as one markdown block, from its file. The file is the one
 * plan mode wrote, and an approval names it back to Claude Code.
 */
export const planPrompt = (input: PlanReviewInput): ReviewPrompt => {
	const block: MarkdownBlock = { type: "markdown", text: input.plan, filename: input.planFile };

	return { title: planTitle(input.plan), content: [block] };
};

/** A path as the person reads it: from the session's working directory, when it is inside it. */
const fromCwd = (path: string, cwd: string): string => {
	const base = cwd.replace(/[\\/]+$/, "");

	return base !== "" && path.startsWith(`${base}/`) ? path.slice(base.length + 1) : path;
};

/**
 * Text on one line, cut to its last `max` characters when it is longer, saying how many were cut: the
 * end of a path or a command is what decides where it acts. Only a question is cut so: its context
 * shows the whole of it.
 */
const lastOf = (text: string, max: number): string => {
	const characters = Array.from(oneLine(text));

	if (characters.length <= max) {
		return characters.join("");
	}

	const cut = characters.length - max;

	return `[${cut} ${cut === 1 ? "character" : "characters"} cut]…${characters.slice(cut).join("")}`;
};

/** Text fenced as code, whole: a fence longer than any run of backticks the text holds. */
const fenced = (text: string, info = ""): string => {
	const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
	const fence = "`".repeat(Math.max(3, longest + 1));

	return `${fence}${info}\n${text.replace(/\r?\n$/, "")}\n${fence}`;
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
 * What a tool call would do, as a permission prompt asks it, and all of it, as its context. The
 * person's Allow covers the whole input, so the context shows every field of it, whole.
 *
 * Its question names the tool and what it acts on: a Bash command (`Run "pnpm test"?`), an Edit's or
 * a Write's file, from the working directory when it is inside it (`Edit src/x.ts?`), a WebFetch's
 * URL, and otherwise the input's compact JSON. One too long for a question keeps its end, and says how
 * much was cut.
 *
 * Its context shows a Bash command and what it is for, an Edit's or a Write's full path and its
 * change or content, and a WebFetch's full URL, each whole; then every other field, as compact JSON
 * ("Other input"). An input that isn't a JSON object is shown whole, as the hook passed it. Every part
 * of the input is fenced, so nothing in it, such as an unclosed comment, can hide what follows it in
 * the inbox. Nothing is cut: an input too large for an ask is refused as any is (`checkSize`), which
 * leaves the decision to Claude Code's own prompt.
 */
export const permissionPrompt = (input: PermissionInput): QuestionPrompt => {
	const { tool, cwd } = input;
	const given = fieldsOf(input.input);
	const shown = new Set<string>();

	/** A string field of the input, marked shown when it is one. */
	const take = (name: string): string | undefined => {
		const value = given?.[name];

		if (!Predicate.isString(value)) {
			return undefined;
		}

		shown.add(name);

		return value;
	};

	const command = tool === "Bash" ? take("command") : undefined;
	const about = command === undefined ? undefined : take("description");
	const file = tool === "Edit" || tool === "Write" ? take("file_path") : undefined;
	const content = tool === "Write" && file !== undefined ? take("content") : undefined;
	const before = tool === "Edit" && file !== undefined ? take("old_string") : undefined;
	const after = tool === "Edit" && file !== undefined ? take("new_string") : undefined;
	const url = tool === "WebFetch" ? take("url") : undefined;
	const compact = given === undefined ? input.input : JSON.stringify(given);

	const asked =
		command !== undefined
			? `Run "${lastOf(command, 80)}"?`
			: file !== undefined
				? `${tool} ${lastOf(fromCwd(file, cwd), 120)}?`
				: url !== undefined
					? `Fetch ${lastOf(url, 120)}?`
					: compact === "{}" || compact.trim() === ""
						? `Use ${tool}?`
						: `Use ${tool} with ${lastOf(compact, 80)}?`;

	const rest =
		given === undefined
			? undefined
			: Object.fromEntries(Object.entries(given).filter(([name]) => !shown.has(name)));

	const parts =
		given === undefined
			? [fenced(input.input)]
			: shown.size === 0
				? [fenced(JSON.stringify(given, null, 2), "json")]
				: [
						...(command === undefined ? [] : [fenced(command, "sh")]),
						...(about === undefined ? [] : ["Description:", fenced(about)]),
						...(file === undefined ? [] : ["File:", fenced(file)]),
						...(content === undefined ? [] : ["Content:", fenced(content)]),
						...(before === undefined ? [] : ["Replace:", fenced(before)]),
						...(after === undefined ? [] : ["With:", fenced(after)]),
						...(url === undefined ? [] : ["URL:", fenced(url)]),
						...(rest === undefined || Object.keys(rest).length === 0
							? []
							: ["Other input:", fenced(JSON.stringify(rest), "json")]),
					];

	return {
		questions: [{ question: asked, options: [{ label: ALLOW }, { label: DENY }] }],
		context: parts.join("\n\n"),
	};
};
