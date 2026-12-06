import { REVISION } from "@loopbacktools/contract/schema";
import { Effect, Layer, Option } from "effect";
import type { AskEvents } from "../domain/events.ts";
import { SpaceErasing } from "../domain/errors.ts";
import type { AlarmJob } from "./alarm.ts";
import { outboxJob } from "./events.ts";
import { goneJob } from "./gone.ts";
import { hooksJob } from "./hooks.ts";
import type { StoreName } from "./names.ts";
import { Store, admitHook, forgetHook, jobsHook, readyHook, runInStore } from "./object.ts";
import type { Runs, Space } from "./object.ts";
import { page } from "./operations.ts";
import { IdentityStore, OutboxStore, RelayStore } from "./outbox-store.ts";
import { pausedOwn } from "./paused-feed.ts";
import { PauseStore } from "./pauses.ts";
import { relayJob } from "./relay.ts";
import type { Room } from "./room.ts";
import { admitRoom, finishEveryRoom, roomName, Rooms, roomsJob } from "./rooms.ts";
import type { Facets } from "./rooms.ts";
import { SessionProjects } from "./sessions.ts";
import { buildOf } from "../../restart.ts";
import { locationOf, personRef, spaceClient, storeStub } from "./rpc.ts";
import type { CallEnvelope } from "./rpc.ts";
import { Workspace } from "./services.ts";
import type { Waiting } from "./services.ts";
import { AskStore, MarkStore, UploadStore } from "./store.ts";
import { personOperations } from "./tables.ts";
import { Waits } from "./waits.ts";

/** Whose store this is, as far as the store knows on this wake: its workspace and person. */
interface Known {
	name: Required<StoreName> | undefined;
}

/**
 * How a person's store reaches its workspace's store: by the workspace's name, made at the
 * deployment's location, called as this code, reading as the store's person. It registers the
 * person, and relays the asks they share.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the env the published stores take as unknown, handed on as it came: a narrower type here takes an assertion, or a check that would refuse an env the stores read today
const workspaceOf = (ctx: DurableObjectState, env: unknown, known: Known) => {
	/** The workspace's store, as this store reaches it once it knows its name. */
	const workspace = Effect.suspend(() => {
		const name = known.name;

		if (name === undefined) {
			return Effect.die(new Error("A person's store reached its workspace before it knew it."));
		}

		// SAFETY: a deployment's Worker exports the workspace's store as Space, as the core's does,
		// and the runtime binds each Durable Object class a Worker exports in its ctx.exports.
		const namespace = (ctx.exports as { readonly Space: DurableObjectNamespace<Space> }).Space;

		const envelope: CallEnvelope = {
			revision: REVISION,
			build: buildOf(env),
			reader: { id: name.person, groups: [] },
			store: { space: name.space },
		};

		return Effect.succeed(
			spaceClient(() => storeStub(namespace, name.space, locationOf(env)), envelope),
		);
	});

	return Layer.succeed(
		Workspace,
		Workspace.of({
			register: (person) => Effect.flatMap(workspace, (space) => space.register(person)),
			applyShares: (person, asks) =>
				Effect.flatMap(workspace, (space) => space.applyShares(person, asks)),
		}),
	);
};

/**
 * The Worker's `Room` class, which each of a person's store's threads' rooms is made of, as the
 * runtime binds every Durable Object class a Worker exports. A Worker that exports none can make no
 * room: that is thrown, saying so, as a room is first made.
 */
const roomClassOf = (ctx: DurableObjectState): LoopbackDurableObjectClass<Room> => {
	// SAFETY: a deployment's Worker exports the room's class as Room, as the core's does, and the
	// runtime binds each Durable Object class a Worker exports in its ctx.exports, or none for one it
	// doesn't export.
	const { Room: room } = ctx.exports as { readonly Room?: LoopbackDurableObjectClass<Room> };

	if (room === undefined) {
		throw new Error("This Worker exports no Room class, which a thread's room is made of.");
	}

	return room;
};

