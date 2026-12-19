import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		disableConsoleIntercept: true,
		projects: [
			// The bytes, the keys and the contract's documents, on Node.
			{
				test: { name: "domain", include: ["test/domain/**/*.test.ts"], environment: "node" },
			},
			// The architecture rules read the source with the TypeScript compiler, so on Node.
			{
				test: {
					name: "arch",
					include: ["test/arch/**/*.test.ts"],
					environment: "node",
					testTimeout: 30_000,
				},
			},
		],
	},
});
