/**
 * What the throwaway deploy of the development edge (./deploy.ts) and its teardown (./teardown.ts)
 * share: the arguments both take, the throwaway's name and its people's tokens, what its build must
 * be, where its state is kept, how `cf` is run and its listings read, and the live check's two
 * sessions. The parts that decide something are tested (test/dev/throwaway.test.ts).
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Predicate, Result, Schema } from "effect";

/** The package's folder, which both scripts are run from. */
export const PACKAGE = join(import.meta.dirname, "..");

/** The development edge's folder: its config, and the build `cf deploy` uploads. */
export const DEV = import.meta.dirname;

/** The `cf` the package installs. */
const CF = join(PACKAGE, "node_modules", ".bin", "cf");

/**
 * Where a throwaway deploy keeps what it made, in the OS temp folder, never the repository, readable
 * by its person alone: its state, and the live check's two folders, `a/` and `b/`.
 */
export const LIVE_CHECK = join(tmpdir(), "loopback-messages-live-check");

/** The deploy's state: the account, the Worker, its URL, both people's tokens, its namespaces. */
export const STATE = join(LIVE_CHECK, "state.json");

/** The secrets `cf deploy` uploads with the Worker, there only while it runs. */
export const SECRETS = join(LIVE_CHECK, "secrets.json");

/** The MCP config in each session's folder. */
export const MCP_CONFIG = "mcp.json";

/** Why a deploy or a teardown stopped, in the words its person is told. */
export class Stopped extends Schema.TaggedError<Stopped>()("Stopped", {
	message: Schema.String,
}) {}

/** Whether `error` is a run's stop, as opposed to a fault, whose stack is shown. */
export const isStopped = (error: unknown): error is Stopped => Predicate.isTagged(error, "Stopped");

/**
 * Prints a line of what a script found or did. The console stays quiet on a closed pipe, where a
 * direct write to the stream would crash with EPIPE.
 */
export const say = (line: string) => {
	// oxlint-disable-next-line no-console -- what the scripts find and do is their output
	console.log(line);
};

/** How each script is run, which a refusal repeats. */
export const USAGE = {
	deploy: "Usage, from packages/messages: node dev/deploy.ts --account <id> [--dry-run]",
	teardown:
		"Usage, from packages/messages: node dev/teardown.ts --account <id> [--name messages-dev-<8 hex>]",
} as const;

/** What a script was asked for: the account it touches, and a Worker's name or a dry run. */
export interface Asked {
	readonly account: string;
	readonly name: string | undefined;
	readonly dryRun: boolean;
}

/** What a run of a script comes to: what it was asked for, its usage alone, or a refusal. */
export type Asking = Asked | { readonly help: string } | { readonly refused: string };

/** A Cloudflare account's id: 32 hex digits, as the dashboard and `cf` write it. */
const ACCOUNT = /^[0-9a-f]{32}$/;

/** A throwaway's name: `messages-dev-` and 8 hex digits, which no other Worker is named. */
const THROWAWAY = /^messages-dev-[0-9a-f]{8}$/;

/** Whether `name` is a throwaway's, the only kind a teardown deletes. */
export const isThrowaway = (name: string) => THROWAWAY.test(name);

/** A fresh throwaway's name, `messages-dev-<8 random hex>`. */
export const throwawayName = () => `messages-dev-${randomBytes(4).toString("hex")}`;

const OPTIONS = {
	account: { type: "string" },
	name: { type: "string" },
	"dry-run": { type: "boolean" },
	help: { type: "boolean" },
} as const;

/**
 * What `argv` asks `script` for. Each refuses to run without `--account`, so it touches the account
 * it is given and no other; the deploy names its own Worker, and a teardown has nothing to try out.
 */
