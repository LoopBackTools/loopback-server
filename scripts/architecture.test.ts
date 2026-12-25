import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ImportReader, within } from "../tools/architecture/imports.ts";
import type { Import } from "../tools/architecture/imports.ts";

/**
 * Every dependency in the workspace points inward, towards the contract:
 *
 *     server/core        →  contract, server/rpc, server/log, server/restart.ts, server/runtime.ts,
 *                           server/sockets.ts
 *     server/rpc         →  contract, server/log
 *     server/edge        →  contract, server/rpc, server/log, server/names.ts, server/body.ts,
 *                           server/restart.ts, server/composite.ts
 *     server/log         →  nothing of the workspace
 *     server/names.ts    →  nothing at all
 *     server/body.ts     →  nothing at all
 *     server/restart.ts  →  nothing of the workspace
 *     server/runtime.ts  →  nothing of the workspace
 *     server/sockets.ts  →  nothing at all
 *     server/composite.ts →  nothing at all
 *     server/release     →  Node's own modules, and semver once it has verified it
 *     client             →  contract
 *     messages/domain    →  nothing of the workspace outside Messages
 *     messages/contract  →  contract, for its rule for writing and reading a revision
 *     messages/rpc       →  server/rpc
 *     messages/log       →  server/log
 *     messages/core      →  server/log, server/restart, server/runtime, server/sockets
 *     messages/edge      →  server/log, server/edge
 *     messages/client    →  nothing of the workspace outside Messages
 *     messages/dev       →  server/core, server/edge: the development edge's composition root
 *     connect/contract   →  nothing of the workspace outside Connect
 *     connect/domain     →  nothing of the workspace outside Connect
 *     connect/log        →  server/log
 *     connect/store      →  server/log, server/restart, server/sockets
 *     connect/edge       →  server/log
 *     connect/dev        →  server/core, server/edge: self-hosted Loopback with Connect, to try it
 *
 * Connect belongs to a person and not a workspace, so it is behind no gate of the inbox's and shares
 * only the server's line, how a store meets newer code and how a socket's Close is answered. Which of its own parts each may reach is
 * held inside it, in packages/connect/test/arch.
 *
 * Messages is a product of its own, released in the server line, so it builds on the server only
 * through what the server publishes: the log line its core and its edge write, the server's RPC's
 * answers' shape, a wait's departures, the treaty its answers are carried in and the adapter that
 * reads them, which its own RPC builds on, how its stores meet newer code, are emptied and answer a
 * socket's Close, as the server's stores do (`restart.ts`, `runtime.ts`, `sockets.ts`), and the gate and budgets its edge unit is mounted behind; and on Loopback's
 * contract only for how a revision is written and read. It holds a copy
 * of none of them (packages/messages/test/arch). The server's parts may import only the contract,
 * so none of them can import Messages. Which of its own parts each of Messages' may reach is held
 * inside it, in packages/messages/test/arch. Messages' development edge is a composition root, as a
 * deployment's Worker is: it builds the inbox's edge in front of the inbox's core, with Messages
 * mounted and Messages' core beside, so it imports the server's core, which no part of Messages'
 * source may.
 *
 * The core and the edge in front of it are the build every deployment shares, and a deployment
 * differs only in the ports it hands the edge. The edge reaches the core only through `rpc/`, as
 * an edge Worker reaches a core Worker. The core answers that RPC, so it imports it, and knows
 * nothing of the edge or a release. Both write their lines through `log/`, and read the build they
 * run through `restart.ts`, which is how a store meets newer code, and `rpc/` brings only the line's
 * leaf its answers are carried in. `names.ts` is the rule a display name is held to, and
 * `composite.ts` the joined signature a token can be signed with: the edge's gate and a login import
 * both, so they import nothing, and nor does `body.ts`, how a request's body is read, which the edge
 * and any Worker beside it import.
 *
 * What crosses each core's binding, its answers' envelope and the `rpc` every call names, is its
 * RPC's `wire.ts`, which only the modules that read it or answer it import (`WIRE_READERS`): the
 * adapter every caller reads the core through, the core that answers it, and the edge's or the
 * mount's ports that hand a binding over. Every other module reads the core through the adapter, so
 * none meets a `ServiceResult`, and none can drop a failure.
 * `release/` checks a deployment's install, so it depends on as little of that install as it can:
 * Node, and semver to read the ranges one release line declares for another. `log/` is the line the
 * core, the edge and every deployment write, so it depends on none of them.
 *
 * A part names another of our packages only by a subpath that package publishes, never a path
 * inside it. The contract and the client, which every front end and headless caller is built on,
 * import nothing from outside the workspace but Effect, so they load in any runtime, and nor do
 * Messages' contract, domain and client.
 *
 * Every module in the server's source is in one of its parts, and each part may reach only what is
 * named for it, so a file or a folder added later is refused until a rule names it. Imports are read
 * through the reader every repository shares (tools/architecture), and a path is judged by where it
 * leads, not how it is spelled. These rules read each part's source; tests may import what they
 * test. The core's own rules, inside it, are in packages/server/test/arch.
 */

