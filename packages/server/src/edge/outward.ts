import { SHELL_READING_MOST, shellCommands } from "@loopbacktools/contract";
import type { ShellReading } from "@loopbacktools/contract";
import { Option, Schema } from "effect";

/**
 * The commands that act outside the person's machine, which the Loopback plugin's hook before Claude
 * Code's own check (PreToolUse) puts to the person, however the session's permissions would let them
 * run: a push, a secret read, a deploy, a publish, a pull request opened or merged, a release. The
 * hook sends every command the agent runs; the server alone decides which of them is one of these.
 * Every other command is matched here, in memory, and dropped: it is never stored, logged, counted
 * or answered back (`ask_permission` in `agent.ts`).
 *
 * Each family is a program and the words that follow it, matched as whole words, so `git push-hooks`
 * is no push. The line is read as a shell reads it, as far as this says:
 *
 * - **Every command in a line**, split on `&&`, `||`, `;`, `|`, `&`, new lines, `(`, `)`, `$(` and
 *   backticks, including a substitution inside double quotes. Quoted words are words, so
 *   `echo "git push"` runs no push. A comment is no command. The contract's `shellCommands` reads
 *   the line.
 * - **What runs**, past variable assignments (`FOO=1`), the words a command opens with (`{`, `!`,
 *   `then`, `do` and the rest), and the wrappers that run another program: `command`, `exec`,
 *   `nohup`, `time`, `sudo` and `env`, each with its options, and env's `-S` split.
 * - **The program by its name**, whatever path runs it (`/usr/bin/git`), or a `\` before it.
 * - **A shell's script**: `bash -c`, `sh -c`, `zsh -lc` and the rest look inside the script.
 * - **What can't be read**: a command longer than `COMMAND_MAX`, one that nests scripts, env's splits
 *   or substitutions deeper than they are read, or that takes more reading than one may, and a Bash
 *   call without a command, are put to the person too, who can see what they are.
 * - **Each program's options** before the next word of the family: git's global options
 *   (`-C <dir>`, `-c <k=v>`, `--no-pager`, `--git-dir`, `--work-tree` and the rest), pnpm's
 *   `-r` and `--filter <pkg>`, npx's `-y`, and so on, the ones that take a value with it.
 *
 * An option it doesn't know is taken for one without a value, so the word after it can still match.
 */

/** The families of outward commands, each a program and the words that follow it. */
export const OUTWARD_COMMANDS: ReadonlyArray<ReadonlyArray<string>> = [
	["git", "push"],
	["op", "read"],
	["op", "item"],
	["op", "run"],
	["node", "scripts/deploy.ts"],
	["wrangler", "deploy"],
	["npx", "wrangler", "deploy"],
	["pnpm", "wrangler", "deploy"],
	["wrangler", "secret"],
	["npx", "wrangler", "secret"],
	["pnpm", "wrangler", "secret"],
	["npm", "publish"],
	["pnpm", "publish"],
	["gh", "pr", "create"],
	["gh", "pr", "merge"],
	["gh", "release", "create"],
];

/** The longest command that is read, in characters. */
const COMMAND_MAX = 64 * 1024;

/** How deep a line may nest shells' scripts and env's splits and still be read. */
const MAX_DEPTH = 8;

/** A word still to be read, and how many scripts and splits deep it stands. */
interface Word {
	readonly text: string;
	readonly depth: number;
}

/** The words a command may open with before what it runs. */
const OPENERS: ReadonlySet<string> = new Set([
	"{",
	"}",
	"!",
	"if",
	"then",
	"else",
	"elif",
	"do",
	"while",
	"until",
]);

/** A variable assignment, as a command opens with to set it for what it runs. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** The shells whose `-c` runs a script, which is matched as a line of its own. */
const SHELLS: ReadonlySet<string> = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"]);

