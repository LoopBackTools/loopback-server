/** Which Workers plan a deployment runs on: Free holds each request to 10 ms of CPU. */
export type WorkersPlan = "free" | "paid";

/** What a deployment spends on an agent that waits. Free and Paid differ only in these. */
export interface Budgets {
	/**
	 * How long one blocking call waits for a reply before it answers "no reply yet: call again",
	 * which rejoins the ask. Each lap of a wait costs CPU, which Free limits per request.
	 */
	readonly waitMs: number;
	/** How often a waiting call tells its client it is alive, and how often the MCP stream keeps alive. */
	readonly keepAliveMs: number;
	/**
	 * How long one check of a task (`tasks/get`) is held for news before it answers "still working",
	 * to be made again at once: the core holds it on a socket to the store, as a blocking call waits.
	 * A client gives up on a request after 60 s without its answer's first byte.
	 */
	readonly holdMs: number;
}

/**
 * The longest keep-alive. A client's request times out after 60 s with no progress notification
 * (SSE comments don't count), and the network closes a response silent for about 5 minutes.
 * Published for a deployment that chooses its own keep-alive, which `budgetsFor` holds to it.
 */
export const MAX_KEEP_ALIVE_MS = 50_000;

/**
 * The longest a task's check is held. A client gives up on a request after 60 s without its answer's
 * first byte (Claude Code 2.1.332, measured: it gave up on each 170 s hold at 60.0 s, headers sent
 * first or not), so a check answers well before. Published for a deployment that chooses its own
 * hold, which `budgetsFor` holds to it.
 */
export const MAX_HOLD_MS = 50_000;

/**
 * Each Workers plan's budgets, which `budgetsFor` starts from. Published for a deployment that
 * reports the budgets its plan gives, or checks its own against them.
 */
export const PLANS: Readonly<Record<WorkersPlan, Budgets>> = {
	paid: { waitMs: Infinity, keepAliveMs: 25_000, holdMs: 30_000 },
	free: { waitMs: 600_000, keepAliveMs: 25_000, holdMs: 30_000 },
};

const positive = (name: string, value: number) => {
	if (!(value > 0)) {
		throw new Error(`Loopback's ${name} budget must be a positive number of ms.`);
	}
};

/** A plan's budgets, with any the deployment overrides. */
export const budgetsFor = (plan: WorkersPlan, overrides: Partial<Budgets> = {}): Budgets => {
	const budgets = { ...PLANS[plan], ...overrides };
	positive("waitMs", budgets.waitMs);
	positive("keepAliveMs", budgets.keepAliveMs);
	positive("holdMs", budgets.holdMs);

	if (budgets.keepAliveMs > MAX_KEEP_ALIVE_MS) {
		throw new Error(
			`Loopback's keepAliveMs budget is at most ${MAX_KEEP_ALIVE_MS} ms: a client gives up after 60 s without progress.`,
		);
	}

	if (budgets.holdMs > MAX_HOLD_MS) {
		throw new Error(
			`Loopback's holdMs budget is at most ${MAX_HOLD_MS} ms: a client gives up after 60 s without an answer.`,
		);
	}

	return budgets;
};

/**
 * How long one call may wait for a caller whose token runs out at `expiresAt`: the plan's wait, cut
 * short so the call answers "no reply yet: call again" before the token expires. The gate checks a
 * token once, so this is what keeps a wait from outliving it. Published for a deployment's own route
 * that waits on its core, which holds its wait to the caller's token as the edge's do.
 */
export const waitFor = (budgets: Budgets, expiresAt: number, now: number = Date.now()): number =>
	Math.max(0, Math.min(budgets.waitMs, expiresAt - now));

/**
 * How long one check of a task may be held for a caller whose token runs out at `expiresAt`: the
 * plan's hold, cut short so the check answers before the token expires, as a call's wait is
 * (`waitFor`).
 */
export const holdFor = (budgets: Budgets, expiresAt: number, now: number = Date.now()): number =>
	Math.max(0, Math.min(budgets.holdMs, expiresAt - now));
