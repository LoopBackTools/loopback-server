import type {
	ActionInput,
	CloseAskInput,
	Feed,
	PermissionInput,
	PlanReviewInput,
	TerminalAnsweredInput,
	UploadType,
	QuestionInput,
	ReviewInput,
	UpdateAskInput,
	UpdateInput,
} from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { exports, WorkerEntrypoint } from "cloudflare:workers";
import { Cause, Effect, Exit, Layer, ManagedRuntime } from "effect";
import { EVENTS } from "../log/events.ts";
import { log, loggerLayer, SafeMessage } from "../log/index.ts";
import { CORE } from "../log/server.ts";
import * as agent from "./agent.ts";
import type { CoreBindings } from "./env.ts";
import { Files } from "./files.ts";
import * as inbox from "./inbox.ts";
import {
	type Caller,
	type CoreRpc,
	type InboxOperations,
	type OpenMode,
	type PollIntervals,
	StoreUnreachable,
	type Wait,
} from "../rpc.ts";
import type { Space } from "./space/object.ts";
import type { Person } from "./space/person.ts";
import { buildOf, locationOf } from "./space/rpc.ts";
import { SpaceUnreachable } from "./space/services.ts";
import { Spaces, type StoreNamespaces } from "./spaces.ts";

type CoreServices = Spaces | Files;

type CoreRuntime = ManagedRuntime.ManagedRuntime<CoreServices, never>;

/**
 * The Worker's `Space` and `Person` classes, as the runtime binds every Durable Object class a
 * Worker exports: no binding names the Worker, so a core deployed under any name reaches its own.
 * Read at every use: on a core created seconds ago they can be undefined at first.
 */
const namespaces: StoreNamespaces = {
	space: () => (exports as unknown as { readonly Space: DurableObjectNamespace<Space> }).Space,
	person: () => (exports as unknown as { readonly Person: DurableObjectNamespace<Person> }).Person,
};

/**
 * One runtime per environment, built only from binding-backed layers, so nothing one call leaves
 * pending is waited on by another. Every store is called as this code, revision and build, so a
 * store on older code restarts onto it, and made at the deployment's location. Its lines are the
 * core's, through the line's helper, which Workers Logs stores.
 */
