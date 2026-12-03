import { Option, Schema } from "effect";
import type { ClientProfile, RequestMeta } from "./profile.ts";

/** Codex's MCP client, as it names itself in every request's `User-Agent`, with its version. */
const USER_AGENT = /codex-mcp-client\/(\d+\.\d+\.\d+)/;

/** Codex's turn's metadata on an agent's call, which says its version. */
const turnOf = Schema.decodeUnknownOption(Schema.Struct({ codex_version: Schema.String }));

/**
 * Codex's own version, as its MCP client says it on every request: in its `User-Agent`, or its
 * turn's metadata on an agent's call. The client's word: it chooses what the server does for it, and
 * protects nothing.
 */
const versionOf = (userAgent: string | undefined, meta: RequestMeta): string | undefined =>
	USER_AGENT.exec(userAgent ?? "")?.[1] ??
	Option.getOrUndefined(turnOf(meta["x-codex-turn-metadata"]))?.codex_version;

/**
 * Codex, through the Loopback plugin for it. Its permission hook makes one call, held inside Codex's
 * own limit on a hook and on a tool call, 3600 s, with room to answer, and with a box in its terminal
 * beside it from the version whose box is tested by Codex's plugin, 0.173.0 (real Codex, measured).
 * Once the box is taken away the call waits on 5 s before it is handed back, so a key meant for the
 * box, pressed as it went, never lands in Codex's own prompt, where the same key means something
 * else. Its hooks call a tool hidden from its model, so its model is shown none of the plugin's.
 */
export const CODEX: ClientProfile = {
	name: "codex",
	title: "Codex",
	holdsOnce: { holdMs: 3_490_000, handBackGapMs: 5000 },
	box: "0.173.0",
	versionOf,
	hooksCallHidden: true,
};
