import { REVISION } from "@loopbacktools/contract/schema";
import { Effect, Layer, Option } from "effect";
import { SpaceErasing } from "../domain/errors.ts";
import type { AlarmJob } from "./alarm.ts";
import { outboxJob } from "./events.ts";
import { goneJob } from "./gone.ts";
import { hooksJob } from "./hooks.ts";
import type { StoreName } from "./names.ts";
import {
	admitHook,
	aloneInStore,
	erasingHook,
	forgetHook,
	jobsHook,
	portsLayer,
	readyHook,
	runInStore,
	Store,
} from "./object.ts";
import type { HostPorts, Runs, Space } from "./object.ts";
import { page } from "./operations.ts";
import { JobStreaks } from "./job-streaks.ts";
import { IdentityStore, OutboxStore, RelayStore } from "./outbox-store.ts";
import { pausedOwn } from "./paused-feed.ts";
import { PauseStore } from "./pauses.ts";
import { relayJob } from "./relay.ts";
import type { Room } from "./room.ts";
import {
	admitRoom,
	deleteEveryRoom,
	deleteFinishedRooms,
	roomName,
	Rooms,
	roomSocketsJob,
	roomsJob,
} from "./rooms.ts";
import type { Facets } from "./rooms.ts";
import { SessionProjects } from "./sessions.ts";
import { buildOf } from "../../restart.ts";
import { locationOf, storeStub } from "../../runtime.ts";
import { personRef, spaceClient } from "./rpc.ts";
import type { CallEnvelope } from "./rpc.ts";
import { SpaceUnreachable, Workspace } from "./services.ts";
import type { Registered, Waiting } from "./services.ts";
import { AskStore, MarkStore, UploadStore } from "./store.ts";
import { personOperations } from "./tables.ts";
import { Waits } from "./waits.ts";

/** Whose store this is, as far as the store knows on this wake: its workspace and person. */
interface Known {
	name: Required<StoreName> | undefined;
	/** Whose it is about to learn it is (`Person.#learn`): where it registers, before it knows. */
	learning: Required<StoreName> | undefined;
	/**
	 * Whether it needn't ask its person's last removal's number again on this wake: it has noted one,
	 * or asked, as a store that registered on code before the number does once a wake until it is told.
	 */
	asked: boolean;
}

/**
 * How long a store waits for the workspace's store to register it, at most, in ms: past every try the
 * call makes through a deploy (`storeCalls`), and well inside what a person waits for.
 */
export const REGISTER_MS = 10_000;