const root = resolve(import.meta.dirname, "..");

const reader = new ImportReader(root);

afterAll(() => {
	reader.close();
});

/** Modules by the part of the workspace they're in or for: what each may import, or reach. */
interface Reach {
	readonly [part: string]: ReadonlyArray<string>;
}

const SERVER_SRC = "packages/server/src";
const CORE = `${SERVER_SRC}/core`;
const RPC = `${SERVER_SRC}/rpc`;
const EDGE = `${SERVER_SRC}/edge`;
const LOG = `${SERVER_SRC}/log`;
const RELEASE = `${SERVER_SRC}/release`;
const NAMES = `${SERVER_SRC}/names.ts`;
const BODY = `${SERVER_SRC}/body.ts`;
const RESTART = `${SERVER_SRC}/restart.ts`;
const RUNTIME = `${SERVER_SRC}/runtime.ts`;
const COMPOSITE = `${SERVER_SRC}/composite.ts`;
const SOCKETS = `${SERVER_SRC}/sockets.ts`;

/** The server's parts, by the folder or file each one's source is in. Every module is in one. */
const SERVER_PARTS = [
	CORE,
	RPC,
	EDGE,
	LOG,
	RELEASE,
	NAMES,
	BODY,
	RESTART,
	RUNTIME,
	COMPOSITE,
	SOCKETS,
];

const MESSAGES_SRC = "packages/messages/src";

/**
 * Messages' parts, by the folder or file each one's source is in, as its own rules hold them
 * (packages/messages/test/arch). Every module is in one.
 */
const MESSAGES_PARTS = ["contract", "domain", "core", "edge", "client", "rpc", "log"].map(
	(part) => `${MESSAGES_SRC}/${part}`,
);

/** Each part of the workspace, by the folder or file its source is in, and the workspace modules it may import. */
const ALLOWED: Reach = {
	"packages/contract/src": [],
	[CORE]: ["@loopbacktools/contract"],
	[RPC]: ["@loopbacktools/contract"],
	// The edge reaches the core only through `rpc/`, and carries no other workspace module.
	[EDGE]: ["@loopbacktools/contract"],
	[LOG]: [],
	[NAMES]: [],
	[BODY]: [],
	[RESTART]: [],
	[RUNTIME]: [],
	[COMPOSITE]: [],
	[SOCKETS]: [],
	"packages/client/src": ["@loopbacktools/contract"],
	// Messages reaches the server only by what the server publishes: its core and its log write the
	// server's line, and answer as its treaty says; its RPC publishes the server's RPC's answers'
	// shape and a wait's departures, and builds its adapter on the server's; its stores meet newer
	// code as the server's do, and its edge unit is mounted behind the server's gate and budgets. Its
	// contract writes and reads a revision by Loopback's contract's rule.
	"packages/messages/src/domain": [],
	"packages/messages/src/contract": ["@loopbacktools/contract"],
	"packages/messages/src/rpc": ["@loopbacktools/server/rpc"],
	"packages/messages/src/log": ["@loopbacktools/server/log"],
	"packages/messages/src/core": [
		"@loopbacktools/server/log",
		"@loopbacktools/server/restart",
		"@loopbacktools/server/runtime",
		"@loopbacktools/server/sockets",
	],
	"packages/messages/src/edge": ["@loopbacktools/server/log", "@loopbacktools/server/edge"],
	"packages/messages/src/client": [],
	"packages/connect/src/contract": [],
	"packages/connect/src/domain": ["@loopbacktools/server/body"],
	"packages/connect/src/log": ["@loopbacktools/server/log"],
	"packages/connect/src/store": [
		"@loopbacktools/server/log",
		"@loopbacktools/server/restart",
		"@loopbacktools/server/sockets",
	],
	"packages/connect/src/edge": ["@loopbacktools/server/log"],
	// The development edge composes a deployment from the parts: the inbox's core and edge, beside
	// Messages' own, which it reaches inside its package.
	"packages/messages/dev": ["@loopbacktools/server/core", "@loopbacktools/server/edge"],
	// Connect's is self-hosted Loopback's one Worker, with Connect beside the inbox's edge.
	"packages/connect/dev": ["@loopbacktools/server/core", "@loopbacktools/server/edge"],
};

