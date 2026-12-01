import { EDGE_ROUTES } from "./paths.ts";

/**
 * How an agent is connected to a deployment, one writer for every part of it: the commands the
 * deployment's `/llms.txt` gives an agent and the inbox's page on connecting one shows the person,
 * each from where the edge is served, so neither names another origin than the one serving them.
 */

/** How agents sign in to a deployment's MCP server: with OAuth through its login, or with its token. */
export type AgentSignIn = "oauth" | "token";

/** The marketplace the Claude Code plugin is installed from, the same for every deployment. */
export const PLUGIN_MARKETPLACE = "LoopBackTools/claude-plugin";

/**
 * The MCP server the Claude Code plugin connects to unless it is installed with another: Loopback's
 * hosted one. The plugin holds the server, as `loopback`, and takes another as its `mcp_url` option.
 */
export const PLUGIN_MCP_URL = "https://app.loopback.tools/mcp";

/**
 * The plugin's MCP server as Claude Code names a plugin's server, `plugin:<plugin>:<server>`: where
 * the person signs in to it, in `/mcp`. Its tools are `mcp__plugin_loopback_loopback__*`.
 */
export const PLUGIN_SERVER = "plugin:loopback:loopback";

/**
 * What connects an agent to a deployment, for the way its agents sign in. The plugin is the one
 * install where they sign in with OAuth: it holds Loopback's MCP server, which then needs only the
 * person's sign-in. Where they send a token it can't connect, as its server signs in with OAuth only
 * (Claude Code turns OAuth off for a server whose config holds an `Authorization` header), so the
 * MCP server is added on its own, with the token.
 */
export type ConnectCommands =
	| {
			readonly signIn: "oauth";
			/** The deployment's MCP server, over streamable HTTP. */
			readonly mcp: string;
			/**
			 * Installs the Claude Code plugin, for the person (user scope), pointed at the deployment's
			 * MCP server: named only where it isn't the plugin's own (`PLUGIN_MCP_URL`).
			 */
			readonly installPlugin: string;
			/** The plugin's server, which the person signs in to in `/mcp` (`PLUGIN_SERVER`). */
			readonly server: string;
			/** Where the deployment tells an agent how to connect itself, then how to use Loopback. */
			readonly llmsTxt: string;
	  }
	| {
			readonly signIn: "token";
			/** The deployment's MCP server, over streamable HTTP. */
			readonly mcp: string;
			/**
			 * Adds the MCP server to Claude Code, named loopback, for the person (user scope), sending
			 * the person's agents token from `LOOPBACK_TOKEN`.
			 */
			readonly addServer: string;
			/** Where the deployment tells an agent how to connect itself, then how to use Loopback. */
			readonly llmsTxt: string;
	  };

/**
 * What connects an agent to the deployment whose edge is served at `edge`, with no trailing slash:
 * the edge's own origin, or a client's `baseUrl`, which a page served from anywhere else names it by.
 */
export const connectCommands = (edge: string, signIn: AgentSignIn): ConnectCommands => {
	const mcp = `${edge}${EDGE_ROUTES.mcp}`;
	const llmsTxt = `${edge}${EDGE_ROUTES.llmsTxt}`;

	if (signIn === "token") {
		return {
			signIn,
			mcp,
			addServer: `claude mcp add --scope user --transport http loopback ${mcp} --header "Authorization: Bearer $LOOPBACK_TOKEN"`,
			llmsTxt,
		};
	}

	const install = `claude plugin install loopback --marketplace ${PLUGIN_MARKETPLACE}`;

	return {
		signIn,
		mcp,
		installPlugin: mcp === PLUGIN_MCP_URL ? install : `${install} --config mcp_url=${mcp}`,
		server: PLUGIN_SERVER,
		llmsTxt,
	};
};
