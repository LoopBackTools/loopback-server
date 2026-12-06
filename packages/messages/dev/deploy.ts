/**
 * Deploys the development edge (./cloudflare.config.ts) to a Cloudflare account as a throwaway
 * Worker, `messages-dev-<8 random hex>`, for the live check with two agent sessions, and gets the
 * check ready (./README.md):
 *
 *     node dev/deploy.ts --account <id> [--dry-run]
 *
 * run from packages/messages, with `cf` signed in to the account. It refuses to run without
 * `--account`, and while a file an earlier deploy wrote is still there, as it is until its teardown.
 * Anything else an earlier check left, such as saved streams, it keeps. Step by step:
 *
 * 1. Makes the throwaway's name, two people's tokens (`a` and `b`, each an inbox's and an agents'
 *    token of 32 random bytes) and a fresh `MESSAGES_KEY`.
 * 2. Builds the Worker with Vite and the Cloudflare plugin, as ./vite.config.ts serves it, under the
 *    throwaway's name, which its own binding to its core names too, into dev/.cloudflare/output. The
 *    committed config keeps its name. It checks the build names the throwaway and sets no lease.
 * 3. Under `--dry-run`, runs `cf deploy --prebuilt --dry-run` with the secrets, which uploads
 *    nothing, and stops.
 * 4. Writes its state to the OS temp folder, readable by its person alone, before anything reaches
 *    the account, so a teardown finds the Worker however far the deploy gets.
 * 5. `cf deploy --prebuilt --secrets-file <file>`: uploads the Worker with `LOOPBACK_TOKENS` and
 *    `MESSAGES_KEY` as its secrets, from a file of its own that it deletes as soon as `cf` is done,
 *    with the build.
 * 6. Reads the account back: the secrets the Worker has (`cf workers secrets list`) and its two
 *    namespaces (`cf durable-objects namespaces list`), which the state keeps. Then asks the Worker:
 *    its own 404 at `/`, each agents' token let in at `/messages/v1/boards`, and no token refused.
 * 7. Writes the live check's two folders, `a/` and `b/`, each with an MCP config naming the
 *    Worker's `/mcp`, where the edge serves the Messages tools, and its person's agents' token, and
 *    prints the two session commands, each with its prompt, as the check that passed ran them. It
 *    starts no session itself.
 *
 * It never prints a token or the key: they are in the state file and the MCP configs. Should a step
 * fail once the state is written, it says so, and `node dev/teardown.ts --account <id>` deletes
 * whatever it made.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloudflare } from "@cloudflare/vite-plugin";
import { bindings } from "cf/config";
import { Result, Schema } from "effect";
import { createBuilder } from "vite";
import { API_PATH, NO_ROUTE } from "../src/contract/index.ts";
import {
	askedOf,
	cfEnvironment,
	cfShown,
	DEV,
	earlierRunIn,
	freshKey,
	freshPeople,
	isStopped,
	keep,
	LIVE_CHECK,
	MCP_CONFIG,
	mcpConfigOf,
	namespacesHeld,
	namespacesIn,
	pause,
	privateFolder,
	PROMPTS,
	say,
	SECRETS,
	secretsOf,
	sessionCommand,
	STATE,
	STREAM,
	Stopped,
	throwawayName,
	tokensSetting,
	workersDevUrl,
	writePrivate,
} from "./throwaway.ts";
import type { Asked, People, State } from "./throwaway.ts";

/** Where the Cloudflare plugin writes the build, which `cf deploy --prebuilt` uploads. */
const OUTPUT = join(DEV, ".cloudflare", "output");

/** The built Worker's settings, as the build writes them. */
const BUILT = join(OUTPUT, "v0", "workers", "default", "worker.config.json");

/** How long the Worker has to answer on workers.dev once it is deployed. */
const READY_WITHIN_MS = 120_000;

/** How long a check through the Worker has to give the answer it should. */
const CHECKED_WITHIN_MS = 30_000;

/** The two people, each with a session of their own. */
const PEOPLE = ["a", "b"] as const;

/** The secrets the Worker must have. */
const SECRET_NAMES = ["LOOPBACK_TOKENS", "MESSAGES_KEY"];

