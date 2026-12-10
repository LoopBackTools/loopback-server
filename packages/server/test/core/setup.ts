// Loads the Worker under test before any test runs. Its module graph is transformed the first time
// it is imported, which takes seconds; a test file that imports only types would otherwise pay for
// it inside its first test's timeout, on its first call through the binding.
import "./worker.ts";
// And refuses a fake of the global clock (global-clock.ts).
import "./global-clock.ts";
// And imports the Worker's main module once, not once for each call (main-module.ts).
import "./main-module.ts";
