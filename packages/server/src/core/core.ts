import type {
	ActionInput,
	Audience,
	CloseAskInput,
	PermissionDeniedInput,
	PermissionInput,
	PlanReviewInput,
	SessionProjectInput,
	TerminalAnsweredInput,
	UploadType,
	QuestionInput,
	ReviewInput,
	UpdateAskInput,
	UpdateInput,
} from "@loopbacktools/contract";
import { problem } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { exports, waitUntil, WorkerEntrypoint } from "cloudflare:workers";
import { Cause, Clock, Effect, Exit, Layer, ManagedRuntime, Predicate } from "effect";
import { EVENTS } from "../log/events.ts";
import { log, loggerLayer } from "../log/index.ts";
import { CODE_TEXT, CORE_CODES, newIncident, RPC_REVISION, resultAt } from "../log/service.ts";
import type { CoreError, ServiceResult } from "../log/service.ts";
import { CORE } from "../log/server.ts";
import {
	askPermission,
	askQuestion,
	cancelCall,
	cancelTask,
	closeAsk,
	createUpload,
	followTask,
	heldTask,
	pausedNow,
	permissionDenied,
	readAsk,
	requestAction,
	requestReview,
	reviewPlan,
	searchAsks,
	sendUpdate,
	sessionProject,
	terminalAnswered,
	elicitationAnswered,
	updateAsk,
} from "./agent.ts";
import { POLL_INTERVALS } from "./domain/polling.ts";
import type { CoreBindings } from "./env.ts";
import { Files } from "./files.ts";
import {
	archive,
	attention,
	groupsOf,
	connect,
	createGroup,
	edgeBuild,
	erase,
	issueRoomTicket,
	issueTicket,
	list,
	listGroups,
	pause,
	read,
	readFile,
	readSettings,
	ready,
	removeGroup,
	removePerson,
	renameGroup,
	reply,
	setAudience,
	setMembers,
	snapshot,
	snooze,
	storeUpload,
	unarchive,
	updateSettings,
	wake,
	whoami,
} from "./inbox.ts";
import {
	holderBug,
	keepBug,
	keepPicture,
	pictureBug,
	readPicture,
	removePicture,
	setPicture,
} from "./pictures.ts";
import type {
	CoreCall,
	CoreCalls,
	InboxOperations,
	OpenMode,
	PauseWord,
	PictureHolder,
	PollIntervals,
	Removal,
	Wait,
} from "../rpc/types.ts";
import { removalBug, removalNamed } from "../rpc/types.ts";
import type { CoreRpc, WireCaller } from "../rpc/wire.ts";
import type { Space } from "./space/object.ts";
import type { Person } from "./space/person.ts";
import { buildOf } from "../restart.ts";
import { LOCATION_RULE, locationOf } from "../runtime.ts";
import type { RemovalLate } from "./domain/errors.ts";
import { SpaceUnreachable } from "./space/services.ts";
import { Spaces } from "./spaces.ts";
import type { StoreNamespaces } from "./spaces.ts";

type CoreServices = Spaces | Files;

type CoreRuntime = ManagedRuntime.ManagedRuntime<CoreServices, never>;

/**
 * The Worker's `Space` and `Person` classes, as the runtime binds every Durable Object class a
 * Worker exports: no binding names the Worker, so a core deployed under any name reaches its own.
 * Read at every use: on a core created seconds ago they can be undefined at first.
 */
const namespaces: StoreNamespaces = {
	// SAFETY: a core Worker exports its stores' classes as Space and Person, which the runtime binds
	// in `exports`, each undefined until it is bound.
	space: () => (exports as { readonly Space?: DurableObjectNamespace<Space> }).Space,
	// SAFETY: as for Space, with the people's stores' class.
	person: () => (exports as { readonly Person?: DurableObjectNamespace<Person> }).Person,
};

/**
 * One runtime per set of store classes and environment, built only from binding-backed layers, so
 * nothing one call leaves pending is waited on by another. Every store is called as this code,
 * revision and build, so a store on older code restarts onto it, and made at the deployment's
 * location. Its lines are the core's, through the line's helper, which Workers Logs stores.
 */