export const askedOf = (argv: ReadonlyArray<string>, script: "deploy" | "teardown"): Asking => {
	const usage = USAGE[script];
	let values;

	try {
		({ values } = parseArgs({
			args: [...argv],
			options: OPTIONS,
			strict: true,
			allowPositionals: false,
		}));
	} catch (error) {
		return {
			refused: `Refused: ${Predicate.isError(error) ? error.message : String(error)}\n${usage}`,
		};
	}

	if (values.help === true) {
		return { help: usage };
	}

	const { account, name } = values;

	if (account === undefined) {
		return {
			refused: `Refused: --account <id> is required, the Cloudflare account to ${script === "deploy" ? "deploy to" : "tear down in"}, so the run touches that account and no other.\n${usage}`,
		};
	}

	if (!ACCOUNT.test(account)) {
		return {
			refused: `Refused: --account takes an account's id, 32 hex digits, not "${account}".\n${usage}`,
		};
	}

	if (script === "deploy" && name !== undefined) {
		return { refused: `Refused: the deploy names its Worker itself.\n${usage}` };
	}

	if (script === "teardown" && values["dry-run"] === true) {
		return { refused: `Refused: a teardown has no dry run.\n${usage}` };
	}

	if (name !== undefined && !isThrowaway(name)) {
		return {
			refused: `Refused: "${name}" isn't a throwaway's name (messages-dev-<8 hex>), and a teardown deletes no other Worker.\n${usage}`,
		};
	}

	return { account, name, dryRun: values["dry-run"] === true };
};

/** A person's two tokens: their own credential's, which only reads and watches, and their agents'. */
export interface Person {
	readonly inbox: string;
	readonly agents: string;
}

/** The two people the throwaway lets in, one for each session. */
export interface People {
	readonly a: Person;
	readonly b: Person;
}

/** A token, as the token gate's help says to make one: 32 random bytes, in hex. */
const token = () => randomBytes(32).toString("hex");

/** Two people, `a` and `b`, each with fresh tokens. */
export const freshPeople = (): People => ({
	a: { inbox: token(), agents: token() },
	b: { inbox: token(), agents: token() },
});

/** `LOOPBACK_TOKENS` for `people`, as the development edge's token gate reads it. */
export const tokensSetting = (people: People) => JSON.stringify(people);

/**
 * A fresh `MESSAGES_KEY`, the master key the boards wrap their people's keys under: base64 of 32
 * random bytes. It is kept nowhere but the Worker, so what the boards hold dies with it.
 */
export const freshKey = () => randomBytes(32).toString("base64");

const PersonState = Schema.Struct({ inbox: Schema.String, agents: Schema.String });

/** A Durable Object namespace the Worker holds, as the state keeps it. */
const NamespaceHeld = Schema.Struct({ id: Schema.String, class: Schema.String });

/** What a deploy keeps, for its live check and its teardown. */
export const State = Schema.Struct({
	account: Schema.String,
	worker: Schema.String,
	/** `deploying` until the Worker is up and checked, `deployed` then, `failed` if it stopped. */
	stage: Schema.Literals(["deploying", "deployed", "failed"]),
	url: Schema.optionalKey(Schema.String),
	people: Schema.Struct({ a: PersonState, b: PersonState }),
	namespaces: Schema.Array(NamespaceHeld),
});

export type State = typeof State.Type;

/** A state file's text, decoded. */
export const decodeState = Schema.decodeUnknownResult(Schema.fromJsonString(State));

/** A Durable Object namespace the Worker holds, as the state keeps it. */
export type NamespaceHeld = typeof NamespaceHeld.Type;

/** Writes `text` to `path`, readable by its person alone. */
export const writePrivate = (path: string, text: string) => {
	writeFileSync(path, text, { mode: 0o600 });
};

/** Keeps the deploy's state, and gives it back. */
export const keep = (state: State) => {
	writePrivate(STATE, `${JSON.stringify(state, null, "\t")}\n`);

	return state;
};

/** The files a deploy writes in its folder, the ones a teardown deletes, by their paths in it. */
export const WRITTEN = ["state.json", "secrets.json", join("a", MCP_CONFIG), join("b", MCP_CONFIG)];