/**
 * The composition roots, each with what it composes: every module it builds a deployment from, so a
 * root that stopped composing one would say so. Messages' development edge is the inbox's edge in
 * front of the inbox's core, with Messages' mount on it and Messages' core beside, in one Worker.
 */
const COMPOSES: Reach = {
	"packages/messages/dev": [
		"@loopbacktools/server/core",
		"@loopbacktools/server/edge",
		"packages/messages/src/core",
		"packages/messages/src/edge",
	],
	"packages/connect/dev": [
		"@loopbacktools/server/core",
		"@loopbacktools/server/edge",
		"packages/connect/src/edge",
		"packages/connect/src/store",
	],
};

/** What of `composed` a composition root's modules import none of: a package by name, or a folder of ours. */
const uncomposed = async (composer: string, composed: ReadonlyArray<string>) => {
	const imports: Array<Import> = [];

	for (const file of await reader.modulesIn(composer)) {
		// oxlint-disable-next-line no-await-in-loop -- the files are read one after another, as every rule here reads them
		imports.push(...(await reader.importsOf(file)));
	}

	return composed.filter((module) =>
		module.startsWith("@loopbacktools/")
			? !imports.some(({ specifier }) => specifier === module)
			: !imports.some(({ target }) => target !== undefined && within(target, module)),
	);
};

/**
 * Where each part's paths may lead: inside its own package. A part's package is the first two
 * segments of its path.
 */
const packageOf = (part: string) => part.split("/").slice(0, 2).join("/");

/**
 * Where each of the server's parts may reach: every path a module of it names must lead inside the
 * part, or to one of the entries here (a file, or a folder and what is in it). The edge reaches the
 * core through `rpc/` alone, and the core reaches the edge and a release through nothing, so no
 * other part of the package, tests included, and no part added later, is open to either. A part
 * that needs one more adds that entry here.
 */
const ALLOWED_REACH: Reach = {
	// The RPC it answers, the line's helper, how its stores meet newer code and are emptied, and how
	// they answer a socket's Close.
	[CORE]: [RPC, LOG, RESTART, RUNTIME, SOCKETS],
	// The line's leaf its answers are carried in, and the writer its adapter pages with.
	[RPC]: [LOG],
	// Not the package's manifest: the version is generated into `log/`, so no package.json ships. The
	// line's helper, which the edge writes through, and which names that version; the rule its gate
	// holds a display name to; the joined signature it checks a token's with; and the build it runs,
	// read as a store reads its own.
	[EDGE]: [RPC, LOG, NAMES, BODY, RESTART, COMPOSITE],
	[LOG]: [],
	[RELEASE]: [],
	[NAMES]: [],
	[BODY]: [],
	[RESTART]: [],
	[RUNTIME]: [],
	[COMPOSITE]: [],
	[SOCKETS]: [],
};

/**
 * The parts that import nothing at all, not even a package or a type: what a login imports to hold
 * its names to the gate's rule costs it no more than the rule, a script that imports the joined
 * signature to sign with brings none of the server, and a Durable Object that answers a socket's
 * Close as the server's do takes nothing else.
 */
const NOTHING = [NAMES, BODY, COMPOSITE, SOCKETS];

/**
 * The parts that import nothing but Node's own modules (`node:*`) and their own files, and the
 * packages named for them only with `import()`, which they call once they have verified the package.
 * The release check reads a deployment's install: a package it imported first could be the one that
 * drifted, and the check would run it to find out. It needs semver to match a version to a range, so
 * it holds the semver it would load to the server line's tested version and contents, then loads it.
 * A module named only at run time is refused, since no rule can read which it is.
 */
const NODE_AND: Reach = {
	[RELEASE]: ["semver"],
};

/**
 * The folders with no import cycle among their files, each with the parts in it whose files the rule
 * must read: a rule that read none of a part would pass a cycle there unseen.
 */
const ACYCLIC: Reach = {
	[SERVER_SRC]: SERVER_PARTS,
	[MESSAGES_SRC]: MESSAGES_PARTS,
	"packages/contract/src": ["packages/contract/src"],
	"packages/client/src": ["packages/client/src"],
	"packages/connect/src": ["contract", "domain", "store", "edge", "log"].map(
		(part) => `packages/connect/src/${part}`,
	),
};

