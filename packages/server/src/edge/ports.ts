import type { Actor } from "@loopbacktools/contract";
import { Data, type Effect } from "effect";
import type { CoreRpc } from "../rpc.ts";
import type { Budgets } from "./budgets.ts";

/**
 * Where a request opens: its workspace, which names the core that holds it, the space in that core,
 * and who is acting. A gate establishes all three, and the core trusts them.
 */
export interface Access {
	readonly workspace: string;
	readonly space: string;
	readonly actor: Actor;
}

/**
 * A caller the gate let in, and when the credential that let them in runs out, in ms since the epoch.
 * A call answers before then, so a call that waits never outlives its credential: the next one is
 * checked again, against whatever the login then says of the caller.
 */
export interface Admitted {
	readonly access: Access;
	/** `Infinity` for a credential without `exp`. */
	readonly expiresAt: number;
}

/** A request the gate turned away, with the reason its caller is told. */
export class Unauthorized extends Data.TaggedError("Unauthorized")<{ readonly reason: string }> {}

/** Decides who a request is from. A deployment's gate is a port: the edge asks, and never learns how. */
export interface Gate {
	readonly authenticate: (request: Request) => Effect.Effect<Admitted, Unauthorized>;
	/**
	 * The OAuth authorization servers that issue the credentials this gate accepts, which MCP clients
	 * discover through protected resource metadata (RFC 9728). None when the gate has none.
	 */
	readonly authorizationServers: Effect.Effect<ReadonlyArray<string>>;
}

/** Finds the core that holds a workspace. */
export interface Cores {
	readonly of: (workspace: string) => CoreRpc;
}

/**
 * A deployment's last word on a caller the gate let in, before the request is served: a response
 * turns the request away with it, and `undefined` lets it through.
 */
export type Admit = (admitted: Admitted, request: Request) => Promise<Response | undefined>;

/** What a request offers a deployment that meters it: a way to do work after the answer, and its id. */
export interface RequestScope {
	readonly waitUntil: (promise: Promise<unknown>) => void;
	readonly requestId: string;
}

/** Wraps a core in whatever a deployment records of the calls made through it. */
export type Meter = (core: CoreRpc, scope: RequestScope) => CoreRpc;

/** An inbox a link opens: the space, or one of its asks. */
export interface InboxLink {
	readonly origin: string;
	readonly workspace: string;
	readonly space: string;
	readonly askId?: string;
}

/** Where a person finds their inbox, as the links an agent hands them. */
export interface Inbox {
	readonly url: (link: InboxLink) => string;
}

/** The inbox `@loopbacktools/app` serves: `/w/<space>`, and `/w/<space>/asks/<askId>` for an ask. */
export const APP_INBOX: Inbox = {
	url: ({ origin, space, askId }) =>
		`${origin}/w/${encodeURIComponent(space)}${askId === undefined ? "" : `/asks/${encodeURIComponent(askId)}`}`,
};

/** What every deployment's environment carries. */
export interface EdgeEnv {
	readonly CF_VERSION_METADATA?: WorkerVersionMetadata;
}

/**
 * Everything that differs between deployments of the edge, each read from the environment of a
 * request: who may call, where each workspace's core is, what a plan allows, where the inbox is, and
 * optionally a last check on a caller and a meter on the calls made.
 */
export interface EdgePorts<E extends EdgeEnv> {
	readonly gate: (env: E) => Gate;
	readonly cores: (env: E) => Cores;
	readonly budgets: (env: E) => Budgets;
	readonly inbox: (env: E) => Inbox;
	readonly admit?: (env: E) => Admit;
	readonly meter?: (env: E) => Meter;
}