/** The options of each program, wrapper or family word that take the next word as their value. */
const VALUED = new Map<string, ReadonlySet<string>>([
	[
		"git",
		new Set([
			"-C",
			"-c",
			"--git-dir",
			"--work-tree",
			"--namespace",
			"--super-prefix",
			"--config-env",
		]),
	],
	["pnpm", new Set(["-C", "--dir", "-F", "--filter", "--filter-prod", "--reporter", "--loglevel"])],
	[
		"npm",
		new Set([
			"-w",
			"--workspace",
			"--prefix",
			"--loglevel",
			"--registry",
			"--userconfig",
			"--cache",
		]),
	],
	["npx", new Set(["-p", "--package", "--cache", "--userconfig"])],
	["wrangler", new Set(["-c", "--config", "-e", "--env", "--cwd", "--env-file"])],
	["gh", new Set(["-R", "--repo"])],
	["op", new Set(["--account", "--config", "--session", "--encoding"])],
	[
		"node",
		new Set([
			"-r",
			"--require",
			"--import",
			"--loader",
			"--experimental-loader",
			"--env-file",
			"--conditions",
			"-C",
		]),
	],
	["command", new Set()],
	["exec", new Set(["-a"])],
	["nohup", new Set()],
	["time", new Set()],
	["sudo", new Set(["-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-U"])],
	["env", new Set(["-u", "--unset", "-C", "--chdir"])],
]);

/** The wrappers that run the program after their options. */
const WRAPPERS: ReadonlySet<string> = new Set(["command", "exec", "nohup", "time", "sudo", "env"]);

/** A word as a program's name: its last path part, with a `\` that skips an alias taken off. */
const nameOf = (word: string): string => (word.split("/").at(-1) ?? word).replace(/^\\/, "");

/** Whether a word is an option: a dash and more, `--` aside, which ends the options. */
const isOption = (word: string | undefined): word is string =>
	word !== undefined && word.length > 1 && word.startsWith("-") && word !== "--";

/**
 * Where the words after `from` stop being `program`'s options: past each option, and the value of
 * one that takes it (`VALUED`), and past a `--` that ends them.
 */
const pastOptions = (program: string, words: ReadonlyArray<string>, from: number): number => {
	let at = from;

	while (isOption(words[at])) {
		at += VALUED.get(program)?.has(words[at] ?? "") === true ? 2 : 1;
	}

	return words[at] === "--" ? at + 1 : at;
};

/**
 * An option of env's that splits a text into the words it runs, as `-S text`, `-Stext`, `-iS text` and
 * `--split-string=text` do, up to where its text begins.
 */
const SPLITS = /^(?:-[0iv]*S|--s[a-z-]*(?:=|$))/;

/** Takes one option of `program`'s off `left`, whose next word is its last, with the value it takes. */
const takeOption = (program: string, left: Array<Word>): void => {
	if (VALUED.get(program)?.has(left.pop()?.text ?? "") === true) {
		left.pop();
	}
};

/**
 * Takes `wrapper`'s options off `left`, whose next word is its last, and the `--` that ends them. Env
 * splits a text into words by one of its own (`SPLITS`), which go in that option's place, as env reads
 * them, one deeper than the option: they may be options again. Whether every such text could be read.
 */
const pastWrapper = (wrapper: string, left: Array<Word>, reading: ShellReading): boolean => {
	for (let word = left.at(-1); word !== undefined && isOption(word.text); word = left.at(-1)) {
		const splits = wrapper === "env" ? SPLITS.exec(word.text) : null;

		if (splits === null) {
			takeOption(wrapper, left);
			continue;
		}

		left.pop();
		const depth = word.depth + 1;
		const text = word.text.slice(splits[0].length) || (left.pop()?.text ?? "");
		const split = depth > MAX_DEPTH ? undefined : shellCommands(text, reading);

		if (split === undefined) {
			return false;
		}

		for (const { words } of split.toReversed()) {
			for (const part of words.toReversed()) {
				left.push({ text: part, depth });
			}
		}
	}

	if (left.at(-1)?.text === "--") {
		left.pop();
	}

	return true;
};

