import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTokens } from "@loopbacktools/server/edge";
import { Result } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
	askedOf,
	decodeBuilt,
	earlierRunIn,
	everyPage,
	freshKey,
	freshPeople,
	gone,
	isStopped,
	isThrowaway,
	jobDone,
	mcpConfigOf,
	namespacesHeld,
	privateFolder,
	promptLine,
	PROMPTS,
	remainsLine,
	remainsOf,
	sessionCommand,
	stateIn,
	storesOf,
	throwawayName,
	tokensSetting,
	workerOf,
	workersDevUrl,
	wrongWith,
} from "../../dev/throwaway.ts";
import type { Job, State } from "../../dev/throwaway.ts";

/**
 * The throwaway deploy's helpers (dev/throwaway.ts): what decides which account it touches, which
 * Worker a teardown may delete, what the Worker lets in, where the sessions connect, and when nothing
 * is left.
 */

const ACCOUNT = "0123456789abcdef0123456789abcdef";

const NAME = "messages-dev-0a1b2c3d";

describe("the arguments", () => {
	it("refuse a run without --account, or with anything but an account's id", () => {
		for (const script of ["deploy", "teardown"] as const) {
			expect(askedOf([], script)).toEqual({
				refused: expect.stringContaining("--account <id> is required"),
			});
			expect(askedOf(["--account", "1234"], script)).toEqual({
				refused: expect.stringContaining('not "1234"'),
			});
			expect(askedOf(["--account", ACCOUNT.toUpperCase()], script)).toHaveProperty("refused");
			expect(askedOf(["--account", ACCOUNT, "--surprise"], script)).toHaveProperty("refused");
			expect(askedOf(["--account", ACCOUNT], script)).toEqual({
				account: ACCOUNT,
				name: undefined,
				dryRun: false,
			});
		}
	});

	it("let the deploy try itself out, and name its Worker itself", () => {
		expect(askedOf(["--account", ACCOUNT, "--dry-run"], "deploy")).toEqual({
			account: ACCOUNT,
			name: undefined,
			dryRun: true,
		});
		expect(askedOf(["--account", ACCOUNT, "--name", NAME], "deploy")).toHaveProperty("refused");
	});

	it("let a teardown name only a throwaway's Worker, and never pretend to run", () => {
		expect(askedOf(["--account", ACCOUNT, "--name", NAME], "teardown")).toEqual({
			account: ACCOUNT,
			name: NAME,
			dryRun: false,
		});
		expect(askedOf(["--account", ACCOUNT, "--name", "loopback-messages-dev"], "teardown")).toEqual({
			refused: expect.stringContaining("deletes no other Worker"),
		});
		expect(askedOf(["--account", ACCOUNT, "--dry-run"], "teardown")).toHaveProperty("refused");
	});
});

describe("a throwaway's name", () => {
	it("is messages-dev- and 8 random hex digits", () => {
		const names = Array.from({ length: 50 }, throwawayName);

		for (const name of names) {
			expect(name).toMatch(/^messages-dev-[0-9a-f]{8}$/);
			expect(isThrowaway(name)).toBe(true);
		}

		expect(new Set(names).size).toBe(names.length);
	});

	it("is no other Worker's", () => {
		for (const name of [
			"loopback-messages-dev",
			"loopback",
			"messages-dev-0a1b2c3",
			"messages-dev-0a1b2c3d4",
			"messages-dev-0A1B2C3D",
			"messages-dev-0a1b2c3g",
			`x-${NAME}`,
			`${NAME}-core`,
			`${NAME}\n`,
		]) {
			expect(isThrowaway(name), name).toBe(false);
		}
	});
});

describe("the secrets", () => {
	it("let in two people, a and b, each with an inbox's and an agents' token the token gate takes", () => {
		const people = freshPeople();

		expect(readTokens(tokensSetting(people))).toEqual({
			people: [
				{ id: "a", inbox: people.a.inbox, agents: people.a.agents },
				{ id: "b", inbox: people.b.inbox, agents: people.b.agents },
			],
		});

		const tokens = [people.a.inbox, people.a.agents, people.b.inbox, people.b.agents];

		for (const token of tokens) {
			expect(token).toMatch(/^[0-9a-f]{64}$/);
		}

		expect(new Set(tokens).size).toBe(4);
	});

	it("hold a fresh key of 32 bytes", () => {
		const key = freshKey();

		expect(Buffer.from(key, "base64")).toHaveLength(32);
		expect(freshKey()).not.toBe(key);
	});
});

