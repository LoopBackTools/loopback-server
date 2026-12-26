import {
	BUILD_HEADER,
	EVENTS_PROTOCOL,
	REVISION_HEADER,
	writeRevision,
} from "@loopbacktools/contract";
import type { Me } from "@loopbacktools/contract";
import { Context, Data, Effect, Layer, Option, Queue } from "effect";
import type { Scope } from "effect";
import { EDGE_BUILD_HEADER } from "../rpc/types.ts";
import { AskNotFound, SpaceErasing } from "./domain/errors.ts";
import type { RemovalLate } from "./domain/errors.ts";
import type { Space } from "./space/object.ts";
import { eachOwner } from "./space/owners.ts";
import type { Person } from "./space/person.ts";
import {
	callSpace,
	ERASING_STATUS,
	LEFT_FRAME,
	openSpace,
	personClient,
	personClientByRef,
	personName,
	personRef,
	REPLY_FRAME,
	spaceClient,
	STORE_EDGE_BUILD_HEADER,
	STORE_HEADER,
	waitPath,
} from "./space/rpc.ts";
import type {
	CallEnvelope,
	PersonByRefClient,
	PersonClient,
	SpaceClient,
	Caller as Version,
} from "./space/rpc.ts";
import { SpaceUnreachable } from "./space/services.ts";
import { openSocket, OURS_ALONE } from "../restart.ts";
import type { Keep, StubOptions } from "../restart.ts";
import { storeStub } from "../runtime.ts";

/** A store that could not take a wait just now: restarting onto new code, or unreachable. */
export class SpaceUnavailable extends Data.TaggedError("SpaceUnavailable")<{
	readonly cause: unknown;
}> {}

/** An agent's wait on one ask, open on its person's store. */
export interface Waiter {
	/**
	 * What the store says next: a reply landed, the caller cancelled the wait's named call on another
	 * request, or the wait's socket closed under it.
	 */
	readonly next: Effect.Effect<"reply" | "left" | "closed">;
	/** Keeps the connection alive. The store's auto-response answers it without waking the store. */
	readonly ping: Effect.Effect<void>;
}

/** A store reached by its ref: the workspace's, or a person's. */
export type StoreByRef =
	| { readonly kind: "space"; readonly client: SpaceClient }
	| { readonly kind: "person"; readonly client: PersonByRefClient };

/**
 * The core's two kinds of store, as a core Worker binds them: read at every use, and `undefined`
 * while the Worker's class isn't bound yet, as on a core made moments ago.
 */
export interface StoreNamespaces {
	readonly space: () => DurableObjectNamespace<Space> | undefined;
	readonly person: () => DurableObjectNamespace<Person> | undefined;
}

/**
 * A kind of store's namespace, once its class is bound. Until then no store of it can be reached,
 * which is `SpaceUnreachable`, as for a call to one that never answered: thrown here as it's read,
 * whether that's inside a call to a store, which fails so, or outside one, as a store's ref is read.
 */
const bound = <T extends Rpc.DurableObjectBranded | undefined>(
	namespace: DurableObjectNamespace<T> | undefined,
): DurableObjectNamespace<T> => {
	if (namespace !== undefined) {
		return namespace;
	}

	throw new SpaceUnreachable({ cause: "The store's class isn't bound yet." });
};

/** Who reads through a store reached by its ref: no one, as the ref is all the caller has. */
export const NO_READER: Me = { id: "", groups: [] };

/** How many owners' stores a person's removal takes them out of the asks of at once. */
const UNSHARING = 16;

/** A workspace store's ref: its object id, 64 hex characters. */
const SPACE_REF = /^[0-9a-f]{64}$/;

/** A person's store's ref: `p` and its object id. */
const PERSON_REF = /^p([0-9a-f]{64})$/;

/**
 * The headers of an inbox's socket upgrade that its store is handed: the upgrade's own, `Upgrade`,
 * `Connection` and `Sec-WebSocket-*`, as they reached the core, and the build of the edge that handed
 * it over (`EDGE_BUILD_HEADER`, as `STORE_EDGE_BUILD_HEADER`), and nothing else of the request's. Of
 * the subprotocols it offers, the store is offered the event socket's own, `EVENTS_PROTOCOL`, alone,
 * and none when it isn't among them, whoever handed the core the upgrade and whatever they offered
 * beside it.
 */
