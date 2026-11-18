import type {
	MarkdownBlock,
	PermissionInput,
	PlanReviewInput,
	QuestionPrompt,
	ReviewPrompt,
} from "@loopbacktools/contract";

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
 * nor waits for a hook's call once its own prompt has decided, and ignores a late answer, so an ask
 * no call has waited on that long is closed, and a late Allow can never reach a different call.
 */
export const HOOK_TTL_MS = 60 * 60 * 1000;

/** Why the space closed a hook's ask, as the person sees it. */
export const EXPIRED = "Expired: nothing waited on it for an hour.";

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
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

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
		if (heading !== undefined && heading.trim() !== "") return clipped(oneLine(heading), 200);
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
 * The most a permission prompt's context shows of each part of a tool's input: enough to judge it
 * by, short enough that a large Write still fits an ask.
 */
const SHOWN_MAX = 16_000;

/**
 * Text fenced as code, cut to `SHOWN_MAX` characters inside its fence: a fence longer than any run
 * of backticks the text holds.
 */
const fenced = (text: string, info = ""): string => {
	const shown = clipped(text, SHOWN_MAX);
	const longest = Math.max(0, ...(shown.match(/`+/g) ?? []).map((run) => run.length));
	const fence = "`".repeat(Math.max(3, longest + 1));
	return `${fence}${info}\n${shown.replace(/\r?\n$/, "")}\n${fence}`;
};

/** A string field of a tool's input, when it has one. */
const field = (input: unknown, name: string): string | undefined => {
	if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
	const value: unknown = (input as Record<string, unknown>)[name];
	return typeof value === "string" ? value : undefined;
};

/** A tool's input, parsed from the JSON the hook passes it as, or `undefined` when it isn't JSON. */
const parsed = (input: string): unknown => {
	try {
		return JSON.parse(input) as unknown;
	} catch {
		return undefined;
	}
};

/**
 * What a tool call would do, as a permission prompt asks it, and everything it would do, as its
 * context. Its question names the tool and what it acts on: a Bash command (`Run "pnpm test"?`), an
 * Edit's or a Write's file, from the working directory when it is inside it (`Edit src/x.ts?`), a
 * WebFetch's URL, and otherwise the input's compact JSON, cut short. Its context is the whole input:
 * a Bash command and what it is for, a Write's content, an Edit's change, and any other input as
 * JSON.
 */
export const permissionPrompt = (input: PermissionInput): QuestionPrompt => {
	const { tool, cwd } = input;
	const given = parsed(input.input);
	const command = tool === "Bash" ? field(given, "command") : undefined;
	const file = tool === "Edit" || tool === "Write" ? field(given, "file_path") : undefined;
	const url = tool === "WebFetch" ? field(given, "url") : undefined;
	const compact = given === undefined ? input.input : JSON.stringify(given);
	const asked =
		command !== undefined
			? `Run "${clipped(oneLine(command), 80)}"?`
			: file !== undefined
				? `${tool} ${clipped(oneLine(fromCwd(file, cwd)), 120)}?`
				: url !== undefined
					? `Fetch ${clipped(oneLine(url), 120)}?`
					: compact === "{}" || compact === ""
						? `Use ${tool}?`
						: `Use ${tool} with ${clipped(oneLine(compact), 80)}?`;
	const about = clipped(field(given, "description") ?? "", SHOWN_MAX);
	const content = tool === "Write" ? field(given, "content") : undefined;
	const before = tool === "Edit" ? field(given, "old_string") : undefined;
	const after = tool === "Edit" ? field(given, "new_string") : undefined;
	const context =
		command !== undefined
			? [...(about === "" ? [] : [about]), fenced(command, "sh")].join("\n\n")
			: content !== undefined
				? fenced(content)
				: before !== undefined && after !== undefined
					? ["Replace:", fenced(before), "With:", fenced(after)].join("\n\n")
					: given === undefined
						? fenced(input.input)
						: fenced(JSON.stringify(given, null, 2), "json");
	return {
		questions: [{ question: asked, options: [{ label: ALLOW }, { label: DENY }] }],
		context,
	};
};
