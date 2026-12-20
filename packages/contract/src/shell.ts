/**
 * A shell command line's words, for whether it runs an outward command, which the server's edge
 * decides before any core hears of the call. They never tell one call from another: two lines of the
 * same words can run different things, as `rm -rf '*'` and `rm -rf *` do.
 */

/** One command of a shell line. */
export interface ShellCommand {
	/** Its words, quotes and escapes taken off, as the shell hands them to what it runs. */
	readonly words: ReadonlyArray<string>;
}

/** How deep substitutions may nest in double quotes and still be read, each as a line of its own. */
const MAX_DEPTH = 8;

/** How much is still read of one command, in characters, where a text counts as often as it is read. */
export interface ShellReading {
	left: number;
}

/** The most that is read of one command, in characters, counted the same. */
export const SHELL_READING_MOST = 256 * 1024;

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
 * The commands of a shell line, each its words as the shell reads them: quotes and escapes taken off,
 * a comment left out, and a new command at each operator, parenthesis, `$(` and backtick. What a
 * substitution in double quotes runs is a command of its own, after the line's, and stays in its word
 * as written. Nothing when such substitutions nest deeper than `MAX_DEPTH`, or when no more of the
 * command is read (`reading`, which a command's every line shares): the line can't be read, which says
 * nothing of what it runs.
 */
export const shellCommands = (
	line: string,
	reading: ShellReading = { left: SHELL_READING_MOST },
): Array<ShellCommand> | undefined => commandsAt(line, 0, reading);

/** The commands of a line `depth` substitutions deep, as `shellCommands` reads them. */
const commandsAt = (
	line: string,
	depth: number,
	reading: ShellReading,
): Array<ShellCommand> | undefined => {
	reading.left -= line.length;

	if (depth > MAX_DEPTH || reading.left < 0) {
		return undefined;
	}

	const commands: Array<ShellCommand> = [];
	const substituted: Array<string> = [];
	let words: Array<string> = [];
	let word: string | undefined;

	const endWord = () => {
		if (word !== undefined) {
			words.push(word);
			word = undefined;
		}
	};

	/** Ends the command at an operator, or at the line's end: one with no words is none. */
	const endCommand = () => {
		endWord();

		if (words.length > 0) {
			commands.push({ words });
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

	for (const inner of substituted) {
		const run = commandsAt(inner, depth + 1, reading);

		if (run === undefined) {
			return undefined;
		}

		for (const command of run) {
			commands.push(command);
		}
	}

	return commands;
};
