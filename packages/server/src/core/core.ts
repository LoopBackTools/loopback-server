import type {
	ActionInput,
	Audience,
	CloseAskInput,
	Feed,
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
import { REVISION } from "@loopbacktools/contract/schema";
import { exports, WorkerEntrypoint } from "cloudflare:workers";
import { Cause, Clock, Effect, Exit, Layer, ManagedRuntime, Predicate } from "effect";
import { EVENTS } from "../log/events.ts";
import { log, loggerLayer, SafeMessage } from "../log/index.ts";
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
	checkHolder,
	checkKeep,
	checkPicture,
	keepPicture,
	readPicture,
	removePicture,
	setPicture,
} from "./pictures.ts";
import { StoreUnreachable } from "../rpc.ts";
import type {
	Caller,
	CoreRpc,
	InboxOperations,
	OpenMode,
	PauseWord,
	PictureHolder,
	PollIntervals,
	Wait,
} from "../rpc.ts";
import type { Space } from "./space/object.ts";
import type { Person } from "./space/person.ts";
import { buildOf } from "../restart.ts";
import { locationOf } from "./space/rpc.ts";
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
				Spaces.layer(stores, { revision: REVISION, build: buildOf(env) }, locationOf(env)),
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

/**
 * What a call that died fails with across RPC: fixed text, whatever died, so nothing a store's error
 * quoted (a reply's words in a `SyntaxError`, a row in a D1 error) leaves the core, in the error its
 * caller gets or in what the runtime records of the call. The core logged what died, once, where it
 * happened, and its caller, which gets this marked `remote`, logs it no more. A call that died of a
 * store that never answered fails with `StoreUnreachable` instead.
 */
