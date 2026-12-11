// What a caller of the core must say, held by the compiler: `pnpm typecheck` checks this file, and
// a directive below that nothing needs fails it as unused (TS2578). A caller says how recent its
// sign-in is, `"unbounded"` included, so a caller built without it, as a meter rebuilding one might,
// does not compile, and the core never reads a missing freshness as one that needs no sign-in.
import type { Caller } from "../../src/rpc/index.ts";

// @ts-expect-error A caller says how recent its sign-in is.
const unsaid: Caller = { space: "acme", actor: { id: "ada" }, role: "owner" };

// @ts-expect-error Nor may it leave it to be read as missing.
const undefinedFreshness: Caller = { ...unsaid, freshUntil: undefined };

/** A caller with each kind of freshness the core reads. */
const said: ReadonlyArray<Caller> = [
	{ ...unsaid, freshUntil: "unbounded" },
	{ ...unsaid, freshUntil: "never" },
	{ ...unsaid, freshUntil: Date.now() },
];

void [undefinedFreshness, said];