/** The live check's folders in a deploy's folder: its own, and each session's. */
const FOLDERS = [".", "a", "b"];

/**
 * What keeps `path` from being a private folder of its person's, if there is one: a link or a file
 * in its place, another owner, or others let in. A path with nothing at it is fine.
 */
const notPrivate = (path: string) => {
	const found = lstatSync(path, { throwIfNoEntry: false });

	if (found === undefined) {
		return undefined;
	}

	if (!found.isDirectory()) {
		return `${path} isn't a folder.`;
	}

	if (process.getuid !== undefined && found.uid !== process.getuid()) {
		return `${path} isn't yours.`;
	}

	return (found.mode & 0o077) === 0
		? undefined
		: `${path} lets others in (mode ${(found.mode & 0o777).toString(8)}).`;
};

/**
 * What an earlier run left in `folder`, a deploy's folder, as the next deploy finds it: a refusal
 * while a file a deploy writes is still there, as it is until its teardown, or while a folder of the
 * check's isn't a private one; else what it keeps there, such as streams saved from a check.
 */
export const earlierRunIn = (
	folder: string,
): { readonly refused: string } | { readonly kept: ReadonlyArray<string> } => {
	const written = WRITTEN.filter(
		(file) => lstatSync(join(folder, file), { throwIfNoEntry: false }) !== undefined,
	);

	if (written.includes("state.json")) {
		return {
			refused: `An earlier throwaway's state is still at ${join(folder, "state.json")}. Tear it down first: node dev/teardown.ts --account <its account>.`,
		};
	}

	if (written.length > 0) {
		return {
			refused: `An earlier deploy's ${written.join(" and ")} ${written.length === 1 ? "is" : "are"} still in ${folder}, with no state. Tear its Worker down with node dev/teardown.ts --account <its account> --name messages-dev-<8 hex>, then delete ${written.length === 1 ? "it" : "them"}.`,
		};
	}

	const problem = FOLDERS.map((inner) => notPrivate(join(folder, inner))).find(
		(found) => found !== undefined,
	);

	if (problem !== undefined) {
		return { refused: `${problem} The live check's tokens go only in a folder of yours alone.` };
	}

	return {
		kept: FOLDERS.flatMap((inner) => {
			const path = join(folder, inner);

			if (lstatSync(path, { throwIfNoEntry: false }) === undefined) {
				return [];
			}

			return readdirSync(path)
				.filter((name) => inner !== "." || !FOLDERS.includes(name))
				.map((name) => join(inner, name));
		}),
	};
};

/**
 * Makes `path` a folder readable by its person alone, or keeps the one there, and stops unless what
 * is there then is one: the check comes after the folder is made, so nothing slips in between.
 */
export const privateFolder = (path: string) => {
	mkdirSync(path, { recursive: true, mode: 0o700 });

	const problem = notPrivate(path);

	if (problem !== undefined) {
		throw new Stopped({
			message: `${problem} The live check's tokens go only in a folder of yours alone.`,
		});
	}
};

/** The state a teardown goes by, if any, and why it goes by none when one is there unread. */
export interface StateRead {
	readonly state: State | undefined;
	readonly unread?: string;
}

/**
 * The state a teardown goes by, read from what is at `STATE`, `text`: none for no file. One that
 * can't be read stops the teardown, which has no Worker to go by, unless `--name` names one: then it
 * is said (`unread`), left where it is, and the teardown goes on by the name.
 */
export const stateIn = (text: string | undefined, asked: Asked): StateRead => {
	if (text === undefined) {
		return { state: undefined };
	}

	return Result.match(decodeState(text), {
		onSuccess: (state) => ({ state }),
		onFailure: (error) => {
			if (asked.name === undefined) {
				throw new Stopped({
					message: `The state at ${STATE} can't be read (${error.message}). Name the Worker with --name.`,
				});
			}

			return {
				state: undefined,
				unread: `The state at ${STATE} can't be read (${error.message}): it stays, and the teardown goes on by --name ${asked.name}.`,
			};
		},
	});
};

