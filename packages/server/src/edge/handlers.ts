import type { Ask } from "@loopbacktools/contract";
import type { CoreRpc } from "../rpc.ts";
import { wrapTicket } from "./addresses.ts";
import { AGENT_OPERATIONS, type AgentCaller, coreOnFirstUse } from "./agent.ts";
import type { EdgeCall } from "./call.ts";
import type { Operations } from "./generated/app.gen.ts";
import type { Access } from "./ports.ts";
import { problem, Refused } from "./problems.ts";
import { edgeRuntime, noCore, run } from "./run.ts";
import { historyBefore, historyPage, ownedFor, ownerFor } from "./upgrades.ts";
import { waitOn } from "./wait.ts";

/** Where the gate opened a gated operation's call, which it always has. */
const accessOf = (call: EdgeCall): Access => {
	if (call.access === null) throw new Error("A gated operation was called without access.");
	return call.access;
};

/** The core of the workspace the call's access opens. */
const coreOf = (call: EdgeCall): Promise<CoreRpc> => call.core(accessOf(call).workspace);

/** What a credential that isn't the person's is told when it tries to answer, snooze or archive. */
const ANSWERING = "Only the person can answer an ask: this credential is an agent's.";

/** What it is told when it tries to make, rename, fill or remove a group. */
const CHANGING_GROUPS = "Only the person can change groups: this credential is an agent's.";

/** What it is told when it tries to set an ask's audience. */
const AUDIENCE_SETTING = "Only the person can share an ask: this credential is an agent's.";

/**
 * Runs what only the person may do, for a caller let in with the person's own credential: answering
 * an ask, snoozing it, archiving it or setting its audience, and changing the workspace's groups.
 * Any other is refused with 403 `reply.not_a_person` and `refused`, which says what it may not do,
 * before the core hears of it: an agent holding its own credential can't answer its own ask,
 * approving its own plan or permission, nor change who sees what.
 */
const asPerson = async <R>(call: EdgeCall, refused: string, serve: (core: CoreRpc) => Promise<R>) =>
	accessOf(call).as === "person"
		? serve(await coreOf(call))
		: { status: 403 as const, body: problem("reply.not_a_person", refused) };

/**
 * A single-ask call's input with the owner the core reads (`ownerFor`): the core routes it to the
 * ask's store by it.
 */
const owned = <I extends { readonly owner?: string }>(call: EdgeCall, input: I): I => {
	const owner = ownerFor(input.owner, call.revision, call.caller);
	return owner === undefined ? input : { ...input, owner };
};

/**
 * An agent call over HTTP. It reaches the workspace's core only if it needs it, waits for the person
 * as long as the plan allows and the caller's credential lasts, and a failure is thrown on, to be
 * answered as the deployment's problem. For a caller refused new asks, an ask it would have opened
 * is thrown as `Refused`, answered with the refusal's problem at its status.
 */
const agentOf = (call: EdgeCall): AgentCaller => {
	const access = accessOf(call);
	const { refusedNewAsks: refused } = call;
	return {
		surface: "http",
		access,
		caller: call.caller,
		core: coreOnFirstUse(() => call.core(access.workspace)),
		origin: call.origin,
		inbox: call.inbox,
		// An HTTP caller hears nothing until the reply: its wait only says whether it is still there.
		wait: waitOn(call),
		failed: (error) => {
			throw error;
		},
		...(refused === undefined
			? {}
			: {
					refuseNewAsk: () => {
						throw new Refused(refused);
					},
				}),
	};
};

/**
 * The handler for each operation the contract declares, built once: the inbox's, straight through
 * to the workspace's core, and the agent's, through `AGENT_OPERATIONS`. Each takes what differs per
 * request from the call the route passes it.
 */
export const HANDLERS = {
	// The core knows who the caller is; only the edge knows which credential they held. A caller
	// naming an older revision is served the same answer: it is one field more.
	Session_whoami: async (call, input) => {
		const answered = await (await coreOf(call)).Session_whoami(call.caller, input);
		return { ...answered, body: { ...answered.body, credential: accessOf(call).as } };
	},
	// The browser's ticket names its workspace, which the socket is routed by.
	EventTickets_issue: async (call, input) => {
		const access = accessOf(call);
		const issued = await (await call.core(access.workspace)).EventTickets_issue(call.caller, input);
		if (issued.status !== 201) return issued;
		return {
			...issued,
			body: { ...issued.body, ticket: wrapTicket(access.workspace, issued.body.ticket) },
		};
	},
	// A caller naming revision 3 or older is listed only the asks it can open (`ownedFor`).
	Snapshots_read: async (call, input) => {
		const answer = await (await coreOf(call)).Snapshots_read(call.caller, input);
		if (answer.status !== 200) return answer;
		const listed = (asks: readonly Ask[]) => [...ownedFor(asks, call.revision, call.caller)];
		return {
			...answer,
			body: { ...answer.body, open: listed(answer.body.open), recent: listed(answer.body.recent) },
		};
	},
	Asks_list: async (call, input) => {
		const before = historyBefore(input.before, call.revision);
		const answer = await (
			await coreOf(call)
		).Asks_list(call.caller, { ...input, ...(before === undefined ? {} : { before }) });
		if (answer.status !== 200) return answer;
		const page = historyPage(answer.body, call.revision);
		return {
			...answer,
			body: { ...page, items: [...ownedFor(page.items, call.revision, call.caller)] },
		};
	},
	Asks_read: async (call, input) => (await coreOf(call)).Asks_read(call.caller, owned(call, input)),
	// Only the person answers an ask, or snoozes or archives it: an agent's credential is refused.
	Asks_reply: (call, input) =>
		asPerson(call, ANSWERING, (core) => core.Asks_reply(call.caller, owned(call, input))),
	Asks_snooze: (call, input) =>
		asPerson(call, ANSWERING, (core) => core.Asks_snooze(call.caller, owned(call, input))),
	Asks_wake: (call, input) =>
		asPerson(call, ANSWERING, (core) => core.Asks_wake(call.caller, owned(call, input))),
	Asks_archive: (call, input) =>
		asPerson(call, ANSWERING, (core) => core.Asks_archive(call.caller, owned(call, input))),
	Asks_unarchive: (call, input) =>
		asPerson(call, ANSWERING, (core) => core.Asks_unarchive(call.caller, owned(call, input))),
	// Only the person shares an ask, and so changes who sees it: an agent's credential is refused.
	Asks_setAudience: (call, input) =>
		asPerson(call, AUDIENCE_SETTING, (core) => core.Asks_setAudience(call.caller, input)),
	Files_read: async (call, input) =>
		(await coreOf(call)).Files_read(call.caller, owned(call, input)),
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
				spaceId: input.spaceId,
				token: input.token,
				"Content-Type": input["Content-Type"],
				length: input["content-length"] ?? Number.NaN,
				body: input.body,
			});
		} catch (error) {
			if (noCore(error) === undefined) throw error;
			return { status: 404, body: problem("upload.not_found", "No such upload.") };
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
	review_plan: async (call, input) => AGENT_OPERATIONS.review_plan(agentOf(call), input),
	ask_permission: async (call, input) => AGENT_OPERATIONS.ask_permission(agentOf(call), input),
	terminal_answered: async (call, input) =>
		AGENT_OPERATIONS.terminal_answered(agentOf(call), input),
} satisfies Operations<EdgeCall>;

/** The factory the generated routes take: every request gets the same handlers. */
export const handlersFor = (_c: unknown) => HANDLERS;
