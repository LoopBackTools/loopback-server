/**
 * **Packs a package's dependencies in the order of their names.** pnpm puts the version of a package of
 * this workspace into the packed manifest once it has read it, so two of them come in the order they were
 * read, which differs from one packing to the next. The release's pin holds the hash of every file, the
 * manifest's too (`packRelease`), so one commit has to pack the same everywhere.
 */
const FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];

const byName = (dependencies) =>
	Object.fromEntries(Object.entries(dependencies).toSorted(([a], [b]) => (a < b ? -1 : 1)));

export const hooks = {
	beforePacking: (manifest) => ({
		...manifest,
		...Object.fromEntries(
			FIELDS.flatMap((field) =>
				manifest[field] === undefined ? [] : [[field, byName(manifest[field])]],
			),
		),
	}),
};
