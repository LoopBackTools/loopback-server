import { CLAUDE_CODE } from "./claude-code.ts";
import { CODEX } from "./codex.ts";
import { atLeast } from "./profile.ts";
import type { ClientProfile, RequestMeta } from "./profile.ts";

export type { ClientProfile, RequestMeta } from "./profile.ts";

/** Every client the server has a profile for. A client is served on purpose, by adding its profile. */
export const CLIENTS: ReadonlyArray<ClientProfile> = [CLAUDE_CODE, CODEX];

/**
 * The profile of the client a hook's call names (`client`): Claude Code's for a call naming none, as
 * the released Claude Code plugin's calls name none; none for a name the server has no profile for,
 * which is refused (`unknownClient`), never served as another client is.
 */
export const profileOf = (name: string | undefined): ClientProfile | undefined =>
	name === undefined ? CLAUDE_CODE : CLIENTS.find((profile) => profile.name === name);

/**
 * Why a call naming a client with no profile is refused: clearly, so whoever builds that client's
 * plugin sees it at once, rather than a half-served client shipping unnoticed.
 */
export const unknownClient = (name: string) =>
	({
		code: "plugin.client_unsupported",
		message: `Loopback has no profile for the client "${name}", so it can't serve its plugin's hooks. It serves ${CLIENTS.map(
			(profile) => `"${profile.name}"`,
		).join(" and ")}.`,
	}) as const;

/**
 * The client a request's user-agent names, with its version, where a client names itself in every
 * request's: a listing of tools names no client otherwise.
 */
export const recognised = (
	userAgent: string | undefined,
): { readonly profile: ClientProfile; readonly version: string } | undefined => {
	for (const profile of CLIENTS) {
		const version = profile.versionOf(userAgent, {});

		if (version !== undefined) {
			return { profile, version };
		}
	}

	return undefined;
};

/**
 * Whether a call of `profile`'s client gets a box in its own terminal: from the least version whose
 * box is tested (`ClientProfile.box`), as its request says it.
 */
export const boxes = (
	profile: ClientProfile,
	userAgent: string | undefined,
	meta: RequestMeta,
): boolean => profile.box !== undefined && atLeast(profile.versionOf(userAgent, meta), profile.box);
