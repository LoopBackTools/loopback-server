/**
 * A shell command line as the shell reads it, for the two things the server reads a Bash call's
 * command for: whether it runs an outward command, which its edge decides before any core hears of
 * the call, and which permission prompt it is, which its core keys the prompt by, so the same command
 * written again with other quotes, spacing or a comment is the same call. One parse serves both, so
 * the two can't read a line differently.
 */

/** One command of a shell line: its words as the shell reads them, and what follows it. */
export interface ShellCommand {
	/** Its words, quotes and escapes taken off, as the shell hands them to what it runs. */
	readonly words: ReadonlyArray<string>;
	/**
	 * The operators after it, as written, run together where more than one follows it: `&&`, `||`,
	 * `;`, `|`, `&`, a new line, `(`, `)`, `$(` or a backtick. "" after the line's last command, and
	 * after what a substitution in double quotes runs, which comes after the line's own commands.
	 */
	readonly after: string;
}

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
 * a comment left out, and a new command at each operator, parenthesis, `$(` and backtick, which it
 * keeps as what follows the command before it (`ShellCommand.after`). What a substitution in double
 * quotes runs is a command of its own, after the line's, and stays in its word as written.
 */
export const shellCommands = (line: string): Array<ShellCommand> => {
	const commands: Array<{ words: Array<string>; after: string }> = [];
	const substituted: Array<string> = [];
	let words: Array<string> = [];
	let word: string | undefined;

	const endWord = () => {
		if (word !== undefined) {
			words.push(word);
			word = undefined;
		}
	};

	/** Ends the command at an operator, `op`, which follows it, or the one before it when it is empty. */
	const endCommand = (op: string) => {
		endWord();

		if (words.length > 0) {
			commands.push({ words, after: op });
		} else {
			const last = commands.at(-1);

			if (last !== undefined) {
				last.after += op;
			}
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
			endCommand("$(");
			at += 2;
		} else if ("\n;&|()`".includes(char)) {
			endCommand(char);
			at += 1;
		} else {
			word = (word ?? "") + char;
			at += 1;
		}
	}

	endCommand("");

	return [...commands, ...substituted.flatMap((inner) => shellCommands(inner))];
};
