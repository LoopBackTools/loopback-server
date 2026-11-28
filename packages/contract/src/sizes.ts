/**
 * The most an agent's opening or answer may hold, as JSON, and a person's reply. Each is one SQLite
 * row, which holds at most 2 MB, the snapshot an inbox starts from carries every open ask in one
 * WebSocket frame, and each is handed on whole as a change to the ask (`AskChange`).
 */
export const MAX_ASK_BYTES = 256 * 1024;

/**
 * The bytes of a value as JSON, UTF-8, as a batch carries it and as the core measures a reply, so a
 * front end can measure one exactly as `checkReplySize` does.
 */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- conflict: no-unknown-parameters refuses unknown and no-object-parameters object for a value JSON.stringify takes as it comes, and no declared type takes every caller's
export const bytesOf = <A>(value: A): number =>
	new TextEncoder().encode(JSON.stringify(value)).length;
