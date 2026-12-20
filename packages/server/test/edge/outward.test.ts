import { describe, expect, it } from "vitest";
import { OUTWARD_COMMANDS, outwardCall, outwardCommand } from "../../src/edge/outward.ts";

/**
 * Which commands the Loopback plugin's hook before Claude Code's own check puts to the person: the
 * outward ones, however a line writes them, and nothing else, which the server drops unseen.
 */

describe("the outward commands", () => {
	it("are the sixteen families, each a program and the words after it", () => {
		expect(OUTWARD_COMMANDS.map((family) => family.join(" "))).toEqual([
			"git push",
			"op read",
			"op item",
			"op run",
			"node scripts/deploy.ts",
			"wrangler deploy",
			"npx wrangler deploy",
			"pnpm wrangler deploy",
			"wrangler secret",
			"npx wrangler secret",
			"pnpm wrangler secret",
			"npm publish",
			"pnpm publish",
			"gh pr create",
			"gh pr merge",
			"gh release create",
		]);
	});

	it.each(OUTWARD_COMMANDS.map((family) => [family.join(" ")]))(
		"catch %s, with arguments after it",
		(family) => {
			expect(outwardCommand(`${family} --some-flag value`)).toBe(true);
		},
	);
});

describe("a line", () => {
	it.each([
		["after cd and &&", "cd services/api && git push origin main"],
		["after ||", "false || git push"],
		["after ;", "pnpm build; pnpm publish"],
		["piped", "echo y | npx wrangler deploy"],
		["sent to the background", "git push origin main &"],
		["on its own line", "pnpm test\ngit push"],
		["in parentheses", "(git push)"],
		["in a substitution", "echo $(git push origin main)"],
		["in backticks", "echo `gh pr merge 12`"],
		["in a substitution inside double quotes", 'echo "pushed: $(git push 2>&1)"'],
		["with git's -C", "git -C ../other push"],
		["with git's --no-pager", "git --no-pager push"],
		["with git's -c", "git -c push.default=current push"],
		["with --git-dir and --work-tree", "git --git-dir=.git --work-tree . push"],
		["by its path", "/usr/bin/git push"],
		["with an alias skipped", String.raw`\git push`],
		["after a variable assignment", "FOO=1 GIT_TRACE=1 git push"],
		["through command", "command git push"],
		["through env, with its flags and assignments", "env -i -u HOME FOO=1 git push"],
		["through env -S", "env -S 'git push' origin"],
		["through env -S, in one word", "env '-Sgit push' origin"],
		["through env -S, after another of its options", "env -i -S 'git push'"],
		["through env -S, with options of env's in its text", "env -S '-u HOME FOO=1 git push'"],
		["through env --split-string", "env --split-string='git push'"],
		["through exec, nohup, time and sudo", "sudo -u ada nohup time exec git push"],
		["in bash -c", "bash -c 'git push origin main'"],
		["in sh -c", 'sh -c "cd x && pnpm publish"'],
		["in bash -lc", "bash -lc 'gh release create v1'"],
		["in zsh -c, nested in bash -c", `bash -c "zsh -c 'git push'"`],
		["in a brace group", "{ git push; }"],
		["after if and then", "if true; then git push; fi"],
		["with pnpm's -r and --filter", "pnpm -r --filter web publish"],
		["with npx's -y", "npx -y wrangler deploy"],
		["with wrangler's --env before the command", "pnpm wrangler --env production deploy"],
		["with node's --env-file", "node --env-file .env ./scripts/deploy.ts"],
		["with gh's --repo", "gh --repo acme/web pr create"],
		["after a comment line", "# deploy it\nwrangler deploy"],
		["with a line continuation", "git \\\npush"],
		["with a redirection after it", "git push origin main 2>&1 | tee push.log"],
		["with a comment after it", "git push origin main # ship it"],
	])("is caught %s", (_, line) => {
		expect(outwardCommand(line)).toBe(true);
	});

	it.each([
		["a log searched for push", "git log --grep push"],
		["a commit message saying push", 'git commit -m "push"'],
		["push echoed", "echo push"],
		["a status", "git status"],
		["a date substituted", "echo $(date)"],
		["a git subcommand that only starts like push", "git push-hooks install"],
		["push quoted as an argument", 'echo "git push"'],
		["push in single quotes", "echo 'git push origin main'"],
		["push in a comment", "git status # then git push"],
		["a bash with no -c", "bash scripts/push.sh"],
		["a deploy script elsewhere", "node scripts/deploy-preview.ts"],
		["wrangler's dev", "pnpm wrangler dev"],
		["npm's install", "npm install"],
		["gh's pr view", "gh pr view 12"],
		["op's whoami", "op whoami"],
		["an empty line", ""],
	])("is let be with %s", (_, line) => {
		expect(outwardCommand(line)).toBe(false);
	});
});

describe("a tool call", () => {
	it("is outward when it is Bash and its command is", () => {
		expect(outwardCall("Bash", JSON.stringify({ command: "git push", description: "Push" }))).toBe(
			true,
		);
		expect(outwardCall("Bash", JSON.stringify({ command: "git status" }))).toBe(false);
	});

	it("is never outward for another tool", () => {
		expect(outwardCall("Write", JSON.stringify({ command: "git push" }))).toBe(false);
	});

	it.each(["git push", JSON.stringify(["git status"]), JSON.stringify({ command: 1 }), "{}"])(
		"is put to the person when it is Bash and names no command to read: %s",
		(input) => {
			expect(outwardCall("Bash", input)).toBe(true);
		},
	);
});