describe("a session", () => {
	it("connects to the throwaway edge's MCP server alone, as its person's agents", () => {
		expect(JSON.parse(mcpConfigOf(`https://${NAME}.example.workers.dev`, "agents-token"))).toEqual({
			mcpServers: {
				messages: {
					type: "http",
					url: `https://${NAME}.example.workers.dev/mcp`,
					headers: { Authorization: "Bearer agents-token" },
				},
			},
		});
	});

	it("starts each session as the check that passed did, its prompt one line on an input held open", () => {
		expect(sessionCommand("/tmp/live check/a", PROMPTS.a)).toBe(
			[
				"cd '/tmp/live check/a' &&",
				`{ printf '%s\\n' '${promptLine(PROMPTS.a)}'; sleep 900; } |`,
				"env -u CLAUDECODE CLAUDE_AUTO_BACKGROUND_TASKS=1",
				"claude -p --input-format stream-json --output-format stream-json --verbose",
				"--strict-mcp-config --mcp-config '/tmp/live check/a/mcp.json'",
				"--setting-sources project,local --allowedTools mcp__messages --model sonnet",
				"> stream.jsonl 2> stream.err",
			].join(" "),
		);
		expect(sessionCommand("/tmp/it's/b", PROMPTS.b)).toContain(`cd '/tmp/it'\\''s/b' && `);
		expect(JSON.parse(promptLine(PROMPTS.a))).toEqual({
			type: "user",
			message: { role: "user", content: PROMPTS.a },
		});
	});
});

/** What `cf deploy` prints once it has uploaded, as its wrangler core writes it. */
const printed = (...targets: ReadonlyArray<string>) =>
	[
		"├  Deploy",
		"│  Total Upload: 2294.57 KiB / gzip: 534.00 KiB",
		`Uploaded ${NAME} (4.21 sec)`,
		`Deployed ${NAME} triggers (1.02 sec)`,
		...targets.map((target) => `  ${target}`),
		"Current Version ID: 3f7e6a0c-0000-4000-8000-000000000000",
	].join("\n");

describe("the throwaway's URL", () => {
	it("is the workers.dev one cf deploy printed for it", () => {
		expect(workersDevUrl(printed(`https://${NAME}.example.workers.dev`), NAME)).toBe(
			`https://${NAME}.example.workers.dev`,
		);
	});

	it("is never a preview's or another Worker's, and is missing when cf printed none", () => {
		expect(
			workersDevUrl(
				printed(
					`https://0a1b2c3d-${NAME}.example.workers.dev`,
					"https://messages-dev-99999999.example.workers.dev",
				),
				NAME,
			),
		).toBeUndefined();
		expect(workersDevUrl(printed(), NAME)).toBeUndefined();
	});

	it("is looked for only under a throwaway's name", () => {
		expect(() => workersDevUrl(printed(), "loopback")).toThrow("isn't a throwaway's name");
	});
});

/** A deploy's state for the Worker `worker` in the account `account`. */
const stateOf = (worker: string, account = ACCOUNT): State => ({
	account,
	worker,
	stage: "failed",
	people: { a: { inbox: "i", agents: "g" }, b: { inbox: "j", agents: "h" } },
	namespaces: [],
});

describe("the Worker a teardown deletes", () => {
	const asked = { account: ACCOUNT, name: undefined, dryRun: false };

	it("is never one a state names, unless it is a throwaway's", () => {
		for (const worker of ["loopback-messages-dev", "loopback", `${NAME}-core`]) {
			expect(() => workerOf(asked, stateOf(worker)), worker).toThrow(
				`names "${worker}", which isn't a throwaway's name`,
			);
		}
	});

	it("is the state's, for its own account alone, or the one --name names", () => {
		const state = stateOf(NAME);

		expect(workerOf(asked, state)).toEqual({ name: NAME, own: state });
		expect(() => workerOf(asked, stateOf(NAME, "f".repeat(32)))).toThrow(
			`Run the teardown with --account ${"f".repeat(32)}`,
		);
		expect(workerOf({ ...asked, name: "messages-dev-99999999" }, state)).toEqual({
			name: "messages-dev-99999999",
			own: undefined,
		});
		expect(workerOf({ ...asked, name: NAME }, undefined)).toEqual({ name: NAME, own: undefined });
		expect(() => workerOf(asked, undefined)).toThrow("There is nothing to tear down");
	});

	it("goes by --name past a state it can't read, which it says, and leaves", () => {
		const state = stateOf(NAME);

		expect(stateIn(undefined, asked)).toEqual({ state: undefined });
		expect(stateIn(JSON.stringify(state), asked)).toEqual({ state });
		expect(() => stateIn("{ not a state", asked)).toThrow("can't be read (");
		expect(() => stateIn("{ not a state", asked)).toThrow("Name the Worker with --name.");

		expect(stateIn("{ not a state", { ...asked, name: NAME })).toEqual({
			state: undefined,
			unread: expect.stringMatching(
				new RegExp(
					`can't be read \\(.+\\): it stays, and the teardown goes on by --name ${NAME}\\.$`,
					"s",
				),
			),
		});
	});
});

