import { PLUGIN_VERSIONS } from "@loopbacktools/contract";
import type { Refused } from "@loopbacktools/contract";

/**
 * The tools that are the Loopback plugin's own, which no agent calls: the ones its hooks call to put a
 * decision to the person or tell them something, and the ones its mod calls.
 */
export const HOOK_OPERATIONS = [
	"review_plan",
	"ask_permission",
	"permission_denied",
	"terminal_answered",
	"session_project",
] as const;

type HookOperation = (typeof HOOK_OPERATIONS)[number];

/**
 * The plugin's tools that Claude Code keeps from the model, so no agent reads or calls one: they are
 * listed with `_meta.ui.visibility` of `app` alone. A settings hook still calls a hidden tool; a mod
 * can't, so the ones the mod calls stay visible (Claude Code 2.1.331, measured), and the plugin itself
 * blocks the model's calls of `ask_permission` and `review_plan`.
 */
export const HIDDEN_OPERATIONS: ReadonlyArray<string> = ["permission_denied"];

/**
 * The plugin's tools a settings hook calls for a decision, or to tell of one: a refused call of one is
 * answered nothing, never an error, which Claude Code would show, so its own prompt decides.
 */
export const QUIET_OPERATIONS: ReadonlyArray<string> = [
	"review_plan",
	"ask_permission",
	"permission_denied",
];

/** Whether a tool is the plugin's own. */
export const isHookOperation = (name: string): name is HookOperation =>
	HOOK_OPERATIONS.some((operation) => operation === name);

/** A hidden tool's listing, as Claude Code reads it. */
export const HIDDEN = { ui: { visibility: ["app"] } } as const;

/**
 * What a call naming the version `v` is refused with, when the server doesn't serve it; nothing for
 * one it serves, and for one that names none. Read before the call's other arguments are checked, as
 * a later version's may be fields this server doesn't know.
 */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- conflict: no-unknown-parameters refuses unknown for a version as a call sends it, of any kind JSON holds, and no declared type takes every one
export const versionRefused = <V>(v: V): Refused | undefined =>
	v === undefined || PLUGIN_VERSIONS.some((version) => version === v)
		? undefined
		: {
				code: "plugin.version_unsupported",
				message: `This server doesn't serve version ${JSON.stringify(v)} of the Loopback plugin's calls.`,
				supported: PLUGIN_VERSIONS,
			};