/**
 * How a person's store reaches its threads' rooms: each a facet of it, named by its thread, of the
 * Worker's `Room` class, which is read as a room is first made, never as the store starts.
 */
const facetsOf = (ctx: DurableObjectState): Facets => ({
	of: (askId) => ctx.facets.get<Room>(roomName(askId), () => ({ class: roomClassOf(ctx) })),
	remove: (askId) => {
		ctx.facets.delete(roomName(askId));
	},
});

/**
 * What only a person's store holds, beyond what every store does: its asks and their threads, its
 * person's marks on them, their uploads, its relay of the asks its person shares to the workspace's
 * store, its outbox to its host's ask-events port, its pauses, the projects of its agents' sessions,
 * the agents waiting on its asks, its threads' rooms, and the workspace's store it reaches. The
 * workspace's store has none of them.
 */
export type PersonServices =
	| AskStore
	| MarkStore
	| UploadStore
	| RelayStore
	| OutboxStore
	| PauseStore
	| SessionProjects
	| Waiting
	| Rooms
	| Workspace;

/**
 * One person's store in one workspace, named `[workspace, person]` (`personName`): the asks their
 * agents raise, with the threads, uploads, waits and inbox sockets on them, and each live thread's
 * room, a facet of the store (`rooms.ts`). Every ask it holds names the person as its owner. Its ref
 * is `p` and its object id.
 *
 * It learns whose store it is from its first call, which names it: it registers itself with the
 * workspace's store, so erasing the workspace erases it, and then records its name, which every
 * later wake reads once. A call naming another store is a defect, and runs nothing.
 *
 * Its host may give it the ask-events port (`events`, which `withAskEvents` passes): then every
 * change to an ask it holds is written to its outbox with the change and handed to the port. Given
 * none, nothing is written. The port travels through the constructor, as no subclass can call a
 * method before `super()`, which builds the store's services.
 */
export class Person extends Store<PersonServices> {
	readonly #known: Known;

	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- published: a deployment's env is the deployment's to type, and its own subclass may pass it on as unknown, which a narrower type here would refuse
	constructor(ctx: DurableObjectState, env: unknown, events?: Layer.Layer<AskEvents>) {
		const known: Known = { name: undefined };
		const waits = new Waits(ctx, buildOf(env));

		const own = Layer.mergeAll(
			AskStore.layer,
			MarkStore.layer,
			UploadStore.layer,
			RelayStore.layer,
			OutboxStore.layer,
			PauseStore.layer,
			SessionProjects.layer,
			waits.layer,
			Rooms.layer(facetsOf(ctx)).pipe(Layer.provide(AskStore.layer)),
			workspaceOf(ctx, env, known),
		);

		super(ctx, env, {
			operations: personOperations,
			layer: events === undefined ? own : Layer.merge(own, events),
			ref: personRef(ctx.id.toString()),
			owner: () => known.name?.person,
			page,
			paused: pausedOwn,
			waits,
			rooms: { admit: admitRoom, erase: finishEveryRoom },
		});
		this.#known = known;
	}

	/**
	 * What its asks need of the alarm: the end of each follow that ran out, written down first as its
	 * agent leaving; the close of each ask on its agent's move whose agent has gone for an hour, once
	 * no call made again could rejoin it; the close of each hook's ask nothing waited on for an hour;
	 * the relay of the asks its person shares to the workspace's store; the outbox to its host's
	 * ask-events port, which hands on the closes before it; and what its threads' rooms are owed, as
	 * a call to one failed (`roomsJob`).
	 */
	protected override [jobsHook](): ReadonlyArray<AlarmJob<Runs<PersonServices>>> {
		return [...super[jobsHook](), goneJob, hooksJob, relayJob, outboxJob, roomsJob];
	}

	/** Reads whose store this is, once a wake, when it has been recorded. */
	protected override [readyHook](): Effect.Effect<void, never, IdentityStore> {
		return Effect.gen({ self: this }, function* () {
			if (this.#known.name !== undefined) {
				return;
			}

			const recorded = yield* (yield* IdentityStore).read;

			if (Option.isSome(recorded) && recorded.value.person !== undefined) {
				this.#known.name = { space: recorded.value.space, person: recorded.value.person };
			}
		});
	}