/**
 * The Worker a teardown deletes, with the deploy's state if it is the Worker's (`own`): the one
 * `--name` names, or else the state's, which must then be for the account asked. It is never anything but a
 * throwaway's, whichever named it: a state is a file in the temp folder, which something other than
 * the deploy could have written.
 */
export const workerOf = (asked: Asked, state: State | undefined) => {
	const name = asked.name ?? state?.worker;

	if (name === undefined) {
		throw new Stopped({
			message: `There is nothing to tear down: no state at ${STATE}, and no --name. Name the Worker with --name.`,
		});
	}

	if (!isThrowaway(name)) {
		throw new Stopped({
			message: `${asked.name === undefined ? `The state at ${STATE}` : "--name"} names "${name}", which isn't a throwaway's name (messages-dev-<8 hex>), and a teardown deletes no other Worker.`,
		});
	}

	const own = state?.worker === name ? state : undefined;

	if (own !== undefined && own.account !== asked.account) {
		throw new Stopped({
			message: `The state at ${STATE} is for ${name} in account ${own.account}, not ${asked.account}. Run the teardown with --account ${own.account}.`,
		});
	}

	return { name, own };
};

/**
 * The MCP config a session starts with: the throwaway edge's MCP server alone, which serves the
 * Messages tools, with the agents' token of the session's person.
 */
export const mcpConfigOf = (url: string, agents: string) =>
	`${JSON.stringify(
		{
			mcpServers: {
				messages: {
					type: "http",
					url: `${url}/mcp`,
					headers: { Authorization: `Bearer ${agents}` },
				},
			},
		},
		null,
		"\t",
	)}\n`;

/**
 * The URL `cf deploy` printed for the throwaway `name` on workers.dev: its own, never a preview's
 * (`<prefix>-<name>.…`) or another Worker's.
 */
export const workersDevUrl = (printed: string, name: string): string | undefined => {
	if (!isThrowaway(name)) {
		throw new Stopped({ message: `"${name}" isn't a throwaway's name.` });
	}

	return new RegExp(String.raw`https://${name}\.(?:[a-z0-9-]+\.)+workers\.dev\b`).exec(
		printed,
	)?.[0];
};

/** The secrets the Worker must have. */
export const SECRET_NAMES = ["LOOPBACK_TOKENS", "MESSAGES_KEY"];

/** A binding of the built Worker's: a core's Worker it names, or the bucket it is. */
const BuiltBinding = Schema.Struct({
	type: Schema.String,
	worker: Schema.optionalKey(Schema.String),
	name: Schema.optionalKey(Schema.String),
});

/** The built Worker's settings the deploy reads, as the Cloudflare plugin writes them. */
const Built = Schema.Struct({
	name: Schema.String,
	env: Schema.Record(Schema.String, BuiltBinding),
	exports: Schema.Record(Schema.String, Schema.Struct({ type: Schema.String })),
});

export type Built = typeof Built.Type;

/** The built Worker's settings, decoded from the file the build wrote. */
export const decodeBuilt = Schema.decodeUnknownResult(Schema.fromJsonString(Built));

/**
 * What is wrong with a build for the throwaway `name`, if anything: it must be named as the
 * throwaway, bind its own two cores, the inbox's and Messages', and its own bucket, which is named as
 * it is, declare both secrets, and set no lease.
 */
export const wrongWith = (built: Built, name: string) => {
	const core = built.env["CORE"]?.worker;
	const messagesCore = built.env["MESSAGES_CORE"]?.worker;
	const files = built.env["FILES"]?.name;

	return [
		...(built.name === name ? [] : [`it is named ${built.name}`]),
		...(core === name ? [] : [`CORE binds ${core ?? "nothing"}`]),
		...(messagesCore === name ? [] : [`MESSAGES_CORE binds ${messagesCore ?? "nothing"}`]),
		...(files === name ? [] : [`FILES is the bucket ${files ?? "of nothing"}`]),
		...(built.env["MESSAGES_NAME_LEASE_MS"] === undefined ? [] : ["it sets a lease"]),
		...SECRET_NAMES.flatMap((secret) =>
			built.env[secret]?.type === "secret" ? [] : [`it declares no secret ${secret}`],
		),
	];
};

