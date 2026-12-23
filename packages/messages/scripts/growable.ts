/** The unions a release can grow, by name. */
interface Growable {
	readonly [union: string]: { readonly member: string; readonly type: string };
}

/**
 * Each union a release can grow: the member that reads what it can't, and that member's type. Each
 * must match exactly once, so a union renamed in the spec fails loudly.
 *
 * What the generated schemas read as unknown, an answer may gain (`test/domain/revisions.test.ts`). One
 * added here is read so only by clients from that release on, so it grows only once no older revision is
 * served.
 */
export const GROWABLE: Growable = {
	Entry: { member: "unknownEntry", type: "UnknownEntry" },
	LiveFrame: { member: "unknownFrame", type: "UnknownFrame" },
};
