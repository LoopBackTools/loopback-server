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

	it("is never outward for another tool, or input that isn't a command", () => {
		expect(outwardCall("Write", JSON.stringify({ command: "git push" }))).toBe(false);
		expect(outwardCall("Bash", "git push")).toBe(false);
		expect(outwardCall("Bash", JSON.stringify(["git push"]))).toBe(false);
		expect(outwardCall("Bash", JSON.stringify({ command: 1 }))).toBe(false);
	});
});
