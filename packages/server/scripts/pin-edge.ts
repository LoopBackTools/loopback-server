/**
 * Pins the edge a core must stay readable by, as `test/edge/live-edge.test.ts` checks: from that
 * edge's packed server and contract, as a deployment vendors them, the schemas it serves its REST
 * answers against (typespec-hono's, sealed, so a key they don't declare is a 500 to its client) and
 * the vocabularies those read, into `test/edges/<version>/`, and names it in `test/edges/live.ts`.
 * An edge is pinned as it was packed, so nothing of this code's own contract leaks into the check.
 *
 *     pnpm --filter @loopbacktools/server pin:edge <server .tgz> <contract .tgz>
 *
 * Repin when the edge deployments run moves: a deployment may move its cores onto a release before its edge,
 * so every core must answer the edge before it in words that edge's contract holds.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Predicate } from "effect";

const [serverTarball, contractTarball] = process.argv.slice(2);

if (serverTarball === undefined || contractTarball === undefined) {
	throw new Error("Usage: pnpm pin:edge <server .tgz> <contract .tgz>");
}

const root = join(import.meta.dirname, "..");
const scratch = mkdtempSync(join(tmpdir(), "pin-edge-"));

/** One file of a packed package, as text. */
const fileOf = (tarball: string, path: string) => {
	const into = mkdtempSync(join(scratch, "x-"));
	execFileSync("tar", ["-xzf", tarball, "-C", into, `package/${path}`]);

	return readFileSync(join(into, "package", path), "utf8");
};

/** A packed package's version, as its manifest names it. */
const versionOf = (tarball: string) => {
	// SAFETY: a package's manifest is a JSON object, and its version is read as unknown, checked below.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the manifest is read as it came: one that isn't an object names no version below, or throws as it's read
	const { version } = JSON.parse(fileOf(tarball, "package.json")) as { version?: unknown };

	if (!Predicate.isString(version)) {
		throw new Error(`${tarball} names no version`);
	}

	return version;
};

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

try {
	const version = versionOf(serverTarball);
	const contractVersion = versionOf(contractTarball);

	if (contractVersion !== version) {
		throw new Error(
			`The server is ${version} and the contract ${contractVersion}: pin one edge's pair.`,
		);
	}

	const schemas = fileOf(serverTarball, "dist/src/edge/generated/schemas.gen.js");
	const imported = 'import { SPEC_VOCABULARIES } from "@loopbacktools/contract";';

	if (schemas.split(imported).length !== 2) {
		throw new Error(`The edge's schemas don't import its vocabularies once, as ${imported}`);
	}

	const folder = join(root, "test", "edges", version);
	mkdirSync(folder, { recursive: true });

	writeFileSync(
		join(folder, "schemas.gen.js"),
		schemas.replace(imported, 'import { SPEC_VOCABULARIES } from "./vocabularies.gen.js";'),
	);
	writeFileSync(
		join(folder, "schemas.gen.d.ts"),
		fileOf(serverTarball, "dist/src/edge/generated/schemas.gen.d.ts"),
	);
	writeFileSync(
		join(folder, "vocabularies.gen.js"),
		fileOf(contractTarball, "dist/src/generated/vocabularies.gen.js"),
	);
	writeFileSync(
		join(folder, "vocabularies.gen.d.ts"),
		fileOf(contractTarball, "dist/src/generated/vocabularies.gen.d.ts"),
	);
	writeFileSync(
		join(folder, "SOURCE"),
		[serverTarball, contractTarball]
			.map((tarball) => `${basename(tarball)} sha256:${sha256(tarball)}\n`)
			.join(""),
	);

	writeFileSync(
		join(root, "test", "edges", "live.ts"),
		`// Written by \`pnpm pin:edge\` (scripts/pin-edge.ts). Repin it rather than edit it.

/**
 * The edge a core must stay readable by: the one deployments run, which a core is moved onto a
 * release ahead of. Its schemas are what it serves a core's REST answers against.
 */
export const LIVE_EDGE = ${JSON.stringify(version)};

export * as schemas from "./${version}/schemas.gen.js";
`,
	);

	// oxlint-disable-next-line no-console -- the pin's note is its output: the console stays quiet on a closed pipe, where a direct write to the stream would crash with EPIPE
	console.log(
		`Pinned the edge ${version} in test/edges/${version}, and named it in test/edges/live.ts.`,
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
