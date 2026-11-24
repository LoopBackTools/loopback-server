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
 * is no push. The match is shell-aware, so a command can't hide one by how it is written:
 *
 * - **Every command in a line**, split on `&&`, `||`, `;`, `|`, `&`, new lines, `(`, `)`, `$(` and
 *   backticks, including a substitution inside double quotes. Quoted words are words, so
 *   `echo "git push"` runs no push. A comment is no command.
 * - **What runs**, past variable assignments (`FOO=1`), the words a command opens with (`{`, `!`,
 *   `then`, `do` and the rest), and the wrappers that run another program: `command`, `exec`,
 *   `nohup`, `time`, `sudo` and `env`, each with its options, and env's `-S` split.
 * - **The program by its name**, whatever path runs it (`/usr/bin/git`), or a `\` before it.
 * - **A shell's script**: `bash -c`, `sh -c`, `zsh -lc` and the rest look inside the script.
 * - **Each program's options** before the next word of the family: git's global options
 *   (`-C <dir>`, `-c <k=v>`, `--no-pager`, `--git-dir`, `--work-tree` and the rest), pnpm's
 *   `-r` and `--filter <pkg>`, npx's `-y`, and so on, the ones that take a value with it.
 *
 * It errs towards asking: an option it doesn't know is skipped, so a word after it can still match.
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

/** How deep a line may nest shells' scripts and substitutions before the rest of it is let be. */
const MAX_DEPTH = 8;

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

/** Where a quoted substitution's `$(` that opens at `from` closes: its `)`, or the line's end. */
const closing = (line: string, from: number): number => {
	let depth = 1;

	for (let at = from; at < line.length; at += 1) {
		const char = line[at];

		if (char === "\\") {
			at += 1;
		} else if (char === "'") {
			const end = line.indexOf("'", at + 1);

			if (end === -1) {
				return line.length;
			}

			at = end;
		} else if (char === "(") {
			depth += 1;
		} else if (char === ")") {
			depth -= 1;

			if (depth === 0) {
				return at;
			}
		}
	}

	return line.length;
};

/**
 * The commands of a line, each its words as the shell reads them: quotes and escapes taken off, a
 * comment left out, and a new command at each operator, parenthesis, `$(` and backtick. What a
 * substitution in double quotes runs is a command of its own, after the line's.
 */
const commandsIn = (line: string, depth: number): Array<Array<string>> => {
	const commands: Array<Array<string>> = [];
	const substituted: Array<string> = [];
	let words: Array<string> = [];
	let word: string | undefined;

	const endWord = () => {
		if (word !== undefined) {
			words.push(word);
			word = undefined;
		}
	};

	const endCommand = () => {
		endWord();

		if (words.length > 0) {
			commands.push(words);
		}

		words = [];
	};

	let at = 0;

	while (at < line.length) {
		const char = line[at] ?? "";

		if (char === "\\") {
			// A line's continuation joins it; any other escaped character is itself.
			if (line[at + 1] !== "\n") {
				word = (word ?? "") + (line[at + 1] ?? "");
			}

			at += 2;
		} else if (char === "'") {
			const end = line.indexOf("'", at + 1);
			const stop = end === -1 ? line.length : end;
			word = (word ?? "") + line.slice(at + 1, stop);
			at = stop + 1;
		} else if (char === '"') {
			let text = "";
			at += 1;

			while (at < line.length && line[at] !== '"') {
				const inner = line[at] ?? "";

				if (inner === "\\" && at + 1 < line.length) {
					text += line[at + 1] ?? "";
					at += 2;
				} else if (inner === "`") {
					const end = line.indexOf("`", at + 1);
					const stop = end === -1 ? line.length : end;
					substituted.push(line.slice(at + 1, stop));
					text += line.slice(at, stop + 1);
					at = stop + 1;
				} else if (inner === "$" && line[at + 1] === "(") {
					const stop = closing(line, at + 2);
					substituted.push(line.slice(at + 2, stop));
					text += line.slice(at, stop + 1);
					at = stop + 1;
				} else {
					text += inner;
					at += 1;
				}
			}

			word = (word ?? "") + text;
			at += 1;
		} else if (char === "#" && word === undefined) {
			const end = line.indexOf("\n", at);
			at = end === -1 ? line.length : end;
		} else if (char === " " || char === "\t") {
			endWord();
			at += 1;
		} else if (char === "$" && line[at + 1] === "(") {
			endCommand();
			at += 2;
		} else if ("\n;&|()`".includes(char)) {
			endCommand();
			at += 1;
		} else {
			word = (word ?? "") + char;
			at += 1;
		}
	}

	endCommand();

	return [...commands, ...substituted.flatMap((inner) => commandsIn(inner, depth + 1))];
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
			runs ||= /^-[A-Za-z]*c[A-Za-z]*$/.test(word);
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

/** Whether one command, its words as the shell reads them, runs an outward command. */
const runsOutward = (command: ReadonlyArray<string>, depth: number): boolean => {
	let words = [...command];
	let at = 0;

	while (at < words.length) {
		const word = words[at] ?? "";

		if (OPENERS.has(word) || ASSIGNMENT.test(word)) {
			at += 1;
			continue;
		}

		const wrapper = nameOf(word);

		if (!WRAPPERS.has(wrapper)) {
			break;
		}

		at += 1;

		// env's -S splits its value into the words it runs, ahead of the rest.
		if (wrapper === "env") {
			while (words[at] === "-S" || words[at] === "--split-string") {
				const split = commandsIn(words[at + 1] ?? "", depth + 1)[0] ?? [];
				words = [...words.slice(0, at), ...split, ...words.slice(at + 2)];
			}
		}

		at = pastOptions(wrapper, words, at);
	}

	const program = nameOf(words[at] ?? "");
	const rest = words.slice(at + 1);

	if (SHELLS.has(program)) {
		const script = scriptOf(rest);

		return script !== undefined && outwardLine(script, depth + 1);
	}

	return OUTWARD_COMMANDS.some((family) => follows(family, program, rest));
};

/** Whether any command a line runs is outward, as deep as `MAX_DEPTH`. */
const outwardLine = (line: string, depth: number): boolean =>
	depth <= MAX_DEPTH && commandsIn(line, depth).some((command) => runsOutward(command, depth));

/** Whether a shell command line runs any outward command (`OUTWARD_COMMANDS`). */
export const outwardCommand = (line: string): boolean => outwardLine(line, 0);

/** A Bash call's input, read for its command alone: the JSON of an object whose `command` is text. */
const commandIn = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ command: Schema.String })),
);

/**
 * Whether a tool call, as the plugin's hook passes it on, runs an outward command: a Bash call whose
 * input's `command` does. Any other tool, and input that isn't a command, runs none.
 */
export const outwardCall = (tool: string, input: string): boolean =>
	tool === "Bash" &&
	Option.match(commandIn(input), {
		onNone: () => false,
		onSome: ({ command }) => outwardCommand(command),
	});