/** The built Worker's settings this deploy checks. */
const Built = Schema.Struct({
	name: Schema.String,
	env: Schema.Record(
		Schema.String,
		Schema.Struct({ type: Schema.String, worker: Schema.optionalKey(Schema.String) }),
	),
});

/** What is wrong with a build for the throwaway `name`, if anything. */
const wrongWith = (built: typeof Built.Type, name: string) => {
	const core = built.env["MESSAGES_CORE"]?.worker;

	return [
		...(built.name === name ? [] : [`it is named ${built.name}`]),
		...(core === name ? [] : [`MESSAGES_CORE binds ${core ?? "nothing"}`]),
		...(built.env["MESSAGES_NAME_LEASE_MS"] === undefined ? [] : ["it sets a lease"]),
		...SECRET_NAMES.flatMap((secret) =>
			built.env[secret]?.type === "secret" ? [] : [`it declares no secret ${secret}`],
		),
	];
};

/**
 * Builds the development edge as ./vite.config.ts serves it, under the throwaway's name: the
 * plugin's customizer renames the Worker and points its binding to its own core at that name, so the
 * committed config keeps its own. The lease is the plan's: `MESSAGES_NAME_LEASE_MS`, which the config
 * reads from the environment for the end-to-end tests, is taken out first.
 */
const build = async (name: string) => {
	if (process.env["MESSAGES_NAME_LEASE_MS"] !== undefined) {
		say(
			"MESSAGES_NAME_LEASE_MS is set; the throwaway runs the plan's two-minute lease without it.",
		);
		delete process.env["MESSAGES_NAME_LEASE_MS"];
	}

	const builder = await createBuilder({
		root: DEV,
		configFile: false,
		mode: "production",
		clearScreen: false,
		plugins: [
			cloudflare({
				persistState: false,
				remoteBindings: false,
				inspectorPort: false,
				types: { generate: false },
				config: {
					name,
					env: { MESSAGES_CORE: bindings.worker({ worker: name, exportName: "MessagesCore" }) },
				},
			}),
		],
	});

	try {
		await builder.buildApp();

		const built = Result.match(
			Schema.decodeUnknownResult(Schema.fromJsonString(Built))(readFileSync(BUILT, "utf8")),
			{
				onSuccess: (settings) => settings,
				onFailure: (error) => {
					throw new Stopped({
						message: `The build's ${BUILT} isn't what the deploy reads: ${error.message}`,
					});
				},
			},
		);

		const wrong = wrongWith(built, name);

		if (wrong.length > 0) {
			throw new Stopped({ message: `The build isn't the throwaway ${name}: ${wrong.join(", ")}.` });
		}
	} catch (error) {
		// A build that failed, or isn't the throwaway's, is never left where `cf deploy --prebuilt` would
		// find it.
		rmSync(OUTPUT, { recursive: true, force: true });

		throw error;
	}
};

/** The secrets `cf deploy` uploads, as its `--secrets-file` reads them. */
const secretsFile = (people: People) =>
	JSON.stringify({ LOOPBACK_TOKENS: tokensSetting(people), MESSAGES_KEY: freshKey() });

/** A request's status and body, or what kept it from being answered, as status 0. */
const answerOf = async (url: string, agents: string | undefined) => {
	try {
		const response = await fetch(url, {
			headers: agents === undefined ? {} : { Authorization: `Bearer ${agents}` },
			signal: AbortSignal.timeout(10_000),
		});

		return { status: response.status, body: await response.text() };
	} catch (error) {
		return { status: 0, body: String(error) };
	}
};

/** What a check through the Worker expects: a status, a body holding something, and how soon. */
interface Expected {
	readonly status: number;
	readonly holding?: string;
	readonly within: number;
}

/**
 * Asks `url`, with the agents' token given or none, until it answers as `expected`, for at most its
 * `within` ms, and stops the deploy, quoting the last answer, if it never does.
 */
