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

/** The marketplace the Codex plugin is installed from, the same for every deployment. */
const CODEX_MARKETPLACE = "LoopBackTools/codex-plugin";

/**
 * The MCP server each plugin holds, as `loopback`: Loopback's hosted one. The Claude Code plugin takes
 * another as its `mcp_url` option. The Codex plugin can't, as Codex has no such options, but a server
 * of the person's own by the same name takes the place of the plugin's.
 */
export const PLUGIN_MCP_URL = "https://app.loopback.tools/mcp";

/**
 * The plugin's MCP server as Claude Code names a plugin's server, `plugin:<plugin>:<server>`: where
 * the person signs in to it, in `/mcp`. Its tools are `mcp__plugin_loopback_loopback__*`.
 */
export const PLUGIN_SERVER = "plugin:loopback:loopback";

/** What installs the Codex plugin, for the person: two commands, a line each. */
interface CodexPlugin {
	/** Adds the plugin's marketplace, then installs the plugin from it. */
	readonly installPlugin: string;
}

/**
 * What connects an agent to a deployment, for the way its agents sign in. Claude Code's plugin is its
 * one install where they sign in with OAuth: it holds Loopback's MCP server, which then needs only the
 * person's sign-in. Where they send a token it can't connect, as its server signs in with OAuth only
 * (Claude Code turns OAuth off for a server whose config holds an `Authorization` header), so the
 * MCP server is added on its own, with the token. Codex's plugin (`codex`) works with either: its
 * hooks call whichever server is named `loopback`, the person's own too (Codex 0.173.0, measured).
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
			/** The same for Codex. */
			readonly codex: CodexPlugin & {
				/**
				 * The deployment's MCP server as a table of the person's `~/.codex/config.toml`, in place of
				 * the plugin's. Absent where the deployment's is the plugin's own (`PLUGIN_MCP_URL`), as the
				 * table would only take the plugin's settings away.
				 */
				readonly config?: string;
				/** Signs the person in to the server, in their browser. */
				readonly signIn: string;
			};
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
			/** What connects Codex, whose plugin works with a token too. */
			readonly codex: CodexPlugin & {
				/**
				 * The deployment's MCP server as a table of the person's `~/.codex/config.toml`, in place of
				 * the plugin's, sending the person's agents token from `LOOPBACK_TOKEN`.
				 */
				readonly config: string;
			};
			/** Where the deployment tells an agent how to connect itself, then how to use Loopback. */
			readonly llmsTxt: string;
	  };

const CODEX_PLUGIN: CodexPlugin = {
	installPlugin: `codex plugin marketplace add ${CODEX_MARKETPLACE}\ncodex plugin add loopback@loopback`,
};

/**
 * The MCP server at `mcp` as a table of Codex's config, with the settings the plugin gives its own: an
 * hour to reply in, where Codex gives a call five minutes, and its tools run without asking. `auth` is
 * the line that sends a token, where one is sent.
 */
const codexServer = (mcp: string, ...auth: ReadonlyArray<string>): string =>
	[
		"[mcp_servers.loopback]",
		`url = "${mcp}"`,
		...auth,
		"tool_timeout_sec = 3600",
		'default_tools_approval_mode = "approve"',
	].join("\n");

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
			codex: {
				...CODEX_PLUGIN,
				config: codexServer(mcp, 'bearer_token_env_var = "LOOPBACK_TOKEN"'),
			},
			llmsTxt,
		};
	}

	const install = `claude plugin install loopback --marketplace ${PLUGIN_MARKETPLACE}`;
	const codex = { ...CODEX_PLUGIN, signIn: "codex mcp login loopback" };
	const connected = { signIn, mcp, server: PLUGIN_SERVER, llmsTxt };

	return mcp === PLUGIN_MCP_URL
		? { ...connected, installPlugin: install, codex }
		: {
				...connected,
				installPlugin: `${install} --config mcp_url=${mcp}`,
				codex: { ...codex, config: codexServer(mcp) },
			};
};