const upgradeOf = (request: Request): Headers => {
	const headers = new Headers();

	for (const [name, value] of request.headers) {
		if (
			name === "upgrade" ||
			name === "connection" ||
			(name.startsWith("sec-websocket-") && name !== "sec-websocket-protocol")
		) {
			headers.set(name, value);
		}
	}

	const edgeBuild = request.headers.get(EDGE_BUILD_HEADER);

	if (edgeBuild !== null) {
		headers.set(STORE_EDGE_BUILD_HEADER, edgeBuild);
	}

	const offered = (request.headers.get("Sec-WebSocket-Protocol") ?? "")
		.split(",")
		.map((protocol) => protocol.trim());

	if (offered.includes(EVENTS_PROTOCOL)) {
		headers.set("Sec-WebSocket-Protocol", EVENTS_PROTOCOL);
	}

	return headers;
};

/**
 * What reaches the core's stores (`Spaces`): a workspace's, by its name, and each of its people's, by
 * the workspace and the person, as callers name them; or either by its ref, as upload addresses and
 * event tickets name them.
 */
export interface StoreAccess {
	/** The workspace's own store, read by `reader`. */
	readonly workspace: (space: string, reader: Me) => SpaceClient;
	/**
	 * The store of `person`'s asks in the workspace, read by `reader`. A client that only carries on
	 * with an ask the store holds passes `learns: false`, so it never makes a store that doesn't
	 * know whose it is learn it: such a store, erased with its person or its workspace, refuses
	 * every call of it as `SpaceErasing`, registering no one.
	 */
	readonly person: (space: string, person: string, reader: Me, learns?: false) => PersonClient;
	/**
	 * Answers once the workspace's store answers, and the people's stores' class is bound, so a
	 * call can reach any store of the workspace. It reaches no person's store, so none is made and
	 * no one registers. Until then it dies as `SpaceUnreachable`, as a call to a store that never
	 * answered does.
	 */
	readonly ready: (space: string) => Effect.Effect<void>;
	/** The ref of the workspace's store, or of a person's store in it. */
	readonly refOf: (space: string, person?: string) => string;
	/** A store by its ref. None when the ref is not one this core minted. */
	readonly byRef: (ref: string) => Option.Option<StoreByRef>;
	/**
	 * Hands an inbox's WebSocket upgrade to the store with this ref, offering it the secret of the
	 * ticket the upgrade came with, which the store spends.
	 */
	readonly connect: (ref: string, secret: string, request: Request) => Effect.Effect<Response>;
	/**
	 * Opens an agent's wait on an ask in its person's store, closed when its scope closes. The
	 * store can hibernate while the wait is open, and wakes it when a reply lands. A wait for a
	 * named blocking call gives `call`, a hash of who called and the name, and hears that call's
	 * cancel. The wait names the store, which admits it as it admits a call by name, so a store
	 * that must learn whose it is while its person's removal, or its workspace's erasure, is under
	 * way refuses it as `SpaceErasing`, as every call to it by name may be refused. `within` is how
	 * long its call has left, in ms: opening is given up then, or sooner (`openSocket`).
	 */
	readonly wait: (
		space: string,
		person: string,
		askId: string,
		afterSeq: number,
		call?: string,
		within?: number,
	) => Effect.Effect<Waiter, AskNotFound | SpaceUnavailable | SpaceErasing, Scope.Scope>;
	/**
	 * Deletes a workspace's stores, its people's and its own, and closes the inboxes watching
	 * them, running `alongside` with each store's ref, for what is kept beside it (its files),
	 * before the workspace's store, and its registry of people, goes. It first marks the
	 * workspace's erasure as begun, so no one new registers, and then lists the registry: whoever
	 * it lists is erased, and whoever comes after is refused until it is done. Each step is safe
	 * to run again, and the mark and the registry stay until the last, so a run that stops
	 * anywhere is finished by the next.
	 */
	readonly erase: (
		space: string,
		alongside: (ref: string) => Effect.Effect<void>,
	) => Effect.Effect<void>;
	/**
	 * Removes a person from a workspace, erasing them: the workspace's store marks their removal as
	 * begun, counting it as their leaving, drops their pointers, the marks they made and those on
	 * their asks, and their place in groups, tells the people their shared asks reached that each
	 * is gone, closes their workspace sockets, and names the asks shared with them by name
	 * (`beginRemoval`); then each of those asks' owners' stores takes them out of its audience,
	 * where a share made before the removal began names them, and not where one made since does
	 * (`removeSharee`), called as its owner, as many at once as `UNSHARING`, every one tried before
	 * the removal fails as the first that failed did; one erased meanwhile, as its owner was
	 * removed, is passed over, and never made to learn whose it is. Then their own store is erased,
	 * its sockets closed, its alarm and every pending relay and outbox row with it; then
	 * `alongside` runs with its ref and the removal's number, for its files; and last the registry
	 * lets them go, taking every pointer of their own principal with it (`endRemoval`). Each step is
	 * safe to run again, and the mark, their place in the registry and their own pointers stay until the last, so a
	 * run that stops anywhere is finished by the next. Meanwhile no ask is shared with them anew:
	 * the core refuses a share naming them, and a relay naming them sets no pointer of theirs and
	 * has its owner's store let them go. Nor does any share made before the removal began reach
	 * them after it, however late its relay lands: it is stamped with the count they had until
	 * then, so it sets no pointer of theirs, its owner's store lets them go, and shows it meanwhile
	 * to no reader at their count, whoever has joined by their id. Someone the registry doesn't
	 * hold, put in a group before they ever opened Loopback say, has the workspace's store's side
	 * of it done and the asks shared with them taken out of their audiences, and `alongside` run
	 * with their ref, for the picture a host may have kept of theirs: no store is reached or made
	 * for them.
	 *
	 * It goes by `removal`, the number its host gives it, or one the workspace's store gives where the
	 * host names none (`PeopleStore.removalOf`), asked for in a step of its own: each step is made again
	 * when its answer is lost, and a late one is known by its number. It is `RemovalLate` where a later
	 * removal of theirs has begun, or this very one has ended before it began here: what is theirs since
	 * stays.
	 */
	readonly removePerson: (
		space: string,
		person: string,
		removal: number | undefined,
		alongside: (ref: string, removal: number) => Effect.Effect<void>,
	) => Effect.Effect<void, RemovalLate>;
	/**
	 * The same stores, each call to one carrying `edgeBuild`, the build of the edge whose call the
	 * core is running, as the caller named it (`Caller.edgeBuild`): a store that meets a later edge
	 * than any it has met tells its inbox sockets so. It is kept apart from the core's own build,
	 * which a store on older code restarts for.
	 */
	readonly calledThrough: (edgeBuild: string) => StoreAccess;
}

