import { expect, it } from "@effect/vitest";
import { runInDurableObject } from "cloudflare:test";
import { personStub } from "./stores.ts";

// What this checks is that its file ends. A store's alarm may log while its test file is ending, and
// with the console intercepted such a line stopped the whole run for good (`consoleOffTheChannel` in
// vitest.config.ts): then this passes, and the run goes silent after it.
it("ends its file while a store still logs", async () => {
	const toLog = await runInDurableObject(personStub(crypto.randomUUID(), "owner"), () => {
		let left = 300;

		const log = () => {
			// oxlint-disable-next-line no-console -- the line logged as the file ends is what this is about
			console.debug("A store logging as its test file ends.");
			left -= 1;

			if (left > 0) {
				setTimeout(log, 1);
			}
		};

		setTimeout(log, 1);

		return left;
	});

	// Every line is still to come as the test ends.
	expect(toLog).toBe(300);
});
