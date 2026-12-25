import { describe, expect, it } from "vitest";
import type { Core } from "../../src/core/index.ts";
import type { CoreCalls } from "../../src/rpc/index.ts";
import type { CoreRpc } from "../../src/rpc/wire.ts";

/**
 * The shared package knows no deployment: its core exports nothing one platform's dispatch needs,
 * its entrypoint takes every argument as its RPC types it, and nothing in its source or its docs is
 * written for one deployment, or kept for a release before this one.
 */

/** The calls that open an ask, each taking the caller, the input, the client, the wait and the mode. */
type Opening =
	| "askQuestion"
	| "requestReview"
	| "requestAction"
	| "sendUpdate"
	| "reviewPlan"
	| "askPermission";

/**
 * For each opening call, whether it takes all five arguments, each required in position: a tuple
 * with an optional element has a length of every count it allows, so only five in position is `5`.
 */
type FiveInPosition<Calls extends Pick<CoreCalls, Opening> | Pick<CoreRpc, Opening>> = {
	readonly [Call in Opening]: Parameters<Calls[Call]>["length"] extends 5 ? true : false;
};

/** The entrypoint takes each opening call's arguments as the RPC requires them, and none optional. */
const coreTakesFive: FiveInPosition<Core> = {
	askQuestion: true,
	requestReview: true,
	requestAction: true,
	sendUpdate: true,
	reviewPlan: true,
	askPermission: true,
};

void coreTakesFive;

/** The RPC requires them so, which is what makes a wrapper that drops one fail to compile. */
const rpcTakesFive: FiveInPosition<CoreCalls> = {
	askQuestion: true,
	requestReview: true,
	requestAction: true,
	sendUpdate: true,
	reviewPlan: true,
	askPermission: true,
};

void rpcTakesFive;

/** And so does the binding, which carries the revision of the answer in the caller, adding none. */
const wireTakesFive: FiveInPosition<CoreRpc> = {
	askQuestion: true,
	requestReview: true,
	requestAction: true,
	sendUpdate: true,
	reviewPlan: true,
	askPermission: true,
};

void wireTakesFive;

/**
 * `permissionDenied` opens an update and waits for nothing, so it takes no wait: the caller, the
 * input, the client and the mode, each required in position, on the entrypoint and the RPC alike.
 */
const deniedTakesFour: [
	Parameters<Core["permissionDenied"]>["length"],
	Parameters<CoreCalls["permissionDenied"]>["length"],
	Parameters<CoreRpc["permissionDenied"]>["length"],
] extends [4, 4, 4]
	? true
	: false = true;

void deniedTakesFour;

describe("the core's exports", () => {
	it("name the Core entrypoint, and give no default export", async () => {
		const exported = Object.keys(await import("../../src/core/index.ts"));

		expect(exported).toContain("Core");
		expect(exported).not.toContain("default");
	});
});

/**
 * Words that write the shared package for one deployment, or excuse what it keeps for an earlier
 * release.
 */
const ONE_DEPLOYMENT =
	/\b(hosted|self-host|Workers for Platforms|from before (it|the mode)|older than the mode|came before)\b/i;

/** The package's source and the repository's docs, each file's text by its path from the test. */
const SOURCES = import.meta.glob("../../src/**/*.ts", {
	query: "?raw",
	import: "default",
	eager: true,
});

const DOCS = import.meta.glob("../../../../docs/**/*.md", {
	query: "?raw",
	import: "default",
	eager: true,
});

/**
 * The docs in docs/ that are not the shared package's, skipped by name, each with why. A deployment is
 * the subject of each of them.
 */
const NOT_THE_SHARED_PACKAGES = {
	"docs/connect.md":
		"Connect's design: a service each deployment composes in, in a package of its own",
	"docs/messages.md":
		"Messages' design: a feature each deployment composes in, in a package of its own",
} satisfies Readonly<Record<string, string>>;

/**
 * The lines the words match that are sanctioned, by file and a fragment of the line, each with why:
 * none of them names a deployment or keeps anything for an earlier release.
 */
const SANCTIONED: ReadonlyArray<{
	readonly file: string;
	readonly fragment: string;
	readonly why: string;
}> = [
	{
		file: "packages/server/src/core/space/migrations.ts",
		fragment: "Rows from before it was",
		why: "an applied migration, which is never rewritten, on rows written before its column",
	},
	{
		file: "packages/server/src/core/space/operations.ts",
		fragment: "no reply came before it",
		why: "the order of a thread's entries: the agent's close with no reply ahead of it",
	},
	{
		file: "docs/architecture.md",
		fragment: "has read the groups from before it",
		why: "a socket that read its person's groups before a change to them landed",
	},
	{
		file: "packages/server/src/edge/generated/schemas.gen.ts",
		fragment: String.raw`The part of Loopback it is about, e.g. \"inbox\"`,
		why: "submit_feedback's `product`, generated from the contract: the parts of Loopback a report may be about, each kind of deployment among them, for any deployment's agents to name",
	},
	{
		file: "packages/server/src/edge/clients/codex.ts",
		fragment: "The plugin's MCP server is hosted Loopback's",
		why: "why a deployment of one's own goes into Codex's config: the plugin, which is published, connects to one deployment, and Codex has no setting for another",
	},
];

/** Whether the allow-list sanctions a line the words match. */
const sanctioned = (match: { readonly file: string; readonly line: string }) =>
	SANCTIONED.some(({ file, fragment }) => file === match.file && match.line.includes(fragment));

/** Every line of a file the words match, as `file:line: text`, with the file's path from the root. */
const matchesIn = (files: Readonly<Record<string, string>>, from: string, to: string) =>
	Object.entries(files).flatMap(([path, text]) => {
		const file = `${to}${path.slice(from.length)}`;

		return text
			.split("\n")
			.flatMap((line, index) =>
				ONE_DEPLOYMENT.test(line)
					? [{ file, at: `${file}:${index + 1}: ${line.trim()}`, line }]
					: [],
			);
	});

describe("the shared package's source and docs", () => {
	const matches = [
		...matchesIn(SOURCES, "../../src/", "packages/server/src/"),
		...matchesIn(DOCS, "../../../../docs/", "docs/").filter(
			(match) => !(match.file in NOT_THE_SHARED_PACKAGES),
		),
	];

	it("are read, every file of both", () => {
		expect(Object.keys(SOURCES)).toContain("../../src/core/index.ts");
		expect(Object.keys(DOCS)).toContain("../../../../docs/architecture.md");
	});

	it("skip only docs that are still there", () => {
		const present = new Set(
			Object.keys(DOCS).map((path) => `docs/${path.slice("../../../../docs/".length)}`),
		);

		expect(Object.keys(NOT_THE_SHARED_PACKAGES).filter((file) => !present.has(file))).toEqual([]);
	});

	it("name no deployment, and keep nothing for a release before this one", () => {
		expect(matches.flatMap((match) => (sanctioned(match) ? [] : [match.at]))).toEqual([]);
	});

	it("still have each line the allow-list sanctions, and only once", () => {
		const unmatched = SANCTIONED.filter(
			({ file, fragment }) =>
				matches.filter((match) => match.file === file && match.line.includes(fragment)).length !==
				1,
		);

		expect(unmatched).toEqual([]);
	});
});