/** A Board namespace, held by `script`. */
const namespace = (id: string, script: string | null) => ({ id, class: "Board", script });

/** What the account lists of nothing at all. */
const NOTHING = { scripts: [], buckets: [], namespaces: [] };

/** A build's settings the deploy reads, as the Cloudflare plugin writes them, before they are decoded. */
interface Settings {
	readonly name: string;
	readonly env: Readonly<Record<string, Readonly<Record<string, string>>>>;
	readonly exports: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

/**
 * The settings the deploy reads of a build of the development edge under `NAME`, as the Cloudflare
 * plugin wrote them for one (dev/.cloudflare/output/v0/workers/default/worker.config.json).
 */
const BUILT: Settings = {
	name: NAME,
	env: {
		CORE: { type: "worker", worker: NAME, exportName: "Core" },
		MESSAGES_CORE: { type: "worker", worker: NAME, exportName: "MessagesCore" },
		FILES: { type: "r2", name: NAME },
		CF_VERSION_METADATA: { type: "version-metadata" },
		LOOPBACK_TOKENS: { type: "secret" },
		MESSAGES_KEY: { type: "secret" },
	},
	exports: {
		Space: { type: "durable-object", storage: "sqlite" },
		Person: { type: "durable-object", storage: "sqlite" },
		Room: { type: "durable-object", storage: "sqlite" },
		Board: { type: "durable-object", storage: "sqlite" },
		Directory: { type: "durable-object", storage: "sqlite" },
	},
};

/** A build's settings, decoded as the deploy decodes the file the build wrote. */
const builtOf = (settings: Settings) =>
	Result.match(decodeBuilt(JSON.stringify(settings)), {
		onSuccess: (built) => built,
		onFailure: (error) => {
			throw new Error(`The build's settings don't decode: ${error.message}`);
		},
	});

describe("what is left of a Worker", () => {
	it("is its script and its own namespaces, never another's that a search matched", () => {
		const remains = remainsOf(NAME, [], {
			...NOTHING,
			scripts: [{ script_name: `${NAME}-copy` }, { script_name: NAME }],
			namespaces: [namespace("1", NAME), namespace("2", `${NAME}-copy`), namespace("3", null)],
		});

		expect(remains).toEqual({ worker: true, bucket: false, namespaces: [namespace("1", NAME)] });
		expect(gone(remains)).toBe(false);
	});

	it("is its bucket, named as it is, never one a search matched by part of its name", () => {
		const remains = remainsOf(NAME, [], {
			...NOTHING,
			buckets: [{ name: `${NAME}-copy` }, { name: NAME }],
		});

		expect(remains).toEqual({ worker: false, bucket: true, namespaces: [] });
		expect(gone(remains)).toBe(false);
		expect(gone(remainsOf(NAME, [], { ...NOTHING, buckets: [{ name: `${NAME}-copy` }] }))).toBe(
			true,
		);
	});

	it("is a namespace it held, though the account lists it without a script once the Worker is deleted", () => {
		const held = [{ id: "1", class: "Board" }];

		const remains = remainsOf(NAME, held, {
			...NOTHING,
			namespaces: [namespace("1", null), namespace("3", null)],
		});

		expect(remains).toEqual({ worker: false, bucket: false, namespaces: [namespace("1", null)] });
		expect(gone(remains)).toBe(false);
		expect(gone(remainsOf(NAME, held, { ...NOTHING, namespaces: [namespace("3", null)] }))).toBe(
			true,
		);
	});

	it("is nothing once neither the script, its bucket nor a namespace of it is listed", () => {
		expect(
			gone(
				remainsOf(NAME, [], {
					scripts: [{ script_name: `${NAME}-copy` }],
					buckets: [{ name: "other" }],
					namespaces: [namespace("2", "other")],
				}),
			),
		).toBe(true);
		expect(gone(remainsOf(NAME, [], { ...NOTHING, namespaces: [namespace("1", NAME)] }))).toBe(
			false,
		);
	});

	it("is named in a line: the Worker, its bucket, then each namespace", () => {
		const remains = remainsOf(NAME, [], {
			scripts: [{ script_name: NAME }],
			buckets: [{ name: NAME }],
			namespaces: [namespace("1", NAME)],
		});

		expect(remainsLine(NAME, remains)).toBe(
			`the Worker ${NAME}, its R2 bucket ${NAME}, its Durable Object namespace Board (1)`,
		);
	});
});

describe("a build for the throwaway", () => {
	it("is the throwaway's: named as it is, its cores its own, its bucket named for it, its secrets declared and no lease", () => {
		expect(wrongWith(builtOf(BUILT), NAME)).toEqual([]);
	});

	it("names each thing that would make it another Worker than the throwaway", () => {
		const committed = "loopback-messages-dev";

		const wrong = builtOf({
			...BUILT,
			name: committed,
			env: {
				CORE: { type: "worker", worker: committed, exportName: "Core" },
				FILES: { type: "r2", name: committed },
				MESSAGES_NAME_LEASE_MS: { type: "plain-text", value: "5000" },
				LOOPBACK_TOKENS: { type: "secret" },
			},
		});

		expect(wrongWith(wrong, NAME)).toEqual([
			`it is named ${committed}`,
			`CORE binds ${committed}`,
			"MESSAGES_CORE binds nothing",
			`FILES is the bucket ${committed}`,
			"it sets a lease",
			"it declares no secret MESSAGES_KEY",
		]);
	});

	it("holds the stores the Worker exports, as the namespaces the account should list for it", () => {
		expect(storesOf(builtOf(BUILT))).toEqual(["Board", "Directory", "Person", "Room", "Space"]);
		expect(
			storesOf(builtOf({ ...BUILT, exports: { ...BUILT.exports, Other: { type: "worker" } } })),
		).toEqual(["Board", "Directory", "Person", "Room", "Space"]);
	});
});

describe("the namespaces a Worker held", () => {
	it("are those the deploy recorded, listed as its or not, and those the account lists as its, each once", () => {
		expect(
			namespacesHeld(
				NAME,
				[{ id: "1", class: "Board" }],
				[
					namespace("1", null),
					{ id: "2", class: "Directory", script: NAME },
					{ id: "4", script: NAME },
					namespace("3", null),
					namespace("5", `${NAME}-copy`),
				],
			),
		).toEqual([
			{ id: "1", class: "Board" },
			{ id: "2", class: "Directory" },
			{ id: "4", class: "?" },
		]);
	});
});

/** Folders of the tests' own in the OS temp folder, never the live check's, each deleted after. */
const made: Array<string> = [];

afterEach(() => {
	for (const folder of made.splice(0)) {
		rmSync(folder, { recursive: true, force: true });
	}
});

/** A fresh folder, private as `mkdtemp` makes one, holding `files` (paths in it, and their text). */
const folderWith = (...files: ReadonlyArray<string>) => {
	const folder = mkdtempSync(join(tmpdir(), "throwaway-test-"));

	made.push(folder);

	for (const file of files) {
		const path = join(folder, file);

		mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
		writeFileSync(path, "x", { mode: 0o600 });
	}

	return folder;
};

describe("what an earlier run left", () => {
	it("is kept, saved streams and all, once its teardown has deleted the files a deploy writes", () => {
		expect(earlierRunIn(join(folderWith(), "none"))).toEqual({ kept: [] });
		expect(earlierRunIn(folderWith("a/a.jsonl", "b/b.jsonl", "notes.md"))).toEqual({
			kept: ["notes.md", "a/a.jsonl", "b/b.jsonl"],
		});
	});

	it("stops the deploy while a file a deploy writes is still there", () => {
		expect(earlierRunIn(folderWith("state.json", "a/mcp.json", "a/a.jsonl"))).toEqual({
			refused: expect.stringContaining("An earlier throwaway's state is still at"),
		});

		for (const file of ["secrets.json", "a/mcp.json", "b/mcp.json"]) {
			expect(earlierRunIn(folderWith(file)), file).toEqual({
				refused: expect.stringContaining(`An earlier deploy's ${file} is still in`),
			});
		}
	});

	it("stops the deploy while a folder of the check's lets others in, or is a link", () => {
		const open = folderWith("a/a.jsonl");

		chmodSync(join(open, "a"), 0o755);
		expect(earlierRunIn(open)).toEqual({
			refused: expect.stringContaining(`${join(open, "a")} lets others in (mode 755)`),
		});

		const linked = folderWith();

		symlinkSync(folderWith(), join(linked, "b"));
		expect(earlierRunIn(linked)).toEqual({
			refused: expect.stringContaining(`${join(linked, "b")} isn't a folder`),
		});
	});
});

describe("a folder for the check", () => {
	it("is made readable by its person alone, or kept as it is when it already is", () => {
		const folder = join(folderWith(), "a");

		privateFolder(folder);
		expect(statSync(folder).mode & 0o777).toBe(0o700);
		privateFolder(folder);
	});

	it("is never one others can open", () => {
		const folder = folderWith();

		chmodSync(folder, 0o755);
		expect(() => privateFolder(folder)).toThrow("lets others in");
	});
});

describe("a paged listing", () => {
	it("is read page by page until a page is empty", async () => {
		const pages = [["a", "b"], ["c"], []];
		const asked: Array<number> = [];

		const all = await everyPage(async (page) => {
			asked.push(page);

			return pages[page - 1] ?? [];
		});

		expect(all).toEqual(["a", "b", "c"]);
		expect(asked).toEqual([1, 2, 3]);
	});

	it("stops, rather than read for ever, when a page repeats one already read", async () => {
		const read = everyPage(async () => ["same"]);

		await expect(read).rejects.toSatisfy(isStopped);
		await expect(read).rejects.toThrow("repeats a record already read");
	});
});

/** A bucket's job, job-1, as `cf` prints it in `status`. */
const job = (status: Job["status"]): Job => ({ id: "job-1", status });

/** Reads the job as `statuses` say it goes, a status a read, counting the reads and the waits. */
const reading = (statuses: ReadonlyArray<Job["status"]>) => {
	const seen = { reads: 0, waits: 0 };

	return {
		seen,
		read: async (id: string) => {
			expect(id).toBe("job-1");
			seen.reads += 1;

			return job(statuses[seen.reads - 1] ?? "RUNNING");
		},
		waiting: {
			tries: 3,
			wait: async () => {
				seen.waits += 1;
			},
		},
	};
};

describe("the job that empties a bucket", () => {
	it("is done once its creation answers it COMPLETED, read no more", async () => {
		const { seen, read, waiting } = reading([]);

		expect(await jobDone(job("COMPLETED"), read, waiting)).toEqual(job("COMPLETED"));
		expect(seen).toEqual({ reads: 0, waits: 0 });
	});

	it("is read again, a wait between, until it is COMPLETED", async () => {
		const { seen, read, waiting } = reading(["RUNNING", "COMPLETED"]);

		expect(await jobDone(job("ENQUEUED"), read, waiting)).toEqual(job("COMPLETED"));
		expect(seen).toEqual({ reads: 2, waits: 2 });
	});

	it("stops the run when it FAILED or was CANCELLED", async () => {
		for (const status of ["FAILED", "CANCELLED"] as const) {
			const failed = jobDone(job(status), reading([]).read, reading([]).waiting);

			// oxlint-disable-next-line no-await-in-loop -- each status is its own run
			await expect(failed).rejects.toSatisfy(isStopped);
			// oxlint-disable-next-line no-await-in-loop -- each status is its own run
			await expect(failed).rejects.toThrow(`job-1 ended ${status}`);
		}

		const later = reading(["RUNNING", "FAILED"]);

		await expect(jobDone(job("RUNNING"), later.read, later.waiting)).rejects.toThrow(
			"job-1 ended FAILED",
		);
	});

	it("stops the run, rather than wait for ever, while it still runs once the tries are spent", async () => {
		const { seen, read, waiting } = reading([]);
		const running = jobDone(job("RUNNING"), read, waiting);

		await expect(running).rejects.toSatisfy(isStopped);
		await expect(running).rejects.toThrow("job-1 is still RUNNING");
		expect(seen).toEqual({ reads: 3, waits: 3 });
	});
});
