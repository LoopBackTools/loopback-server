import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { Predicate } from "effect";
import type { TestProject } from "vitest/node";

/**
 * The development edge, served for the end-to-end tests as a person serves it: Vite's own dev server
 * (`vite dev`) on dev/vite.config.ts, the Cloudflare plugin running the Worker dev/cloudflare.config.ts
 * declares in workerd, the inbox's edge and core with Messages mounted and Messages' core beside, on
 * 127.0.0.1 at a free port, so two runs at once each serve their own. Its process is started in a
 * group of its own, so stopping the group stops vite and the workerd it started, and nothing else:
 * no other process is signalled. It is stopped after the run, whether its tests passed or not, and
 * once its group is gone.
 *
 * Its secrets are given as the plugin gives a local run a secret that no `.dev.vars` sets: in the
 * run's environment, which is all the server is given besides where its tools are. Nothing is
 * written to disk, so no secret-shaped file is left behind or committed. While a file of local
 * settings the plugin would read sits in dev/, as a person serving the edge by hand may leave one, it
 * refuses to start, naming the file, rather than serve the tests secrets that aren't theirs.
 */

/** A person's two tokens: their own credential's, which only reads and watches, and their agents'. */
export interface Tokens {
	readonly inbox: string;
	readonly agents: string;
}

/**
 * The two people `LOOPBACK_TOKENS` lets in, the edge's tests' two (test/edge/cloudflare.config.ts):
 * tokens for this run alone.
 */
const PEOPLE = {
	ada: {
		inbox: "ada-inbox-0123456789abcdef0123456789abcdef01",
		agents: "ada-agents-0123456789abcdef0123456789abcdef01",
	},
	bo: {
		inbox: "bo-inbox-0123456789abcdef0123456789abcdef0123",
		agents: "bo-agents-0123456789abcdef0123456789abcdef012",
	},
} as const satisfies Readonly<Record<string, Tokens>>;

/**
 * The master key the boards wrap their people's keys under: the fixed one the core's and the edge's
 * tests use (test/core/cloudflare.config.ts), never a deployment's.
 */
const MESSAGES_KEY = "d3VdYcjas2Q5dYf/QrsWjMF67d4ZNsKqIs5jvBkbZnk=";

/**
 * How long a name's lease runs on this run's boards, in ms (`MESSAGES_NAME_LEASE_MS`, which
 * dev/cloudflare.config.ts gives the Worker): long enough that no name lapses between two of a test's
 * steps, short enough to see one lapse within the test.
 */
const LEASE_MS = 5000;

/** How long the server has to answer its first request, its Worker's modules loaded. */
const READY_WITHIN_MS = 60_000;

/** How long the server's group has to go once it is told to stop, before it is killed. */
const STOP_WITHIN_MS = 10_000;

/** How much of the server's output a failure to start quotes. */
const QUOTED = 4000;

declare module "vitest" {
	export interface ProvidedContext {
		/** Where the development edge is served: `http://127.0.0.1:<port>`. */
		readonly origin: string;
		/** The people its token gate lets in. */
		readonly people: typeof PEOPLE;
		/** How long its boards lease a name for, in ms. */
		readonly leaseMs: number;
	}
}

/** The package's folder, which `vite dev` runs in. */
const PACKAGE = join(import.meta.dirname, "..", "..");

/** The server's root, dev/, where the Cloudflare plugin looks for a local run's settings. */
const ROOT = join(PACKAGE, "dev");

/** The mode the server runs in, which names the settings files the plugin reads. */
const MODE = "development";

/**
 * The files the Cloudflare plugin reads a local run's settings from, in the server's root, for
 * `MODE`: a `.dev.vars` one, whose values it takes in place of the run's environment, so none of
 * the secrets given here would reach the Worker, and the `.env` ones, whose values it takes where the
 * run's environment has none.
 */
const LOCAL_SETTINGS = [
	`.dev.vars.${MODE}`,
	".dev.vars",
	".env",
	".env.local",
	`.env.${MODE}`,
	`.env.${MODE}.local`,
];

/** Refuses to serve the tests while a file of local settings in the server's root would be read. */
const refuseLocalSettings = () => {
	const found = LOCAL_SETTINGS.filter((name) => existsSync(join(ROOT, name)));

	if (found.length > 0) {
		throw new Error(
			`The end-to-end tests give the development edge their own secrets, which the Cloudflare plugin would replace or add to from ${found.map((name) => `packages/messages/dev/${name}`).join(", ")}. Move ${found.length === 1 ? "it" : "them"} out of dev/ while the tests run.`,
		);
	}
};

/** Vite's own command, as the package installs it, run by this Node. */
const VITE = join(
	dirname(createRequire(join(PACKAGE, "package.json")).resolve("vite/package.json")),
	"bin",
	"vite.js",
);

/** A port on 127.0.0.1 that nothing listens on now. */
const freePort = () =>
	new Promise<number>((resolve, reject) => {
		const probe = createServer();

		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const address = probe.address();
			probe.close(() => {
				if (address === null || Predicate.isString(address)) {
					reject(new Error("The port probe was given no port."));
				} else {
					resolve(address.port);
				}
			});
		});
	});

/** Settles after `ms`. */
const pause = (ms: number) =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});

/**
 * Signals every process in the group `group` leads. A group with none left in it is already
 * stopped.
 */
const signal = (group: number, sent: NodeJS.Signals | 0) => {
	try {
		process.kill(-group, sent);
	} catch (error) {
		if (!(Predicate.hasProperty(error, "code") && error.code === "ESRCH")) {
			throw error;
		}
	}
};