/**
 * The stores the built Worker exports, by class, in order: the Durable Object namespaces the account
 * should list for it once it is deployed.
 */
export const storesOf = (built: Built) =>
	Object.entries(built.exports)
		.filter(([, exported]) => exported.type === "durable-object")
		.map(([store]) => store)
		.toSorted();

/** A Worker script `cf workers scripts search` found. */
const ScriptFound = Schema.Struct({ script_name: Schema.String });

/** An R2 bucket, as `cf r2 buckets list` prints one. */
const BucketFound = Schema.Struct({ name: Schema.String });

/** The page of R2 buckets `cf r2 buckets list` prints. */
const Buckets = Schema.Struct({ buckets: Schema.Array(BucketFound) });

/**
 * A bucket's background job, as `cf r2 buckets jobs create` and `cf r2 buckets jobs get` print it:
 * its id, and its status, one of those `cf r2 buckets jobs list` filters by.
 */
const JobFound = Schema.Struct({
	id: Schema.String,
	status: Schema.Literals(["ENQUEUED", "RUNNING", "COMPLETED", "FAILED", "CANCELLED"]),
});

/** A bucket's background job, as `cf` prints it. */
export type Job = typeof JobFound.Type;

/** A Durable Object namespace, as `cf durable-objects namespaces list` prints it. */
const Namespace = Schema.Struct({
	id: Schema.String,
	class: Schema.optionalKey(Schema.String),
	script: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export type ScriptFound = typeof ScriptFound.Type;

export type BucketFound = typeof BucketFound.Type;

export type Namespace = typeof Namespace.Type;

/** A secret a Worker has, as `cf workers secrets list` prints it. */
const Secret = Schema.Struct({ name: Schema.String });

/**
 * What is left in the account of the Worker `name`: whether the script is, whether its bucket is,
 * and its namespaces.
 */
export interface Remains {
	readonly worker: boolean;
	readonly bucket: boolean;
	readonly namespaces: ReadonlyArray<Namespace>;
}

/**
 * What the account lists that may be the Worker's: the scripts and the buckets a search by its name
 * found, which takes partial matches too, and every Durable Object namespace.
 */
export interface Listed {
	readonly scripts: ReadonlyArray<ScriptFound>;
	readonly buckets: ReadonlyArray<BucketFound>;
	readonly namespaces: ReadonlyArray<Namespace>;
}

/**
 * The namespaces the Worker `name` holds: those `recorded` for it, and those the account `listed` as
 * its, each once.
 */
export const namespacesHeld = (
	name: string,
	recorded: ReadonlyArray<NamespaceHeld>,
	listed: ReadonlyArray<Namespace>,
): ReadonlyArray<NamespaceHeld> => {
	const held = new Map(recorded.map((namespace) => [namespace.id, namespace]));

	for (const namespace of listed) {
		if (namespace.script === name && !held.has(namespace.id)) {
			held.set(namespace.id, { id: namespace.id, class: namespace.class ?? "?" });
		}
	}

	return [...held.values()];
};

/**
 * What is left of the Worker `name` among what the account `listed`: its script and its bucket,
 * each named as it is, and the namespaces listed as its, with those it `held`, which a namespace left
 * behind by its delete may list without a script.
 */
export const remainsOf = (
	name: string,
	held: ReadonlyArray<NamespaceHeld>,
	{ scripts, buckets, namespaces }: Listed,
): Remains => {
	const ids = new Set(held.map((namespace) => namespace.id));

	return {
		worker: scripts.some((script) => script.script_name === name),
		bucket: buckets.some((bucket) => bucket.name === name),
		namespaces: namespaces.filter(
			(namespace) => namespace.script === name || ids.has(namespace.id),
		),
	};
};

/** Whether nothing of the Worker is left. */
export const gone = (remains: Remains) =>
	!remains.worker && !remains.bucket && remains.namespaces.length === 0;

/** What is left, in a line. */
export const remainsLine = (name: string, remains: Remains) =>
	[
		...(remains.worker ? [`the Worker ${name}`] : []),
		...(remains.bucket ? [`its R2 bucket ${name}`] : []),
		...remains.namespaces.map(
			(namespace) => `its Durable Object namespace ${namespace.class ?? "?"} (${namespace.id})`,
		),
	].join(", ");

/**
 * Every record of a paged list, read page by page from 1 until a page is empty. A page that repeats
 * a record already read is a list that would not end, and stops the read.
 */
export const everyPage = async <A>(
	read: (page: number) => Promise<ReadonlyArray<A>>,
): Promise<ReadonlyArray<A>> => {
	const all: Array<A> = [];
	const seen = new Set<string>();

	for (let page = 1; ; page += 1) {
		// oxlint-disable-next-line no-await-in-loop -- a page is asked for once the one before it is read, to know whether there is one
		const records = await read(page);

		if (records.length === 0) {
			return all;
		}

		for (const record of records) {
			const key = JSON.stringify(record);

			if (seen.has(key)) {
				throw new Stopped({
					message: `Page ${page} of a listing repeats a record already read: ${key}`,
				});
			}

			seen.add(key);
		}

		all.push(...records);
	}
};

/** What a command gave: its exit status, what it printed to stdout, and all it printed. */
export interface Ran {
	readonly status: number | null;
	readonly stdout: string;
	readonly printed: string;
}

/** Where a command runs, with what environment, and whether what it prints is shown as it comes. */
export interface Running {
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly shown: boolean;
}

/** Runs a command with no input, keeping what it prints, and showing it as it comes when `shown`. */
export const run = (command: string, args: ReadonlyArray<string>, running: Running) =>
	new Promise<Ran>((resolve, reject) => {
		const child = spawn(command, args, {
			cwd: running.cwd,
			env: running.env,
			stdio: ["ignore", "pipe", "pipe"],
		});

		let stdout = "";
		let printed = "";

		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
			printed += chunk;

			if (running.shown) {
				process.stdout.write(chunk);
			}
		});
		child.stderr.on("data", (chunk: string) => {
			printed += chunk;

			if (running.shown) {
				process.stderr.write(chunk);
			}
		});
		child.once("error", reject);
		child.once("close", (status) => resolve({ status, stdout, printed }));
	});

