import type { Audience, Reply, Role } from "./generated/requests.gen.ts";

/**
 * Who may do what with an ask, one rule for every part of a deployment: the core refuses by it and
 * a frontend draws its buttons by it, so the two cannot disagree.
 */

/** Who is reading: their id and the ids of the groups they are in. */
export interface Me {
	readonly id: string;
	readonly groups: readonly string[];
}

/** What a rule about who may do what reads of an ask: whose it is and who it is shared with. */
export interface Shareable {
	/** The person whose store holds it; absent on an ask from before audiences. */
	readonly owner?: string | null | undefined;
	/** Who it is shared with beyond its owner; absent on an ask from before audiences. */
	readonly audience?: Audience | null | undefined;
}

/** What one person may do with one ask. */
export interface Permissions {
	readonly see: boolean;
	/** Ask a question before deciding. */
	readonly askBack: boolean;
	/** Give a final answer. */
	readonly decide: boolean;
	readonly dismiss: boolean;
	/** Change who the ask is shared with. */
	readonly share: boolean;
}

/** An audience of no one: an ask only its owner sees. */
export const UNSHARED: Audience = { workspace: false, groups: [], canDecide: false };

/** The principal everyone in a workspace holds. */
export const EVERYONE = "w";

/** The principal a group's members hold. */
export const groupPrincipal = (groupId: string) => `g:${groupId}`;

/** The principal a person holds, and no one else. */
export const personPrincipal = (personId: string) => `u:${personId}`;

/**
 * What a person may do with an ask. The asker may do anything. Anyone it is shared with may see it
 * and ask back, and give a final answer only when its audience says `canDecide`; they may never
 * dismiss or share it. An ask with an owner and no audience is shared with no one. Only an ask
 * from before audiences, which has no recorded asker, is everyone's to see and reply to and no
 * one's to share.
 */
export const permissionsOf = (ask: Shareable, me: Me): Permissions => {
	const { owner, audience } = ask;
	if (owner === me.id) {
		return { see: true, askBack: true, decide: true, dismiss: true, share: true };
	}
	if (owner === undefined || owner === null) {
		return { see: true, askBack: true, decide: true, dismiss: true, share: false };
	}
	const { workspace, groups } = audience ?? UNSHARED;
	const sees = workspace || groups.some((group) => me.groups.includes(group));
	return {
		see: sees,
		askBack: sees,
		decide: sees && (audience ?? UNSHARED).canDecide,
		dismiss: false,
		share: false,
	};
};

/**
 * The principals an ask is held under: those who see it are exactly those who hold one of them. An
 * ask with an owner and no audience is its owner's alone; one with no owner, from before audiences,
 * is everyone's.
 */
export const principalsOf = (ask: Shareable): readonly string[] => {
	const { owner, audience } = ask;
	if (owner === undefined || owner === null) return [EVERYONE];
	if (audience === undefined || audience === null) return [personPrincipal(owner)];
	return [
		personPrincipal(owner),
		...(audience.workspace ? [EVERYONE] : []),
		...audience.groups.map(groupPrincipal),
	];
};

/** The principals a reader holds: themselves, the workspace and each group they are in. */
export const readerPrincipals = (me: Me): readonly string[] => [
	personPrincipal(me.id),
	EVERYONE,
	...me.groups.map(groupPrincipal),
];

/**
 * The permission a reply needs: asking back needs `askBack`, dismissing needs `dismiss`, and every
 * other outcome is a final answer and needs `decide`.
 */
export const neededFor = (reply: Reply): "askBack" | "decide" | "dismiss" => {
	switch (reply.outcome) {
		case "follow_up":
			return "askBack";
		case "dismissed":
			return "dismiss";
		default:
			return "decide";
	}
};

/** Whether a person with these permissions may give this reply: the one it needs (`neededFor`). */
export const allows = (permissions: Permissions, reply: Reply): boolean =>
	permissions[neededFor(reply)];

/**
 * An ask as named outside the store that holds it: its id, and its owner when it has one. An ask's
 * id is unique only within its store, so two people's asks can share one; an ask from before
 * audiences, in the workspace's store, has no owner. An `Ask` is one.
 */
export interface AskRef {
	readonly id: string;
	readonly owner?: string | undefined;
}

/**
 * One string per ask across a workspace's stores, for keying a map or a set of asks: its owner, or
 * none, and its id, as a JSON array, so no owner and id run together into another's.
 */
export const askKey = (ref: AskRef): string => JSON.stringify([ref.owner ?? null, ref.id]);

/** Whether a role may create, change and remove a workspace's groups. */
export const mayManageGroups = (role: Role): boolean => role !== "member";