const answers = async (
	what: string,
	url: string,
	agents: string | undefined,
	expected: Expected,
) => {
	const until = Date.now() + expected.within;

	for (;;) {
		// oxlint-disable-next-line no-await-in-loop -- the Worker is asked again only after its last answer and a pause
		const answer = await answerOf(url, agents);

		if (
			answer.status === expected.status &&
			(expected.holding === undefined || answer.body.includes(expected.holding))
		) {
			say(`${what}: ${answer.status}.`);

			return;
		}

		if (Date.now() > until) {
			throw new Stopped({
				message: `${what}: expected ${expected.status}, the last answer was ${answer.status}: ${answer.body.slice(0, 500)}`,
			});
		}

		// oxlint-disable-next-line no-await-in-loop -- the Worker is asked again only after a pause
		await pause(2000);
	}
};

/**
 * Builds, then runs `cf deploy --prebuilt --dry-run` with secrets of its own, uploading nothing. Its
 * environment for `cf` is taken before the build, as the deploy's is: the Cloudflare plugin copies
 * the `CLOUDFLARE_*` settings of any `.env` file in dev/ into the process's.
 */
const dryRun = async (asked: Asked) => {
	const name = throwawayName();
	const env = cfEnvironment(process.env, asked.account);
	const scratch = mkdtempSync(join(tmpdir(), "loopback-messages-dry-run-"));

	try {
		await build(name);

		const secrets = join(scratch, "secrets.json");

		writePrivate(secrets, secretsFile(freshPeople()));

		const ran = await cfShown(
			["deploy", "--prebuilt", "--dry-run", "--secrets-file", secrets],
			env,
			DEV,
		);

		if (ran.status !== 0) {
			throw new Stopped({
				message: "`cf deploy --prebuilt --dry-run` failed, so the build or its config is wrong.",
			});
		}

		say(`Dry run: ${name} built and checked; nothing was uploaded and no state was kept.`);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
		rmSync(OUTPUT, { recursive: true, force: true });
	}
};

/**
 * Uploads the build with its secrets, from a file that lives only as long as `cf deploy` runs, and
 * gives back the Worker's URL on workers.dev.
 */
const upload = async (name: string, people: People, env: NodeJS.ProcessEnv) => {
	let ran;

	try {
		writePrivate(SECRETS, secretsFile(people));
		ran = await cfShown(["deploy", "--prebuilt", "--secrets-file", SECRETS], env, DEV);
	} finally {
		rmSync(SECRETS, { force: true });
		rmSync(OUTPUT, { recursive: true, force: true });
	}

	if (ran.status !== 0) {
		throw new Stopped({ message: "`cf deploy` failed." });
	}

	const url = workersDevUrl(ran.printed, name);

	if (url === undefined) {
		throw new Stopped({ message: `\`cf deploy\` printed no workers.dev URL for ${name}.` });
	}

	return url;
};

/**
 * Reads back what the account holds of the Worker: its two secrets, and its two namespaces, which it
 * gives back for the state.
 */
const heldBy = async (name: string, env: NodeJS.ProcessEnv) => {
	const secrets = await secretsOf(name, env);
	const missing = SECRET_NAMES.filter((secret) => !secrets.includes(secret));

	if (missing.length > 0) {
		throw new Stopped({ message: `${name} has no ${missing.join(" or ")} secret.` });
	}

	say(`${name} has its secrets: ${secrets.toSorted().join(", ")}.`);

	const namespaces = namespacesHeld(name, [], await namespacesIn(env));

	const classes = namespaces.map((namespace) => namespace.class).toSorted();

	if (classes.join() !== "Board,Directory") {
		throw new Stopped({
			message: `${name} holds the Durable Object namespaces ${classes.join(", ") || "none"}, not Board and Directory.`,
		});
	}

	say(
		`${name} holds its namespaces: ${namespaces.map((namespace) => `${namespace.class} (${namespace.id})`).join(", ")}.`,
	);

	return namespaces;
};

/** The workspace's boards, which an agent's token is let in to list. */
const BOARDS = `${API_PATH}/boards`;

/**
 * Asks the Worker what the live check needs of it: that it runs, its own 404 at `/`; that each
 * person's agents get in; and that no one gets in without a token.
 */
