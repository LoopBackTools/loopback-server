import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

/**
 * Messages' development edge, served locally by Vite with the Cloudflare plugin, as self-hosted
 * Loopback runs its own (`vite dev`): the Worker ./cloudflare.config.ts declares, in workerd, which
 * the plugin finds in this folder, the server's root.
 *
 * Its two secrets come as the plugin gives a local run a secret: from a `.dev.vars` here, which is
 * git-ignored and then read alone, or else from the run's environment, as the end-to-end tests give
 * them (test/e2e/setup.ts), which refuse to start while a `.dev.vars` or `.env` file sits here. A run
 * starts with nothing stored and keeps nothing, so every run, the tests' included, begins on empty
 * boards. It reaches nothing remote, opens no inspector, and leaves the Worker's types to
 * `pnpm types`.
 */
export default defineConfig({
	root: import.meta.dirname,
	clearScreen: false,
	plugins: [
		cloudflare({
			persistState: false,
			remoteBindings: false,
			inspectorPort: false,
			types: { generate: false },
		}),
	],
});
