import type { ProblemCode } from "./generated/requests.gen.ts";

/**
 * How a revision of Messages' contract is written where one is named, in `REVISION_HEADER`, as its
 * decimal, as `1`, and read back (`readRevision`), by the one rule Loopback's contract names its own
 * by (packages/contract/src/versions.ts). The contract imports nothing outside Effect, so it holds a
 * copy of the two, which a test holds to every case Loopback's own are held to
 * (test/domain/contract.test.ts).
 */
export const writeRevision: (revision: number) => string = String;

/**
 * The revision a header gives, read only as `writeRevision` writes one, its exact decimal, a whole
 * number from 0 up: none for one that is missing or written any other way, as `01`, `1.0`, `0x1`,
 * `1e0`, `+1` or `-1`, which no code writes, so none of them is taken for a revision, this one or a
 * newer. The rule the edge reads a client's revision by, and a client the server's.
 */
export const readRevision = (header: string | null | undefined): number | undefined => {
	if (header === null || header === undefined) {
		return undefined;
	}

	const revision = Number(header);

	return Number.isSafeInteger(revision) && revision >= 0 && writeRevision(revision) === header
		? revision
		: undefined;
};

/** The problem code a request from other code than the server's is refused with: reload onto it. */
export const RELOAD_CODE = "reload" satisfies ProblemCode;
