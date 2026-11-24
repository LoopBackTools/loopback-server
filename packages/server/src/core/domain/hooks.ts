import { ALLOW, allowsCall, DENY, shellCommands, toolCallParts } from "@loopbacktools/contract";
import type {
	MarkdownBlock,
	PermissionDeniedInput,
	PermissionInput,
	PermissionRequest,
	PlanReviewInput,
	QuestionPrompt,
	Reply,
	ReviewPrompt,
	ShellCommand,
	ToolCallParts,
	UpdatePrompt,
} from "@loopbacktools/contract";
import { MAX_ASK_BYTES } from "./ask.ts";
import { bytesOf } from "./batches.ts";
import type { Schema } from "effect";

/**
 * What the Loopback plugin's hooks open: plan mode's plan as a review, a permission prompt as a
 * question offering Allow and Deny, and a call auto mode blocked as an update. The hook passes on
 * what Claude Code gave it, and the server says what the person is shown, so an agent can't word a
 * gate it wants opened. See docs/agent-tools.md, "Plan mode and permission prompts".
 */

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
 * The project a hook's ask is in: the last part of the session's working directory, the one place it
 * is worked out. In a worktree that is the worktree's folder, not its repository's: a known gap.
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

/**
 * What a tool call would do, as a permission prompt asks it, and all of it, as its context. The
 * person's Allow covers the whole input, so the context shows every field of it, whole. Its parts
 * are the contract's (`toolCallParts`), which an inbox draws the call by.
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
	const parts = toolCallParts(input);
	const { command, file, url, rest, whole } = parts;

	// With no part drawn on its own, the rest is every field of the input.
	const compact = whole ?? JSON.stringify(rest);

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

	return {
		questions: [{ question: asked, options: [{ label: ALLOW }, { label: DENY }] }],
		context: drawnCall(partsOf(parts, file)).join("\n\n"),
	};
};

/** A part of a tool call as drawn: what it is, when it says, its text, and its fence's info string. */
interface Part {
	readonly label?: string;
	readonly text: string;
	readonly info?: string;
}

/** The part `text` is, under `label`, where the input has it. */
const labelled = (label: string, text: string | undefined): ReadonlyArray<Part> =>
	text === undefined ? [] : [{ label, text }];

/**
 * A tool call's input, all of it, part by part (`toolCallParts`), as a permission prompt's context
 * shows it, with a file's path as `file` gives it: a Bash command and what it is for, an Edit's or a
 * Write's file and its change or content, and a WebFetch's URL, then every other field as compact
 * JSON ("Other input"). With no part drawn on its own, the input is one part, as JSON, and one that
 * isn't a JSON object is one part, whole, as the hook passed it.
 */
const partsOf = (parts: ToolCallParts, file: string | undefined): ReadonlyArray<Part> => {
	const { command, description, content, before, after, url, rest, whole } = parts;

	if (whole !== undefined) {
		return [{ text: whole }];
	}

	if (
		[command, description, file, content, before, after, url].every((part) => part === undefined)
	) {
		return [{ text: JSON.stringify(rest, null, 2), info: "json" }];
	}

	return [
		...(command === undefined ? [] : [{ text: command, info: "sh" }]),
		...labelled("Description", description),
		...labelled("File", file),
		...labelled("Content", content),
		...labelled("Replace", before),
		...labelled("With", after),
		...labelled("URL", url),
		...(Object.keys(rest).length === 0
			? []
			: [{ label: "Other input", text: JSON.stringify(rest), info: "json" }]),
	];
};

/** What follows a part of a blocked call cut to fit its update (`deniedUpdate`). */
const CUT = `(cut at ${MAX_ASK_BYTES / 1024} KiB)`;

/**
 * Text cut to its first `most` UTF-16 units, or one fewer where the last of them would be the first
 * half of a character's surrogate pair, so a cut never ends inside a character.
 */
const cutTo = (text: string, most: number): string => {
	const last = text.charCodeAt(most - 1);

	return text.slice(0, last >= 0xd8_00 && last <= 0xdb_ff ? most - 1 : most);
};

/**
 * A tool call's parts drawn, each labelled and fenced, so nothing in one, such as an unclosed
 * comment, can hide what follows it in the inbox: each whole, or, where it is longer than `most`
 * UTF-16 units, cut to them (`cutTo`), then said to be cut (`CUT`).
 */
const drawnCall = (parts: ReadonlyArray<Part>, most = Infinity): ReadonlyArray<string> =>
	parts.flatMap(({ label, text, info }) => {
		const cut = text.length > most;

		return [
			...(label === undefined ? [] : [`${label}:`]),
			fenced(cut ? cutTo(text, most) : text, info),
			...(cut ? [CUT] : []),
		];
	});