	/**
	 * Knows whose store this is before any call runs, and refuses one meant for another store. Only a
	 * call that may make it learn (`learns`), its person's own, by name, does so. Any other that
	 * reaches a store that doesn't know whose it is, as it was erased with its person or its
	 * workspace, is refused as `SpaceErasing`, and registers no one: a call by ref, which names no
	 * store and which the by-ref client answers as the upload being gone; an agent's wait, which waits
	 * on an ask such a store can't hold; and the workspace's store's call for an owner.
	 */
	protected override async [admitHook](
		store: CallEnvelope["store"],
		learns: boolean,
	): Promise<void> {
		await this[runInStore](this[readyHook]());

		if (this.#known.name === undefined) {
			if (store === undefined || !learns) {
				throw new SpaceErasing();
			}

			if (store.person === undefined) {
				throw new Error("A person's store is first reached by its name, which says whose it is.");
			}

			await this.#learn({ space: store.space, person: store.person });
		}

		const known = this.#known.name;

		if (store !== undefined && (store.space !== known?.space || store.person !== known.person)) {
			const meant = JSON.stringify(store);
			throw new Error(`A call meant for ${meant} reached the store of ${JSON.stringify(known)}.`);
		}
	}

	/**
	 * Learns whose store this is: registers it with the workspace's store, takes the last word on
	 * whether its asks are paused, which that answers, and then records its name, so
	 * a store that stopped between the two registers again. Nothing else runs meanwhile, and a call
	 * that was waiting finds it learned. While the workspace is being erased, its store refuses the
	 * registration, and this store learns nothing: the call fails, and the next one tries again.
	 */
	async #learn(name: Required<StoreName>): Promise<void> {
		// A throw out of `blockConcurrencyWhile` resets the object, so a refusal is handed out instead.
		const refused = await this.ctx.blockConcurrencyWhile(async () => {
			if (this.#known.name !== undefined) {
				return undefined;
			}

			// The workspace's store is reached by this name.
			this.#known.name = name;

			try {
				await this[runInStore](
					Effect.gen(function* () {
						const word = yield* (yield* Workspace).register(name.person);

						// Before its first call is served, so none lands on a store paused before it was made.
						if (word !== null) {
							yield* (yield* PauseStore).set(word.pause, word.revision);
						}

						yield* (yield* IdentityStore).record(name);
					}),
				);

				return undefined;
			} catch (error) {
				this.#known.name = undefined;

				return { failed: error };
			}
		});

		if (refused !== undefined) {
			throw refused.failed;
		}
	}

	protected override [forgetHook](): void {
		this.#known.name = undefined;
	}
}

/**
 * A person's store whose host gives it the ask-events port: `provide(env)` is the layer that serves
 * it, built from the Worker's own `env`. A deployment exports it as `Person` in place of the core's.
 * The class is `class extends Person { constructor(ctx, env) { super(ctx, env, provide(env)) } }`.
 * `provide` types `env` as its deployment does, `(env: Env) => …`: the core hands it the Worker's
 * `env` as it came.
 */
export const withAskEvents = (provide: (env: never) => Layer.Layer<AskEvents>): typeof Person =>
	class extends Person {
		// oxlint-disable-next-line anti-slop/no-unknown-parameters -- published: a deployment's env is the deployment's to type, and its own subclass may pass it on as unknown, which a narrower type here would refuse
		constructor(ctx: DurableObjectState, env: unknown) {
			// SAFETY: `provide` is the deployment's own, typed by its Env, and the env is the one the
			// platform hands the deployment's class, so it is the deployment's Env.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- published: provide takes the env as never so a deployment's (env: Env) => … is one, and typing it otherwise would change withAskEvents' API
			super(ctx, env, provide(env as never));
		}
	};