/** A line that runs `command` inside `depth` scripts, each a shell's in the one before. */
const scripts = (command: string, depth: number): string =>
	Array.from({ length: depth }).reduce<string>(
		(line) => `sh -c "${line.replaceAll(/["\\]/g, String.raw`\$&`)}"`,
		command,
	);

/** A line that runs `command` inside `depth` substitutions, each in the double quotes of the last. */
const substitutions = (command: string, depth: number): string =>
	Array.from({ length: depth }).reduce<string>((line) => `echo "$(${line})"`, command);

describe("a nested line", () => {
	it.each([
		["scripts", scripts],
		["substitutions", substitutions],
	])("is read eight %s deep, and put to the person any deeper, whatever it runs", (_, nested) => {
		expect(outwardCommand(nested("git push", 8))).toBe(true);
		expect(outwardCommand(nested("git status", 8))).toBe(false);
		expect(outwardCommand(nested("git push", 9))).toBe(true);
		expect(outwardCommand(nested("git status", 9))).toBe(true);
	});

	it("is put to the person where env splits a text too deep to read", () => {
		expect(outwardCommand(`env -S '${substitutions("git status", 8)}'`)).toBe(false);
		expect(outwardCommand(`env -S '${substitutions("git status", 9)}'`)).toBe(true);
	});
});

/** The longest command that is read. */
const LONGEST = 65_536;

/** A line of `unit` again and again between `head` and `tail`, as long as a command may be. */
const filled = (head: string, unit: string, tail = ""): string => {
	const room = LONGEST - head.length - tail.length;

	return `${head}${unit.repeat(Math.ceil(room / unit.length)).slice(0, room)}${tail}`;
};

/** One text that env splits, whose words it splits again, `depth` deep. */
const splits = (command: string, depth: number) => `env '${"-S".repeat(depth)}${command}'`;

/**
 * What reading `line` takes, in milliseconds: the least of three tries, as a busy machine only ever adds to
 * one (Python's `timeit`, on `repeat`).
 */
const leastOf = (line: string): number =>
	Math.min(
		...[1, 2, 3].map(() => {
			const from = performance.now();
			outwardCommand(line);

			return performance.now() - from;
		}),
	);

describe("env's splits", () => {
	it("are read eight deep, and put to the person any deeper, whatever they run", () => {
		expect(outwardCommand(splits("git push", 8))).toBe(true);
		expect(outwardCommand(splits("git status", 8))).toBe(false);
		expect(outwardCommand(splits("git push", 9))).toBe(true);
		expect(outwardCommand(splits("git status", 9))).toBe(true);
	});

	it("are as many as there are, beside each other", () => {
		expect(outwardCommand(`env ${"-S -i ".repeat(100)}git status`)).toBe(false);
		expect(outwardCommand(`env ${"-S -i ".repeat(100)}git push`)).toBe(true);
	});

	it("count with the scripts around them and in them", () => {
		expect(outwardCommand(splits(scripts("git status", 4), 4))).toBe(false);
		expect(outwardCommand(scripts(splits("git status", 5), 4))).toBe(true);
		expect(outwardCommand(splits(scripts("git status", 5), 4))).toBe(true);
	});
});

describe("a long command", () => {
	it("is read up to 65,536 characters, and put to the person past them, whatever it runs", () => {
		expect(outwardCommand(filled("git status ", "a"))).toBe(false);
		expect(outwardCommand(filled("git push ", "a"))).toBe(true);
		expect(outwardCommand(`${filled("git status ", "a")}a`)).toBe(true);
	});

	it("is read in a script in a script too", () => {
		expect(outwardCommand(filled(`sh -c "sh -c 'echo `, "a", `'"`))).toBe(false);
		expect(outwardCommand(filled(`sh -c "sh -c 'echo `, "a", `; git push'"`))).toBe(true);
	});

	it("is read with the scripts in it for 262,144 characters in all", () => {
		/** The longest command that runs `git status` inside `depth` scripts. */
		const longest = (depth: number) => {
			const room = LONGEST - scripts("git status ", depth).length;

			return scripts(`git status ${"a".repeat(room)}`, depth);
		};

		expect(longest(3)).toHaveLength(LONGEST);
		expect(outwardCommand(longest(3))).toBe(false);
		expect(outwardCommand(longest(4))).toBe(true);
	});

	/** A shell whose script is what a substitution says, each in the one before, seven deep. */
	const doubled = (inner: string) => filled('sh -c "$('.repeat(7), inner, ')"'.repeat(7));

	it.each([
		["an option of a shell's", filled("bash -", "c", "! x"), false],
		["substitutions left open", filled("", '"$('), true],
		["substitutions left open in one", filled('"', "$(\\"), false],
		["backticks left open", filled("", '"`'), false],
		["parentheses", filled("", "("), false],
		["env's splits beside each other", filled("env ", "-S x "), false],
		["a push after env's splits", filled("env ", "-S -i ", " git push"), true],
		["a split in a split, again and again", filled("env ", "-S"), true],
		["a split behind a letter, again and again", filled("env -", "iS-"), true],
		["a long split in a split", filled("env ", "--split-string="), true],
		["a split before a long rest", filled(`env ${"-S".repeat(8)}`, " a"), false],
		["variable assignments", filled("", "A=1 ", "git push"), true],
		["wrappers", filled("", "nohup ", "  git push"), true],
		["scripts that substitutions say", doubled("a "), true],
		["scripts that substitutions say, of many", doubled("sh -c a;"), true],
		["scripts that substitutions say, of many more", doubled('"$(a)" '), true],
	])("is answered at once, with %s", (_, line, asks) => {
		expect(line).toHaveLength(LONGEST);
		expect(outwardCommand(line)).toBe(asks);
		expect(leastOf(line)).toBeLessThan(600);
	});
});