const runtimes = new WeakMap<StoreNamespaces, WeakMap<object, CoreRuntime>>();

const runtimeOf = (stores: StoreNamespaces, env: CoreBindings): CoreRuntime => {
	let byEnv = runtimes.get(stores);

	if (byEnv === undefined) {
		byEnv = new WeakMap();
		runtimes.set(stores, byEnv);
	}

	let runtime = byEnv.get(env);

	if (runtime === undefined) {
		runtime = ManagedRuntime.make(
			Layer.mergeAll(
				Spaces.layer(
					stores,
					{ revision: REVISION, build: buildOf(env) },
					locationOf(env),
					// The runtime outlives each call, and the platform's own function finds the call it runs in.
					waitUntil,
				),
				Files.layer(env.FILES),
				loggerLayer(CORE),
			),
		);
		byEnv.set(env, runtime);
	}

	return runtime;
};

/** The core's writer, for what it logs outside a runtime: one it couldn't build. */
const write = log(CORE);

/** How long a socket's upgrade refused for a store that didn't answer asks its caller to wait, in seconds. */
const RETRY_AFTER_SECONDS = 5;

/**
 * The hook a deployment's subclass of `Core` overrides to run its own readiness after the core's,
 * inside the same call (`ready`), named by a symbol, which no binding can name, so it is no call: as
 * a host whose cores serve Messages beside the inbox waits on Messages' readiness too. Overridden as
 * `protected override [coreReadyHook](space)`, its Effect needs no service and fails only by dying:
 * a defect, or a `CallFailed` an adapter raised, which the core answers with its code where the
 * core's list holds it, and as `CallDied` keeping its incident otherwise.
 */
export const coreReadyHook: unique symbol = Symbol("Core.ready");

/**
 * The hook a deployment's subclass of `Core` overrides to hear each of the host's words on people once
 * the core has taken them, inside the same call (`pause`), named by a symbol, as `coreReadyHook` is: as
 * a host whose cores serve Messages beside the inbox says the same words to Messages. Overridden as
 * `protected override [corePauseHook](space, said, revision)`, its Effect needs no service and fails
 * only by dying, answered as `coreReadyHook`'s is. What the core took stands when it does, and the host
 * says the words again, which says the same again to both.
 */
export const corePauseHook: unique symbol = Symbol("Core.pause");

/**
 * The hook a deployment's subclass of `Core` overrides to remove a person from what it serves beside the
 * inbox, inside the same call (`removePerson`), named by a symbol, as `coreReadyHook` is. Overridden as
 * `protected override [coreRemovalHook](space, person, removal)`, its Effect needs no service and fails
 * only by dying, answered as `coreReadyHook`'s is, a removal that came late (`RemovalLate`) among them.
 * It runs beside the core's own removal, each to its end, so neither waits for the other or is stopped by
 * its failure, and the call answers once both are over.
 */
export const coreRemovalHook: unique symbol = Symbol("Core.removal");

/**
 * Runs both halves of a removal at once, each to its end, and fails as they did. One that came late is
 * answered only where nothing died, as its host asks again by a higher number at once, where a store that
 * never answered may still be at it.
 */
const eachToItsEnd = <R>(
	own: Effect.Effect<void, RemovalLate, R>,
	beside: Effect.Effect<void>,
): Effect.Effect<void, RemovalLate, R> =>
	Effect.gen(function* () {
		const exits = yield* Effect.all([Effect.exit(own), Effect.exit(beside)], {
			concurrency: "unbounded",
		});

		const failed = exits.filter(Exit.isFailure);
		const first = failed.find(({ cause }) => Cause.hasDies(cause)) ?? failed[0];

		if (first !== undefined) {
			return yield* first;
		}
	});

/**
 * Whether a call died only of stores that never answered (`SpaceUnreachable`), the core's call to
 * one or one store's call to another, rather than of a defect: every failure its Cause holds,
 * beside the interrupts of what it ran alongside, is such a death, and there is one. A defect of
 * any other kind beside one is a defect of the call's, and pages.
 */