/** How a file names a module, for a rule's finding: the module, or that only the running code names it. */
const named = ({ specifier }: Import) => specifier ?? "a module named at run time";

/** Every path a module in `folder` names that leads outside it and outside `allowed`, as `"<file>:<line> imports <specifier>"`. */
const strays = async (folder: string, allowed: ReadonlyArray<string>) => {
	const found: Array<string> = [];

	for (const file of await reader.modulesIn(folder)) {
		// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
		for (const each of await reader.importsOf(file)) {
			const { target } = each;

			if (target !== undefined && ![folder, ...allowed].some((to) => within(target, to))) {
				found.push(`${file}:${each.line} imports ${named(each)}`);
			}
		}
	}

	return found;
};

/** The workspace's packages, by the folder each is in. */
const PACKAGES = [
	"packages/contract",
	"packages/client",
	"packages/server",
	"packages/messages",
	"packages/connect",
];

/**
 * Every specifier one of our packages may be named by: its name, and its name with each subpath its
 * published `exports` names, as a deployment's install resolves it. A path inside a package that it
 * doesn't publish is refused, whatever a build happens to lay out there, so no import leans on how a
 * package is built.
 */
/** What a package's manifest says of how it is named: its name, and its subpaths' entries. */
interface Manifest {
	readonly name: string;
	readonly exports?: Readonly<Record<string, Entry>>;
	readonly publishConfig?: { readonly exports?: Readonly<Record<string, Entry>> };
}

/** A subpath's entry: a file, or the files it is built to. */
type Entry = string | { readonly types: string; readonly default: string };

/** The specifiers the package in `folder` publishes, as an importer writes them. */
const publishedBy = async (folder: string) => {
	const manifest: Manifest = JSON.parse(await readFile(join(root, folder, "package.json"), "utf8"));

	return Object.keys(manifest.publishConfig?.exports ?? manifest.exports ?? {}).map((key) =>
		key === "." ? manifest.name : `${manifest.name}/${key.slice(2)}`,
	);
};

const PUBLISHED = new Set((await Promise.all(PACKAGES.map(publishedBy))).flat());

/**
 * Whether `specifier` is one of `allowed`, and published: the module itself, or one of its
 * subpaths, except that a module ending in a subpath allows only that subpath.
 * `@loopbacktools/contract` allows `@loopbacktools/contract/schema`, which the contract publishes,
 * and not `@loopbacktools/contract/src/index.ts`; `@loopbacktools/server/rpc` does not allow
 * `@loopbacktools/server`.
 */
const allows = (allowed: ReadonlyArray<string>, specifier: string) =>
	PUBLISHED.has(specifier) &&
	allowed.some((module) => specifier === module || specifier.startsWith(`${module}/`));

/**
 * The packages from outside the workspace each part may import, by name or by a subpath of one: the
 * SDK and the contract load in any runtime (a browser, Node, a Worker), as every headless caller and
 * front end is built on them, so they name no runtime's modules (`cloudflare:`, `node:`) and no
 * package but Effect; and so does how a store meets newer code, which the server's core and edge and
 * Messages' core each load.
 */
const OUTSIDE: Reach = {
	"packages/contract/src": ["effect"],
	[RESTART]: ["effect"],
	"packages/client/src": ["effect"],
	"packages/messages/src/contract": ["effect"],
	"packages/messages/src/domain": ["effect"],
	"packages/messages/src/client": ["effect"],
	"packages/connect/src/contract": ["effect"],
	"packages/connect/src/domain": ["effect"],
};

/** Every package from outside the workspace a part imports that `allowed` refuses, as `"<file>:<line> imports <module>"`. */
const foreign = async (part: string, allowed: ReadonlyArray<string>) => {
	const found: Array<string> = [];

	for (const file of await reader.modulesIn(part)) {
		// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
		for (const each of await reader.importsOf(file)) {
			const { specifier, target } = each;

			if (
				target === undefined &&
				specifier !== undefined &&
				!specifier.startsWith("@loopbacktools/") &&
				!allowed.some((module) => specifier === module || specifier.startsWith(`${module}/`))
			) {
				found.push(`${file}:${each.line} imports ${specifier}`);
			}
		}
	}

	return found;
};