const runtimes = new WeakMap<object, CoreRuntime>();
const runtimeOf = (env: CoreBindings): CoreRuntime => {
	let runtime = runtimes.get(env);
	if (runtime === undefined) {
		runtime = ManagedRuntime.make(
			Layer.mergeAll(
				Spaces.layer(namespaces, { revision: REVISION, build: buildOf(env) }, locationOf(env)),
				Files.layer(env.FILES),
				loggerLayer(CORE),
			),
		);
		runtimes.set(env, runtime);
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

/** Whether a call died of a store that never answered it (`SpaceUnreachable`), rather than a defect. */
const unreachable = (cause: Cause.Cause<unknown>) =>
	Cause.squash(cause) instanceof SpaceUnreachable;

/**
 * Runs a call. Its error channel is `never`: every declared error is already an answer. What remains
 * died, and is logged here, where it happened, with its type and frames and never its message:
 * - a store that never answered (`SpaceUnreachable`) as a warning, since it passes, as a new core's
 *   stores answer after its first seconds, and isn't the operator's to fix; the call fails with
 *   `StoreUnreachable`, which a caller that waits for a new core tells by name;
 * - anything else as an error, and the call fails with `CallDied`.
 *
 * A runtime it can't build, as with a setting it can't use, is logged here too, as an error a person
 * must fix (`core.not_configured`), with what was thrown and never its message, and fails the call
 * with `CallDied`.
 *
 * Each line names the call, `loopback.call`, the method's name, as the edge's own line for it does
 * (`edge.core_failed`), and the space it was called for, `loopback.space.id`, so an incident the edge
 * answered leads to this line. A call only interrupted is not logged.
 */
const run = async <A>(
	env: CoreBindings,
	call: keyof CoreRpc,
	space: string | undefined,
	effect: Effect.Effect<A, never, CoreServices>,
): Promise<A> => {
	const ids = {
		"loopback.call": call,
		...(space === undefined ? {} : { "loopback.space.id": space }),
	};
	let runtime: CoreRuntime;
	try {
		runtime = runtimeOf(env);
	} catch (failure) {
		write.error(
			EVENTS.coreNotConfigured,
			"The core isn't configured, so no call can run",
			ids,
			failure,
		);
		throw new CallDied();
	}
	const exit = await runtime.runPromiseExit(
		effect.pipe(
			Effect.tapCause((cause) => {
				if (Cause.hasInterruptsOnly(cause)) return Effect.void;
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
	if (Exit.isSuccess(exit)) return exit.value;
	throw unreachable(exit.cause) ? new StoreUnreachable() : new CallDied();
};

/**
 * The core: every workspace's stores, their asks and their files, served to edges over RPC and to
 * nothing else. It has no public address, so it trusts its callers to have established who is
 * calling. It routes each call to its store: an agent's to its person's, an inbox's single-ask call
 * by the owner it names, and a list to the caller's store and the workspace's, merged.
 */
export class Core extends WorkerEntrypoint<CoreBindings> implements CoreRpc {
	Session_whoami(caller: Caller, _input: Record<string, never>) {
		return run(this.env, "Session_whoami", caller.space, inbox.whoami(caller));
	}

	EventTickets_issue(caller: Caller, input: { readonly feed: Feed }) {
		return run(this.env, "EventTickets_issue", caller.space, inbox.issueTicket(caller, input.feed));
	}

	Snapshots_read(caller: Caller, _input: Record<string, never>) {
		return run(this.env, "Snapshots_read", caller.space, inbox.snapshot(caller));
	}

	Asks_list(caller: Caller, input: Parameters<InboxOperations["Asks_list"]>[1]) {
		return run(this.env, "Asks_list", caller.space, inbox.list(caller, input));
	}

	Asks_read(caller: Caller, input: Parameters<InboxOperations["Asks_read"]>[1]) {
		return run(this.env, "Asks_read", caller.space, inbox.read(caller, input.id, input.owner));
	}

	Asks_reply(caller: Caller, input: Parameters<InboxOperations["Asks_reply"]>[1]) {
		return run(
			this.env,
			"Asks_reply",
			caller.space,
			inbox.reply(caller, input.id, input.owner, input.reply),
		);
	}

	Asks_snooze(caller: Caller, input: Parameters<InboxOperations["Asks_snooze"]>[1]) {
		return run(
			this.env,
			"Asks_snooze",
			caller.space,
			inbox.snooze(caller, input.id, input.owner, input.until),
		);
	}

	Asks_wake(caller: Caller, input: Parameters<InboxOperations["Asks_wake"]>[1]) {
		return run(this.env, "Asks_wake", caller.space, inbox.wake(caller, input.id, input.owner));
	}

	Asks_archive(caller: Caller, input: Parameters<InboxOperations["Asks_archive"]>[1]) {
		return run(
			this.env,
			"Asks_archive",
			caller.space,
			inbox.archive(caller, input.id, input.owner),
		);
	}

	Asks_unarchive(caller: Caller, input: Parameters<InboxOperations["Asks_unarchive"]>[1]) {
		return run(
			this.env,
			"Asks_unarchive",
			caller.space,
			inbox.unarchive(caller, input.id, input.owner),
		);
	}

	Asks_setAudience(caller: Caller, input: Parameters<InboxOperations["Asks_setAudience"]>[1]) {
		const { workspace, groups, canDecide } = input;
		return run(
			this.env,
			"Asks_setAudience",
			caller.space,
			inbox.setAudience(caller, input.id, input.owner, { workspace, groups, canDecide }),
		);
	}

	Files_read(caller: Caller, input: Parameters<InboxOperations["Files_read"]>[1]) {
		return run(
			this.env,
			"Files_read",
			caller.space,
			inbox.readFile(caller, input.uploadId, input.owner),
		);
	}

	Groups_list(caller: Caller, _input: Record<string, never>) {
		return run(this.env, "Groups_list", caller.space, inbox.listGroups(caller));
	}

	Groups_create(caller: Caller, input: Parameters<InboxOperations["Groups_create"]>[1]) {
		return run(this.env, "Groups_create", caller.space, inbox.createGroup(caller, input.name));
	}

	Groups_rename(caller: Caller, input: Parameters<InboxOperations["Groups_rename"]>[1]) {
		return run(
			this.env,
			"Groups_rename",
			caller.space,
			inbox.renameGroup(caller, input.id, input.name),
		);
	}

	Groups_remove(caller: Caller, input: Parameters<InboxOperations["Groups_remove"]>[1]) {
		return run(this.env, "Groups_remove", caller.space, inbox.removeGroup(caller, input.id));
	}

	Groups_setMembers(caller: Caller, input: Parameters<InboxOperations["Groups_setMembers"]>[1]) {
		return run(
			this.env,
			"Groups_setMembers",
			caller.space,
			inbox.setMembers(caller, input.id, input.members),
		);
	}

	Uploads_store(_caller: Caller, input: Parameters<InboxOperations["Uploads_store"]>[1]) {
		return run(
			this.env,
			"Uploads_store",
			undefined,
			inbox.storeUpload({
				spaceId: input.spaceId,
				token: input.token,
				contentType: input["Content-Type"],
				length: input.length,
				body: input.body,
			}),
		);
	}

	// Each argument past the input is optional here, where an edge from before it sends fewer.
	// `CoreRpc` requires them in position, so every edge and wrapper passes each one on.
	askQuestion(caller: Caller, input: QuestionInput, client?: string, wait?: Wait, mode?: OpenMode) {
		return run(
			this.env,
			"askQuestion",
			caller.space,
			agent.askQuestion(caller, input, client, wait, mode),
		);
	}

	requestReview(caller: Caller, input: ReviewInput, client?: string, wait?: Wait, mode?: OpenMode) {
		return run(
			this.env,
			"requestReview",
			caller.space,
			agent.requestReview(caller, input, client, wait, mode),
		);
	}

	requestAction(caller: Caller, input: ActionInput, client?: string, wait?: Wait, mode?: OpenMode) {
		return run(
			this.env,
			"requestAction",
			caller.space,
			agent.requestAction(caller, input, client, wait, mode),
		);
	}

	sendUpdate(caller: Caller, input: UpdateInput, client?: string, wait?: Wait, mode?: OpenMode) {
		return run(
			this.env,
			"sendUpdate",
			caller.space,
			agent.sendUpdate(caller, input, client, wait, mode),
		);
	}

	// Always blocking: a hook's call waits for the person, and is never a task.
	reviewPlan(
		caller: Caller,
		input: PlanReviewInput,
		client: string | undefined,
		wait: Wait,
		mode?: OpenMode,
	) {
		return run(
			this.env,
			"reviewPlan",
			caller.space,
			agent.reviewPlan(caller, input, client, wait, mode),
		);
	}

	askPermission(
		caller: Caller,
		input: PermissionInput,
		client: string | undefined,
		wait: Wait,
		mode?: OpenMode,
	) {
		return run(
			this.env,
			"askPermission",
			caller.space,
			agent.askPermission(caller, input, client, wait, mode),
		);
	}

	terminalAnswered(caller: Caller, input: TerminalAnsweredInput) {
		return run(this.env, "terminalAnswered", caller.space, agent.terminalAnswered(caller, input));
	}

	updateAsk(caller: Caller, input: UpdateAskInput, wait?: Wait) {
		return run(this.env, "updateAsk", caller.space, agent.updateAsk(caller, input, wait));
	}

	closeAsk(caller: Caller, input: CloseAskInput) {
		return run(this.env, "closeAsk", caller.space, agent.closeAsk(caller, input));
	}

	searchAsks(caller: Caller, input: Parameters<CoreRpc["searchAsks"]>[1]) {
		return run(this.env, "searchAsks", caller.space, agent.searchAsks(caller, input));
	}

	readAsk(caller: Caller, input: Parameters<CoreRpc["readAsk"]>[1]) {
		return run(this.env, "readAsk", caller.space, agent.readAsk(caller, input));
	}

	followTask(caller: Caller, taskId: string, pollMs?: PollIntervals) {
		return run(this.env, "followTask", caller.space, agent.followTask(caller, taskId, pollMs));
	}

	cancelTask(caller: Caller, taskId: string, pollMs?: PollIntervals) {
		return run(this.env, "cancelTask", caller.space, agent.cancelTask(caller, taskId, pollMs));
	}

	cancelCall(caller: Caller, call: string) {
		return run(this.env, "cancelCall", caller.space, agent.cancelCall(caller, call));
	}

	createUpload(caller: Caller, contentType: UploadType) {
		return run(this.env, "createUpload", caller.space, agent.createUpload(caller, contentType));
	}

	override fetch(request: Request) {
		return run(this.env, "fetch", undefined, inbox.connect(request));
	}

	erase(space: string) {
		return run(this.env, "erase", space, inbox.erase(space));
	}

	removePerson(space: string, person: string) {
		return run(this.env, "removePerson", space, inbox.removePerson(space, person));
	}

	async revision() {
		return REVISION;
	}
}
