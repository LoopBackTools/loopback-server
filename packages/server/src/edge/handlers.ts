import { peopleOf, problem, UPLOAD_NOT_FOUND } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import type { Context } from "hono";
import type { CoreCalls, FileAnswer } from "../rpc/types.ts";
import { wrapTicket } from "./addresses.ts";
import { AGENT_OPERATIONS, coreOnFirstUse } from "./agent.ts";
import type { AgentCaller } from "./agent.ts";
import type { EdgeCall } from "./call.ts";
import { profileOf, unknownClient } from "./clients/profiles.ts";
import type { Operations } from "./generated/app.gen.ts";
import type { AppEnv } from "./generated/runtime.gen.ts";
import type { Access } from "./ports.ts";
import { Refused } from "./problems.ts";
import { COMMIT, VERSION } from "../log/generated/version.gen.ts";
import { edgeRuntime, logUnsaid, noCore, run } from "./run.ts";
import { socketUntil } from "./sockets.ts";
import { waitOn } from "./wait.ts";

/** Where the gate opened a gated operation's call, which it always has. */
const accessOf = (call: EdgeCall): Access => {
	if (call.access === null) {
		throw new Error("A gated operation was called without access.");
	}

	return call.access;
};

/** The core of the workspace the call's access opens. */
const coreOf = (call: EdgeCall): Promise<CoreCalls> => call.core(accessOf(call).workspace);

/**
 * A file the core streams over RPC, its body cancelled as the caller leaves (`call.signal`). The
 * core's call stays open until whoever it handed the stream to reads it to its end or cancels it,
 * and a browser that leaves a page while its images load does neither: the runtime then cancels the
 * core's call as hung. The body goes through the runtime's own byte pass-through
 * (`IdentityTransformStream`), piped with the signal, whose abort cancels the core's stream, and
 * the cancel reaches the core over RPC. The core can't read the file whole instead, as a
 * video may be past what one RPC message carries (32 MiB).
 */
const cancelledAsCallerLeaves = <A extends { readonly status: number }>(
	call: EdgeCall,
	answer: A | FileAnswer,
): A | FileAnswer =>
	isFile(answer)
		? {
				...answer,
				body: answer.body.pipeThrough(new IdentityTransformStream(), { signal: call.signal }),
			}
		: answer;

/** Whether the core answered with a file: its only 200, the rest being refusals. */
const isFile = (answer: { readonly status: number }): answer is FileAnswer =>
	answer.status === 200 && "contentType" in answer;

/** What a credential that isn't the person's is told when it tries to answer, snooze or archive. */
const ANSWERING = "Only the person can answer an ask: this credential is an agent's.";

/** What it is told when it tries to make, rename, fill or remove a group. */
const CHANGING_GROUPS = "Only the person can change groups: this credential is an agent's.";

/** What a credential that isn't the person's is told when it tries to change their settings. */
const CHANGING_SETTINGS =
	"Only the person can change their settings: this credential is an agent's.";

/** What it is told when it tries to set an ask's audience. */
const AUDIENCE_SETTING = "Only the person can share an ask: this credential is an agent's.";

/** What it is told when it asks for a pass into a thread's room. */
const ROOM_JOINING = "Only the person can join a thread's room: this credential is an agent's.";

/**
 * A ticket a core issued, named for the workspace it was issued in, as the edge hands it out: a
 * feed's and a room's alike, which the socket is routed by.
 */
const wrapped = <Issued extends { readonly body: { readonly ticket: string } }>(
	workspace: string,
	issued: Issued,
): Issued => ({
	...issued,
	body: { ...issued.body, ticket: wrapTicket(workspace, issued.body.ticket) },
});

/**
 * Runs what only the person may do, for a caller let in with the person's own credential: answering
 * an ask, snoozing it, archiving it or setting its audience, joining its room, and changing the
 * workspace's groups. Any other is refused with 403 `reply.not_a_person` and `refused`, which says
 * what it may not do, before the core hears of it: an agent holding its own credential can't answer
 * its own ask, approving its own plan or permission, edit in its room as the person, nor change who
 * sees what.
 */
