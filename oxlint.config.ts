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
		"anti-slop/require-readable-spacing": "off", // migrating
		"anti-slop/require-safety-comment-for-type-assertion": "off", // migrating

		"anti-slop-effect/no-manual-effect-error-tag": "error",
		"anti-slop-effect/no-manual-tag-comparison": "off", // migrating
		"anti-slop-effect/no-manual-tagged-construction": "off", // migrating
		"anti-slop-effect/no-service-constructor-imports": "off", // migrating
		"anti-slop-effect/prefer-effect-match": "error",

		"@nkzw/no-instanceof": "off", // migrating
		"@typescript-eslint/array-type": "off", // migrating
		"@typescript-eslint/no-import-type-side-effects": "off", // migrating
		curly: "off", // migrating
		"import-x/no-namespace": "off", // migrating
		"import/consistent-type-specifier-style": "off", // migrating
		"no-console": "off", // migrating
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
		"react/rules-of-hooks": "off", // migrating
		"typescript/no-unnecessary-type-assertion": "off", // migrating
		"typescript/no-unsafe-argument": "off", // migrating
		"typescript/no-unsafe-assignment": "off", // migrating
		"typescript/no-unsafe-call": "off", // migrating
		"typescript/no-unsafe-member-access": "off", // migrating
		"typescript/no-unsafe-return": "off", // migrating
		"typescript/no-unsafe-type-assertion": "off", // migrating
		"unicorn/catch-error-name": "off", // migrating
		"unicorn/consistent-function-scoping": "off", // migrating
		"unicorn/no-hex-escape": "off", // migrating
		"unicorn/numeric-separators-style": "off", // migrating
		"unicorn/prefer-at": "off", // migrating
		"unicorn/prefer-native-coercion-functions": "off", // migrating
		"unicorn/prefer-number-properties": "off", // migrating
		"unicorn/prefer-string-raw": "off", // migrating
		"unicorn/prefer-string-replace-all": "off", // migrating
	},
});
