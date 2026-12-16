// Loads the Worker under test before any test runs, as the core's setup does (test/core/setup.ts):
// its module graph, 0.11.4's included, is transformed the first time it is imported.
import "./worker.ts";
// And refuses a fake of the global clock (test/core/global-clock.ts).
import "../core/global-clock.ts";
