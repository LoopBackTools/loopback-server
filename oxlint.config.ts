import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

export default defineConfig({
	...cloudflare,
	ignorePatterns: [
		...cloudflare.ignorePatterns,
		// What the Workers tooling, the build and the contract's generator write.
		".wrangler",
		".cloudflare",
		"packages/*/dist",
		"**/*.gen.ts",
		// Agent tooling, and the vendored anti-slop plugin, which is linted upstream.
		".agent/**",
		".agents/**",
		".claude/**",
		".codex/**",
		".continue/**",
		".cursor/**",
		".gemini/**",
		".opencode/**",
		".pi/**",
		".roo/**",
		".windsurf/**",
		"tools/oxlint/anti-slop/**",
	],
	jsPlugins: [
		...cloudflare.jsPlugins,
		{ name: "anti-slop", specifier: "./tools/oxlint/anti-slop/index.ts" },
		{ name: "anti-slop-effect", specifier: "./tools/oxlint/anti-slop/effect/index.ts" },
	],
	rules: {
		...cloudflare.rules,

		"oxc/no-accumulating-spread": "error",
		"anti-slop/no-array-filter-map": "off", // migrating
		"anti-slop/no-reduce-accumulator-copy": "error",
		"anti-slop/no-chained-type-assertions": "off", // migrating
		"anti-slop/no-conditional-empty-object-spread": "off", // migrating
		"anti-slop/no-known-value-widening": "off", // migrating
		"anti-slop/no-module-mocking": "error",
		"anti-slop/no-object-parameters": "off", // migrating
		"anti-slop/no-reflect-apply": "off", // migrating
		"anti-slop/no-reflect-get": "off", // migrating
		"anti-slop/no-runtime-typeof": "off", // migrating
		"anti-slop/no-shape-in-symbol-names": "off", // migrating
		"anti-slop/no-unknown-parameters": "off", // migrating
		"anti-slop/no-unknown-returns": "off", // migrating
		"anti-slop/no-unknown-type-aliases": "error",
		"anti-slop/no-unsafe-dictionary-type": "off", // migrating
		"anti-slop/no-widen-then-assert": "error",
		"anti-slop/require-readable-spacing": "error",
		"anti-slop/require-safety-comment-for-type-assertion": "off", // migrating

		"anti-slop-effect/no-manual-effect-error-tag": "error",
		"anti-slop-effect/no-manual-tag-comparison": "off", // migrating
		"anti-slop-effect/no-manual-tagged-construction": "off", // migrating
		"anti-slop-effect/no-service-constructor-imports": "off", // migrating
		"anti-slop-effect/prefer-effect-match": "error",

		"@nkzw/no-instanceof": "off", // migrating
		"no-promise-executor-return": "off", // migrating
		"quality/no-array-filter-map": "off", // migrating
		"quality/no-chained-type-assertions": "off", // migrating
		"quality/no-conditional-empty-object-spread": "off", // migrating
		"quality/no-known-value-widening": "off", // migrating
		"quality/no-object-parameters": "off", // migrating
		"quality/no-reflect-apply": "off", // migrating
		"quality/no-reflect-get": "off", // migrating
		"quality/no-unknown-returns": "off", // migrating
		"quality/no-unsafe-dictionary-type": "off", // migrating
		"typescript/no-unnecessary-type-assertion": "off", // migrating
		"typescript/no-unsafe-argument": "off", // migrating
		"typescript/no-unsafe-assignment": "off", // migrating
		"typescript/no-unsafe-call": "off", // migrating
		"typescript/no-unsafe-member-access": "off", // migrating
		"typescript/no-unsafe-return": "off", // migrating
		"typescript/no-unsafe-type-assertion": "off", // migrating
		"unicorn/consistent-function-scoping": "off", // migrating
	},
	overrides: [
		...cloudflare.overrides,
		{
			// The one log helper: every line the core, the edge and each deployment write goes through
			// it, each through the console method of its severity, which Workers Logs stores.
			files: ["packages/server/src/log/logger.ts"],
			rules: { "no-console": "off" },
		},
		{
			// There's no React here: these type tests call an Effect service's `use` at the top level,
			// which the rule takes for React's `use` hook.
			files: ["packages/server/test/core/reader.types.ts"],
			rules: { "react/rules-of-hooks": "off" },
		},
		{
			// Each Worker's `cf` config takes the Worker's module namespace itself as its entrypoint.
			files: [
				"packages/server/test/core/cloudflare.config.ts",
				"packages/server/test/edge/cloudflare.config.ts",
			],
			rules: { "import-x/no-namespace": "off" },
		},
		{
			// The contract's schemas are named as the types they read: `Contract.Ask` is the schema and
			// `Ask` the type, told apart by the module's name.
			files: [
				"packages/server/src/core/space/arguments.ts",
				"packages/server/src/core/space/store.ts",
				"packages/server/test/edge/http.test.ts",
			],
			rules: { "import-x/no-namespace": "off" },
		},
		{
			// The agent's and the inbox's operations are called by their module, as `inbox.read` and
			// `agent.readAsk`: bare, `read`, `list` and `erase` wouldn't say whose they are.
			files: ["packages/server/src/core/core.ts", "packages/server/test/core/erase.test.ts"],
			rules: { "import-x/no-namespace": "off" },
		},
		{
			// Effect's modules name their members for the module, as `Generator.make` and
			// `JsonSchema.Definitions`.
			files: ["packages/contract/scripts/schemas.ts"],
			rules: { "import-x/no-namespace": "off" },
		},
	],
});
