import { connectCommands, EDGE_ROUTES, PLUGIN_MARKETPLACE } from "@loopbacktools/contract";
import type { AgentSignIn, ConnectCommands } from "@loopbacktools/contract";
import { CLIENTS } from "./clients/profiles.ts";
import { INSTRUCTIONS } from "./instructions.ts";

/**
 * How an agent connects each client that says how (`ClientProfile.connect`), each under a heading
 * naming it, in the order the server lists its clients.
 */
const connectEach = (commands: ConnectCommands): string =>
	CLIENTS.flatMap((client) =>
		client.connect === undefined
			? []
			: [`## Connect ${client.title}\n\n${client.connect(commands)}\n\n`],
	).join("");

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

${connectEach(commands)}## Connect another MCP client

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
