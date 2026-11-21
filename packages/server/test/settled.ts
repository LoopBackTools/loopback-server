/**
 * What a promise rejects with, or else what it resolves to: how a test holds a call's failure to
 * look at it.
 */
export const settled = (promise: Promise<unknown>) =>
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- conflict: use-unknown-in-catch-callback-variable has a rejection's callback take unknown, and catch-error-name names it error, where this rule takes unknown only of a parameter named cause
	promise.catch((error: unknown) => error);

/** What a promise rejects with, or `undefined` when it resolves. */
export const rejected = (promise: Promise<unknown>) =>
	promise.then(
		() => undefined,
		// oxlint-disable-next-line anti-slop/no-unknown-parameters -- conflict: use-unknown-in-catch-callback-variable has a rejection's callback take unknown, and catch-error-name names it error, where this rule takes unknown only of a parameter named cause
		(error: unknown) => error,
	);
