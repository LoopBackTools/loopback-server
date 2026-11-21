import { REVISION } from "@loopbacktools/contract/schema";
import type { CoreRpc } from "../rpc.ts";
import type { Access } from "./ports.ts";
import { RetryLater } from "./problems.ts";

/** What a caller is told when a workspace's core still speaks an older revision than the edge. */
export const CORE_BEHIND = "Loopback is being updated. Try again in a moment.";

/** How the check retries, and how many workspaces it remembers. */
export interface RevisionCheckOptions {
	/** How many times a core still behind is asked again. */
	readonly retries?: number;
	/** How long to wait between asks, in ms. */
	readonly delayMs?: number;
	/** How many workspaces are remembered before the memory is cleared. */
	readonly limit?: number;
}

/**
 * Whether a workspace's core speaks this edge's revision, for a call that reaches it with `access`:
 * what the gate verified, or `null` for a workspace read from an upload address or event ticket.
 */
export type RevisionCheck = (
	workspace: string,
	core: CoreRpc,
	access: Access | null,
) => Promise<void>;

/**
 * A check that a workspace's core speaks this edge's revision of the contract or a later one. It
 * resolves once the core does, and asks each workspace once per isolate after that. A core still
 * behind is asked again `retries` times, `delayMs` apart (three tries over 3 s, as a deploy of both
 * lands), and then refused with `RetryLater`: the edge would otherwise send it messages it can't
 * read. A refusal is not remembered, so the next request asks again. Only a settled success is
 * remembered, never a check still running: a request that finds one running asks the core itself. A
 * Worker may cancel a request that awaits a promise another request made, and a deployment's `cores`
 * adapter may make or repair a core inside `revision()`, which can take seconds. Workspaces are
 * remembered up to `limit`, so an isolate that serves many of them holds a bounded memory, cleared
 * when it is full.
 *
 * Only a workspace a gate vouched for is remembered. One read from an address anyone can type is
 * asked on each call, and reads what a vouched-for call left, so a stranger naming workspace after
 * workspace neither fills the memory nor clears it.
 */
export const makeRevisionCheck = ({
	retries = 3,
	delayMs = 1000,
	limit = 10_000,
}: RevisionCheckOptions = {}): RevisionCheck => {
	const checked = new Set<string>();

	/** Asks the core its revision until it is this edge's or later, as many times again as `left`. */
	const caughtUp = async (core: CoreRpc, left: number): Promise<void> => {
		if ((await core.revision()) >= REVISION) {
			return;
		}

		if (left <= 0) {
			throw new RetryLater(CORE_BEHIND);
		}

		await new Promise((resolve) => {
			setTimeout(resolve, delayMs);
		});

		return caughtUp(core, left - 1);
	};

	return async (workspace, core, access) => {
		if (checked.has(workspace)) {
			return;
		}

		await caughtUp(core, retries);

		if (access === null) {
			return;
		}

		if (checked.size >= limit) {
			checked.clear();
		}

		checked.add(workspace);
	};
};
