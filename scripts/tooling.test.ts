import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The tooling every Loopback repository copies is one tree in all of them: loopback-server,
 * loopback-ui, hosted and self-host each pin the same git tree id for each folder here, so
 * no copy drifts from the others unseen. The id is computed from the files on disk, as `git
 * write-tree` would make it, so an edit not yet committed fails as one committed does. A change to
 * a folder is made in all four repositories at once, and each one's pin moves with it.
 *
 * - `tools/oxlint/anti-slop`: the Oxlint plugins of dmmulroy/anti-slop (MIT, Dillon Mulroy), as the
 *   repository's installer copies them. Its pin is the tree of that repository's
 *   `skills/install-anti-slop/assets/anti-slop`, the installer's own copy, so the folder is upstream's
 *   byte for byte, with nothing added. Where it came from is in `tools/oxlint/UPSTREAM.md`.
 * - `tools/architecture`: the import reader the architecture rules read imports through.
 */
const PINNED = {
	"tools/oxlint/anti-slop": "54b50f11bed7f52ca1948f8802f4df591644762f",
	"tools/architecture": "b27eec2db0318b4f0e11a11d00599800e75dd49e",
};

const root = resolve(import.meta.dirname, "..");

/** A git object's id: the SHA-1 of its type, its size and its content. */
const objectId = (type: "blob" | "tree", content: Buffer) =>
	createHash("sha1").update(`${type} ${content.length}\0`).update(content).digest("hex");

/** One entry of a git tree: its mode, its name and the id of the object it holds. */
interface Entry {
	readonly mode: string;
	readonly name: string;
	readonly id: string;
}

/** The mode git records for a file, by its owner's execute bit: executable, or not. */
const fileMode = async (path: string) =>
	((await lstat(path)).mode & 0o100) === 0 ? "100644" : "100755";

/**
 * The git tree id of a folder on disk, every file in it counted, or `undefined` for a folder with no
 * file in it anywhere, which git keeps no tree for.
 */
const treeOf = async (folder: string): Promise<string | undefined> => {
	const entries = await Promise.all(
		(await readdir(folder, { withFileTypes: true })).map(async (entry) => {
			const path = join(folder, entry.name);

			if (entry.isDirectory()) {
				const id = await treeOf(path);

				return id === undefined ? [] : [{ mode: "40000", name: entry.name, id }];
			}

			if (entry.isSymbolicLink()) {
				return [
					{
						mode: "120000",
						name: entry.name,
						id: objectId("blob", Buffer.from(await readlink(path))),
					},
				];
			}

			if (entry.isFile()) {
				return [
					{
						mode: await fileMode(path),
						name: entry.name,
						id: objectId("blob", await readFile(path)),
					},
				];
			}

			throw new Error(`${path} is neither a file, a folder nor a link, which git can't hold.`);
		}),
	);

	const kept: Array<Entry> = entries.flat();

	if (kept.length === 0) {
		return undefined;
	}

	// Git orders a tree's entries by their names' bytes, a folder's as if it ended in "/".
	const key = ({ mode, name }: Entry) => Buffer.from(mode === "40000" ? `${name}/` : name);

	return objectId(
		"tree",
		Buffer.concat(
			kept
				.toSorted((one, other) => Buffer.compare(key(one), key(other)))
				.flatMap(({ mode, name, id }) => [
					Buffer.from(`${mode} ${name}\0`),
					Buffer.from(id, "hex"),
				]),
		),
	);
};

describe("the tooling every repository copies", () => {
	it.each(Object.entries(PINNED))(
		"holds %s, as it is on disk, to the tree %s",
		async (folder, pinned) => {
			expect(await treeOf(join(root, folder))).toBe(pinned);
		},
	);
});