/** Every import in a part that its rule refuses, as `"<file>:<line> imports <module>"`. */
const offenders = async (part: string, allowed: ReadonlyArray<string>) => {
	const found: Array<string> = [];

	for (const file of await reader.modulesIn(part)) {
		// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
		for (const each of await reader.importsOf(file)) {
			const { specifier, target } = each;

			if (target !== undefined) {
				if (!within(target, packageOf(part))) {
					found.push(`${file}:${each.line} imports ${named(each)}, outside ${packageOf(part)}`);
				}
			} else if (
				specifier === undefined ||
				(specifier.startsWith("@loopbacktools/") && !allows(allowed, specifier))
			) {
				found.push(`${file}:${each.line} imports ${named(each)}`);
			}
		}
	}

	return found;
};

/** Every module in the server's source outside each of its parts, as `"<file> is in no part"`. */
const partless = async () =>
	(await reader.modulesIn(SERVER_SRC)).flatMap((file) =>
		SERVER_PARTS.some((part) => within(file, part)) ? [] : [`${file} is in no part`],
	);

/** A folder's files, and the import cycles among them, each as the files it passes through. */
const cyclesIn = async (folder: string) => {
	const files = await reader.modulesIn(folder);
	const known = new Set(files);
	const edges = new Map<string, Array<string>>();

	for (const file of files) {
		edges.set(
			file,
			// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
			(await reader.importsOf(file)).flatMap(({ target }) =>
				target !== undefined && known.has(target) ? [target] : [],
			),
		);
	}

	const cycles: Array<Array<string>> = [];
	const done = new Set<string>();

	const visit = (file: string, path: ReadonlyArray<string>) => {
		const seen = path.indexOf(file);

		if (seen !== -1) {
			cycles.push([...path.slice(seen), file]);

			return;
		}

		if (done.has(file)) {
			return;
		}

		for (const next of edges.get(file) ?? []) {
			visit(next, [...path, file]);
		}

		done.add(file);
	};

	for (const file of files) {
		visit(file, []);
	}

	return { files, cycles };
};

/**
 * Every module a part imports that is neither one of Node's own, one of its files, nor one of
 * `verified` loaded with `import()`, as `"<file>:<line> imports <module>"`.
 */
const beyondNode = async (part: string, verified: ReadonlyArray<string>) => {
	const found: Array<string> = [];

	for (const file of await reader.modulesIn(part)) {
		// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
		for (const each of await reader.importsOf(file)) {
			const { specifier, target, loading, line } = each;

			if (specifier === undefined) {
				found.push(`${file}:${line} imports a module named at run time`);
			} else if (target !== undefined || specifier.startsWith("node:")) {
				continue;
			} else if (!verified.includes(specifier)) {
				found.push(`${file}:${line} imports ${specifier}`);
			} else if (loading !== "dynamic") {
				found.push(`${file}:${line} imports ${specifier} before it can verify it`);
			}
		}
	}

	return found;
};

/**
 * Each core's wire, as it crosses its binding, by its file, and the specifier its package publishes
 * it as, with the only modules that may import it: the adapter every caller reads the core through,
 * the core that answers it, and the ports, or the mount, that hand a binding over. Tests may import
 * what they test.
 */
/** A wire's rule: the specifier its package publishes it as, and the modules that may import it. */
interface WireRule {
	readonly specifier: string;
	readonly readers: ReadonlyArray<string>;
}

const WIRE_READERS = {
	"packages/server/src/rpc/wire.ts": {
		specifier: "@loopbacktools/server/wire",
		readers: [
			"packages/server/src/rpc/calls.ts",
			"packages/server/src/core/core.ts",
			"packages/server/src/edge/ports.ts",
			"packages/server/src/edge/deployment.ts",
		],
	},
	"packages/messages/src/rpc/wire.ts": {
		specifier: "@loopbacktools/messages/wire",
		readers: [
			"packages/messages/src/rpc/calls.ts",
			"packages/messages/src/core/core.ts",
			"packages/messages/src/edge/ports.ts",
			"packages/messages/src/edge/mount.ts",
		],
	},
} as const satisfies Readonly<Record<string, WireRule>>;

/** The source a wire's rule reads: every package's own, and Messages' development edge. */
const WIRE_SOURCES = [
	"packages/contract/src",
	"packages/client/src",
	"packages/server/src",
	"packages/messages/src",
	"packages/messages/dev",
	"packages/connect/src",
	"packages/connect/dev",
];

