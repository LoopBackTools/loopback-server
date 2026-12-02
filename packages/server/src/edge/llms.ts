import { connectCommands, EDGE_ROUTES, PLUGIN_MARKETPLACE } from "@loopbacktools/contract";
import type { AgentSignIn } from "@loopbacktools/contract";
import { INSTRUCTIONS } from "./instructions.ts";

/**
 * The deployment's `/llms.txt`: how an agent connects itself to this Loopback, then how to use it.
 * Each deployment writes its own, for the way its agents sign in, so an agent reading it is never
 * left to work out which of two cases it is in. `origin` is the edge's, which the MCP server and
 * the API are on; `inbox` is where the person's inbox opens, which the deployment's inbox port says.
 * Its commands are the contract's (`connectCommands`), which an inbox's page on connecting an agent
 * shows the person.
 */
export const llmsTxt = (origin: string, signIn: AgentSignIn, inbox: string): string => {
	const commands = connectCommands(origin, signIn);
	const { mcp } = commands;
	const oauth = commands.signIn === "oauth";

	return `# Loopback

> Loopback is the inbox where the person you work for answers you. You ask a question, or put work in front of them for review; they answer from their inbox at ${inbox}, across all their projects, and the reply comes back to you as the tool result. This deployment's MCP server is ${mcp}, over streamable HTTP, and ${oauth ? "agents sign in to it with OAuth, as the person, so there is no token to configure" : "agents send the person's agents token as a bearer header: the one the deployment gave their agents, which only they can hand you"}.

## Connect Claude Code

${
	commands.signIn === "oauth"
		? `Install the Loopback plugin, for the person (user scope). It holds Loopback's MCP server, and hooks that route every question to Loopback without the person having to ask for it. It takes effect in sessions started afterwards.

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

Don't install the Loopback plugin for this deployment: its MCP server signs in with OAuth only, and this deployment's agents sign in with a token, so the plugin can't connect to it yet.`
}

## Connect another MCP client

Add ${mcp} as a remote MCP server over streamable HTTP. ${
		oauth
			? `It signs in with OAuth: the server's protected resource metadata is at ${origin}${EDGE_ROUTES.mcpResourceMetadata}, and names the login that authorises you.`
			: "Send the header Authorization: Bearer, then the person's agents token."
	}

## Using Loopback

${INSTRUCTIONS}

## More

- [The source, and how Loopback works](https://github.com/${PLUGIN_MARKETPLACE})
- [The API, as OpenAPI](${origin}${EDGE_ROUTES.openApi})
`;
};