export class CallDied extends Error {
	static readonly [SafeMessage] = "A call to the core died. The core logged why.";
	override readonly name = "CallDied";
	constructor() {
		super(CallDied[SafeMessage]);
	}
}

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
	 * Runs a call. Its error channel is `never`: every declared error is already an answer. What remains
	 * died, and is logged here, where it happened, with its type and frames and never its message:
	 * - a store that never answered (`SpaceUnreachable`), the core's call to it or another store's,
	 *   as a warning, when nothing else died beside it (`unreachable`), since it passes, as a new
	 *   core's stores answer after its first seconds, and isn't the operator's to fix; the call fails
	 *   with `StoreUnreachable`, which a caller that waits for a new core tells by name;
	 * - anything else as an error, and the call fails with `CallDied`.
	 *
	 * A runtime it can't build, as with a setting it can't use, is logged here too, as an error a person
	 * must fix (`core.not_configured`), with what was thrown and never its message, and fails the call
	 * with `CallDied`.
	 *
	 * Each line names the call, `loopback.call`, the method's name, as the edge's own line for it does
	 * (`edge.core_failed`), and the space it was called for, `loopback.space.id`, so an incident the edge
	 * answered leads to this line. A call only interrupted is not logged.
	 *
	 * A call is for a space, named, or for a caller, whose space it is: every store a caller's call
	 * reaches is told the build of the edge they came through, when it named one (`Caller.edgeBuild`,
	 * `Spaces.calledThrough`).
	 */
	async #run<A>(
		call: keyof CoreRpc,
		on: Caller | string | undefined,
		effect: Effect.Effect<A, never, CoreServices>,
	): Promise<A> {
		const space = on === undefined || Predicate.isString(on) ? on : on.space;

		// Read as the core reads anything a caller says of itself over RPC: a build that isn't text is
		// none.
		const throughBuild =
			on === undefined || Predicate.isString(on) || !Predicate.isString(on.edgeBuild)
				? undefined
				: on.edgeBuild;

		const ids =
			space === undefined
				? { "loopback.call": call }
				: { "loopback.call": call, "loopback.space.id": space };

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
			throw new CallDied();
		}

		// SAFETY: as for the stores, an entrypoint is made by its class, whose static clock this is.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- read off the class that made this entrypoint, as its stores are, so a test's core holds the clock it names
		const clock = (this.constructor as typeof Core).clock(space);

		const exit = await runtime.runPromiseExit(
			effect.pipe(
				(run) =>
					throughBuild === undefined
						? run
						: Effect.updateService(run, Spaces, (spaces) => spaces.calledThrough(throughBuild)),
				(run) => (clock === undefined ? run : Effect.provideService(run, Clock.Clock, clock)),
				Effect.tapCause((cause) => {
					if (Cause.hasInterruptsOnly(cause)) {
						return Effect.void;
					}

					return unreachable(cause)
						? Effect.logWarning("A store didn't answer a call to the core", cause).pipe(
								Effect.annotateLogs({ event: EVENTS.storeUnreachable, ...ids }),
							)
						: Effect.logError("A call to the core died", cause).pipe(
								Effect.annotateLogs({ event: EVENTS.callDied, ...ids }),
							);
				}),
			),
		);

		if (Exit.isSuccess(exit)) {
			return exit.value;
		}

		throw unreachable(exit.cause) ? new StoreUnreachable() : new CallDied();
	}

	Session_whoami(caller: Caller, _input: Record<string, never>) {
		return this.#run("Session_whoami", caller, whoami(caller));
	}

	EventTickets_issue(caller: Caller, input: { readonly feed: Feed }) {
		return this.#run("EventTickets_issue", caller, issueTicket(caller, input.feed));
	}

	RoomTickets_issue(caller: Caller, input: Parameters<InboxOperations["RoomTickets_issue"]>[1]) {
		return this.#run(
			"RoomTickets_issue",
			caller,
			issueRoomTicket(caller, input.id, input.owner, input.hz),
		);
	}

	Snapshots_read(caller: Caller, _input: Record<string, never>) {
		return this.#run("Snapshots_read", caller, snapshot(caller));
	}

	Asks_list(caller: Caller, input: Parameters<InboxOperations["Asks_list"]>[1]) {
		return this.#run("Asks_list", caller, list(caller, input));
	}

	Asks_read(caller: Caller, input: Parameters<InboxOperations["Asks_read"]>[1]) {
		return this.#run("Asks_read", caller, read(caller, input.id, input.owner));
	}

	Asks_reply(caller: Caller, input: Parameters<InboxOperations["Asks_reply"]>[1]) {
		return this.#run("Asks_reply", caller, reply(caller, input.id, input.owner, input.reply));
	}

	Asks_snooze(caller: Caller, input: Parameters<InboxOperations["Asks_snooze"]>[1]) {
		return this.#run("Asks_snooze", caller, snooze(caller, input.id, input.owner, input.until));
	}

	Asks_wake(caller: Caller, input: Parameters<InboxOperations["Asks_wake"]>[1]) {
		return this.#run("Asks_wake", caller, wake(caller, input.id, input.owner));
	}

	Asks_archive(caller: Caller, input: Parameters<InboxOperations["Asks_archive"]>[1]) {
		return this.#run("Asks_archive", caller, archive(caller, input.id, input.owner));
	}

	Asks_unarchive(caller: Caller, input: Parameters<InboxOperations["Asks_unarchive"]>[1]) {
		return this.#run("Asks_unarchive", caller, unarchive(caller, input.id, input.owner));
	}

	Asks_setAudience(caller: Caller, input: Parameters<InboxOperations["Asks_setAudience"]>[1]) {
		const { workspace, groups, canDecide } = input;
		const audience: Audience = { workspace, groups, canDecide };

		if (input.people !== undefined) {
			audience.people = input.people;
		}

		return this.#run(
			"Asks_setAudience",
			caller,
			setAudience(caller, input.id, input.owner, audience),
		);
	}

	Files_read(caller: Caller, input: Parameters<InboxOperations["Files_read"]>[1]) {
		return this.#run("Files_read", caller, readFile(caller, input.uploadId, input.owner));
	}

	Groups_list(caller: Caller, _input: Record<string, never>) {
		return this.#run("Groups_list", caller, listGroups(caller));
	}

	Settings_read(caller: Caller, _input: Record<string, never>) {
		return this.#run("Settings_read", caller, readSettings(caller));
	}

	Settings_update(caller: Caller, input: Parameters<InboxOperations["Settings_update"]>[1]) {
		return this.#run("Settings_update", caller, updateSettings(caller, input));
	}

	Groups_create(caller: Caller, input: Parameters<InboxOperations["Groups_create"]>[1]) {
		return this.#run("Groups_create", caller, createGroup(caller, input.name));
	}

	Groups_rename(caller: Caller, input: Parameters<InboxOperations["Groups_rename"]>[1]) {
		return this.#run("Groups_rename", caller, renameGroup(caller, input.id, input.name));
	}

	Groups_remove(caller: Caller, input: Parameters<InboxOperations["Groups_remove"]>[1]) {
		return this.#run("Groups_remove", caller, removeGroup(caller, input.id));
	}

	Groups_setMembers(caller: Caller, input: Parameters<InboxOperations["Groups_setMembers"]>[1]) {
		return this.#run("Groups_setMembers", caller, setMembers(caller, input.id, input.members));
	}

	Uploads_store(_caller: Caller, input: Parameters<InboxOperations["Uploads_store"]>[1]) {
		return this.#run(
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

	// Every argument is required in position, as `CoreRpc` has it, each `undefined` when there is none.
	askQuestion(
		caller: Caller,
		input: QuestionInput,
		client: string | undefined,
		wait: Wait | undefined,
		mode: OpenMode | undefined,
	) {
		return this.#run("askQuestion", caller, askQuestion(caller, input, client, wait, mode));
	}

	requestReview(
		caller: Caller,
		input: ReviewInput,
		client: string | undefined,
		wait: Wait | undefined,
		mode: OpenMode | undefined,
	) {
		return this.#run("requestReview", caller, requestReview(caller, input, client, wait, mode));
	}

	requestAction(
		caller: Caller,
		input: ActionInput,
		client: string | undefined,
		wait: Wait | undefined,
		mode: OpenMode | undefined,
	) {
		return this.#run("requestAction", caller, requestAction(caller, input, client, wait, mode));
	}

	sendUpdate(
		caller: Caller,
		input: UpdateInput,
		client: string | undefined,
		wait: Wait | undefined,
		mode: OpenMode | undefined,
	) {
		return this.#run("sendUpdate", caller, sendUpdate(caller, input, client, wait, mode));
	}

	// Always blocking: a hook's call waits for the person, and is never a task.
	reviewPlan(
		caller: Caller,
		input: PlanReviewInput,
		client: string | undefined,
		wait: Wait,
		mode: OpenMode | undefined,
	) {
		return this.#run("reviewPlan", caller, reviewPlan(caller, input, client, wait, mode));
	}

	askPermission(
		caller: Caller,
		input: PermissionInput,
		client: string | undefined,
		wait: Wait,
		mode: OpenMode | undefined,
	) {
		return this.#run("askPermission", caller, askPermission(caller, input, client, wait, mode));
	}

	// It waits for nothing, and is never a task, so it takes no wait.
	permissionDenied(
		caller: Caller,
		input: PermissionDeniedInput,
		client: string | undefined,
		mode: OpenMode | undefined,
	) {
		return this.#run("permissionDenied", caller, permissionDenied(caller, input, client, mode));
	}

	terminalAnswered(caller: Caller, input: TerminalAnsweredInput) {
		return this.#run("terminalAnswered", caller, terminalAnswered(caller, input));
	}

	elicitationAnswered(
		caller: Caller,
		id: string,
		decision: "allow" | "deny" | "cancel" | "withdrawn" | "unanswered",
	) {
		return this.#run("elicitationAnswered", caller, elicitationAnswered(caller, id, decision));
	}

	sessionProject(caller: Caller, input: SessionProjectInput) {
		return this.#run("sessionProject", caller, sessionProject(caller, input));
	}

	updateAsk(caller: Caller, input: UpdateAskInput, wait?: Wait) {
		return this.#run("updateAsk", caller, updateAsk(caller, input, wait));
	}

	closeAsk(caller: Caller, input: CloseAskInput) {
		return this.#run("closeAsk", caller, closeAsk(caller, input));
	}

	searchAsks(caller: Caller, input: Parameters<CoreRpc["searchAsks"]>[1]) {
		return this.#run("searchAsks", caller, searchAsks(caller, input));
	}

	readAsk(caller: Caller, input: Parameters<CoreRpc["readAsk"]>[1], wait?: Wait) {
		return this.#run("readAsk", caller, readAsk(caller, input, wait));
	}

	followTask(caller: Caller, taskId: string, pollMs?: PollIntervals, wait?: Wait) {
		return this.#run(
			"followTask",
			caller,
			wait === undefined
				? followTask(caller, taskId, pollMs)
				: heldTask(caller, taskId, pollMs ?? POLL_INTERVALS, wait, (after) => {
						this.ctx.waitUntil(after);
					}),
		);
	}

	cancelTask(caller: Caller, taskId: string, pollMs?: PollIntervals) {
		return this.#run("cancelTask", caller, cancelTask(caller, taskId, pollMs));
	}

	cancelCall(caller: Caller, call: string) {
		return this.#run("cancelCall", caller, cancelCall(caller, call));
	}

	createUpload(caller: Caller, contentType: UploadType) {
		return this.#run("createUpload", caller, createUpload(caller, contentType));
	}

	pausedNow(caller: Caller) {
		return this.#run("pausedNow", caller, pausedNow(caller));
	}

	override fetch(request: Request) {
		return this.#run("fetch", undefined, connect(request));
	}

	erase(space: string) {
		return this.#run("erase", space, erase(space));
	}

	removePerson(space: string, person: string) {
		return this.#run("removePerson", space, removePerson(space, person));
	}

	pause(space: string, said: ReadonlyArray<PauseWord>, revision: number) {
		return this.#run("pause", space, pause(space, said, revision));
	}

	async revision() {
		return REVISION;
	}

	ready(space: string) {
		return this.#run("ready", space, ready(space));
	}

	edgeBuild(space: string, build: string) {
		return this.#run("edgeBuild", space, edgeBuild(space, build));
	}

	// What no host should send is thrown before the call runs, as the host's bug.
	async setPicture(
		space: string,
		holder: PictureHolder,
		id: string,
		body: ReadableStream<Uint8Array>,
		length: number,
	) {
		await checkPicture(holder, id, body, length);

		return this.#run(
			"setPicture",
			space,
			setPicture(space, holder, id, body, length, this.env.IMAGES),
		);
	}

	keepPicture(
		space: string,
		holder: PictureHolder,
		id: string,
		held?: string | null,
		own?: ReadonlyArray<string>,
	) {
		checkKeep(holder, id, held, own);

		return this.#run("keepPicture", space, keepPicture(space, holder, id, held, own));
	}

	readPicture(space: string, holder: PictureHolder, id: string) {
		checkHolder(holder);

		return this.#run("readPicture", space, readPicture(space, holder, id));
	}

	removePicture(space: string, holder: PictureHolder) {
		checkHolder(holder);

		return this.#run("removePicture", space, removePicture(space, holder));
	}
}
