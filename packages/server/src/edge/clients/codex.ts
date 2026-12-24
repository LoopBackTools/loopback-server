import type { ConnectCommands } from "@loopbacktools/contract";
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

/** A fenced block of `text`, in the language `as`. */
const block = (as: "sh" | "toml", text: string) => `\`\`\`${as}\n${text}\n\`\`\``;

/**
 * Codex's config with the deployment's own MCP server in it, in place of the plugin's, or, where the
 * deployment is the one the plugin connects to, no server of the person's own.
 */
const serverOf = (config: string | undefined): string =>
	config === undefined
		? `If the person added Loopback's MCP server themselves before, as loopback, remove it first, as Codex uses it in place of the plugin's, without the plugin's settings:

${block("sh", "codex mcp remove loopback")}`
		: `The plugin's MCP server is hosted Loopback's, and Codex has no setting for another, so this deployment's goes into the person's ~/.codex/config.toml under the same name, and Codex uses it in place of the plugin's. If a [mcp_servers.loopback] is there already, this one replaces it, with any table below it ([mcp_servers.loopback.…]).

${block("toml", config)}

The person has an hour to reply then, where Codex would give up on a call after five minutes. The last line lets every tool of Loopback's run without a prompt in Codex: tell the person so, and leave it out if they would rather be asked.`;

/** How the person's Codex signs in: with their login, or with the agents token. */
const signInOf = (commands: ConnectCommands): string =>
	commands.signIn === "oauth"
		? `Then the person signs in, in their browser. Signing in is theirs to do: you cannot do it for them. On a machine with no browser add --no-browser, and Codex prints the address to open. If their login has several workspaces, they pick the one you ask in.

${block("sh", commands.codex.signIn)}`
		: "Codex reads the person's agents token from LOOPBACK_TOKEN, so it has to be set where they start Codex. Ask them for it if you need it, and never write it into config.toml, the repository or a file of the project. Their inbox has a token of its own, which alone answers an ask: you never need it. There is nothing to sign in to here: where Loopback's tools are missing, the token wasn't set, and codex mcp login won't help.";

/**
 * How an agent connects Codex to a deployment: its plugin, whichever way the deployment's agents sign
 * in, with the deployment's MCP server beside it where that isn't the plugin's own.
 */
const connect = (
	commands: ConnectCommands,
): string => `Install the Loopback plugin for Codex, for the person. It holds Loopback's MCP server, and hooks that bring your questions and Codex's permission prompts to Loopback, without the person having to ask for it. It takes effect in sessions started afterwards.

${block("sh", commands.codex.installPlugin)}

${serverOf(commands.codex.config)}

${signInOf(commands)}

As Codex next starts it says "Hooks need review", and the person chooses "Trust all and continue", or reviews them first. That is theirs to do too: until then the plugin's tools work, and its hooks don't run. The hooks need node and git.

As a session starts the plugin tells you to ask through Loopback and names the project; Codex's own question tool is turned to Loopback; and a turn that ends with a question in the conversation is sent back once, to ask it through Loopback. Plans stay in Codex.`;

/**
 * Codex, through the Loopback plugin for it. Its permission hook makes one call, held inside Codex's
 * own limit on a hook and on a tool call, 3600 s, with room to answer, and with a box in its terminal
 * beside it from the version whose box is tested by Codex's plugin, 0.173.0 (real Codex, measured).
 * Codex keeps the box on screen until the call is answered, so a call nobody answered is denied, never
 * handed back to its own prompt, where a key meant for the box would land. Its hooks call a tool
 * hidden from its model, so its model is shown none of the plugin's.
 */
export const CODEX: ClientProfile = {
	name: "codex",
	title: "Codex",
	holdsOnce: { holdMs: 3_490_000 },
	box: "0.173.0",
	versionOf,
	hooksCallHidden: true,
	connect,
};