/** The script a shell's words run with `-c`, if they run one: the first word past its options. */
const scriptOf = (words: ReadonlyArray<string>): string | undefined => {
	let runs = false;
	let at = 0;

	while (at < words.length) {
		const word = words[at] ?? "";

		if (word === "--") {
			at += 1;
		} else if (word.length > 1 && (word.startsWith("-") || word.startsWith("+"))) {
			runs ||= /^-[A-Za-z]+$/.test(word) && word.includes("c");
			// `-o` and `-O` take an option's name.
			at += /^[-+][oO]$/.test(word) ? 2 : 1;
		} else {
			return runs ? word : undefined;
		}
	}

	return undefined;
};

/** Whether a family's words follow `program`, each past the options of the word before it. */
const follows = (
	family: ReadonlyArray<string>,
	program: string,
	words: ReadonlyArray<string>,
): boolean => {
	const [head, ...rest] = family;

	if (head !== program) {
		return false;
	}

	let before = head;
	let at = 0;

	for (const expected of rest) {
		at = pastOptions(before, words, at);
		const word = words[at];

		// A script's path may start from the working directory.
		if (word !== expected && !(expected.includes("/") && word === `./${expected}`)) {
			return false;
		}

		before = expected;
		at += 1;
	}

	return true;
};

/**
 * Whether one command, its words as the shell reads them, runs an outward command, or can't be read
 * far enough to say.
 */
const runsOutward = (
	command: ReadonlyArray<string>,
	depth: number,
	reading: ShellReading,
): boolean => {
	// What is left to read, the next word last: taking a word off costs nothing of the rest.
	const left = command.map((text): Word => ({ text, depth })).toReversed();

	for (let word = left.at(-1)?.text; word !== undefined; word = left.at(-1)?.text) {
		const wrapper = nameOf(word);

		if (OPENERS.has(word) || ASSIGNMENT.test(word)) {
			left.pop();
		} else if (!WRAPPERS.has(wrapper)) {
			break;
		} else {
			left.pop();

			if (!pastWrapper(wrapper, left, reading)) {
				return true;
			}
		}
	}

	const first = left.pop();
	const program = nameOf(first?.text ?? "");
	const rest = left.toReversed().map(({ text }) => text);

	if (SHELLS.has(program)) {
		const script = scriptOf(rest);

		return script !== undefined && outwardLine(script, (first?.depth ?? depth) + 1, reading);
	}

	return OUTWARD_COMMANDS.some((family) => follows(family, program, rest));
};

/** Whether any command a line runs is outward, or the line can't be read: it goes past a limit. */
const outwardLine = (line: string, depth: number, reading: ShellReading): boolean => {
	const commands = depth > MAX_DEPTH ? undefined : shellCommands(line, reading);

	return commands?.some((command) => runsOutward(command.words, depth, reading)) ?? true;
};

/**
 * Whether a shell command line is put to the person: it runs an outward command
 * (`OUTWARD_COMMANDS`), or it can't be read for one.
 */
export const outwardCommand = (line: string): boolean =>
	line.length > COMMAND_MAX || outwardLine(line, 0, { left: SHELL_READING_MOST });

/** A Bash call's input, read for its command alone: the JSON of an object whose `command` is text. */
const commandIn = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ command: Schema.String })),
);

/**
 * Whether a tool call, as the plugin's hook passes it on, is put to the person as an outward command:
 * a Bash call whose input's `command` is, or whose input names no command to read. Any other tool's
 * is not.
 */
export const outwardCall = (tool: string, input: string): boolean =>
	tool === "Bash" &&
	Option.match(commandIn(input), {
		onNone: () => true,
		onSome: ({ command }) => outwardCommand(command),
	});
