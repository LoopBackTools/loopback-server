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
		// An edge's schemas, pinned as it was packed (`pnpm pin:edge`), for the live-edge check.
		"packages/server/test/edges/*/**",
		// An older release's declarations, frozen as published, for the type-level tests of what it answers.
		"packages/*/test/core/older/**",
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
		"anti-slop/no-array-filter-map": "error",
		"anti-slop/no-reduce-accumulator-copy": "error",
		"anti-slop/no-chained-type-assertions": "error",
		"anti-slop/no-conditional-empty-object-spread": "error",
		"anti-slop/no-known-value-widening": "error",
		"anti-slop/no-module-mocking": "error",
		"anti-slop/no-object-parameters": "error",
		"anti-slop/no-reflect-apply": "error",
		"anti-slop/no-reflect-get": "error",
		"anti-slop/no-runtime-typeof": "error",
		"anti-slop/no-shape-in-symbol-names": "error",
		"anti-slop/no-unknown-parameters": "error",
		"anti-slop/no-unknown-returns": "error",
		"anti-slop/no-unknown-type-aliases": "error",
		"anti-slop/no-unsafe-dictionary-type": "error",
		"anti-slop/no-widen-then-assert": "error",
		"anti-slop/require-readable-spacing": "error",
		"anti-slop/require-safety-comment-for-type-assertion": "error",

		"anti-slop-effect/no-manual-effect-error-tag": "error",
		"anti-slop-effect/no-manual-tag-comparison": "error",
		"anti-slop-effect/no-manual-tagged-construction": "error",
		"anti-slop-effect/no-service-constructor-imports": "error",
		"anti-slop-effect/prefer-effect-match": "error",

		"quality/no-chained-type-assertions": "error",
		"quality/no-unknown-returns": "error",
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
			// The rules of the old config's correctness, suspicious and perf categories that the preset
			// lacks and that apply to code other than a page's, kept on
			// for the back end, which is every file here, as this repository has no page code. Where the
			// old config set a rule's options, they are its. The first sixteen are the correctness rules
			// the preset's TypeScript-file override turns off because the compiler refuses the same code
			// (no-unreachable is not one: tsconfig's allowUnreachableCode leaves it a hint) and its test
			// override's unbound-method, and require-awaited-expect-poll, which the preset runs in test files only
			// and the old config ran on every file, the test helpers included; they stay on as the old
			// config had them.
			files: ["**/*.ts"],
			rules: {
				"constructor-super": "error",
				"getter-return": "error",
				"no-class-assign": "error",
				"no-const-assign": "error",
				"no-dupe-class-members": "error",
				"no-dupe-keys": "error",
				"no-func-assign": "error",
				"no-import-assign": "error",
				"no-new-native-nonconstructor": "error",
				"no-obj-calls": "error",
				"no-setter-return": "error",
				"no-this-before-super": "error",
				"no-unreachable": "error",
				"no-unsafe-negation": "error",
				"no-with": "error",
				"typescript/unbound-method": "error",
				"vitest/require-awaited-expect-poll": "error",

				"block-scoped-var": "error",
				"no-await-in-loop": "error",
				"no-caller": "error",
				"no-extend-native": "error",
				"no-iterator": "error",
				"no-new": "error",
				"no-shadow": "error",
				"no-unassigned-vars": "error",
				"no-unmodified-loop-condition": "error",
				"no-unneeded-ternary": "error",
				"no-useless-call": "error",
				"no-useless-concat": "error",
				"no-useless-constructor": "error",

				"import/default": "error",
				"import/namespace": "error",
				"import/no-absolute-path": "error",
				"import/no-empty-named-blocks": "error",
				"import/no-named-as-default": "error",
				"import/no-named-as-default-member": "error",

				"oxc/bad-array-method-on-arguments": "error",
				"oxc/bad-match-all-arg": "error",
				"oxc/erasing-op": "error",
				"oxc/no-async-endpoint-handlers": "error",
				"oxc/no-this-in-exported-function": "error",
				"oxc/only-used-in-recursion": "error",

				"typescript/no-base-to-string": "error",
				"typescript/no-extraneous-class": "error",
				"typescript/no-generated-empty-object-type": "error",
				"typescript/no-implied-eval": "error",
				"typescript/no-meaningless-void-operator": "error",
				"typescript/no-redundant-type-constituents": "error",
				"typescript/no-this-alias": "error",
				"typescript/no-unnecessary-template-expression": "error",
				"typescript/no-unnecessary-type-parameters": "error",
				"typescript/no-unsafe-enum-assignment": "error",
				"typescript/no-unsafe-enum-comparison": "error",
				"typescript/no-useless-default-assignment": "error",
				"typescript/no-useless-empty-export": "error",
				"typescript/restrict-template-expressions": "error",

				"unicorn/no-accessor-recursion": "error",
				"unicorn/no-array-reverse": "error",
				"unicorn/no-array-sort": "error",
				"unicorn/no-await-in-promise-methods": "error",
				"unicorn/no-confusing-array-with": "error",
				"unicorn/no-empty-file": "error",
				"unicorn/no-instanceof-builtins": "error",
				"unicorn/no-new-array": "error",
				"unicorn/no-single-promise-in-promise-methods": "error",
				"unicorn/no-thenable": "error",
				"unicorn/no-unnecessary-await": "error",
				"unicorn/no-useless-error-capture-stack-trace": "error",
				"unicorn/no-useless-fallback-in-spread": "error",
				"unicorn/no-useless-length-check": "error",
				"unicorn/prefer-add-event-listener": "error",
				"unicorn/prefer-array-find": "error",
				"unicorn/prefer-string-starts-ends-with": "error",
				"unicorn/require-module-specifiers": "error",
				"unicorn/require-post-message-target-origin": "error",

				"vitest/expect-expect": "error",
				"vitest/hoisted-apis-on-top": "error",
				"vitest/no-commented-out-tests": "error",
				"vitest/no-conditional-expect": "error",
				"vitest/no-conditional-tests": "error",
				"vitest/no-disabled-tests": "error",
				"vitest/no-focused-tests": "error",
				"vitest/prefer-snapshot-hint": "error",
				"vitest/require-local-test-context-for-concurrent-snapshots": "error",
				"vitest/require-mock-type-parameters": "error",
				"vitest/valid-describe-callback": "error",
				"vitest/valid-expect-in-promise": "error",
				"vitest/valid-title": "error",
				"vitest/warn-todo": "error",

				"vitest/no-standalone-expect": [
					"error",
					{
						additionalTestBlockFunctions: [
							"it.effect",
							"it.live",
							"it.scoped",
							"it.scopedLive",
							"it.prop",
							"it.effect.prop",
						],
					},
				],
				"vitest/valid-expect": ["error", { maxArgs: 2 }],
			},
		},
	],
});
