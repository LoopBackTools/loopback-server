// Loads the Worker under test before any test runs. Its module graph is transformed the first time
// it is imported, which takes seconds; a test file that imports only types would otherwise pay for
// it inside its first test's timeout, on its first call through the binding.
import "./worker.ts";
// And refuses a fake of the global clock (global-clock.ts).
import "./global-clock.ts";
// And imports the Worker's main module once, not once for each call (main-module.ts).
import "./main-module.ts";
import { beforeEach } from "vitest";

// And lets the runtime pause before each test. workerd counts the 30 s a store has in
// `blockConcurrencyWhile` from its process's last pause, and tests that go from store to store give
// it none for many tests in a row. So a lock that waited a second was reset after a few, with "waited
// for too long". This covers what ran before a test, not what a test itself does before its lock.
// From workerd 1.20261214.1 on the 30 s count from the lock's own start, and this can go.
beforeEach(async () => {
	await scheduler.wait(1);
});