/**
 * How a person's store reaches its workspace's store: by the workspace's name, made at the
 * deployment's location, called as this code, reading as the store's person. It registers the
 * person, and relays the asks they share.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the env the published stores take as unknown, handed on as it came: a narrower type here takes an assertion, or a check that would refuse an env the stores read today
const workspaceOf = (ctx: DurableObjectState, env: unknown, known: Known) => {
	/** The workspace's store, as this store reaches it once it knows its name. */
	const workspace = Effect.suspend(() => {
		const name = known.name ?? known.learning;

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
			spaceClient(
				(options) => storeStub(namespace, name.space, locationOf(env), options),
				envelope,
			),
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
	| JobStreaks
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
 * Its host may give it the ask-events port and the attention port (`ports`, which `withPorts`
 * passes): then every change to an ask it holds is written to its outbox with the change and handed
 * to the ask-events port, and each change and each of its person's snoozes makes them due for the
 * attention port. Given neither, nothing is written. The ports travel through the constructor, as
 * no subclass can call a method before `super()`, which builds the store's services.
 */
export class Person extends Store<PersonServices> {
	readonly #known: Known;
	/** The registration under way, which every call that must know whose store this is waits for. */
	#learning: Promise<void> | undefined;

	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- published: a deployment's env is the deployment's to type, and its own subclass may pass it on as unknown, which a narrower type here would refuse
	constructor(ctx: DurableObjectState, env: unknown, ports?: HostPorts) {
		const known: Known = { name: undefined, learning: undefined, asked: false };
		const waits = new Waits(ctx, buildOf(env));

		const own = Layer.mergeAll(
			AskStore.layer,
			MarkStore.layer,
			UploadStore.layer,
			RelayStore.layer,
			OutboxStore.layer,
			JobStreaks.layer,
			PauseStore.layer,
			SessionProjects.layer,
			waits.layer,
			Rooms.layer(facetsOf(ctx)).pipe(Layer.provide(AskStore.layer)),
			workspaceOf(ctx, env, known),
		);

		super(ctx, env, {
			operations: personOperations,
			layer: ports === undefined ? own : Layer.merge(own, portsLayer(ports)),
			ref: personRef(ctx.id.toString()),
			owner: () => known.name?.person,
			page,
			paused: pausedOwn,
			waits,
			rooms: {
				admit: admitRoom,
				beforeErase: deleteFinishedRooms,
				erase: deleteEveryRoom,
			},
		});
		this.#known = known;
	}

	/**
	 * What its asks need of the alarm: first what its threads' rooms are owed (`roomsJob`), which
	 * pays only what was owed as the alarm began, so a room a job after it finishes is deleted in the
	 * alarm's next run, never this one; then the sockets in those rooms that have ended
	 * (`roomSocketsJob`); then the end of each follow that ran out, written down first as its agent
	 * leaving; the close of each ask on its agent's move whose agent has gone for an hour, once no
	 * call made again could rejoin it; the close of each hook's ask nothing waited on for an hour;
	 * the relay of the asks its person shares to the workspace's store; and the outbox to its host's
	 * ask-events port, which hands on the closes before it.
	 */
	protected override [jobsHook](): ReadonlyArray<AlarmJob<Runs<PersonServices>>> {
		return [roomsJob, roomSocketsJob, ...super[jobsHook](), goneJob, hooksJob, relayJob, outboxJob];
	}

	/** Reads whose store this is, once a wake, when it has been recorded. */
	protected override [readyHook](): Effect.Effect<void, never, IdentityStore> {
		return Effect.gen({ self: this }, function* () {
			if (this.#known.name !== undefined) {
				return;
			}

			const identity = yield* IdentityStore;
			const recorded = yield* identity.read;

			if (Option.isSome(recorded) && recorded.value.person !== undefined) {
				this.#known.asked = yield* identity.noted;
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
	 *
	 * A store that knows whose it is and noted no removal's number, having registered on code before
	 * it, registers once more for it, on such a call too. The call goes on whatever comes of that, as
	 * it did on that code: until it is told, the store goes with any removal of its person.
	 */
	protected override async [admitHook](
		store: CallEnvelope["store"],
		learns: boolean,
	): Promise<void> {
		await this[runInStore](this[readyHook]());

		if (this.#known.name === undefined) {
			if (store !== undefined && learns) {
				if (store.person === undefined) {
					throw new Error("A person's store is first reached by its name, which says whose it is.");
				}

				await (this.#learning ??= this.#learn({ space: store.space, person: store.person }));
			} else {
				// One that can't make it learn finds what another's call is learning, or that it couldn't.
				await this.#learning?.catch(() => undefined);
			}
		} else if (learns && !this.#known.asked) {
			this.#known.asked = true;
			await (this.#learning ??= this.#learn(this.#known.name)).catch(() => undefined);
		}

		// Erased while it was learning, or never told whose it is.
		if (this.#known.name === undefined) {
			throw new SpaceErasing();
		}

		const known = this.#known.name;

		if (store !== undefined && (store.space !== known.space || store.person !== known.person)) {
			const meant = JSON.stringify(store);
			throw new Error(`A call meant for ${meant} reached the store of ${JSON.stringify(known)}.`);
		}
	}

	/**
	 * Learns whose store this is: registers it with the workspace's store, takes the last word on
	 * whether its asks are paused, which that answers, and then records its name, with the number of
	 * its person's last removal, which that answers too, so a store that stopped between the two
	 * registers again. Every call that comes meanwhile waits for
	 * the one registration (`[admitHook]`). While the workspace is being erased, its store refuses the
	 * registration, and this store learns nothing: the call fails, and the next one tries again. So it
	 * does when the workspace's store doesn't answer in `REGISTER_MS`, which is `SpaceUnreachable`.
	 *
	 * The store takes calls as it registers: another store's answer is never waited for while it takes
	 * none. So it may be erased meanwhile, and what it was told then is no longer of it: it writes only
	 * while the registration is still its own (`[forgetHook]`).
	 */
	#learn(name: Required<StoreName>): Promise<void> {
		this.#known.learning = name;

		const learning: Promise<void> = this.#register(name)
			.then((told) => this.#record(name, told, () => this.#learning === learning))
			.finally(() => {
				if (this.#learning === learning) {
					this.#learning = undefined;
					this.#known.learning = undefined;
				}
			});

		return learning;
	}

	/** Registers the store with the workspace's store, which answers what this one keeps. */
	#register(name: Required<StoreName>): Promise<Registered> {
		return this[runInStore](
			Effect.gen(function* () {
				return yield* (yield* Workspace).register(name.person);
			}).pipe(
				Effect.timeoutOrElse({
					duration: REGISTER_MS,
					orElse: () =>
						Effect.die(
							new SpaceUnreachable({
								cause: new Error("The workspace's store didn't register a person's store in time."),
							}),
						),
				}),
			),
		);
	}

	/**
	 * Records whose store this is, with what it was told as it registered, taking no calls for that
	 * moment, so none lands on a store paused before it was made. `current` says whether what it was told is still
	 * of this store.
	 */
	async #record(
		name: Required<StoreName>,
		told: Registered,
		current: () => boolean,
	): Promise<void> {
		// A throw while it runs alone resets the object, so a failure is handed out instead.
		const failed = await this[aloneInStore](async (runtime) => {
			if (!current()) {
				return { why: new SpaceErasing() };
			}

			try {
				await runtime.runPromise(
					Effect.gen(function* () {
						yield* (yield* PauseStore).set(told.pause, told.revision);
						yield* (yield* IdentityStore).record(name, told.removal);
					}),
				);

				// The store's own services may keep in memory that it wasn't paused. This reads no storage, so
				// it ends as it begins, and waits for nothing here.
				await this[runInStore](
					Effect.gen(function* () {
						yield* (yield* PauseStore).forget;
					}),
				);

				this.#known.name = name;
				this.#known.asked = true;

				return undefined;
			} catch (error) {
				return { why: error };
			}
		});

		if (failed !== undefined) {
			throw failed.why;
		}
	}

	protected override [forgetHook](): void {
		this.#known.name = undefined;
		this.#known.learning = undefined;
		this.#known.asked = false;
		this.#learning = undefined;
	}

	/** Its person is being removed, or their workspace erased, as a call it can't learn from is told. */
	protected override [erasingHook](): SpaceErasing {
		return new SpaceErasing();
	}
}