/** What the scripts never pass on to `cf`: the development edge's secrets and its test lease. */
const WITHHELD = new Set(["LOOPBACK_TOKENS", "MESSAGES_KEY", "MESSAGES_NAME_LEASE_MS"]);

/**
 * The environment `cf` runs in: the person's own, for their login, pinned to `account`, sending
 * nothing home and printing no colour, without the edge's secrets or its test lease.
 */
export const cfEnvironment = (environment: NodeJS.ProcessEnv, account: string) => ({
	...Object.fromEntries(Object.entries(environment).filter(([key]) => !WITHHELD.has(key))),
	CLOUDFLARE_ACCOUNT_ID: account,
	NO_UPDATE_NOTIFIER: "1",
	WRANGLER_SEND_METRICS: "false",
	NO_COLOR: "1",
});

/** Runs `cf` in the package's folder, showing what it prints. */
export const cfShown = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv, cwd = PACKAGE) =>
	run(CF, args, { cwd, env, shown: true });

/**
 * Reads what `cf` prints as JSON, decoded with `printed`. A command that fails, or prints anything
 * else, stops the run: reading nothing where something is would call a Worker gone.
 */
const cfRead =
	<S extends Schema.ConstraintDecoder<unknown>>(printed: S) =>
	async (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv): Promise<S["Type"]> => {
		const ran = await run(CF, args, { cwd: PACKAGE, env, shown: false });

		if (ran.status !== 0) {
			throw new Stopped({ message: `\`cf ${args.join(" ")}\` failed:\n${ran.printed}` });
		}

		return Result.match(Schema.decodeUnknownResult(Schema.fromJsonString(printed))(ran.stdout), {
			onSuccess: (read) => read,
			onFailure: (error) => {
				throw new Stopped({
					message: `\`cf ${args.join(" ")}\` printed something other than what it gives: ${error.message}\n${ran.printed.slice(0, 2000)}`,
				});
			},
		});
	};

