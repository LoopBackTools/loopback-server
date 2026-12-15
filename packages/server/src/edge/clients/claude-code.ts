import type { ConnectCommands } from "@loopbacktools/contract";
import type { ClientProfile } from "./profile.ts";

/**
 * How an agent connects Claude Code to a deployment, for the way its agents sign in: the plugin, for
 * one whose agents sign in with OAuth, or the MCP server alone with the agents token.
 */
const connect = (commands: ConnectCommands): string =>
	commands.signIn === "oauth"
		? `Install the Loopback plugin, for the person (user scope). It holds Loopback's MCP server, and hooks that bring the agent's questions, plans and permission prompts to Loopback, without the person having to ask for it. It takes effect in sessions started afterwards.

\`\`\`sh
${commands.installPlugin}
\`\`\`

Until 0.8.4 the plugin was installed from \`LoopBackTools/loopback\`, whose marketplace has the same name, and Claude Code won't add a second marketplace of one name. If the person installed it from there, remove the old marketplace first, then install as above. Removing it uninstalls the plugin and deletes its saved options, so they set again any they changed:

\`\`\`sh
claude plugin marketplace remove loopback
\`\`\`

Then the person runs /mcp in Claude Code, chooses ${commands.server} and signs in in their browser. Signing in is theirs to do: you cannot do it for them. If their login has several workspaces, they pick the one you ask in.

As a session starts the plugin tells you to ask through Loopback and names the project; Claude Code's built-in question prompt is turned away to Loopback; and a turn that ends with a question in the conversation is sent back once, to ask it through Loopback. The hooks need jq and git.

If the person added Loopback's MCP server themselves before, as loopback, remove it first, as a server of their own at the plugin's address takes the place of the plugin's, and the plugin's hooks then reach nothing:

\`\`\`sh
claude mcp remove --scope user loopback
\`\`\``
		: `Add Loopback's MCP server, named loopback, for the person (user scope). It takes effect in sessions started afterwards.

\`\`\`sh
${commands.addServer}
\`\`\`

Run it where LOOPBACK_TOKEN holds the person's agents token. Ask them for it if you need it, and never write it into the repository or a file of the project. Their inbox has a token of its own, which alone answers an ask: you never need it.

Don't install the Loopback plugin for this deployment: its MCP server signs in with OAuth only, and this deployment's agents sign in with a token, so the plugin can't connect to it yet.`;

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
	connect,
};