/**
 * What `shown` shows that fits an ask (`MAX_ASK_BYTES`), given how many UTF-16 units of each of its
 * parts it may show: all of it, when that fits, and otherwise the most that does, found by halving
 * between none and the longest part, or `MAX_ASK_BYTES` units, as no part cut to as many fits. When
 * none fits, as when what it shows beside its parts is too large alone, it shows none of each part
 * too long, which `checkSize` refuses.
 */
const fitting = <A>(shown: (most: number) => A, longest: number): A => {
	const fits = (shows: A) => bytesOf(shows) <= MAX_ASK_BYTES;
	const whole = shown(Infinity);

	if (fits(whole)) {
		return whole;
	}

	// `shown(over)` never fits, and `shown(most)` does once any halving has.
	let most = 0;
	let over = Math.min(longest, MAX_ASK_BYTES);

	while (over - most > 1) {
		const half = Math.floor((most + over) / 2);

		if (fits(shown(half))) {
			most = half;
		} else {
			over = half;
		}
	}

	return shown(most);
};

/**
 * Whether a reply on a permission prompt is the person's Deny: an answer without Allow picked alone
 * (`allowsCall`), with their words or none.
 */
export const deniesCall = (reply: Reply): boolean =>
	reply.outcome === "answered" && !allowsCall(reply);

/**
 * A tool call's input as its permission prompt is keyed by, with the agent, the session, the tool and
 * the working directory, so the same call made again finds the prompt, and the person's decision on
 * it (`Space.permission`). A Bash call's command is keyed as the shell reads it (`shellCommands`):
 * its commands' words and the operators between them, so the same command written again with other
 * quotes, spacing or a comment is the same call, and any change to what it runs is another. Beside
 * it, every other field of its input but the two that change nothing it runs: `description`, which a
 * model words afresh when it makes the call again, and `timeout`. So running it in the background, or
 * outside the sandbox, is another call. Any other tool's input, and a Bash call's with no command, is
 * keyed as the hook passed it.
 */
export const keyedInput = (
	input: Pick<PermissionInput, "tool" | "input">,
):
	| string
	| {
			readonly shell: ReadonlyArray<ShellCommand>;
			readonly rest: Schema.JsonObject;
	  } => {
	const { command, rest } = toolCallParts(input);

	if (command === undefined) {
		return input.input;
	}

	return {
		shell: shellCommands(command),
		rest: Object.fromEntries(Object.entries(rest).filter(([name]) => name !== "timeout")),
	};
};

/**
 * What the person is told of a tool call Claude Code's auto mode blocked, as an update: titled
 * "Auto mode blocked: <tool>", cut to 200 characters as an update's title may be; its body draws the
 * call as a permission prompt's context does (`drawnCall`), but for a file's path, shown from the
 * working directory when it is inside it, as a prompt's question shows it, nothing riding on the
 * whole path, as no Allow does; then why the classifier blocked it, fenced as every part is, when
 * Claude Code said.
 *
 * It is never refused for the size of the call: nothing is decided on it, so unlike a permission
 * prompt it need not show all of it. A call too large to show whole shows the most of it that fits
 * an ask (`fitting`), each part longer than that cut to it and said to be cut, the title and the
 * reason whole. Only a reason too large for an ask, which Claude Code never passes, is refused, as
 * any update is (`checkSize`). A call larger than an MCP request may be, 4 MiB, is refused with 413
 * before it reaches the server, so the person is never told of it: the plugin's hook can't cut it.
 */
export const deniedUpdate = (input: PermissionDeniedInput): UpdatePrompt => {
	const toolCall = toolCallParts(input);
	const file = toolCall.file === undefined ? undefined : fromCwd(toolCall.file, input.cwd);
	const parts = partsOf(toolCall, file);
	const title = clipped(`Auto mode blocked: ${input.tool}`, 200);
	const reason = input.reason.trim() === "" ? [] : ["Reason:", fenced(input.reason)];

	return fitting(
		(most) => ({ title, body: [...drawnCall(parts, most), ...reason].join("\n\n") }),
		Math.max(...parts.map((part) => part.text.length)),
	);
};

/**
 * The tool call an update telling of a block tells of, as it is kept with it: the call the hook
 * passed on, its input cut to fit an ask when it doesn't (`fitting`), never inside a character.
 * Nothing shows it, and the update's key holds the input whole, so the update's row stays as small
 * as an ask is: kept whole, a call sent over HTTP, which no 4 MiB cap guards as MCP's does, could
 * pass the 8 MB a store's row may hold, and the update would never open. Kept with the update
 * (`AskRecord.hookRequest`), it marks it as one no agent follows (`unheard`).
 */
export const blockedCall = (input: PermissionDeniedInput): PermissionRequest => {
	const { tool, cwd } = input;

	return fitting((most) => ({ tool, input: cutTo(input.input, most), cwd }), input.input.length);
};