/** Reads a list `cf` prints as JSON, each record decoded with `item`, as `cfRead` reads it. */
const cfList = <S extends Schema.ConstraintDecoder<unknown>>(item: S) => cfRead(Schema.Array(item));

const listScripts = cfList(ScriptFound);

const listBuckets = cfRead(Buckets);

const listNamespaces = cfList(Namespace);

const listSecrets = cfList(Secret);

/** Every script whose name holds `name`, read through `cf`. */
const scriptsNamed = (name: string, env: NodeJS.ProcessEnv) =>
	everyPage((page) =>
		listScripts(
			["workers", "scripts", "search", "--name", name, "--page", `${page}`, "--per-page", "100"],
			env,
		),
	);

/**
 * The R2 buckets whose name holds `name`, read through `cf`: one page, of the most it gives, which is
 * far more than the one or none a throwaway's name can match.
 */
export const bucketsNamed = async (name: string, env: NodeJS.ProcessEnv) =>
	(await listBuckets(["r2", "buckets", "list", "--name-contains", name, "--per-page", "1000"], env))
		.buckets;

/** How a job is waited for: read at most `tries` times, after a `wait` each. */
export interface JobWaiting {
	readonly tries: number;
	readonly wait: () => Promise<void>;
}

/**
 * A bucket's job, once it is done: `started` as its creation answered it, which a small one may
 * already be, or else as `read` reads it by its id, after a wait each time, until it is `COMPLETED`.
 * One that ended `FAILED` or `CANCELLED`, or still runs once the tries are spent, stops the run.
 */
export const jobDone = async (
	started: Job,
	read: (id: string) => Promise<Job>,
	waiting: JobWaiting,
): Promise<Job> => {
	let job = started;

	for (let tries = 0; job.status !== "COMPLETED"; tries += 1) {
		if (job.status === "FAILED" || job.status === "CANCELLED") {
			throw new Stopped({ message: `The bucket's job ${job.id} ended ${job.status}.` });
		}

		if (tries === waiting.tries) {
			throw new Stopped({
				message: `The bucket's job ${job.id} is still ${job.status} after ${tries} looks.`,
			});
		}

		// oxlint-disable-next-line no-await-in-loop -- the job is looked at again only after a wait
		await waiting.wait();
		// oxlint-disable-next-line no-await-in-loop -- each look is at the job as it is after the wait
		job = await read(job.id);
	}

	return job;
};

const readJob = cfRead(JobFound);

/** How a bucket's job is waited for: looked at every 5 s, for at most 5 minutes. */
const JOB_LOOK_EVERY_MS = 5000;

const JOB_TRIES = 60;

/**
 * Empties the R2 bucket `name` through `cf`, as R2 deletes only an empty bucket: with a `prefixDelete`
 * job of the empty prefix, which `cf r2 buckets jobs create` documents as the way to empty one, and
 * which `cf r2 objects bulk-delete` points to for it. A small one may finish as it is created;
 * otherwise it is read with `cf r2 buckets jobs get` until it is done (`jobDone`). Answers the job.
 * Nothing writes to the bucket while it runs, as its Worker is deleted first.
 */
