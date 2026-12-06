// No Workers test fakes the global clock. A test body left running past its timeout goes on beside
// every test after it in its file, and one that faked the clock moved it under all of them. A test
// holds the clock of its own workspace's boards instead (`holdWorkspace`, in clock.ts), which no
// other test reads. Imported by the Workers project's setup file, before any test file, as the
// server's is (packages/server/test/core/global-clock.ts).
import { vi } from "vitest";

const refused = (): never => {
	throw new Error(
		"A Workers test doesn't fake the global clock: hold its own workspace's boards with holdWorkspace (test/core/clock.ts).",
	);
};

Object.assign(vi, { useFakeTimers: refused, setSystemTime: refused });
