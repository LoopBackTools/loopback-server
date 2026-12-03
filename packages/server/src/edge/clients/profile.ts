import type { ConnectCommands } from "@loopbacktools/contract";
import type { MetaObject } from "@modelcontextprotocol/server";

/** A request's metadata, as an MCP call carries it (`_meta`). */
export type RequestMeta = MetaObject;

/**
 * What only testing tells of a client's harness, which the edge reads wherever it serves that
 * client's plugin. What a plugin knows of itself it states on its calls; what a harness does that
 * its plugin can't see, or that changes under a plugin already released, is held here, so a fix
 * reaches every person at once.
 */
export interface ClientProfile {
	/** The name a plugin's calls give its client (`client`). */
	readonly name: string;
	/** What the person calls its harness, in what the server says in that harness's terminal. */
	readonly title: string;
	/**
	 * Where its permission hook makes one call, never told to make it again: how long that call holds
	 * for the person in all, inside its harness's own limit on a hook, and how long it waits on once
	 * the box beside it is taken away, before it is handed back to its harness's own prompt. Absent
	 * where the hook makes the call again while the person decides.
	 */
	readonly holdsOnce?: { readonly holdMs: number; readonly handBackGapMs: number };
	/**
	 * The least version of the client whose box in its own terminal, beside a held permission call,
	 * is tested with the server's. Absent where none is.
	 */
	readonly box?: string;
	/** Its version, as a request says it: never where its requests don't. */
	readonly versionOf: (userAgent: string | undefined, meta: RequestMeta) => string | undefined;
	/**
	 * Whether its hooks can call a tool hidden from its model, so its model is shown none of the
	 * plugin's own tools.
	 */
	readonly hooksCallHidden: boolean;
	/**
	 * How an agent connects the client to a deployment, for the way its agents sign in, as the
	 * deployment's `/llms.txt` tells it under a heading naming the client. Absent for a client whose
	 * plugin isn't published yet.
	 */
	readonly connect?: (commands: ConnectCommands) => string;
}

/** A version's numbers, `0.173.0` as `[0, 173, 0]`, where it reads as one. */
const versionNumbers = (version: string | undefined): ReadonlyArray<number> | undefined => {
	const read = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? "");

	return read === null ? undefined : [Number(read[1]), Number(read[2]), Number(read[3])];
};

/** Whether `version` is `floor` or later; a version that doesn't read as one isn't. */
export const atLeast = (version: string | undefined, floor: string): boolean => {
	const [given, least] = [versionNumbers(version), versionNumbers(floor)];

	if (given === undefined || least === undefined) {
		return false;
	}

	const differs = given.findIndex((part, at) => part !== least[at]);

	return differs === -1 || (given[differs] ?? 0) > (least[differs] ?? 0);
};
