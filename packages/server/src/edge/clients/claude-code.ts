import type { ClientProfile } from "./profile.ts";

/**
 * Claude Code, through the Loopback plugin for it. Its permission hook calls again while the person
 * decides, told to by the decision it is answered, so no call holds for long; its mod names each
 * prompt and tries again inside Claude Code's two minutes before a call moves to the background. Its
 * MCP client names itself only as it connects, so a request says nothing of its version. Its mod
 * can't call a tool hidden from its model (2.1.331, measured), so the plugin's tools are listed.
 */
export const CLAUDE_CODE: ClientProfile = {
	name: "claude-code",
	title: "Claude Code",
	versionOf: () => undefined,
	hooksCallHidden: false,
};