const unreachable = (cause: Cause.Cause<unknown>) => {
	const failures = cause.reasons.filter((reason) => !Cause.isInterruptReason(reason));

	return (
		failures.length > 0 &&
		failures.every(
			(reason) =>
				Cause.isDieReason(reason) &&
				// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
				reason.defect instanceof SpaceUnreachable,
		)
	);
};

/**
 * The core: every workspace's stores, their asks and their files, served to edges over RPC and to
 * nothing else. It has no public address, so it trusts its callers to have established who is
 * calling. It routes each call to its store: an agent's to its person's, an inbox's single-ask call
 * by the owner it names, and a list to the caller's store and the workspace's, merged.
 */
export class Core extends WorkerEntrypoint<CoreBindings> implements CoreRpc {
	/**
	 * The store classes a core reaches: the Worker's own (`namespaces`). Static, so no caller reaches
	 * it over RPC. A test's core names others.
	 */
	protected static readonly stores: StoreNamespaces = namespaces;

	/**
	 * The clock a call reads as the core runs it (`signedInRecently`), when it isn't the system's:
	 * none, so a deployed core reads the system's clock as it always has. A test's core holds the
	 * clock of the workspace it is called for, as its stores do (`Store.clock`). Static, as `stores`
	 * is, so no caller reaches it over RPC.
	 */
	protected static clock(_space: string | undefined): Clock.Clock | undefined {
		return undefined;
	}

