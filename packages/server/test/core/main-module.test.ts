import { expect, it } from "vitest";
import { core } from "./binding.ts";
import { mainImports } from "./main-module.ts";

/**
 * The pool imports the Worker's main module again on each call through a binding or a store, and
 * this runtime answers every import after the first from the one it holds (main-module.ts), asking
 * the vitest process nothing. Should an upgrade of the pool or of vitest reach the module some other
 * way, the hold goes unasked and this fails, so what a call costs is measured again, not assumed.
 */
it("answers each call's import of the Worker from the import this runtime holds, asking vitest nothing", async () => {
	await core().revision();
	const before = { ...mainImports };

	await core().revision();
	await core().revision();

	expect(mainImports.asked).toBe(before.asked);
	expect(mainImports.held).toBeGreaterThanOrEqual(before.held + 2);
});
