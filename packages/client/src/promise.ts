import type {
	AgentSignIn,
	AskRef,
	Audience,
	List,
	Reply as ReplyBody,
	SettingsChange,
} from "@loopbacktools/contract";
import type {
	Ask,
	AskPage,
	Group,
	GroupList,
	PeopleList,
	PersonSettings,
	Snapshot,
	Whoami,
} from "@loopbacktools/contract/schema";
import { Cause, Effect, Exit, Fiber, Stream } from "effect";
import { make } from "./client.ts";
import type { ApiError } from "./errors.ts";
import type { LoopbackApi, LoopbackConfig, Update } from "./client.ts";
import { initialInbox } from "./inbox.ts";
import type { InboxState } from "./inbox.ts";

/** A value kept live as an external store: the shape React's `useSyncExternalStore` takes, and any other framework can. */
export interface Store<A> {
	/** Starts following the value with the first listener and stops after the last leaves. */
	readonly subscribe: (listener: () => void) => () => void;
	/** The current value. The same object until something changes. */
	readonly getSnapshot: () => A;
}

/** The inbox as an external store. */
export type InboxStore = Store<InboxState>;

/** The Loopback client for code that does not use Effect: every call is a promise. */
export interface LoopbackPromiseClient {
	/** Where Loopback is served, without a trailing slash: see `LoopbackApi.baseUrl`. */
	readonly baseUrl: string;
	readonly whoami: () => Promise<Whoami>;
	readonly snapshot: () => Promise<Snapshot>;
	/** One ask, named by its owner and id as `LoopbackApi.ask` names it: the ask, or a link's. */
	readonly ask: (ref: AskRef) => Promise<Ask>;
	/** The inbox's lists, and its search, a page at a time: see `LoopbackApi`. */
	readonly list: (page?: {
		readonly query?: string;
		readonly project?: string;
		readonly open?: boolean;
		readonly before?: string;
		readonly limit?: number;
	}) => Promise<AskPage>;
	readonly reply: (ref: AskRef, reply: ReplyBody) => Promise<Ask>;
	/** This person's own snooze of an open ask, until `until`: see `LoopbackApi`. */
	readonly snooze: (ref: AskRef, until: string) => Promise<Ask>;
	readonly wake: (ref: AskRef) => Promise<Ask>;
	/** This person's own archive of a closed ask: see `LoopbackApi`. */
	readonly archive: (ref: AskRef) => Promise<Ask>;
	readonly unarchive: (ref: AskRef) => Promise<Ask>;
	/** An upload, from the store of `shownBy`, an ask that shows it: see `LoopbackApi`. */
	readonly file: (uploadId: string, shownBy: AskRef) => Promise<Blob>;
	/** How an agent signs in to this deployment's MCP endpoint: see `LoopbackApi`. */
	readonly agentSignIn: () => Promise<AgentSignIn>;
	readonly inbox: InboxStore;
	/**
	 * Loads the next page of one of the inbox's lists and folds it into `inbox`: see
	 * `LoopbackApi.more`.
	 */
	readonly more: (list: List) => Promise<void>;
	/** The person's own settings: see `LoopbackApi.settings`. */
	readonly settings: () => Promise<PersonSettings>;
	/** Changes the person's own settings: see `LoopbackApi.changeSettings`. */
	readonly changeSettings: (change: SettingsChange) => Promise<PersonSettings>;
	/** The workspace's groups: see `LoopbackApi.groups`. */
	readonly groups: () => Promise<GroupList>;
	/** Makes, renames, fills and removes a group: see `LoopbackApi.createGroup`. */
	readonly createGroup: (name: string) => Promise<Group>;
	readonly renameGroup: (id: string, name: string) => Promise<Group>;
	readonly removeGroup: (id: string) => Promise<void>;
	readonly setMembers: (id: string, members: ReadonlyArray<string>) => Promise<Group>;
	/**
	 * The workspace's people, with an email where the deployment gives one: see
	 * `LoopbackApi.people`.
	 */
	readonly people: () => Promise<PeopleList>;
	/** Shares one of this person's own asks: see `LoopbackApi.setAudience`. */
	readonly setAudience: (ref: AskRef, audience: Audience) => Promise<Ask>;
	/** Whether Loopback has been updated under this client: see `Update`. */
	readonly update: Store<Update>;
	/** Asks the server which code serves it, and folds the answer into `update`: see `LoopbackApi.recheck`. */
	readonly recheck: () => Promise<void>;
	/** Joins a thread's room, named as `ask` names it: see `LoopbackApi.room`. */
	readonly room: LoopbackApi["room"];
}

/** Runs a call, rejecting with the `ApiError` itself so callers can match on it. */
const settle = async <A>(effect: Effect.Effect<A, ApiError>): Promise<A> => {
	const exit = await Effect.runPromiseExit(effect);

	if (Exit.isSuccess(exit)) {
		return exit.value;
	}

	throw Cause.squash(exit.cause);
};

/**
 * A stream followed while anything listens, starting over from `initial` each time it is followed
 * anew. One that fails, as the inbox does on a refusal no wait would change, is followed no more,
 * and its last value stays until the last listener leaves.
 */
const storeOf = <A, E>(stream: Stream.Stream<A, E>, initial: A): Store<A> => {
	const listeners = new Set<() => void>();
	let state = initial;
	let following: Fiber.Fiber<void, E> | undefined;

	return {
		subscribe: (listener) => {
			listeners.add(listener);
			following ??= Effect.runFork(
				stream.pipe(
					Stream.runForEach((next) =>
						Effect.sync(() => {
							state = next;

							for (const notify of listeners) {
								notify();
							}
						}),
					),
				),
			);

			return () => {
				listeners.delete(listener);

				if (listeners.size === 0 && following !== undefined) {
					Effect.runFork(Fiber.interrupt(following));
					following = undefined;
					state = initial;
				}
			};
		},
		getSnapshot: () => state,
	};
};

export const createLoopbackClient = (config: LoopbackConfig): LoopbackPromiseClient => {
	const api = make(config);
	const inbox = storeOf(api.inbox, initialInbox);
	const update = storeOf(api.update, "none");

	return {
		baseUrl: api.baseUrl,
		whoami: () => settle(api.whoami),
		snapshot: () => settle(api.snapshot),
		ask: (ref) => settle(api.ask(ref)),
		list: (page) => settle(api.list(page)),
		reply: (ref, reply) => settle(api.reply(ref, reply)),
		snooze: (ref, until) => settle(api.snooze(ref, until)),
		wake: (ref) => settle(api.wake(ref)),
		archive: (ref) => settle(api.archive(ref)),
		unarchive: (ref) => settle(api.unarchive(ref)),
		file: (uploadId, shownBy) => settle(api.file(uploadId, shownBy)),
		agentSignIn: () => settle(api.agentSignIn),
		inbox,
		more: (list) => settle(api.more(list)),
		settings: () => settle(api.settings),
		changeSettings: (change) => settle(api.changeSettings(change)),
		groups: () => settle(api.groups),
		createGroup: (name) => settle(api.createGroup(name)),
		renameGroup: (id, name) => settle(api.renameGroup(id, name)),
		removeGroup: (id) => settle(api.removeGroup(id)),
		setMembers: (id, members) => settle(api.setMembers(id, members)),
		people: () => settle(api.people),
		setAudience: (ref, audience) => settle(api.setAudience(ref, audience)),
		update,
		recheck: () => settle(api.recheck),
		room: api.room,
	};
};
