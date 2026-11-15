import type { UploadTicket } from "@loopbacktools/contract";
import type { AskOutcome, Caller, CoreRpc, IssuedUpload, Wait } from "../rpc.ts";
import { uploadPath } from "./addresses.ts";
import type { Tools } from "./generated/mcp.gen.ts";
import type { Access, Inbox } from "./ports.ts";

/**
 * One agent call, as the surface it came through hands it on: HTTP's route, or MCP's tool. A caller
 * the deployment's admission turned away never becomes one: each surface answers it with the
 * refusal before an operation runs, so no operation, and no core, sees a refused call.
 */
export interface AgentCaller {
	readonly access: Access;
	/** The access's space and actor, as the core is told. */
	readonly caller: Caller;
	/**
	 * The workspace's core, reached the first time the call needs it: found, checked to speak this
	 * edge's revision, and metered, then kept for the rest of the call. A call that needs no core,
	 * as `open_inbox` doesn't, never reaches one, and a core that can't be reached fails only the
	 * calls that need it.
	 */
	readonly core: () => Promise<CoreRpc>;
	/** The edge's own origin, which the inbox and upload addresses are on. */
	readonly origin: string;
	readonly inbox: Inbox;
	/** The MCP client that called, such as `claude-code 2.1.0`, when it says. */
	readonly client?: string;
	/** How long the call may wait for the person, and how it tells its client it is alive. */
	readonly wait: Wait;
	/** What the surface makes of a call that failed: thrown on, or turned into what the agent is told. */
	readonly failed: (error: unknown) => never;
}

const unexpected = (outcome: AskOutcome): never => {
	throw new Error(`The core answered "${outcome.outcome}" where the edge waits for every reply.`);
};

/** What a call that waited for the person answers: their reply, or no reply yet, and what it means. */
const waited = (outcome: Extract<AskOutcome, { outcome: "replied" | "waiting" }>) =>
	({
		status: 200,
		body: {
			askId: outcome.askId,
			reply: outcome.outcome === "replied" ? outcome.reply : null,
			message: outcome.message,
		},
	}) as const;

/** An opened ask, answered as the contract declares: its content is all the space can refuse. */
const opened = (outcome: AskOutcome) => {
	switch (outcome.outcome) {
		case "replied":
		case "waiting":
			return waited(outcome);
		case "refused":
			if (outcome.status !== 422) return unexpected(outcome);
			return { status: 422, body: { code: outcome.code, message: outcome.message } } as const;
		case "started":
			return unexpected(outcome);
	}
};

/** A move on an ask that exists, answered as the contract declares. */
const moved = (outcome: AskOutcome) => {
	switch (outcome.outcome) {
		case "replied":
		case "waiting":
			return waited(outcome);
		case "refused":
			return {
				status: outcome.status,
				body: { code: outcome.code, message: outcome.message },
			} as const;
		case "started":
			return unexpected(outcome);
	}
};

/**
 * Where to upload an image, and the command that does it. The address names the workspace, which
 * routes it to the workspace's core; the token in it is the credential.
 */
const ticketOf = (origin: string, workspace: string, issued: IssuedUpload): UploadTicket => {
	const uploadUrl = `${origin}${uploadPath({ workspace, spaceId: issued.spaceId, token: issued.token })}`;
	return {
		uploadId: issued.uploadId,
		uploadUrl,
		expiresAt: issued.expiresAt,
		maxBytes: issued.maxBytes,
		command: `curl -sS --fail-with-body -X PUT -H 'Content-Type: ${issued.contentType}' --data-binary @FILE '${uploadUrl}'`,
	};
};

/**
 * A core reached through `reach` the first time it is asked for, and the same one, or the same
 * failure, every time after: an `AgentCaller`'s `core`.
 */
export const coreOnFirstUse = (reach: () => Promise<CoreRpc>): (() => Promise<CoreRpc>) => {
	let core: Promise<CoreRpc> | undefined;
	return () => (core ??= reach());
};

/**
 * Runs a call's work on its core, handing a failure to the surface it came through: reaching the
 * core's included, so a core being updated is the call's to answer for.
 */
const attempt = async <A>(agent: AgentCaller, work: (core: CoreRpc) => Promise<A>): Promise<A> => {
	try {
		return await work(await agent.core());
	} catch (error) {
		return agent.failed(error);
	}
};

/**
 * What an agent does, through the core: the contract's agent operations, which the edge serves both
 * as HTTP routes and as MCP tools. Built once; each call brings its caller. Every call that brings a
 * reply waits for it, as long as the call's wait allows; the core does the waiting and says what
 * each reply means.
 */
export const AGENT_OPERATIONS = {
	ask_question: (agent, input) =>
		attempt(agent, async (core) =>
			opened(await core.askQuestion(agent.caller, input, agent.client, agent.wait)),
		),
	request_review: (agent, input) =>
		attempt(agent, async (core) =>
			opened(await core.requestReview(agent.caller, input, agent.client, agent.wait)),
		),
	send_briefing: (agent, input) =>
		attempt(agent, async (core) =>
			opened(await core.sendBriefing(agent.caller, input, agent.client, agent.wait)),
		),
	answer_follow_up: (agent, input) =>
		attempt(agent, async (core) =>
			moved(await core.answerFollowUp(agent.caller, input, agent.wait)),
		),
	answer_briefing: (agent, input) =>
		attempt(agent, async (core) =>
			moved(await core.answerBriefing(agent.caller, input, agent.wait)),
		),
	open_inbox: (agent, input) => {
		const link = {
			origin: agent.origin,
			workspace: agent.access.workspace,
			space: agent.access.space,
		};
		return {
			status: 200,
			body: {
				url: agent.inbox.url(input.askId === undefined ? link : { ...link, askId: input.askId }),
			},
		};
	},
	create_image_upload: (agent, input) =>
		attempt(agent, async (core) => ({
			status: 201,
			body: ticketOf(
				agent.origin,
				agent.access.workspace,
				await core.createUpload(agent.caller, input.contentType),
			),
		})),
} satisfies Tools<AgentCaller>;
