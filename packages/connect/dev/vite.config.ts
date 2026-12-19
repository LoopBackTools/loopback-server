import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

/**
 * Serves the Worker ./cloudflare.config.ts declares, as self-hosted Loopback serves its own. A run
 * starts with nothing stored, keeps nothing and reaches nothing remote.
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
