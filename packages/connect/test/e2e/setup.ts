import { existsSync } from "node:fs";
import { join } from "node:path";
import { Predicate } from "effect";
import { createServer } from "vite";
import type { TestProject } from "vitest/node";

/** The folder of the self-hosted Worker, which the server runs in. */
const DEV = join(import.meta.dirname, "../../dev");

/** The people the Worker lets in, with tokens for these tests alone. */
const PEOPLE = {
	ada: {
		inbox: "ada-inbox-0123456789abcdef0123456789abcdef01",
		agents: "ada-agents-0123456789abcdef0123456789abcdef01",
	},
	cy: {
		inbox: "cy-inbox-0123456789abcdef0123456789abcdef0123",
		agents: "cy-agents-0123456789abcdef0123456789abcdef012",
	},
	bo: {
		inbox: "bo-inbox-0123456789abcdef0123456789abcdef0123",
		agents: "bo-agents-0123456789abcdef0123456789abcdef012",
	},
	/** Nobody's devices: every file shares one Worker, and no test may register one of theirs. */
	di: {
		inbox: "di-inbox-0123456789abcdef0123456789abcdef0123",
		agents: "di-agents-0123456789abcdef0123456789abcdef012",
	},
} as const;

/** The key the Worker makes passes with, for these tests alone. */
const CONNECT_KEY = "vQ4uCzXkQf1o2cS0qkV8m5b7yWZr3t6JHnE9dLxPaGs=";

declare module "vitest" {
	export interface ProvidedContext {
		/** Where the Worker is served: `http://127.0.0.1:<port>`. */
		readonly origin: string;
		readonly people: typeof PEOPLE;
	}
}

/** Serves self-hosted Loopback with Connect on a free port of this computer, until the tests are done. */
export default async (project: TestProject) => {
	if (existsSync(join(DEV, ".dev.vars"))) {
		throw new Error(
			"packages/connect/dev/.dev.vars would replace these tests' own secrets. Move it away first.",
		);
	}

	process.env["NO_UPDATE_NOTIFIER"] = "1";
	process.env["WRANGLER_SEND_METRICS"] = "false";
	process.env["LOOPBACK_TOKENS"] = JSON.stringify(PEOPLE);
	process.env["CONNECT_KEY"] = CONNECT_KEY;

	const server = await createServer({
		configFile: join(DEV, "vite.config.ts"),
		server: { host: "127.0.0.1", port: 0 },
		logLevel: "warn",
	});

	await server.listen();

	const address = server.httpServer?.address();

	if (address === undefined || address === null || Predicate.isString(address)) {
		await server.close();

		throw new Error("The self-hosted Worker was given no port.");
	}

	project.provide("origin", `http://127.0.0.1:${address.port}`);
	project.provide("people", PEOPLE);

	return async () => server.close();
};