const serves = async (url: string, people: People) => {
	await answers("Its own 404 at /", `${url}/`, undefined, {
		status: 404,
		holding: JSON.stringify(NO_ROUTE.code),
		within: READY_WITHIN_MS,
	});

	for (const person of PEOPLE) {
		// oxlint-disable-next-line no-await-in-loop -- each person is checked in turn, so what is printed reads in order
		await answers(
			`${person}'s agents let in at ${BOARDS}`,
			`${url}${BOARDS}`,
			people[person].agents,
			{ status: 200, within: CHECKED_WITHIN_MS },
		);
	}

	await answers(`No token refused at ${BOARDS}`, `${url}${BOARDS}`, undefined, {
		status: 401,
		within: CHECKED_WITHIN_MS,
	});
};

/**
 * Writes each session's MCP config in its folder, readable by its person alone, beside anything an
 * earlier check left there.
 */
const folders = (url: string, people: People) => {
	for (const person of PEOPLE) {
		const folder = join(LIVE_CHECK, person);

		privateFolder(folder);
		// Never over a file already there: what is in the folder is the person's.
		writeFileSync(join(folder, MCP_CONFIG), mcpConfigOf(url, people[person].agents), {
			mode: 0o600,
			flag: "wx",
		});
	}
};

/** What the person reads once the throwaway is up: where it is, and the live check's steps. */
const instructions = (state: State, url: string, teardown: string) =>
	[
		"",
		`Deployed ${state.worker} to account ${state.account}: ${url}`,
		`Its state, with both people's tokens, is ${STATE}, readable by you alone.`,
		"",
		"The live check runs two sessions, each in its own terminal, A then B (dev/README.md).",
		"",
		"Session A:",
		`  ${sessionCommand(join(LIVE_CHECK, "a"), PROMPTS.a)}`,
		"",
		`Once A's stream, ${join(LIVE_CHECK, "a", STREAM)}, shows it called wait_for_messages and its turn ended, session B:`,
		`  ${sessionCommand(join(LIVE_CHECK, "b"), PROMPTS.b)}`,
		"",
		"Expected: A starts a new turn with no input to it, and its stream shows B's message, framed.",
		"Each session ends 15 minutes after it started; its stream stays in its folder.",
		"",
		`Tear it down as soon as the check is done: ${teardown}`,
	].join("\n");

const deploy = async (asked: Asked) => {
	const earlier = earlierRunIn(LIVE_CHECK);

	if ("refused" in earlier) {
		throw new Stopped({ message: earlier.refused });
	}

	if (earlier.kept.length > 0) {
		say(`Keeping what an earlier check left in ${LIVE_CHECK}: ${earlier.kept.join(", ")}.`);
	}

	const name = throwawayName();
	const people = freshPeople();
	const env = cfEnvironment(process.env, asked.account);
	const teardown = `node dev/teardown.ts --account ${asked.account}`;

	say(`Building the development edge as ${name}.`);
	await build(name);

	privateFolder(LIVE_CHECK);

	let state = keep({
		account: asked.account,
		worker: name,
		stage: "deploying",
		people,
		namespaces: [],
	});

	try {
		say(`Deploying ${name} to account ${asked.account}.`);

		const url = await upload(name, people, env);

		state = keep({ ...state, url });
		state = keep({ ...state, namespaces: await heldBy(name, env) });

		await serves(url, people);
		folders(url, people);

		state = keep({ ...state, stage: "deployed" });
		say(instructions(state, url, teardown));
	} catch (error) {
		keep({ ...state, stage: "failed" });

		if (isStopped(error)) {
			throw new Stopped({
				message: `${error.message}\nThe deploy stopped. Delete what it made: ${teardown}`,
			});
		}

		throw error;
	}
};

const asking = askedOf(process.argv.slice(2), "deploy");

if ("help" in asking) {
	say(asking.help);
} else if ("refused" in asking) {
	say(asking.refused);
	process.exitCode = 2;
} else {
	try {
		if (asking.dryRun) {
			await dryRun(asking);
		} else {
			await deploy(asking);
		}
	} catch (error) {
		if (!isStopped(error)) {
			throw error;
		}

		say(error.message);
		process.exitCode = 1;
	}
}
