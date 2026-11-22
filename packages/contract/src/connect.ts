import { EDGE_ROUTES } from "./paths.ts";

/**
 * How an agent is connected to a deployment, one writer for every part of it: the commands the
 * deployment's `/llms.txt` gives an agent and the inbox's page on connecting one shows the person,
 * each from where the edge is served, so neither names another origin than the one serving them.
 */

/** How agents sign in to a deployment's MCP server: with OAuth through its login, or with its token. */
export type AgentSignIn = "oauth" | "token";

/** The marketplace the Claude Code plugin is installed from, the same for every deployment. */
export const PLUGIN_MARKETPLACE = "LoopBackTools/loopback";

/** What connects an agent to a deployment. */
export interface ConnectCommands {
	/** The deployment's MCP server, over streamable HTTP. */
	readonly mcp: string;
	/**
	 * Adds the MCP server to Claude Code, named loopback, for the person (user scope): sending the
	 * person's agents token, from `LOOPBACK_TOKEN`, where agents sign in with one.
	 */
	readonly addServer: string;
	/** Installs the Claude Code plugin, which holds only hooks and needs no URL or token. */
	readonly installPlugin: string;
	/** Where the deployment tells an agent how to connect itself, then how to use Loopback. */
	readonly llmsTxt: string;
}

/**
 * What connects an agent to the deployment whose edge is served at `edge`, with no trailing slash:
 * the edge's own origin, or a client's `baseUrl`, which a page served from anywhere else names it by.
 */
export const connectCommands = (edge: string, signIn: AgentSignIn): ConnectCommands => {
	const mcp = `${edge}${EDGE_ROUTES.mcp}`;
	const add = `claude mcp add --scope user --transport http loopback ${mcp}`;

	return {
		mcp,
		addServer: signIn === "oauth" ? add : `${add} --header "Authorization: Bearer $LOOPBACK_TOKEN"`,
		installPlugin: `claude plugin install loopback --marketplace ${PLUGIN_MARKETPLACE}`,
		llmsTxt: `${edge}${EDGE_ROUTES.llmsTxt}`,
	};
};
