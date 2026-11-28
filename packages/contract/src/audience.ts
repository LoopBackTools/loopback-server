import { Option, Schema } from "effect";
import type { Audience, Permissions, Reply, Role } from "./generated/requests.gen.ts";

/**
 * Who may do what with an ask, one rule for every part of a deployment: the core refuses every move
 * by it, and stamps every ask it serves with what its reader may do (`Ask.permissions`), which a
 * front end draws its buttons by, so the two cannot disagree.
 */

/** Who is reading: their id and the ids of the groups they are in. */
export interface Me {
	readonly id: string;
	readonly groups: ReadonlyArray<string>;
}

/**
 * What a rule about who may do what reads of an ask: whose it is, who it is shared with, and whether
 * a hook opened it.
 */
export interface Shareable {
	/** The person whose store holds it. */
	readonly owner: string;
	/** Who it is shared with beyond its owner. */
	readonly audience: Audience;
	/**
	 * Whether one of the Loopback plugin's hooks opened it: a permission prompt, or a plan's review.
	 * The store that holds it knows, as a front end may not: a prompt too large to carry its tool call
	 * opens without `permission`. A front end reads what it may do from `Ask.permissions`.
	 */
	readonly hook: boolean;
	/**
	 * Whether no agent hears what is asked back on it: an update telling the person of a call Claude
	 * Code's auto mode blocked, which no agent follows. The store that holds it knows, as a front end
	 * may not. Left out, an agent hears it.
	 */
	readonly unheard?: boolean;
}

/** An audience of no one: an ask only its owner sees, as every ask is when it opens. */
export const UNSHARED: Audience = { workspace: false, groups: [], canDecide: false };

/** The people an audience names, none when it leaves `people` out: the one way to read them. */
export const peopleOf = (audience: Audience): ReadonlyArray<string> => audience.people ?? [];

/** The principal everyone in a workspace holds. */
export const EVERYONE = "w";

/** The principal a group's members hold. */
export const groupPrincipal = (groupId: string) => `g:${groupId}`;

/** The principal a person holds, and no one else. */
export const personPrincipal = (personId: string) => `u:${personId}`;

/**
 * What a person may do with an ask. No one may ask back on one no agent hears (`unheard`), its asker
 * included. Otherwise the asker may do anything. Anyone it is shared with, by workspace, group or
 * name, may see it and ask back, and give a final answer only when its audience says `canDecide`;
 * they may never dismiss or share it. An ask a hook opened is theirs only to see: only the person
 * answers what their own Claude Code runs, and how it works next, and no one else's words reach it.
 */
export const permissionsOf = (ask: Shareable, me: Me): Permissions => {
	const { owner, audience, hook, unheard = false } = ask;

	if (owner === me.id) {
		return { see: true, askBack: !unheard, decide: true, dismiss: true, share: true };
	}

	const sees =
		audience.workspace ||
		audience.groups.some((group) => me.groups.includes(group)) ||
		peopleOf(audience).includes(me.id);

	return {
		see: sees,
		askBack: sees && !hook && !unheard,
		decide: sees && audience.canDecide && !hook,
		dismiss: false,
		share: false,
	};
};

/** The principals an ask is held under: those who see it are exactly those who hold one of them. */
export const principalsOf = (ask: Pick<Shareable, "owner" | "audience">): ReadonlyArray<string> => {
	const { owner, audience } = ask;

	return [
		personPrincipal(owner),
		...(audience.workspace ? [EVERYONE] : []),
		...audience.groups.map(groupPrincipal),
		...peopleOf(audience).map(personPrincipal),
	];
};

/** The principals a reader holds: themselves, the workspace and each group they are in. */
export const readerPrincipals = (me: Me): ReadonlyArray<string> => [
	personPrincipal(me.id),
	EVERYONE,
	...me.groups.map(groupPrincipal),
];

/**
 * The permission a reply needs: asking back needs `askBack`, unless it carries edited diagrams, which
 * is a say in the work and needs `decide`; dismissing needs `dismiss`, and every other outcome is a
 * final answer and needs `decide`.
 */
export const neededFor = (reply: Reply): "askBack" | "decide" | "dismiss" => {
	switch (reply.outcome) {
		case "follow_up":
			return (reply.diagrams?.length ?? 0) > 0 ? "decide" : "askBack";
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
 * An ask as named outside the store that holds it: its owner and its id. An ask's id is unique only
 * within its store, so two people's asks can share one. An `Ask` is one.
 */
export interface AskRef {
	readonly id: string;
	readonly owner: string;
}

/**
 * One string per ask across a workspace's stores, for keying a map or a set of asks: its owner and
 * its id, as a JSON array, so no owner and id run together into another's.
 */
export const askKey = (ref: AskRef): string => JSON.stringify([ref.owner, ref.id]);

/** A key as `askKey` writes it: the JSON of an ask's owner and id, in that order. */
const decodeKey = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])),
);

/** The ask a key names (`askKey`), or `undefined` for a string `askKey` could not have written. */
export const refOfKey = (key: string): AskRef | undefined =>
	Option.getOrUndefined(Option.map(decodeKey(key), ([owner, id]) => ({ id, owner })));

/** Whether a role may create, change and remove a workspace's groups. */
export const mayManageGroups = (role: Role): boolean => role !== "member";