	/**
	 * Runs a call, and answers what it came to as a value, the `ServiceResult` treaty at revision 2,
	 * never a throw: a call whose caller takes a thrown failure after the core has gone idle, as a host
	 * from a Worker of its own does, is cancelled by the runtime as hung, a Workers Issue
	 * on the core for every refusal (`resultAt`). Its error channel is `never`: every declared error is
	 * already an answer, a contract refusal among them, in `data`. What remains died, and is logged
	 * here, where it happened, with its type and frames and never its message:
	 * - a store that never answered (`SpaceUnreachable`), the core's call to it or another store's,
	 *   as a warning, when nothing else died beside it (`unreachable`), since it passes, as a new
	 *   core's stores answer after its first seconds, and isn't the operator's to fix: answered
	 *   `StoreUnreachable`, which a caller that waits for a new core tells by its code;
	 * - a `CallFailed` an adapter raised in a deployment's hook (`coreReadyHook`), answered with its
	 *   code where the core's list holds it, and as `CallDied` keeping its incident otherwise, logged
	 *   where it was read;
	 * - anything else as an error, `core.call_died`, naming a fresh incident, which the answer,
	 *   `CallDied`, carries, so the caller's line names it too.
	 *
	 * A runtime it can't build, as with a setting it can't use, is logged here too, as an error a person
	 * must fix (`core.not_configured`), with what was thrown and never its message, and answered
	 * `NotConfigured`, saying what the setting must be. A call no host should send (`invalid`, the
	 * check's fixed text) runs nothing, and is answered `CallInvalid`.
	 *
	 * Each line names the call, `loopback.call`, the method's name, as the edge's own line for it does
	 * (`edge.core_failed`), and the space it was called for, `loopback.space.id`, so an incident the edge
	 * answered leads to this line.
	 *
	 * A call is for a space, named, or for a caller, whose space it is: every store a caller's call
	 * reaches is told the build of the edge they came through, when it named one (`Caller.edgeBuild`,
	 * `Spaces.calledThrough`).
	 */
	async #result<A>(
		call: CoreCall,
		on: WireCaller | string | undefined,
		effect: Effect.Effect<A, RemovalLate, CoreServices>,
		invalid?: string,
	): Promise<ServiceResult<A, CoreError>> {
		const space =
			on === undefined || Predicate.isString(on) || !Predicate.isObject(on) ? on : on.space;

		// Read as the core reads anything a caller says of itself over RPC: a build that isn't text is
		// none.
		const throughBuild =
			on === undefined || Predicate.isString(on) || !Predicate.isString(on.edgeBuild)
				? undefined
				: on.edgeBuild;

		const ids = Predicate.isString(space)
			? { "loopback.call": call, "loopback.space.id": space }
			: { "loopback.call": call };

		if (invalid !== undefined) {
			return { rpc: RPC_REVISION, ok: false, error: { code: "CallInvalid", message: invalid } };
		}

		let runtime: CoreRuntime;

		try {
			// SAFETY: an entrypoint is made by its class, Core or a deployment's subclass of it, so its
			// constructor is that class, which holds the stores as a static of its own or Core's.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the stores are read off the class that made this entrypoint, which a subclass declares in Core's place: read off Core, they would be the core's own, whatever class made it
			runtime = runtimeOf((this.constructor as typeof Core).stores, this.env);
		} catch (error) {
			write.error(
				EVENTS.coreNotConfigured,
				"The core isn't configured, so no call can run",
				ids,
				error,
			);

			return {
				rpc: RPC_REVISION,
				ok: false,
				error: { code: "NotConfigured", message: LOCATION_RULE },
			};
		}

		// SAFETY: as for the stores, an entrypoint is made by its class, whose static clock this is.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- read off the class that made this entrypoint, as its stores are, so a test's core holds the clock it names
		const clock = (this.constructor as typeof Core).clock(
			Predicate.isString(space) ? space : undefined,
		);

		const exit = await runtime.runPromiseExit(
			effect.pipe(
				(run) =>
					throughBuild === undefined
						? run
						: Effect.updateService(run, Spaces, (spaces) => spaces.calledThrough(throughBuild)),
				(run) => (clock === undefined ? run : Effect.provideService(run, Clock.Clock, clock)),
				resultAt(call, {
					codes: CORE_CODES,
					failures: { RemovalLate: "RemovalLate" },
					texts: { RemovalLate: CODE_TEXT.RemovalLate },
					adds: ({ standing }) => ({ standing }),
					unreachable,
					unreachableLine: {
						event: EVENTS.storeUnreachable,
						message: "A store didn't answer a call to the core",
					},
					diedLine: { event: EVENTS.callDied, message: "A call to the core died" },
				}),
				Effect.annotateLogs(ids),
			),
		);

		if (Exit.isSuccess(exit)) {
			return exit.value;
		}

		// Only an interrupt of the run itself reaches here, as `resultAt` answers every other end.
		const incident = newIncident();

		write.error(EVENTS.callDied, "A call to the core died", {
			...ids,
			"loopback.incident.id": incident,
		});

		return {
			rpc: RPC_REVISION,
			ok: false,
			error: { code: "CallDied", message: CODE_TEXT.CallDied, incident },
		};
	}

	/**
	 * A deployment's own readiness, run after the core's inside `ready`: none, unless a subclass
	 * overrides it (`coreReadyHook`).
	 */
	protected [coreReadyHook](_space: string): Effect.Effect<void> {
		return Effect.void;
	}

	/**
	 * What a deployment does with the host's words on people, run after the core took them inside
	 * `pause`: nothing, unless a subclass overrides it (`corePauseHook`).
	 */
	protected [corePauseHook](
		_space: string,
		_said: ReadonlyArray<PauseWord>,
		_revision: number,
	): Effect.Effect<void> {
		return Effect.void;
	}

	/**
	 * What a deployment removes of a person beside the inbox, inside `removePerson`: nothing, unless a
	 * subclass overrides it (`coreRemovalHook`).
	 */
	protected [coreRemovalHook](
		_space: string,
		_person: string,
		_removal: Removal | undefined,
	): Effect.Effect<void> {
		return Effect.void;
	}

	Session_whoami(caller: WireCaller, _input: Record<string, never>) {
		return this.#result("Session_whoami", caller, whoami(caller));
	}

	EventTickets_issue(
		caller: WireCaller,
		input: Parameters<InboxOperations["EventTickets_issue"]>[1],
	) {
		return this.#result("EventTickets_issue", caller, issueTicket(caller, input.feed, input.until));
	}

	RoomTickets_issue(
		caller: WireCaller,
		input: Parameters<InboxOperations["RoomTickets_issue"]>[1],
	) {
		return this.#result(
			"RoomTickets_issue",
			caller,
			issueRoomTicket(caller, input.id, input.owner, input.hz, input.until),
		);
	}

	Snapshots_read(caller: WireCaller, _input: Record<string, never>) {
		return this.#result("Snapshots_read", caller, snapshot(caller));
	}

	Asks_list(caller: WireCaller, input: Parameters<InboxOperations["Asks_list"]>[1]) {
		return this.#result("Asks_list", caller, list(caller, input));
	}

	Asks_read(caller: WireCaller, input: Parameters<InboxOperations["Asks_read"]>[1]) {
		return this.#result("Asks_read", caller, read(caller, input.id, input.owner));
	}

	Asks_reply(caller: WireCaller, input: Parameters<InboxOperations["Asks_reply"]>[1]) {
		return this.#result("Asks_reply", caller, reply(caller, input.id, input.owner, input.reply));
	}

	Asks_snooze(caller: WireCaller, input: Parameters<InboxOperations["Asks_snooze"]>[1]) {
		return this.#result("Asks_snooze", caller, snooze(caller, input.id, input.owner, input.until));
	}

	Asks_wake(caller: WireCaller, input: Parameters<InboxOperations["Asks_wake"]>[1]) {
		return this.#result("Asks_wake", caller, wake(caller, input.id, input.owner));
	}

	Asks_archive(caller: WireCaller, input: Parameters<InboxOperations["Asks_archive"]>[1]) {
		return this.#result("Asks_archive", caller, archive(caller, input.id, input.owner));
	}

	Asks_unarchive(caller: WireCaller, input: Parameters<InboxOperations["Asks_unarchive"]>[1]) {
		return this.#result("Asks_unarchive", caller, unarchive(caller, input.id, input.owner));
	}

	Asks_setAudience(caller: WireCaller, input: Parameters<InboxOperations["Asks_setAudience"]>[1]) {
		const { workspace, groups, canDecide } = input;
		const audience: Audience = { workspace, groups, canDecide };

		if (input.people !== undefined) {
			audience.people = input.people;
		}

		return this.#result(
			"Asks_setAudience",
			caller,
			setAudience(caller, input.id, input.owner, audience),
		);
	}

	Files_read(caller: WireCaller, input: Parameters<InboxOperations["Files_read"]>[1]) {
		return this.#result("Files_read", caller, readFile(caller, input.uploadId, input.owner));
	}

	Groups_list(caller: WireCaller, _input: Record<string, never>) {
		return this.#result("Groups_list", caller, listGroups(caller));
	}

	Settings_read(caller: WireCaller, _input: Record<string, never>) {
		return this.#result("Settings_read", caller, readSettings(caller));
	}

	Settings_update(caller: WireCaller, input: Parameters<InboxOperations["Settings_update"]>[1]) {
		return this.#result("Settings_update", caller, updateSettings(caller, input));
	}

	Groups_create(caller: WireCaller, input: Parameters<InboxOperations["Groups_create"]>[1]) {
		return this.#result("Groups_create", caller, createGroup(caller, input.name));
	}

	Groups_rename(caller: WireCaller, input: Parameters<InboxOperations["Groups_rename"]>[1]) {
		return this.#result("Groups_rename", caller, renameGroup(caller, input.id, input.name));
	}

	Groups_remove(caller: WireCaller, input: Parameters<InboxOperations["Groups_remove"]>[1]) {
		return this.#result("Groups_remove", caller, removeGroup(caller, input.id));
	}

	Groups_setMembers(
		caller: WireCaller,
		input: Parameters<InboxOperations["Groups_setMembers"]>[1],
	) {
		return this.#result("Groups_setMembers", caller, setMembers(caller, input.id, input.members));
	}

	Uploads_store(_caller: WireCaller, input: Parameters<InboxOperations["Uploads_store"]>[1]) {
		return this.#result(
			"Uploads_store",
			undefined,
			storeUpload({
				storeRef: input.storeRef,
				token: input.token,
				contentType: input["Content-Type"],
				length: input.length,
				body: input.body,
			}),
		);
	}

	// Every argument is required in position, as `CoreCalls` has it, each `undefined` when there is none.
	askQuestion(
		caller: WireCaller,
		input: QuestionInput,
		client: string | undefined,
		wait: Wait | undefined,
		mode: OpenMode | undefined,
	) {
		return this.#result("askQuestion", caller, askQuestion(caller, input, client, wait, mode));
	}

	requestReview(
		caller: WireCaller,
		input: ReviewInput,
		client: string | undefined,
		wait: Wait | undefined,
		mode: OpenMode | undefined,
	) {
		return this.#result("requestReview", caller, requestReview(caller, input, client, wait, mode));
	}

	requestAction(
		caller: WireCaller,
		input: ActionInput,
		client: string | undefined,
		wait: Wait | undefined,
		mode: OpenMode | undefined,
	) {
		return this.#result("requestAction", caller, requestAction(caller, input, client, wait, mode));
	}

	sendUpdate(
		caller: WireCaller,
		input: UpdateInput,
		client: string | undefined,
		wait: Wait | undefined,
		mode: OpenMode | undefined,
	) {
		return this.#result("sendUpdate", caller, sendUpdate(caller, input, client, wait, mode));
	}

	// Always blocking: a hook's call waits for the person, and is never a task.
	reviewPlan(
		caller: WireCaller,
		input: PlanReviewInput,
		client: string | undefined,
		wait: Wait,
		mode: OpenMode | undefined,
	) {
		return this.#result("reviewPlan", caller, reviewPlan(caller, input, client, wait, mode));
	}

	askPermission(
		caller: WireCaller,
		input: PermissionInput,
		client: string | undefined,
		wait: Wait,
		mode: OpenMode | undefined,
	) {
		return this.#result("askPermission", caller, askPermission(caller, input, client, wait, mode));
	}

	// It waits for nothing, and is never a task, so it takes no wait.
	permissionDenied(
		caller: WireCaller,
		input: PermissionDeniedInput,
		client: string | undefined,
		mode: OpenMode | undefined,
	) {
		return this.#result("permissionDenied", caller, permissionDenied(caller, input, client, mode));
	}

	terminalAnswered(caller: WireCaller, input: TerminalAnsweredInput) {
		return this.#result("terminalAnswered", caller, terminalAnswered(caller, input));
	}

	elicitationAnswered(
		caller: WireCaller,
		id: string,
		decision: "allow" | "deny" | "cancel" | "withdrawn" | "unanswered",
	) {
		return this.#result("elicitationAnswered", caller, elicitationAnswered(caller, id, decision));
	}

	sessionProject(caller: WireCaller, input: SessionProjectInput) {
		return this.#result("sessionProject", caller, sessionProject(caller, input));
	}

	updateAsk(caller: WireCaller, input: UpdateAskInput, wait?: Wait) {
		return this.#result("updateAsk", caller, updateAsk(caller, input, wait));
	}

	closeAsk(caller: WireCaller, input: CloseAskInput) {
		return this.#result("closeAsk", caller, closeAsk(caller, input));
	}

	searchAsks(caller: WireCaller, input: Parameters<CoreCalls["searchAsks"]>[1]) {
		return this.#result("searchAsks", caller, searchAsks(caller, input));
	}

	readAsk(caller: WireCaller, input: Parameters<CoreCalls["readAsk"]>[1], wait?: Wait) {
		return this.#result("readAsk", caller, readAsk(caller, input, wait));
	}

	followTask(caller: WireCaller, taskId: string, pollMs?: PollIntervals, wait?: Wait) {
		return this.#result(
			"followTask",
			caller,
			wait === undefined
				? followTask(caller, taskId, pollMs)
				: heldTask(caller, taskId, pollMs ?? POLL_INTERVALS, wait, (after) => {
						this.ctx.waitUntil(after);
					}),
		);
	}

	cancelTask(caller: WireCaller, taskId: string, pollMs?: PollIntervals) {
		return this.#result("cancelTask", caller, cancelTask(caller, taskId, pollMs));
	}

	cancelCall(caller: WireCaller, call: string) {
		return this.#result("cancelCall", caller, cancelCall(caller, call));
	}

	createUpload(caller: WireCaller, contentType: UploadType) {
		return this.#result("createUpload", caller, createUpload(caller, contentType));
	}

	pausedNow(caller: WireCaller) {
		return this.#result("pausedNow", caller, pausedNow(caller));
	}

	/**
	 * An inbox's socket upgrade, answered as a `Response` to every caller, whatever it names: a raw
	 * call (`RAW_CALLS`), whose failures are responses too, as a store's own socket failures are. A
	 * store that never answered is 503 `core.retry_later`, with `Retry-After`; a core that can't run
	 * any call is 500 `server.not_configured`, saying what its setting must be; a defect is 500
	 * `server.defect`, naming the incident its line names. The edge passes the answer through.
	 */
	override async fetch(request: Request): Promise<Response> {
		const result = await this.#result("fetch", undefined, connect(request));

		if (result.ok) {
			return result.data;
		}

		const { error } = result;

		switch (error.code) {
			case "StoreUnreachable":
				return Response.json(problem("core.retry_later", "A store didn't answer. Try again."), {
					status: 503,
					headers: { "Retry-After": String(RETRY_AFTER_SECONDS) },
				});
			case "NotConfigured":
				return Response.json(problem("server.not_configured", error.message), { status: 500 });
			case "CallDied":
			case "CallInvalid":
			case "RemovalLate":
				return Response.json(
					problem(
						"server.defect",
						`Something went wrong in Loopback. Incident ${error.incident ?? newIncident()}.`,
					),
					{ status: 500 },
				);
		}
	}

	erase(space: string) {
		return this.#result("erase", space, erase(space));
	}

	removePerson(space: string, person: string, removal?: Removal) {
		return this.#result(
			"removePerson",
			space,
			Effect.suspend(() =>
				eachToItsEnd(
					removePerson(space, person, removalNamed(removal)),
					this[coreRemovalHook](space, person, removal),
				),
			),
			removalBug(removal),
		);
	}

	pause(space: string, said: ReadonlyArray<PauseWord>, revision: number) {
		return this.#result(
			"pause",
			space,
			Effect.tap(pause(space, said, revision), () => this[corePauseHook](space, said, revision)),
		);
	}

	attention(space: string, person: string) {
		return this.#result("attention", space, attention(space, person));
	}

	groupsOf(space: string, person: string) {
		return this.#result("groupsOf", space, groupsOf(space, person));
	}

	async revision() {
		return REVISION;
	}

	/**
	 * Answers once the space's store answers and the core can reach its people's stores, and once a
	 * deployment's own readiness has, after it, inside the same call (`coreReadyHook`).
	 */
	ready(space: string) {
		return this.#result(
			"ready",
			space,
			Effect.andThen(
				ready(space),
				Effect.suspend(() => this[coreReadyHook](space)),
			),
		);
	}

	edgeBuild(space: string, build: string) {
		return this.#result("edgeBuild", space, edgeBuild(space, build));
	}

	// What no host should send is answered `CallInvalid` before the call runs, as the host's bug.
	async setPicture(
		space: string,
		holder: PictureHolder,
		id: string,
		body: ReadableStream<Uint8Array>,
		length: number,
	) {
		return this.#result(
			"setPicture",
			space,
			setPicture(space, holder, id, body, length, this.env.IMAGES),
			await pictureBug(holder, id, body, length),
		);
	}

	keepPicture(
		space: string,
		holder: PictureHolder,
		id: string,
		held?: string | null,
		own?: ReadonlyArray<string>,
	) {
		return this.#result(
			"keepPicture",
			space,
			keepPicture(space, holder, id, held, own),
			keepBug(holder, id, held, own),
		);
	}

	readPicture(space: string, holder: PictureHolder, id: string) {
		return this.#result("readPicture", space, readPicture(space, holder, id), holderBug(holder));
	}

	removePicture(space: string, holder: PictureHolder) {
		return this.#result("removePicture", space, removePicture(space, holder), holderBug(holder));
	}
}
