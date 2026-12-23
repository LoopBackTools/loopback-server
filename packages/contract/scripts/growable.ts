/** The contract's first revision: three from before launch went before it, and nothing reads them. */
export const FIRST = 4;

/** The unions a release can grow, by name. */
interface Growable {
	readonly [union: string]: {
		readonly member: string;
		readonly type: string;
		readonly since?: number;
	};
}

/**
 * Each union a release can grow: the member that reads what it can't, that member's type, and the
 * revision the union starts from (`since`, the first when left out). From that revision on, each
 * must match exactly once, so a union renamed in the spec fails loudly; before it, the union isn't
 * there.
 *
 * What the generated schemas read as unknown, an answer's union may gain (`test/revisions.test.ts`). A
 * union added here is read so only by clients from that release on, so it grows only once no older
 * revision is served.
 */
export const GROWABLE: Growable = {
	Ask: { member: 'unknownAsk(AskStatus, "closed")', type: "UnknownAsk<AskStatus>" },
	Block: { member: "unknownBlock", type: "UnknownBlock" },
	Reply: { member: "unknownReply", type: "UnknownReply" },
	ServerEvent: { member: "unknownEvent", type: "UnknownEvent" },
	AskChange: { member: "unknownChange", type: "UnknownChange" },
};