/** Whether any process of the group `group` leads is still there. */
const alive = (group: number) => {
	try {
		process.kill(-group, 0);

		return true;
	} catch {
		return false;
	}
};

/** Waits until the group `group` leads is gone, for at most `ms`, and says whether it went. */
const goneWithin = async (group: number, ms: number) => {
	const until = Date.now() + ms;

	while (alive(group)) {
		if (Date.now() > until) {
			return false;
		}

		// oxlint-disable-next-line no-await-in-loop -- a group is looked at again only after a pause
		await pause(100);
	}

	return true;
};

/** Stops the server's group: asked first, then killed if it hasn't gone in time. Throws if it stays. */
const stop = async (group: number) => {
	signal(group, "SIGTERM");

	if (await goneWithin(group, STOP_WITHIN_MS)) {
		return;
	}

	signal(group, "SIGKILL");

	if (!(await goneWithin(group, STOP_WITHIN_MS))) {
		throw new Error(`The development edge's process group ${group} is still running.`);
	}
};

/**
 * Whether the server answers as the development edge does at a path it doesn't serve: 404, with the
 * Worker's own `not_found`, so the Worker is up, its modules loaded.
 */
const answers = async (origin: string) => {
	try {
		const response = await fetch(`${origin}/`, { signal: AbortSignal.timeout(5000) });
		const body = await response.text();

		return response.status === 404 && body.includes('"not_found"');
	} catch {
		return false;
	}
};

/** Waits until the server answers, for at most `READY_WITHIN_MS`, failing at once if it exits. */
const ready = async (origin: string, server: ChildProcess, output: () => string) => {
	const until = Date.now() + READY_WITHIN_MS;

	// oxlint-disable-next-line no-await-in-loop -- the server is asked again only after a pause
	while (!(await answers(origin))) {
		if (server.exitCode !== null || server.signalCode !== null) {
			throw new Error(`The development edge exited as it started:\n${output()}`);
		}

		if (Date.now() > until) {
			throw new Error(
				`The development edge didn't answer within ${READY_WITHIN_MS} ms:\n${output()}`,
			);
		}

		// oxlint-disable-next-line no-await-in-loop -- the server is asked again only after a pause
		await pause(250);
	}
};

/**
 * An error the setup fails with, its stack written as its message alone. Vitest (5.0.5, on Vite
 * 8.3.8) can't write the stack of an error raised in a global setup: Vite's module runner looks for
 * the setup module's source map in code it doesn't hold as text, and throws, and the run reports
 * that TypeError in place of what the setup said. A stack already written is printed as it stands.
 */
const failedWith = (message: string): Error => {
	const failure = new Error(message);
	failure.stack = `Error: ${message}`;

	return failure;
};

/** Runs `step`, and fails as it failed, in its failure's own words (`failedWith`). */
const inOwnWords = async <A>(step: () => Promise<A>): Promise<A> => {
	try {
		return await step();
	} catch (error) {
		throw failedWith(Predicate.isError(error) ? error.message : String(error));
	}
};

/**
 * Starts the development edge, gives the tests where it is, the people it lets in and its lease, and
 * answers the teardown that stops it.
 */
const start = async (project: TestProject): Promise<() => Promise<void>> => {
	refuseLocalSettings();

	const port = await freePort();
	const origin = `http://127.0.0.1:${port}`;

	const server = spawn(
		process.execPath,
		[
			VITE,
			"dev",
			"--config",
			"dev/vite.config.ts",
			"--mode",
			MODE,
			"--host",
			"127.0.0.1",
			"--port",
			`${port}`,
			"--strictPort",
		],
		{
			cwd: PACKAGE,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				PATH: process.env["PATH"],
				HOME: process.env["HOME"],
				TMPDIR: process.env["TMPDIR"],
				NO_UPDATE_NOTIFIER: "1",
				WRANGLER_SEND_METRICS: "false",
				LOOPBACK_TOKENS: JSON.stringify(PEOPLE),
				MESSAGES_KEY,
				MESSAGES_NAME_LEASE_MS: `${LEASE_MS}`,
			},
		},
	);

	const group = server.pid;

	if (group === undefined) {
		throw new Error("The development edge didn't start: it was given no process.");
	}

	// Should the run end without its teardown, the group goes with it.
	const orphaned = () => signal(group, "SIGKILL");
	process.once("exit", orphaned);

	// What the server says, each line marked as its, kept for a failure to start and passed on as it
	// comes, so whatever it logs is part of the run's output.
	let said = "";

	for (const stream of [server.stdout, server.stderr]) {
		stream?.setEncoding("utf8");
		stream?.on("data", (chunk: string) => {
			said = (said + chunk).slice(-QUOTED);
			process.stderr.write(
				chunk
					.split("\n")
					.filter((line) => line.trim() !== "")
					.map((line) => `[dev server] ${line}\n`)
					.join(""),
			);
		});
	}

	try {
		await ready(origin, server, () => said);
	} catch (error) {
		await stop(group);
		process.off("exit", orphaned);

		throw error;
	}

	project.provide("origin", origin);
	project.provide("people", PEOPLE);
	project.provide("leaseMs", LEASE_MS);

	return async () => {
		await stop(group);
		process.off("exit", orphaned);
	};
};

/**
 * Serves the development edge for the end-to-end tests. Should starting it or its teardown fail, it
 * fails in its own words.
 */
export default async function serve(project: TestProject): Promise<() => Promise<void>> {
	const teardown = await inOwnWords(() => start(project));

	return () => inOwnWords(teardown);
}