export const emptyBucket = async (name: string, env: NodeJS.ProcessEnv) =>
	jobDone(
		await readJob(
			[
				"r2",
				"buckets",
				"jobs",
				"create",
				name,
				"--job-type",
				"prefixDelete",
				"--prefix",
				"",
				"--force",
			],
			env,
		),
		(id) => readJob(["r2", "buckets", "jobs", "get", id, "--bucket-name", name], env),
		{ tries: JOB_TRIES, wait: () => pause(JOB_LOOK_EVERY_MS) },
	);

/** Every Durable Object namespace in the account, read through `cf`. */
export const namespacesIn = (env: NodeJS.ProcessEnv) =>
	everyPage((page) =>
		listNamespaces(
			["durable-objects", "namespaces", "list", "--page", `${page}`, "--per-page", "100"],
			env,
		),
	);

/** What the account holds of the Worker `name`, which `held` the namespaces given, read through `cf`. */
export const remainsIn = async (
	name: string,
	held: ReadonlyArray<NamespaceHeld>,
	env: NodeJS.ProcessEnv,
) =>
	remainsOf(name, held, {
		scripts: await scriptsNamed(name, env),
		buckets: await bucketsNamed(name, env),
		namespaces: await namespacesIn(env),
	});

/** The names of the secrets the Worker `name` has, read through `cf`. */
export const secretsOf = async (name: string, env: NodeJS.ProcessEnv) =>
	(await listSecrets(["workers", "secrets", "list", "--worker", name], env)).map(
		(secret) => secret.name,
	);

/** Settles after `ms`. */
export const pause = (ms: number) =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});

/** What each session is told. */
export const PROMPTS = {
	a: "Claim the name reviewer on board live-check, then wait for messages.",
	b: "Claim the name author on board live-check and send reviewer a direct message saying hello.",
} as const;

/** A prompt as a stream-json session reads one: a user message, on one line of its input. */
export const promptLine = (prompt: string) =>
	JSON.stringify({ type: "user", message: { role: "user", content: prompt } });

/** The files in a session's folder its stream is saved to, and what it writes to standard error. */
export const STREAM = "stream.jsonl";

export const STREAM_ERRORS = "stream.err";

/**
 * How long a session's input stays open after its prompt, in seconds: so A, idle once its wait has
 * moved to the background, can start the turn the wait's completion brings, as no session reads
 * another line once its input closes. Each session ends once it does.
 */
const HELD_OPEN_S = 900;

/** `text` as one word to a POSIX shell. */
const quoted = (text: string) => `'${text.replaceAll("'", String.raw`'\''`)}'`;

/**
 * The command that starts a session in `folder` and gives it `prompt`, as the live check that passed
 * on 2026-12-06 ran each (dev/README.md): from the folder, with `CLAUDECODE` unset; its MCP tasks
 * moved to the background, whose completion starts a turn (`CLAUDE_AUTO_BACKGROUND_TASKS=1`);
 * stream-json in and out; the folder's MCP config and no other; project and local settings alone, so
 * no user setting, hook or plugin; the Messages tools allowed; and the model pinned to the one that
 * check ran on, `sonnet`. Its prompt is one line on an input held open `HELD_OPEN_S` after, and its
 * stream and its errors are saved in the folder (`STREAM`, `STREAM_ERRORS`).
 */
export const sessionCommand = (folder: string, prompt: string) =>
	[
		`cd ${quoted(folder)} &&`,
		`{ printf '%s\\n' ${quoted(promptLine(prompt))}; sleep ${HELD_OPEN_S}; } |`,
		"env -u CLAUDECODE CLAUDE_AUTO_BACKGROUND_TASKS=1",
		"claude -p --input-format stream-json --output-format stream-json --verbose",
		`--strict-mcp-config --mcp-config ${quoted(join(folder, MCP_CONFIG))}`,
		"--setting-sources project,local --allowedTools mcp__messages --model sonnet",
		`> ${STREAM} 2> ${STREAM_ERRORS}`,
	].join(" ");