const asPerson = async <R>(
	call: EdgeCall,
	refused: string,
	serve: (core: CoreCalls) => Promise<R>,
) =>
	accessOf(call).as === "person"
		? serve(await coreOf(call))
		: { status: 403 as const, body: problem("reply.not_a_person", refused) };

/**
 * Which of `named` the workspace the call's access opens doesn't list, each once, in the order they
 * were named. The caller is never one: the core leaves an ask's owner out of its people, as an owner
 * is never their own sharee, so naming themselves shares nothing, even where the deployment lists no
 * one (`NO_PEOPLE`). It asks the deployment's `people` port only when someone else is named.
 */
const unlisted = async (call: EdgeCall, named: ReadonlyArray<string>) => {
	const caller = accessOf(call).actor.id;
	const others = named.filter((id) => id !== caller);

	if (others.length === 0) {
		return [];
	}

	const listed = await run(
		edgeRuntime,
		call.signal,
		call.requestId,
		call.people.list(accessOf(call)),
	);

	const ids = new Set(listed.map((person) => person.id));

	return [...new Set(others)].filter((id) => !ids.has(id));
};

/**
 * An agent call over HTTP. It reaches the workspace's core only if it needs it, waits for the person
 * as long as the plan allows and the caller's credential lasts, and a failure is thrown on, to be
 * answered as the deployment's problem. For a caller refused new asks, an ask it would have opened,
 * as its call for the inbox's address, is thrown as `Refused`, answered with the refusal's problem at its status. A caller refused all
 * reaches a route only for a hook, and on a hook's that only tells is answered nothing.
 */
const agentOf = (call: EdgeCall): AgentCaller => {
	const access = accessOf(call);
	const { refusedNewAsks: refused } = call;

	const agent: AgentCaller = {
		surface: "http",
		access,
		caller: call.caller,
		core: coreOnFirstUse(() => call.core(access.workspace)),
		origin: call.origin,
		inbox: call.inbox,
		feedback: call.feedback,
		run: (effect) => run(edgeRuntime, call.signal, call.requestId, effect),
		// An HTTP caller hears nothing until the reply: its wait only says whether it is still there.
		wait: (keptMs = 0) => waitOn({ ...call, expiresAt: call.expiresAt - keptMs }),
		failed: (error) => {
			throw error;
		},
		unsaid: (cause) => logUnsaid(cause, call.requestId),
		refuse: (said) => {
			throw new Refused(said);
		},
	};

	if (call.refusedAll !== undefined) {
		return { ...agent, refused: call.refusedAll, refusedAll: true };
	}

	return refused === undefined
		? agent
		: {
				...agent,
				refuseNewAsk: () => {
					throw new Refused(refused);
				},
				refused,
			};
};

/**
 * The handler for each operation the contract declares, built once: the inbox's, straight through
 * to the workspace's core, and the agent's, through `AGENT_OPERATIONS`. Each takes what differs per
 * request from the call the route passes it.
 */