/** Every import of a wire by a module its rule doesn't name, as `"<file>:<line> imports <wire>"`. */
const wireStrays = async () => {
	const found: Array<string> = [];

	for (const folder of WIRE_SOURCES) {
		// oxlint-disable-next-line no-await-in-loop -- the folders and files are read one after another, so what the check finds is in their order
		for (const file of await reader.modulesIn(folder)) {
			// oxlint-disable-next-line no-await-in-loop -- as above
			for (const each of await reader.importsOf(file)) {
				for (const [wire, rule] of Object.entries<WireRule>(WIRE_READERS)) {
					const { specifier, readers } = rule;
					const names = each.target === wire || each.specifier === specifier;

					if (names && file !== wire && !readers.includes(file)) {
						found.push(`${file}:${each.line} imports ${named(each)}`);
					}
				}
			}
		}
	}

	return found;
};

describe("the workspace's dependencies", () => {
	// A rule over a folder that does not exist passes by matching nothing: a renamed folder would
	// disarm it without a word. So each must exist, and hold code.
	it.each([
		...new Set([
			...Object.keys(ALLOWED),
			...Object.keys(ALLOWED_REACH),
			...Object.keys(NODE_AND),
			...Object.keys(OUTSIDE),
			...Object.keys(ACYCLIC),
			...Object.values(ACYCLIC).flat(),
			...Object.keys(COMPOSES),
		]),
	])("include %s, with code in it", async (part) => {
		expect((await reader.modulesIn(part)).length).toBeGreaterThan(0);
	});

	// Read from the manifests, so a package renamed or left without exports would let nothing through,
	// and a pattern export (`./*`) would publish every path under it.
	it.each(PACKAGES)("know the subpaths %s publishes, each by name", async (folder) => {
		const own = await publishedBy(folder);

		expect(own.length).toBeGreaterThan(0);
		expect(own.filter((specifier) => specifier.includes("*"))).toEqual([]);
		expect(own.filter((specifier) => !PUBLISHED.has(specifier))).toEqual([]);
	});

	it.each(Object.entries(OUTSIDE))(
		"let %s import no package from outside the workspace but %s",
		async (part, allowed) => {
			expect(await foreign(part, allowed)).toEqual([]);
		},
	);

	it(`put every module in ${SERVER_SRC} in one of the server's parts`, async () => {
		expect(await partless()).toEqual([]);
	});

	it.each(Object.entries(ALLOWED))(
		"let %s import only the workspace modules inward of it",
		async (part, allowed) => {
			expect(await offenders(part, allowed)).toEqual([]);
		},
	);

	it.each(Object.entries(COMPOSES))(
		"let %s compose a deployment: it imports each of %s",
		async (composer, composed) => {
			expect(await uncomposed(composer, composed)).toEqual([]);
		},
	);

	it.each(Object.entries(ALLOWED_REACH))(
		"let %s reach no further than its own folder and the modules named for it",
		async (folder, allowed) => {
			expect(await strays(folder, allowed)).toEqual([]);
		},
	);

	it.each(NOTHING)("let %s import nothing at all", async (part) => {
		expect((await reader.modulesIn(part)).length).toBeGreaterThan(0);

		for (const file of await reader.modulesIn(part)) {
			// oxlint-disable-next-line no-await-in-loop -- the files are read and checked one after another, so what the check finds is in the files' order: read together, it would be in the order the reads finished
			expect((await reader.importsOf(file)).map(named), file).toEqual([]);
		}
	});

	it.each(Object.entries(NODE_AND))(
		"let %s import nothing but Node's own modules, and load only %s, once verified",
		async (part, allowed) => {
			expect(await beyondNode(part, allowed)).toEqual([]);
		},
	);

	it("let only the readers each wire names import it", async () => {
		const files = await Promise.all(WIRE_SOURCES.map(async (folder) => reader.modulesIn(folder)));
		const every = files.flat();

		// A rule over a wire or a reader that isn't there passes by matching nothing.
		for (const [wire, { readers }] of Object.entries<WireRule>(WIRE_READERS)) {
			expect(every, wire).toContain(wire);
			expect(every, wire).toEqual(expect.arrayContaining([...readers]));
		}

		expect(await wireStrays()).toEqual([]);
	});

	it.each(Object.entries(ACYCLIC))(
		"have no import cycles in %s, reading the files of each part in it",
		async (folder, parts) => {
			const { files, cycles } = await cyclesIn(folder);

			expect(parts.filter((part) => !files.some((file) => within(file, part)))).toEqual([]);
			expect(cycles).toEqual([]);
		},
	);
});