/**
 * Reaches the core's stores: a workspace's, by its name, and each of its people's, by the workspace
 * and the person, as callers name them; or either by its ref, as upload addresses and event tickets
 * name them.
 */
export class Spaces extends Context.Service<Spaces, StoreAccess>()("loopback/Spaces") {
	/**
	 * The core's stores, called as code of `version`, so a store still on older code knows to
	 * restart, and each made at `location` when it is made. The namespaces are read at every use,
	 * never once: a core created seconds ago can run before its classes are bound, and a runtime
	 * built then must reach them once they are. `keep` runs on what a call leaves to do as it answers.
	 */
	static readonly layer = (
		namespaces: StoreNamespaces,
		version: Version,
		location: DurableObjectLocationHint | undefined,
		keep: Keep,
	) => {
		const spaceStores = () => bound(namespaces.space());
		const personStores = () => bound(namespaces.person());

		const workspaceStub = (space: string, options?: StubOptions) =>
			storeStub(spaceStores(), space, location, options);

		const personStub = (space: string, person: string, options?: StubOptions) =>
			storeStub(personStores(), personName(space, person), location, options);

		const refOf = (space: string, person?: string) =>
			person === undefined
				? spaceStores().idFromName(space).toString()
				: personRef(personStores().idFromName(personName(space, person)).toString());

		/** A store's stub by its ref, if it is one; an id another core minted throws. */
		const stubByRef = (
			ref: string,
		):
			| {
					readonly kind: "space";
					readonly stub: (options?: StubOptions) => DurableObjectStub<Space>;
			  }
			| {
					readonly kind: "person";
					readonly stub: (options?: StubOptions) => DurableObjectStub<Person>;
			  }
			| undefined => {
			const person = PERSON_REF.exec(ref)?.[1];

			if (person !== undefined) {
				const id = personStores().idFromString(person);

				return { kind: "person", stub: (options) => personStores().get(id, options) };
			}

			if (!SPACE_REF.test(ref)) {
				return undefined;
			}

			const id = spaceStores().idFromString(ref);

			return { kind: "space", stub: (options) => spaceStores().get(id, options) };
		};

		/** A request to a store, named by this code alone, whatever it brought with it. */
		const named = (request: Request) => {
			const copy = new Request(request);
			copy.headers.set(REVISION_HEADER, writeRevision(version.revision));

			if (version.build === undefined) {
				copy.headers.delete(BUILD_HEADER);
			} else {
				copy.headers.set(BUILD_HEADER, version.build);
			}

			return copy;
		};

		/**
		 * The stores, every call to one carrying `calling`: this code's version, and the build of the
		 * edge whose call it is, once the core is running one that named it (`calledThrough`).
		 */
		const reaching = (calling: Version): StoreAccess => {
			const envelope = (reader: Me, store?: CallEnvelope["store"]): CallEnvelope =>
				store === undefined ? { ...calling, reader } : { ...calling, reader, store };

			const personOf = (space: string, person: string, reader: Me, learns?: false) => {
				const called = envelope(reader, { space, person });

				return personClient(
					(options) => personStub(space, person, options),
					learns === false ? { ...called, learns } : called,
				);
			};

			/**
			 * Erases a person's store in two calls: the first, an operation called as its person, with
			 * the store's version envelope as every call carries, finishes its threads' rooms; and the
			 * second erases it, deleting them, as deleting a room in the call that finished it would
			 * abort the finish. A store erased before, which doesn't know whose it is, refuses the first
			 * as `SpaceErasing` and holds no room. Each is safe to run again, as the erasure is.
			 */
			const erasePerson = (space: string, person: string, removal?: number) =>
				Effect.andThen(
					personOf(space, person, { id: person, groups: [] }, false)
						.finishRooms(removal)
						.pipe(
							Effect.asVoid,
							Effect.catchTag("SpaceErasing", () => Effect.void),
						),
					callSpace((options) => personStub(space, person, options).erase(removal), true),
				);

			return Spaces.of({
				workspace: (space, reader) =>
					spaceClient((options) => workspaceStub(space, options), envelope(reader, { space })),
				person: personOf,
				// The people's stores' class is read, never a store of it: none is made.
				ready: Effect.fn("Spaces.ready")(function* (space: string) {
					personStores();

					yield* spaceClient(
						(options) => workspaceStub(space, options),
						envelope(NO_READER, { space }),
					).ready();
				}),
				refOf,
				byRef: (ref) => {
					let found: ReturnType<typeof stubByRef>;

					try {
						found = stubByRef(ref);
					} catch {
						// A well-formed id this core did not mint.
						return Option.none();
					}

					if (found === undefined) {
						return Option.none();
					}

					return Option.some(
						found.kind === "person"
							? { kind: "person", client: personClientByRef(found.stub, envelope(NO_READER)) }
							: { kind: "space", client: spaceClient(found.stub, envelope(NO_READER)) },
					);
				},
				// An inbox's upgrade is safe to hand over again: one the old instance refused ran nothing, one
				// whose ticket it spent before it reset is refused as spent, and the inbox reconnects either
				// way, with a fresh ticket.
				connect: Effect.fn("Spaces.connect")(function* (
					ref: string,
					secret: string,
					request: Request,
				) {
					const found = stubByRef(ref);

					if (found === undefined) {
						return yield* Effect.die(new Error(`No store has the ref ${ref}.`));
					}

					// The store reads its secret from `?ticket=`, and the upgrade from its headers, the only
					// ones it is handed of the request's.
					const url = new URL("/events", "http://space");
					url.searchParams.set("ticket", secret);
					const handed = new Request(url, { method: request.method, headers: upgradeOf(request) });

					return yield* openSpace(
						(options) => found.stub(options).fetch(named(handed)),
						true,
						keep,
					);
				}),
				// Tried once: a wait that can't open is opened again by its call (`replyTo`), or its task is
				// looked at again, so the platform tries none of its own.
				wait: Effect.fn("Spaces.wait")(function* (
					space: string,
					person: string,
					askId: string,
					afterSeq: number,
					call?: string,
					within?: number,
				) {
					const opened = yield* Effect.acquireRelease(
						Effect.gen(function* () {
							const upgrade = new Request(`http://space${waitPath(askId, afterSeq, call)}`, {
								headers: {
									Upgrade: "websocket",
									[STORE_HEADER]: JSON.stringify({ space, person }),
								},
							});

							const response = yield* openSocket(
								() => personStub(space, person, OURS_ALONE).fetch(named(upgrade)),
								(cause) => new SpaceUnavailable({ cause }),
								keep,
								within,
							);

							if (response.status === 404) {
								return yield* new AskNotFound({ askId });
							}

							if (response.status === ERASING_STATUS) {
								return yield* new SpaceErasing();
							}

							const socket = response.webSocket;

							if (response.status !== 101 || socket === null) {
								return yield* new SpaceUnavailable({ cause: `HTTP ${response.status}` });
							}

							// Listening before accepting, so a reply frame sent at once is not missed.
							const said = yield* Queue.unbounded<"reply" | "left" | "closed">();
							socket.addEventListener("message", (event) => {
								if (event.data === REPLY_FRAME) {
									Queue.offerUnsafe(said, "reply");
								}

								if (event.data === LEFT_FRAME) {
									Queue.offerUnsafe(said, "left");
								}
							});
							socket.addEventListener("close", () => Queue.offerUnsafe(said, "closed"));
							socket.addEventListener("error", () => Queue.offerUnsafe(said, "closed"));
							socket.accept();

							return { socket, said };
						}),
						// One closing or closed already is left as it is, as `close` leaves it.
						({ socket }) =>
							Effect.sync(() => {
								socket.close(1000, "The agent stopped waiting.");
							}),
					);

					const waiter: Waiter = {
						next: Queue.take(opened.said),
						// One no longer open isn't pinged: `next` says it closed.
						ping: Effect.sync(() => {
							if (opened.socket.readyState === WebSocket.READY_STATE_OPEN) {
								opened.socket.send("ping");
							}
						}),
					};

					return waiter;
				}),
				// Erasing again is safe: it deletes whatever a first run left, or nothing.
				erase: Effect.fn("Spaces.erase")(function* (
					space: string,
					alongside: (ref: string) => Effect.Effect<void>,
				) {
					const people = yield* spaceClient(
						(options) => workspaceStub(space, options),
						envelope(NO_READER, { space }),
					).beginErase();

					yield* Effect.forEach(
						people,
						(person) => Effect.andThen(erasePerson(space, person), alongside(refOf(space, person))),
						{ concurrency: "unbounded", discard: true },
					);
					yield* alongside(refOf(space));
					yield* callSpace((options) => workspaceStub(space, options).erase(), true);
				}),
				removePerson: Effect.fn("Spaces.removePerson")(function* (
					space: string,
					person: string,
					removal: number | undefined,
					alongside: (ref: string, removal: number) => Effect.Effect<void>,
				) {
					const workspace = spaceClient(
						(options) => workspaceStub(space, options),
						envelope(NO_READER, { space }),
					);

					const number = removal ?? (yield* workspace.removalOf(person));
					const { registered, sharedWith } = yield* workspace.beginRemoval(person, number);

					// An owner's store erased with its owner, which doesn't know whose it is, holds none.
					yield* eachOwner(sharedWith, new Set(), UNSHARING, (owner, ids) =>
						personOf(space, owner, { id: owner, groups: [] }, false)
							.removeSharee(person, ids, number)
							.pipe(
								Effect.asVoid,
								Effect.catchTag("SpaceErasing", () => Effect.void),
							),
					);

					if (registered) {
						yield* erasePerson(space, person, number);
					}

					// Whether or not they have a store, their host may have kept a picture of theirs.
					yield* alongside(refOf(space, person), number);
					yield* workspace.endRemoval(person, number);
				}),
				calledThrough: (edgeBuild) => reaching({ ...version, edgeBuild }),
			});
		};

		return Layer.sync(Spaces, () => reaching(version));
	};
}