export const HANDLERS = {
	// Which code serves the API is the edge's to say, to anyone: no core is reached, and so no store
	// is woken, as a page asking each time it comes back into view would otherwise wake its own.
	Versions_read: async (call) => {
		const said = { revision: REVISION, server: VERSION };
		const built = call.build === undefined ? said : { ...said, build: call.build };

		return { status: 200, body: COMMIT === undefined ? built : { ...built, commit: COMMIT } };
	},
	// The core knows who the caller is; only the edge knows which credential they held.
	Session_whoami: async (call, input) => {
		const answered = await (await coreOf(call)).Session_whoami(call.caller, input);

		return { ...answered, body: { ...answered.body, credential: accessOf(call).as } };
	},
	// The browser's ticket names its workspace, which the socket is routed by. The socket lasts as long
	// as the credential its ticket is asked for with, as a room's does.
	EventTickets_issue: async (call, input) => {
		const access = accessOf(call);

		const issued = await (
			await call.core(access.workspace)
		).EventTickets_issue(call.caller, { ...input, until: socketUntil(call) });

		return issued.status === 201 ? wrapped(access.workspace, issued) : issued;
	},
	// Only the person joins a thread's room, where they may edit what their verdict carries: an
	// agent's credential is refused, as its agent is in the room by its own wait on the thread. The
	// pass carries the rate the deployment's plan holds a room socket's presence to, and the ticket
	// names its workspace, as a feed's does.
	RoomTickets_issue: (call, input) =>
		asPerson(call, ROOM_JOINING, async (core) => {
			const issued = await core.RoomTickets_issue(call.caller, {
				...input,
				hz: call.budgets.roomHz,
				until: socketUntil(call),
			});

			return issued.status === 201 ? wrapped(accessOf(call).workspace, issued) : issued;
		}),
	Snapshots_read: async (call, input) => (await coreOf(call)).Snapshots_read(call.caller, input),
	Asks_list: async (call, input) => (await coreOf(call)).Asks_list(call.caller, input),
	Asks_read: async (call, input) => (await coreOf(call)).Asks_read(call.caller, input),
	// Only the person answers an ask, or snoozes or archives it: an agent's credential is refused.
	Asks_reply: (call, input) =>
		asPerson(call, ANSWERING, (core) => core.Asks_reply(call.caller, input)),
	Asks_snooze: (call, input) =>
		asPerson(call, ANSWERING, (core) => core.Asks_snooze(call.caller, input)),
	Asks_wake: (call, input) =>
		asPerson(call, ANSWERING, (core) => core.Asks_wake(call.caller, input)),
	Asks_archive: (call, input) =>
		asPerson(call, ANSWERING, (core) => core.Asks_archive(call.caller, input)),
	Asks_unarchive: (call, input) =>
		asPerson(call, ANSWERING, (core) => core.Asks_unarchive(call.caller, input)),
	// Only the person shares an ask, and so changes who sees it: an agent's credential is refused.
	// The people it names must be the workspace's, as its `people` port lists them: the core can't
	// know who is a member, so a person it doesn't list is refused here, before the core hears of it.
	Asks_setAudience: async (call, input) => {
		if (accessOf(call).as !== "person") {
			return asPerson(call, AUDIENCE_SETTING, (core) => core.Asks_setAudience(call.caller, input));
		}

		const unknown = await unlisted(call, peopleOf(input));

		return unknown.length === 0
			? asPerson(call, AUDIENCE_SETTING, (core) => core.Asks_setAudience(call.caller, input))
			: {
					status: 422 as const,
					body: problem(
						"audience.unknown_person",
						`This workspace has no person ${unknown.join(", ")}.`,
					),
				};
	},
	Files_read: async (call, input) =>
		cancelledAsCallerLeaves(call, await (await coreOf(call)).Files_read(call.caller, input)),
	// The person's own settings: an agent's credential reads them, and only the person's changes them,
	// so an agent can't turn off its own approvals.
	Settings_read: async (call, input) => (await coreOf(call)).Settings_read(call.caller, input),
	// A client's approvals are set by its name: one the server has no profile for changes nothing.
	Settings_update: (call, input) =>
		asPerson(call, CHANGING_SETTINGS, async (core) => {
			const unknown = Object.keys(input.approvals ?? {}).find(
				(client) => profileOf(client) === undefined,
			);

			if (unknown === undefined) {
				return core.Settings_update(call.caller, input);
			}

			const { code, message } = unknownClient(unknown);

			return { status: 422 as const, body: problem(code, message) };
		}),
	Groups_list: async (call, input) => (await coreOf(call)).Groups_list(call.caller, input),
	// Only the person changes who is in a group, and so who sees what: an agent's credential is
	// refused. Whether their role lets them is the core's to say.
	Groups_create: (call, input) =>
		asPerson(call, CHANGING_GROUPS, (core) => core.Groups_create(call.caller, input)),
	Groups_rename: (call, input) =>
		asPerson(call, CHANGING_GROUPS, (core) => core.Groups_rename(call.caller, input)),
	Groups_remove: (call, input) =>
		asPerson(call, CHANGING_GROUPS, (core) => core.Groups_remove(call.caller, input)),
	Groups_setMembers: (call, input) =>
		asPerson(call, CHANGING_GROUPS, (core) => core.Groups_setMembers(call.caller, input)),
	// Who a group can hold is the deployment's to say, through its `people` port, for the workspace
	// the caller's access opens: no core is reached.
	People_list: async (call) => ({
		status: 200,
		body: {
			people: [
				...(await run(edgeRuntime, call.signal, call.requestId, call.people.list(accessOf(call)))),
			],
		},
	}),
	// The address names the workspace whose core holds the upload; its token is the credential. A
	// workspace with no core is an upload that doesn't exist, as one the core doesn't know is.
	Uploads_store: async (call, input) => {
		try {
			return await (
				await call.core(input.workspace)
			).Uploads_store(call.caller, {
				storeRef: input.storeRef,
				token: input.token,
				"Content-Type": input["Content-Type"],
				length: input["content-length"] ?? Number.NaN,
				// The body goes without its length, which the core is told above and holds it to. The
				// runtime ends a stream of known length for its reader once that many bytes have come,
				// so the core could store the file and answer while this Worker still holds the stream,
				// and would then be cancelled as hung. It goes through a TransformStream, not the
				// runtime's IdentityTransformStream, which passes nothing on from a body that is itself
				// one, as a FixedLengthStream is.
				body: input.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>()) ?? null,
			});
		} catch (error) {
			if (noCore(error) === undefined) {
				throw error;
			}

			return { status: 404, body: UPLOAD_NOT_FOUND };
		}
	},
	ask_question: async (call, input) => AGENT_OPERATIONS.ask_question(agentOf(call), input),
	request_review: async (call, input) => AGENT_OPERATIONS.request_review(agentOf(call), input),
	request_action: async (call, input) => AGENT_OPERATIONS.request_action(agentOf(call), input),
	send_update: async (call, input) => AGENT_OPERATIONS.send_update(agentOf(call), input),
	update_ask: async (call, input) => AGENT_OPERATIONS.update_ask(agentOf(call), input),
	close_ask: async (call, input) => AGENT_OPERATIONS.close_ask(agentOf(call), input),
	search_asks: async (call, input) => AGENT_OPERATIONS.search_asks(agentOf(call), input),
	read_ask: async (call, input) => AGENT_OPERATIONS.read_ask(agentOf(call), input),
	open_inbox: async (call, input) => AGENT_OPERATIONS.open_inbox(agentOf(call), input),
	create_upload: async (call, input) => AGENT_OPERATIONS.create_upload(agentOf(call), input),
	submit_feedback: async (call, input) => AGENT_OPERATIONS.submit_feedback(agentOf(call), input),
	review_plan: async (call, input) => AGENT_OPERATIONS.review_plan(agentOf(call), input),
	ask_permission: async (call, input) => AGENT_OPERATIONS.ask_permission(agentOf(call), input),
	permission_denied: async (call, input) =>
		AGENT_OPERATIONS.permission_denied(agentOf(call), input),
	terminal_answered: async (call, input) =>
		AGENT_OPERATIONS.terminal_answered(agentOf(call), input),
	session_project: async (call, input) => AGENT_OPERATIONS.session_project(agentOf(call), input),
} satisfies Operations<EdgeCall>;

/** The factory the generated routes take: every request gets the same handlers. */
export const handlersFor = (_c: Context<AppEnv>) => HANDLERS;
