import type { Reply as ReplyBody } from "@loopbacktools/contract";
import type {
	Ask,
	AskPage,
	Group,
	GroupList,
	PeopleList,
	Snapshot,
	Whoami,
} from "@loopbacktools/contract/schema";
import { Cause, Effect, Exit, Fiber, Stream } from "effect";
import { type ApiError, type LoopbackConfig, make, type Update } from "./client.ts";
import { type InboxState, initialInbox } from "./inbox.ts";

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
	readonly whoami: () => Promise<Whoami>;
	readonly snapshot: () => Promise<Snapshot>;
	/** One ask, addressed to its owner as `LoopbackApi.ask` is. */
	readonly ask: (id: string, owner?: string) => Promise<Ask>;
	/** The inbox's lists, and its search, a page at a time: see `LoopbackApi`. */
	readonly list: (page?: {
		readonly query?: string;
		readonly project?: string;
		readonly open?: boolean;
		readonly before?: string;
		readonly limit?: number;
	}) => Promise<AskPage>;
	readonly reply: (id: string, reply: ReplyBody, owner?: string) => Promise<Ask>;
	/** This person's own snooze of an open ask, until `until`: see `LoopbackApi`. */
	readonly snooze: (id: string, until: string, owner?: string) => Promise<Ask>;
	readonly wake: (id: string, owner?: string) => Promise<Ask>;
	/** This person's own archive of a closed ask: see `LoopbackApi`. */
	readonly archive: (id: string, owner?: string) => Promise<Ask>;
	readonly unarchive: (id: string, owner?: string) => Promise<Ask>;
	readonly file: (uploadId: string, owner?: string) => Promise<Blob>;
	/** How an agent signs in to this deployment's MCP endpoint: see `LoopbackApi`. */
	readonly agentSignIn: () => Promise<"oauth" | "token">;
	readonly inbox: InboxStore;
	/**
	 * Loads the next page of one of the inbox's lists and folds it into `inbox`: see
	 * `AudienceApi.more`.
	 */
	readonly more: (list: "open" | "recent") => Promise<void>;
	/** The workspace's groups: see `AudienceApi.groups`. */
	readonly groups: () => Promise<GroupList>;
	/** Makes, renames, fills and removes a group: see `AudienceApi.createGroup`. */
	readonly createGroup: (name: string) => Promise<Group>;
	readonly renameGroup: (id: string, name: string) => Promise<Group>;
	readonly removeGroup: (id: string) => Promise<void>;
	readonly setMembers: (id: string, members: readonly string[]) => Promise<Group>;
	/** Everyone a group can hold: see `AudienceApi.people`. */
	readonly people: () => Promise<PeopleList>;
	/** Whether Loopback has been updated under this client: see `Update`. */
	readonly update: Store<Update>;
}

/** Runs a call, rejecting with the `ApiError` itself so callers can match on it. */
const settle = async <A>(effect: Effect.Effect<A, ApiError>): Promise<A> => {
	const exit = await Effect.runPromiseExit(effect);
	if (Exit.isSuccess(exit)) return exit.value;
	throw Cause.squash(exit.cause);
};

/** A stream followed while anything listens, starting over from `initial` each time it is followed anew. */
const storeOf = <A>(stream: Stream.Stream<A>, initial: A): Store<A> => {
	const listeners = new Set<() => void>();
	let state = initial;
	let following: Fiber.Fiber<void> | undefined;
	return {
		subscribe: (listener) => {
			listeners.add(listener);
			following ??= Effect.runFork(
				stream.pipe(
					Stream.runForEach((next) =>
						Effect.sync(() => {
							state = next;
							for (const notify of listeners) notify();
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
		whoami: () => settle(api.whoami),
		snapshot: () => settle(api.snapshot),
		ask: (id, owner) => settle(api.ask(id, owner)),
		list: (page) => settle(api.list(page)),
		reply: (id, reply, owner) => settle(api.reply(id, reply, owner)),
		snooze: (id, until, owner) => settle(api.snooze(id, until, owner)),
		wake: (id, owner) => settle(api.wake(id, owner)),
		archive: (id, owner) => settle(api.archive(id, owner)),
		unarchive: (id, owner) => settle(api.unarchive(id, owner)),
		file: (uploadId, owner) => settle(api.file(uploadId, owner)),
		agentSignIn: () => settle(api.agentSignIn),
		inbox,
		more: (list) => settle(api.more(list)),
		groups: () => settle(api.groups),
		createGroup: (name) => settle(api.createGroup(name)),
		renameGroup: (id, name) => settle(api.renameGroup(id, name)),
		removeGroup: (id) => settle(api.removeGroup(id)),
		setMembers: (id, members) => settle(api.setMembers(id, members)),
		people: () => settle(api.people),
		update,
	};
};
