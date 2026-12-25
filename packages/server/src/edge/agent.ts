import { agentRefusal, NO_ROUTE, problem, refusalOf } from "@loopbacktools/contract";
import type {
	FeedbackInput,
	PermissionInput,
	ProblemCode,
	TerminalAnsweredInput,
	UploadTicket,
} from "@loopbacktools/contract";
import { Effect, Match, Option, Result, Schema } from "effect";
import type {
	AgentPaused,
	AskOutcome,
	Caller,
	CoreCalls,
	IssuedUpload,
	OpenMode,
	Pause,
	Wait,
} from "../rpc/types.ts";
import { uploadPath } from "./addresses.ts";
import { profileOf, unknownClient } from "./clients/profiles.ts";
import type { ClientProfile } from "./clients/profiles.ts";
import { outwardCall } from "./outward.ts";
import type { Tools } from "./generated/mcp.gen.ts";
import { versionRefused } from "./plugin.ts";
import { Refused } from "./problems.ts";
import type {
	Access,
	FeedbackRefused,
	FeedbackReport,
	FeedbackSink,
	Inbox,
	Refusal,
} from "./ports.ts";
import { turnedAway } from "./run.ts";

/**
 * A client's own terminal, as a held permission call reaches it beside the inbox: a box there that the
 * person can answer too (`Wait.elicit`), first answer winning.
 */
export interface Terminal {
	/** Whether this call's client can answer a box in its terminal, as `profile`'s client. */
	readonly elicits: (profile: ClientProfile) => boolean;
	/** Puts the box `id` in the terminal, saying `message`. */
	readonly raise: (id: string, message: string) => void;
	/** Takes the box `id` away: once it is, an answer in it decides nothing. */
	readonly withdraw: (id: string) => void;
}

/**
 * One agent call, as the surface it came through hands it on: HTTP's route, or MCP's tool. A call
 * from a caller the deployment refused outright never becomes one: each surface answers it with the
 * refusal before an operation runs, but for the hooks'. `review_plan` and `ask_permission` do, as a
 * call from a caller refused new asks does, with `refuseNewAsk`; `permission_denied`,
 * `terminal_answered` and `session_project` do with `refusedAll`.
 */
export interface AgentCaller {
	/**
	 * The surface the call came through, which says how the call is answered: on MCP as the text an
	 * agent reads, alone, a refusal as JSON in that text (`agentRefusal`); over HTTP as JSON, such as
	 * `AgentReply` with that text as its `message`, or a refusal's `Problem`.
	 */
	readonly surface: "mcp" | "http";
	readonly access: Access;
	/** The access's space and actor, as the core is told. */
	readonly caller: Caller;
	/**
	 * The workspace's core, reached the first time the call needs it: found, checked to speak this
	 * edge's revision, and metered, then kept for the rest of the call. A call that needs no core
	 * never reaches one, and a core that can't be reached fails only the calls that need it.
	 */
	readonly core: () => Promise<CoreCalls>;
	/** The edge's own origin, which the inbox and upload addresses are on. */
	readonly origin: string;
	readonly inbox: Inbox;
	/**
	 * Where the deployment sends agents' feedback, or none, when it has nowhere to: `submit_feedback`
	 * is then no tool, and its route not found.
	 */
	readonly feedback: FeedbackSink | undefined;
	/**
	 * Runs one of the deployment's ports' effects for the call, on the edge's runtime: stopped when
	 * the caller goes, and each line it writes naming the request. What dies is thrown, for the call
	 * to hand to `failed`.
	 */
	readonly run: <A>(effect: Effect.Effect<A>) => Promise<A>;
	/** The MCP client that called, such as `claude-code 2.1.0`, when it says. */
	readonly client?: string;
	/**
	 * How long the call may wait for the person, and how it tells its client it is alive: made as the
	 * call goes to its core, as what is left of the caller's credential is counted from then. `keptMs`
	 * of the credential is kept for what the call still has to do once it has waited, as after the
	 * credential its core refuses it: none unless given.
	 */
	readonly wait: (keptMs?: number) => Wait;
	/** What the surface makes of a call that failed: thrown on, or turned into what the agent is told. */
	readonly failed: (cause: unknown) => never;
	/** Logs that the core didn't say something the call asked it, and goes on without. */
	readonly unsaid: (cause: unknown) => void;
	/**
	 * Answers a call with a refusal the core only learns as it runs it, as that its person's asks are
	 * paused: as the surface answers any refusal. It is thrown, never handed to `failed`, since it is
	 * the deployment's answer and not a failure.
	 */
	readonly refuse: (refused: Refusal) => never;
	/**
	 * Present when the deployment refused the caller new asks, or refused them all on a call of the
	 * hooks' `review_plan` or `ask_permission`. An operation that opens an ask then asks the core only
	 * to continue what is started, and answers a call that would have opened a new ask with this: the
	 * refusal, as the surface answers it. `open_inbox` answers every call with it. It is thrown, never handed to `failed`, since it is the
	 * deployment's answer and not a failure. A hook's call answers no decision instead, so Claude
	 * Code's own prompt decides, but for one from the hook before Claude Code's own check, which
	 * answers `ask` with the refusal's words (`refused`).
	 */
	readonly refuseNewAsk?: () => never;
	/**
	 * The client's own terminal, where a surface that streams its answer can put a box beside a held
	 * permission call (an MCP elicitation), for the person to answer there as well as in the inbox.
	 */
	readonly terminal?: Terminal;
	/**
	 * Whether the deployment refused the caller all. The hooks that only tell, `permission_denied`,
	 * `terminal_answered` and `session_project`, are then answered nothing, at once, and no core hears
	 * of them, so a hook never shows the refusal in the terminal as its error. Every other call of
	 * such a caller is answered with the refusal by its surface, but for `review_plan` and
	 * `ask_permission`, which carry `refuseNewAsk`.
	 */
	readonly refusedAll?: boolean;
	/**
	 * The refusal itself, beside `refuseNewAsk`: what `terminal_answered` says of new asks, and the
	 * reason `ask_permission` from PreToolUse gives with `ask` for an outward command it
	 * would have opened a new prompt for, so the person reads why Claude Code asks them in the terminal.
	 */
	readonly refused?: Refusal;
}

const unexpected = (outcome: AskOutcome): never => {
	throw new Error(`The core answered "${outcome.outcome}" where the edge waits for every reply.`);
};

/**
 * What a call that waited for the person answers: their reply, or no reply yet, and what it says for
 * the agent; or what a move that brings no reply did, an update sent among them. On MCP that text is
 * the whole answer; over HTTP it is the `message` beside the reply, `null` when there is none.
 */
const waited = (
	agent: AgentCaller,
	outcome: Extract<AskOutcome, { outcome: "replied" | "waiting" | "done" }>,
) =>
	agent.surface === "mcp"
		? ({ status: 200, contentType: "text/plain", body: outcome.message } as const)
		: ({
				status: 200,
				contentType: "application/json",
				body: {
					askId: outcome.askId,
					reply: outcome.outcome === "replied" ? outcome.reply : null,
					message: outcome.message,
				},
			} as const);

/**
 * A call the core refused: a code of the contract's, or the one it refuses an ask with that a later
 * release wrote on, which the contract's next revision declares; and the agent's next move, where the
 * core words it.
 */
interface RefusedCall {
	readonly code: ProblemCode | "ask.unavailable";
	readonly message: string;
	readonly next?: string;
}

/**
 * A refusal, as the surface the call came through answers it: on MCP as the JSON an agent reads
 * (`agentRefusal`), as text, which the tool's result marks an error, and over HTTP its problem. Any call that reaches
 * the person's own store may be refused 401, once it can no longer be reached: their removal from the
 * workspace, or its erasure, is under way.
 */
const refusal = <S extends 401 | 404 | 409 | 422>(
	agent: AgentCaller,
	status: S,
	refused: RefusedCall,
) =>
	agent.surface === "mcp"
		? ({ status, contentType: "text/plain", body: agentRefusal(refused) } as const)
		: ({
				status,
				contentType: "application/json",
				body: { code: refused.code, message: refused.message },
			} as const);

/** The status of a limit on how much is done, which says when to try again (RFC 6585, section 4). */
const TOO_MANY = 429;

/**
 * A person's asks paused, as the refusal of their agent's call. It says when to try again only where
 * waiting is the way on, at a limit on how much is done: one that paying lifts may be lifted any moment.
 */
const refusalOfPause = ({ until, status, code, message }: Pause): Refusal =>
	status === TOO_MANY
		? {
				status,
				code,
				message,
				retryAfterSeconds: Math.max(1, Math.ceil((until - Date.now()) / 1000)),
			}
		: { status, code, message };

/** Ends a call whose person's asks are paused, past `attempt`, which answers it. */
const pausedCall = ({ pause }: AgentPaused): never => {
	throw new Refused(refusalOfPause(pause));
};

/**
 * An opened ask, answered as the contract declares: its content is all the space can refuse, but
 * for a store that can no longer be reached.
 */
const opened = (agent: AgentCaller, outcome: AskOutcome) => {
	switch (outcome.outcome) {
		case "paused":
			return pausedCall(outcome);
		case "replied":
		case "waiting":
			return waited(agent, outcome);
		case "refused":
			if (outcome.status === 404 || outcome.status === 409) {
				return unexpected(outcome);
			}

			return refusal(agent, outcome.status, outcome);
		case "started":
		case "done":
		case "not_opened":
			return unexpected(outcome);
	}
};

/**
 * A sent update, answered as the contract declares: at once, saying it was sent, since a call that
 * blocks waits for nothing from an update. Its content is all the space can refuse, but for a store
 * that can no longer be reached.
 */
const sent = (agent: AgentCaller, outcome: AskOutcome) => {
	switch (outcome.outcome) {
		case "paused":
			return pausedCall(outcome);
		case "done":
			return waited(agent, outcome);
		case "refused":
			if (outcome.status === 404 || outcome.status === 409) {
				return unexpected(outcome);
			}

			return refusal(agent, outcome.status, outcome);
		case "started":
		case "replied":
		case "waiting":
		case "not_opened":
			return unexpected(outcome);
	}
};

/** A move on an ask that exists, answered as the contract declares. */
const moved = (agent: AgentCaller, outcome: AskOutcome) => {
	switch (outcome.outcome) {
		case "paused":
			return pausedCall(outcome);
		case "replied":
		case "waiting":
		case "done":
			return waited(agent, outcome);
		case "refused":
			return refusal(agent, outcome.status, outcome);
		case "started":
		case "not_opened":
			return unexpected(outcome);
	}
};

/**
 * A close of an ask, answered as the contract declares: refused only for no ask, a closed one, or a
 * store that can no longer be reached.
 */
const closing = (agent: AgentCaller, outcome: AskOutcome) => {
	switch (outcome.outcome) {
		case "paused":
			return pausedCall(outcome);
		case "done":
			return waited(agent, outcome);
		case "refused":
			if (outcome.status === 422) {
				return unexpected(outcome);
			}

			return refusal(agent, outcome.status, outcome);
		case "started":
		case "replied":
		case "waiting":
		case "not_opened":
			return unexpected(outcome);
	}
};

/** Why a caller's new asks are refused, as the plugin reads it: an agent's refusal but for its `v`. */
const refusedNow = (refused: Refusal) => {
	const { v: _v, ...said } = refusalOf(refused);

	return said;
};

/**
 * No decision, as a deciding hook's tool answers it, `review_plan`'s and `ask_permission`'s: exactly
 * `{}`, which every harness's hook reads as none, so the harness's own prompt decides.
 */
export const NO_DECISION = "{}";

/** Nothing to tell, as a hook's tool that decides nothing answers it: no text. */
const NOTHING = "";

/** Why an outward command opened no prompt, for the terminal to say: paused, or refused new asks. */
const saidWhy = (outcome: AskOutcome, refused: Refusal | undefined): string | undefined => {
	switch (outcome.outcome) {
		case "paused":
			return outcome.pause.message;
		case "not_opened":
			return refused?.message;
		default:
			return undefined;
	}
};

/** PreToolUse's `ask`, with `reason`: Claude Code's own prompt decides the call, saying why. */
const askedInTerminal = (reason: string) =>
	JSON.stringify({
		hookSpecificOutput: {
			hookEventName: "PreToolUse",
			permissionDecision: "ask",
			permissionDecisionReason: reason,
		},
	});

/**
 * A hook's refused call: on MCP `quiet`, no decision or nothing told, as a hook's call is never an
 * error, so the harness's own prompt decides and nothing is shown; over HTTP its problem.
 */
const unanswered = <S extends 401 | 422>(
	agent: AgentCaller,
	status: S,
	refused: RefusedCall,
	quiet: string,
) => (agent.surface === "mcp" ? hookText(quiet) : refusal(agent, status, refused));

/**
 * A hook's call, `work`, of the version `v`. One of a version the server doesn't serve is answered as
 * a refused one is (`unanswered`), `quiet` on MCP. One that fails is answered `quiet` on MCP, the failure logged as any
 * is (`AgentCaller.failed`), and over HTTP as any failure. So is one that names its prompt (`promptId`),
 * on either: the plugin's mod reads it, and tries again, where no decision would end its wait.
 */
const hooked = async <A extends object>(
	agent: AgentCaller,
	v: number | undefined,
	quiet: string,
	work: (core: CoreCalls) => Promise<A>,
	promptId?: string,
) => {
	const unserved = versionRefused(v);

	if (unserved !== undefined) {
		return unanswered(
			agent,
			422,
			{ code: "plugin.version_unsupported", message: unserved.message },
			quiet,
		);
	}

	if (agent.surface === "http" || promptId !== undefined) {
		return attempt(agent, work);
	}

	try {
		return await attempt(agent, work);
	} catch {
		return hookText(quiet);
	}
};

/** A hook's answer, as text, which is what its `mcp_tool` hook reads, and its route answers too. */
export const hookText = (text: string) =>
	({ status: 200, contentType: "text/plain", body: text }) as const;

/**
 * A hook's call, answered as the contract declares: the hook's answer as text, on either surface,
 * which is the JSON of Claude Code's decision, or nothing, for no decision. Its content is all the
 * space can refuse, but for a store that can no longer be reached.
 */
const decision = (agent: AgentCaller, outcome: AskOutcome) => {
	switch (outcome.outcome) {
		// The harness's own prompt decides, and nothing is told, on either surface.
		case "paused":
			return hookText(NO_DECISION);
		case "replied":
		case "waiting":
			return hookText(outcome.message);
		case "not_opened":
			return hookText(NO_DECISION);
		case "refused":
			if (outcome.status === 404 || outcome.status === 409) {
				return unexpected(outcome);
			}

			return unanswered(agent, outcome.status, outcome, NO_DECISION);
		case "started":
		case "done":
			return unexpected(outcome);
	}
};

/**
 * The auto-mode hook's call, answered as the contract declares: that its update was sent, as text,
 * on either surface, at once; or nothing, when it opened nothing for a caller refused new asks. Its
 * content is all the space can refuse, but for a store that can no longer be reached.
 */
const told = (agent: AgentCaller, outcome: AskOutcome) => {
	switch (outcome.outcome) {
		// The harness's own prompt decides, and nothing is told, on either surface.
		case "paused":
			return hookText(NOTHING);
		case "done":
			return hookText(outcome.message);
		case "not_opened":
			return hookText(NOTHING);
		case "refused":
			if (outcome.status === 404 || outcome.status === 409) {
				return unexpected(outcome);
			}

			return unanswered(agent, outcome.status, outcome, NOTHING);
		case "started":
		case "replied":
		case "waiting":
			return unexpected(outcome);
	}
};

/**
 * A hook's call, made on its core. Always blocking, and never a task. For a caller refused new asks
 * the core is asked only to continue: a later round of a plan's review, or a rejoin, is served, and
 * a call that would open a new ask opens nothing and is answered with no decision, so Claude Code's
 * own prompt decides, rather than with the refusal, which the hook would only drop.
 */
const deciding = (
	agent: AgentCaller,
	v: number | undefined,
	decide: (core: CoreCalls, mode: OpenMode | undefined) => Promise<AskOutcome>,
	promptId: string | undefined,
) =>
	hooked(
		agent,
		v,
		NO_DECISION,
		async (core) =>
			decision(
				agent,
				await decide(core, agent.refuseNewAsk === undefined ? undefined : "continue"),
			),
		promptId,
	);

/** The most of a box's words: its client shows them whole, and a terminal is only so tall. */
const BOX_CHARS = 600;

/** A text cut to `most` characters, marked where it was cut. */
const cut = (text: string, most: number) =>
	text.length <= most ? text : `${text.slice(0, most - 1)}…`;

/** A shell call, as its input names the command and the reason for it. */
const shellCallIn = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({ command: Schema.String, description: Schema.optionalKey(Schema.String) }),
	),
);

/**
 * What the box in a client's terminal says of a call: the tool, and the command and the reason, where
 * its input names them as a shell call's does (`command` and `description`), or its input as sent.
 */
const boxMessage = (input: PermissionInput): string => {
	const call = Option.getOrUndefined(shellCallIn(input.input));
	const shown = call?.command ?? input.input;

	const why =
		call?.description === undefined || call.description === ""
			? ""
			: `\n\nWhy: ${call.description}`;

	return cut(
		`Allow ${input.tool}?\n\n${shown}${why}\n\nLoopback has asked in your inbox too.`,
		BOX_CHARS,
	);
};

/**
 * What a one-call client's prompt nobody answered in time is answered: deny, so nothing runs, as a
 * call that makes the same call again is told when its wait runs out. Never handed back to the
 * harness's own prompt: its client keeps Loopback's box on screen until the call is answered, and its
 * own prompt takes the box's place at once, so a key meant for the box would land there and could
 * allow the call (real Codex, measured).
 */
const NOT_ANSWERED = JSON.stringify({
	hookSpecificOutput: {
		hookEventName: "PermissionRequest",
		decision: {
			behavior: "deny",
			message:
				"Nobody answered in Loopback in time, so this wasn't run. Make the same call again if it's still needed.",
		},
	},
});

/**
 * How much of a one-call client's credential its wait leaves for what follows (`AgentCaller.wait`): the
 * calls that take its box away and close its ask, or read the answer that landed last.
 */
const CLOSING_MS = 1000;

/**
 * The permission hook of a client whose hook makes one call on PermissionRequest
 * (`ClientProfile.holdsOnce`): the call is never told to call again. It holds for the person
 * (`holdMs`), with a box in the client's terminal beside it where the client can answer one
 * (`Terminal.elicits`), and the first answer wins. The box's answer decides this call alone, and the
 * ask closes as answered in the terminal (`elicitationAnswered`). Whatever decides the call takes the
 * box away first. A wait that runs out takes it away and denies the call (`NOT_ANSWERED`), and the
 * ask closes as not answered in time, as an expiry closes one: nothing said after decides it. A person's
 * answer that lands as the wait runs out still decides it. A box is written down for every such call,
 * shown or not, so the close finds its ask by it.
 */
const heldOnce = async (
	agent: AgentCaller,
	input: PermissionInput,
	waitOf: (keptMs?: number) => Wait,
	profile: ClientProfile,
	{ holdMs }: NonNullable<ClientProfile["holdsOnce"]>,
) =>
	hooked(agent, input.v, NO_DECISION, async (core) => {
		const mode = agent.refuseNewAsk === undefined ? undefined : "continue";
		const box = `lb-elicit-${crypto.randomUUID()}`;
		const terminal = agent.terminal?.elicits(profile) === true ? agent.terminal : undefined;
		const wait = waitOf(CLOSING_MS);
		let raised = false;

		const first = await core.askPermission(
			agent.caller,
			input,
			agent.client,
			{
				...wait,
				budgetMs: Math.min(wait.budgetMs, holdMs),
				elicit: box,
				// Its first lap comes once the box is written down, so an answer in it finds it.
				progress: async (step) => {
					await wait.progress(step);

					if (terminal !== undefined && !raised) {
						raised = true;
						terminal.raise(box, boxMessage(input));
					}
				},
			},
			mode,
		);

		if (raised) {
			terminal?.withdraw(box);
		}

		if (first.outcome !== "waiting") {
			return decision(agent, first);
		}

		await core.elicitationAnswered(agent.caller, box, "withdrawn");

		if (await core.elicitationAnswered(agent.caller, box, "unanswered")) {
			return hookText(NOT_ANSWERED);
		}

		// The ask was closed as the wait ran out: by the person's answer, which decides the call, or
		// otherwise, which denies it as nobody answered.
		const late = await core.askPermission(
			agent.caller,
			input,
			agent.client,
			{ ...waitOf(), budgetMs: 0 },
			"continue",
		);

		return late.outcome === "replied" ? decision(agent, late) : hookText(NOT_ANSWERED);
	});

/**
 * A hook's call of `terminal_answered` that its hook reads as its own output (`reply: "none"`),
 * answered exactly `{}`, whatever came of it: a hook may read any other answer, a refusal's or an
 * error's among them, as a hook that failed, and say so at the end of every turn. What refused it,
 * or failed, is logged, never answered.
 */
const endedQuietly = async (agent: AgentCaller, input: TerminalAnsweredInput) => {
	if (agent.refusedAll !== true) {
		try {
			const outcome = await (await agent.core()).terminalAnswered(agent.caller, input);

			if (outcome.outcome === "refused") {
				agent.unsaid(
					new Error(`A turn's end read by its hook was refused: ${outcome.status} ${outcome.code}`),
				);
			}
		} catch (error) {
			agent.unsaid(error);
		}
	}

	return hookText(NO_DECISION);
};

/**
 * A value as a POSIX shell reads it whole: in single quotes, each `'` in it closed, escaped and
 * opened again, so nothing in it ends its quote or is read by the shell.
 */
const shellQuoted = (value: string): string => `'${value.replaceAll("'", String.raw`'\''`)}'`;

/**
 * Where to upload an image, and the command that does it, each value in it shell-quoted
 * (`shellQuoted`). The address names the workspace, which routes it to the workspace's core; the
 * token in it is the credential.
 */
const ticketOf = (origin: string, workspace: string, issued: IssuedUpload): UploadTicket => {
	const uploadUrl = `${origin}${uploadPath({ workspace, storeRef: issued.storeRef, token: issued.token })}`;

	return {
		uploadId: issued.uploadId,
		uploadUrl,
		expiresAt: issued.expiresAt,
		maxBytes: issued.maxBytes,
		command: `curl -sS --fail-with-body -X PUT -H ${shellQuoted(`Content-Type: ${issued.contentType}`)} --data-binary @FILE ${shellQuoted(uploadUrl)}`,
	};
};

/** A ticket as an MCP client reads it: the id, the command to run, and what to do with the id next. */
const ticketText = (ticket: UploadTicket): string =>
	`Upload ready (${ticket.uploadId}): run, with the file's path in place of FILE:\n${ticket.command}\nThen put uploadId "${ticket.uploadId}" in an image or video block. It expires in fifteen minutes.`;

/**
 * A core reached through `reach` the first time it is asked for, and the same one, or the same
 * failure, every time after: an `AgentCaller`'s `core`.
 */
export const coreOnFirstUse = (reach: () => Promise<CoreCalls>): (() => Promise<CoreCalls>) => {
	let core: Promise<CoreCalls> | undefined;

	return () => (core ??= reach());
};

/**
 * Runs a call's work, handing a failure to the surface it came through, and a refusal it learned as it
 * ran as the surface answers one.
 */
const answering = async <A>(agent: AgentCaller, work: () => Promise<A>): Promise<A> => {
	try {
		return await work();
	} catch (error) {
		// oxlint-disable-next-line @nkzw/no-instanceof -- the check is for this class's own instances; a tag or name test would also take another class's error, or a copy
		return error instanceof Refused ? agent.refuse(error.refusal) : agent.failed(error);
	}
};

/**
 * Runs a call's work on its core, as `answering` runs any: reaching the core's included, so a core being
 * updated is the call's to answer for.
 */
const attempt = <A>(agent: AgentCaller, work: (core: CoreCalls) => Promise<A>): Promise<A> =>
	answering(agent, async () => work(await agent.core()));

/**
 * How long `open_inbox` waits on its core to say whether the caller's asks are paused: the plugin asks it
 * before a command that reaches outside the machine, and waits a few seconds at most.
 */
const PAUSED_WITHIN_MS = 1000;

/**
 * The pause the caller's asks are in, as their core says, or none when it can't say in time: every other
 * call is refused by the core itself, so this stops no one finding their inbox as a core is updated. A
 * caller whose credential ran out before it could say is no failure of the core's, and is thrown on.
 */
const pausedOf = async (agent: AgentCaller): Promise<Pause | null> => {
	const asked = (async () => {
		const core = await agent.core();

		return core.pausedNow(agent.caller);
	})();

	let timer: ReturnType<typeof setTimeout> | null = null;

	try {
		return await Promise.race([
			asked,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("The core said nothing in time.")),
					PAUSED_WITHIN_MS,
				);
			}),
		]);
	} catch (error) {
		// The call may yet answer, to no one.
		void asked.catch(() => {});

		if (turnedAway(error) !== undefined) {
			throw error;
		}

		agent.unsaid(error);

		return null;
	} finally {
		clearTimeout(timer);
	}
};

/**
 * Opens an ask with `open`, answered as the contract declares by `answered`. For a caller refused
 * new asks the core is asked only to continue: a call that rejoins its ask is served as ever, waits
 * included, and one that would open a new ask opens nothing and is answered with the refusal. A
 * review's next round is `update_ask`, which no refusal of new asks stops, and so are another way to
 * do an action the person can't and a change to an update. That answer is given outside `attempt`,
 * so it is never a failure.
 */
const opening = async <A extends object>(
	agent: AgentCaller,
	open: (core: CoreCalls, mode: OpenMode | undefined) => Promise<AskOutcome>,
	answered: (agent: AgentCaller, outcome: AskOutcome) => A,
): Promise<A> => {
	const refuse = agent.refuseNewAsk;

	if (refuse === undefined) {
		return attempt(agent, async (core) => answered(agent, await open(core, undefined)));
	}

	const answer = await attempt(agent, async (core) => {
		const outcome = await open(core, "continue");

		return outcome.outcome === "not_opened" ? undefined : answered(agent, outcome);
	});

	return answer ?? refuse();
};

/**
 * The messages a report may not have, each read without case, spaces or punctuation, as Cloudflare's
 * `submit_feedback` reads them: a placeholder says nothing of what went wrong. Letters, digits and
 * symbols of every script count, so a report in Cyrillic, Greek, Chinese or emoji alone is read.
 */
const PLACEHOLDERS: ReadonlySet<string> = new Set([
	"",
	"na",
	"none",
	"noop",
	"null",
	"placeholder",
	"tbd",
	"test",
	"todo",
	"undefined",
]);

/** What a report whose message is a placeholder is refused with, in Cloudflare's words. */
const PLACEHOLDER =
	"`message` is a placeholder. Describe what was attempted and what went wrong, or skip this tool if there is nothing to report.";

/** Whether a report's message is a placeholder (`PLACEHOLDERS`). */
const isPlaceholder = (message: string): boolean =>
	PLACEHOLDERS.has(message.toLowerCase().replaceAll(/[^\p{L}\p{N}\p{S}]/gu, ""));

/**
 * Who sent a report, as the sink is told it: the HMAC-SHA256 of the caller's actor id, keyed by the
 * sink's `reporterKey`, in lowercase hex. The same caller is always the same reporter, and nobody
 * without the key can tell whose it is.
 */
const reporterOf = async (key: string, actor: string): Promise<string> => {
	const encoder = new TextEncoder();

	const signing = await crypto.subtle.importKey(
		"raw",
		encoder.encode(key),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);

	const signed = await crypto.subtle.sign("HMAC", signing, encoder.encode(actor));

	return Array.from(new Uint8Array(signed), (byte) => byte.toString(16).padStart(2, "0")).join("");
};

/** `T`, its fields settable, for building one a field at a time. */
type Writable<T> = { -readonly [K in keyof T]: T[K] };

/**
 * A report as the sink is handed it, with `submissionId` as its id: the shared feedback schema,
 * holding what the agent wrote and nothing of who the caller is. A field the agent left out is left
 * out of it, and the goal is trimmed, as Cloudflare's tool trims it.
 */
const reportOf = (input: FeedbackInput, submissionId: string): FeedbackReport => {
	const { message, type, impact, product, tool, task, intent, expected, actual } = input;
	const fields: Writable<FeedbackReport["fields"]> = {};

	if (tool !== undefined) {
		fields.mcp_tool = tool;
	}

	if (input.other_type !== undefined) {
		fields.other_type = input.other_type;
	}

	if (intent !== undefined) {
		fields.intent = intent.trim();
	}

	const report: Writable<FeedbackReport> = {
		schema_version: 1,
		submission_id: submissionId,
		source: "mcp",
		message,
		type,
		impact,
		fields,
	};

	if (product !== undefined) {
		report.product = product;
	}

	if (task !== undefined) {
		report.task = task;
	}

	if (expected !== undefined) {
		report.expected = expected;
	}

	if (actual !== undefined) {
		report.actual = actual;
	}

	return report;
};

/** A sent report's receipt: its id, and what the agent does now, in Cloudflare's words. */
const receiptOf = (submissionId: string) => ({
	submission_id: submissionId,
	message: `Feedback sent. Submission ID: ${submissionId}. After a successful submission, if you are an agent, tell the user at the next natural break, such as the end of the current turn, that you sent feedback to Loopback. Include the submission ID.`,
});

/** How long a reporter who sent too much waits, in seconds: the sink's window is a minute. */
const A_MINUTE = 60;

/**
 * A refusal of a report, as the surface the call came through answers it: on MCP its message alone,
 * in Cloudflare's words with Loopback's name, which the tool's result marks an error; over HTTP its
 * problem. Not the JSON other tools' refusals are (`agentRefusal`), so an agent reads what an agent
 * reads from Cloudflare's tool.
 */
const feedbackRefusal = <S extends 422 | 502>(
	agent: AgentCaller,
	status: S,
	code: ProblemCode,
	message: string,
) =>
	agent.surface === "mcp"
		? ({ status, contentType: "text/plain", body: message } as const)
		: ({ status, contentType: "application/json", body: problem(code, message) } as const);

/** A report refused for too much feedback, saying when to try again, as `Retry-After` too. */
const tooMany = (agent: AgentCaller, code: ProblemCode, message: string, seconds: number) => {
	const headers = { "Retry-After": seconds };

	return agent.surface === "mcp"
		? ({ status: 429, contentType: "text/plain", body: message, headers } as const)
		: ({
				status: 429,
				contentType: "application/json",
				body: problem(code, message),
				headers,
			} as const);
};

/** Why the sink didn't take a report, as the agent is told it. */
const refusedFeedback = (agent: AgentCaller, refused: FeedbackRefused) =>
	Match.valueTags(refused, {
		TooMuch: () =>
			tooMany(
				agent,
				"feedback.too_much",
				"Too much feedback from this user in the last minute. Try again in a minute.",
				A_MINUTE,
			),
		Busy: ({ retryAfterSeconds }) => {
			const seconds = Math.max(1, Math.ceil(retryAfterSeconds));

			return tooMany(
				agent,
				"feedback.busy",
				`Loopback is receiving too much feedback right now. Try again in ${seconds} seconds.`,
				seconds,
			);
		},
		NotAccepted: ({ status }) =>
			feedbackRefusal(
				agent,
				502,
				"feedback.not_accepted",
				`Loopback did not accept the feedback (HTTP ${status}).`,
			),
		Unreachable: () =>
			feedbackRefusal(
				agent,
				502,
				"feedback.unreachable",
				"Could not reach the Loopback feedback service.",
			),
	});

/**
 * Sends an agent's report on to the deployment's feedback sink, `sink`, and answers its receipt, as
 * JSON on either surface: the tool's structured content on MCP. A placeholder for a message is
 * refused before the sink hears of it. The report holds what the agent wrote, and the sink is told
 * who sent it only as the caller's reporter (`reporterOf`). A sink that dies fails the call, as the
 * surface answers any failure.
 */
const submitted = async (agent: AgentCaller, sink: FeedbackSink, input: FeedbackInput) => {
	if (isPlaceholder(input.message)) {
		return feedbackRefusal(agent, 422, "feedback.placeholder", PLACEHOLDER);
	}

	return answering(agent, async () => {
		const submissionId = crypto.randomUUID();
		const reporter = await reporterOf(sink.reporterKey, agent.caller.actor.id);
		const report = reportOf(input, submissionId);
		const taken = await agent.run(Effect.result(sink.submit(report, reporter)));

		return Result.isFailure(taken)
			? refusedFeedback(agent, taken.failure)
			: ({
					status: 200,
					body: receiptOf(taken.success.submissionId ?? submissionId),
				} as const);
	});
};

/**
 * What an agent does, through the core: the contract's agent operations, which the edge serves both
 * as HTTP routes and as MCP tools. Built once; each call brings its caller. Every call that brings a
 * reply waits for it, as long as the call's wait allows; the core does the waiting and says what
 * each reply means.
 */
export const AGENT_OPERATIONS = {
	ask_question: (agent, input) =>
		opening(
			agent,
			(core, mode) => core.askQuestion(agent.caller, input, agent.client, agent.wait(), mode),
			opened,
		),
	request_review: (agent, input) =>
		opening(
			agent,
			(core, mode) => core.requestReview(agent.caller, input, agent.client, agent.wait(), mode),
			opened,
		),
	request_action: (agent, input) =>
		opening(
			agent,
			(core, mode) => core.requestAction(agent.caller, input, agent.client, agent.wait(), mode),
			opened,
		),
	// A blocking call waits for nothing from an update: its wait only names it, and it is answered at
	// once. A client with Tasks follows it as a task instead (`mcp/tasks.ts`).
	send_update: (agent, input) =>
		opening(
			agent,
			(core, mode) => core.sendUpdate(agent.caller, input, agent.client, agent.wait(), mode),
			sent,
		),
	update_ask: (agent, input) =>
		attempt(agent, async (core) =>
			moved(agent, await core.updateAsk(agent.caller, input, agent.wait())),
		),
	close_ask: (agent, input) =>
		attempt(agent, async (core) => closing(agent, await core.closeAsk(agent.caller, input))),
	// A search and a read open nothing, so no refusal of new asks stops them.
	search_asks: (agent, input) =>
		attempt(agent, async (core) => {
			const found = await core.searchAsks(agent.caller, input);

			if (found.outcome === "paused") {
				return pausedCall(found);
			}

			if (found.outcome === "refused") {
				return refusal(agent, found.status, found);
			}

			return agent.surface === "mcp"
				? ({ status: 200, contentType: "text/plain", body: found.message } as const)
				: ({
						status: 200,
						contentType: "application/json",
						body: { asks: [...found.asks], message: found.message },
					} as const);
		}),
	// A read of a permission prompt a hook put to the person waits for their decision, as the
	// hand-off tells the agent to; every other read answers at once. A client with Tasks follows the
	// wait as a task instead (`mcp/tasks.ts`). Over HTTP the body carries what people are editing in
	// a review's room beside the words, when they are (`working`); over MCP the words say it alone.
	read_ask: (agent, input) =>
		attempt(agent, async (core) => {
			const read = await core.readAsk(agent.caller, input, agent.wait());

			if (read.outcome === "paused") {
				return pausedCall(read);
			}

			if (read.outcome === "started") {
				return unexpected(read);
			}

			if (read.outcome === "refused") {
				return refusal(agent, read.status, read);
			}

			if (agent.surface === "mcp") {
				return { status: 200, contentType: "text/plain", body: read.message } as const;
			}

			const { ask, working, message } = read;
			const body = working === undefined ? { ask, message } : { ask, working, message };

			return { status: 200, contentType: "application/json", body } as const;
		}),
	// The address alone, as one line, on MCP; `InboxLink` over HTTP. An agent's asks are its
	// person's, so a link to one names them as its owner. The plugin's mod calls it to learn whether
	// Loopback takes calls: a caller refused new asks, or all, is refused it before any core hears of
	// it, and one whose person's asks their core says are paused, with the pause. A core that can't say
	// stops no one finding their inbox.
	open_inbox: async (agent, input) => {
		agent.refuseNewAsk?.();

		return answering(agent, async () => {
			const pause = await pausedOf(agent);

			if (pause !== null) {
				throw new Refused(refusalOfPause(pause));
			}

			const link = {
				origin: agent.origin,
				workspace: agent.access.workspace,
				space: agent.access.space,
			};

			const url = agent.inbox.url(
				input.askId === undefined
					? link
					: { ...link, askId: input.askId, owner: agent.caller.actor.id },
			);

			return agent.surface === "mcp"
				? ({ status: 200, contentType: "text/plain", body: url } as const)
				: ({ status: 200, contentType: "application/json", body: { url } } as const);
		});
	},
	// The plugin's hooks: plan mode's plan, and a tool call's permission, for the person to decide.
	review_plan: (agent, input) =>
		deciding(
			agent,
			input.v,
			(core, mode) => core.reviewPlan(agent.caller, input, agent.client, agent.wait(), mode),
			input.promptId,
		),
	// The hook before Claude Code's own check sends every command the agent runs: only an outward
	// one (`OUTWARD_COMMANDS`) is put to the person. Any other is matched here, in memory, and
	// dropped, answered no opinion before any core, store, meter or line hears of it, so Claude Code's
	// own flow runs, for a caller refused new asks as for any. An outward one a caller refused new
	// asks would open a new prompt for opens nothing and is answered `ask`, the refusal's words its
	// reason: no decision there would leave the call to Claude Code's own check, and in auto mode to
	// its classifier. A call from PermissionRequest asks for any tool. Codex's hook puts a space before
	// the tool's input (`" ${tool_input}"`, so that Codex sends it as text), which is trimmed before
	// anything reads it, so the same call is one prompt and shows as it is, whoever's hook sent it.
	ask_permission: (agent, given) => {
		const profile = profileOf(given.client);

		// A client is served on purpose, by its profile: one the server has none for is refused, so its
		// plugin's maker sees it at once, never served as another client is.
		if (profile === undefined) {
			return refusal(agent, 422, unknownClient(given.client ?? ""));
		}

		// The core is told the client by name, the one a call naming none implies among them, so the
		// person's approvals for it are read (`PersonSettings.approvals`).
		const input = { ...given, input: given.input.trim(), client: profile.name };

		// What the core says to the person in the harness's terminal names it as its profile does.
		const waitOf = (keptMs?: number): Wait => ({
			...agent.wait(keptMs),
			harness: profile.title,
		});

		const asking = (core: CoreCalls, mode: OpenMode | undefined) =>
			core.askPermission(agent.caller, input, agent.client, waitOf(), mode);

		if (input.event !== "PreToolUse") {
			return profile.holdsOnce === undefined
				? deciding(agent, input.v, asking, input.promptId)
				: heldOnce(agent, input, waitOf, profile, profile.holdsOnce);
		}

		if (!outwardCall(input.tool, input.input)) {
			return hookText(NO_DECISION);
		}

		return hooked(agent, input.v, NO_DECISION, async (core) => {
			const outcome = await asking(core, agent.refuseNewAsk === undefined ? undefined : "continue");

			// Refused new asks, or paused by its core: nothing here would leave the command to Claude Code's
			// own check, and in auto mode to its classifier, so the terminal asks, saying why.
			const reason = saidWhy(outcome, agent.refused);

			return reason === undefined ? decision(agent, outcome) : hookText(askedInTerminal(reason));
		});
	},
	// The auto-mode hook: a call auto mode blocked, told to the person, answered at once, never a task.
	// For a caller refused new asks the core is asked only to continue, and a block that would send a
	// new update is answered with nothing, not the refusal, which the hook would only drop. For a
	// caller refused all it is answered nothing at once, and no core hears of it.
	permission_denied: (agent, input) =>
		agent.refusedAll === true
			? hookText(NOTHING)
			: hooked(agent, input.v, NOTHING, async (core) =>
					told(
						agent,
						await core.permissionDenied(
							agent.caller,
							input,
							agent.client,
							agent.refuseNewAsk === undefined ? undefined : "continue",
						),
					),
				),
	// The plugin, when Claude Code's own prompt answered first: answered at once. It opens nothing, so
	// no refusal of new asks stops it. For a caller refused all no core hears of it, and it closes
	// nothing. A call that names its version is told whether the caller's new asks are taken, as JSON,
	// so the plugin can say so in the terminal, and a refusal as an agent reads one. One from a plugin
	// before versions, whose hooks Claude Code would show an error of, is answered nothing.
	terminal_answered: async (agent, input) => {
		if (input.reply === "none") {
			return endedQuietly(agent, input);
		}

		const { v } = input;
		const unserved = versionRefused(v);

		if (unserved !== undefined) {
			return refusal(agent, 422, { ...unserved, code: "plugin.version_unsupported" });
		}

		// The plugin's own code reads whether new asks are taken: one asking for it, or naming its version.
		const status = input.reply === "status" || v !== undefined;

		const answered = (refused: Refusal | undefined) =>
			hookText(
				status
					? JSON.stringify({ v: 1, refused: refused === undefined ? null : refusedNow(refused) })
					: NOTHING,
			);

		if (agent.refusedAll === true) {
			return answered(agent.refused);
		}

		const close = async (core: CoreCalls) => {
			const outcome = await core.terminalAnswered(agent.caller, input);

			return outcome.outcome === "refused"
				? status
					? refusal(agent, outcome.status, outcome)
					: unanswered(agent, outcome.status, outcome, NOTHING)
				: answered(
						agent.refused ??
							(outcome.pause === undefined ? undefined : refusalOfPause(outcome.pause)),
					);
		};

		return status ? attempt(agent, close) : hooked(agent, v, NOTHING, close);
	},
	// The plugin's mod, naming the project of a session's hook asks from where the session started:
	// answered nothing, at once. It opens nothing, so no refusal of new asks stops it. For a caller
	// refused all no core hears of it, and it names nothing. A call that names its version, as the
	// mod's do, is refused as an agent reads a refusal; one that names none is answered nothing, as a
	// hook's call is.
	session_project: async (agent, input) => {
		const { v } = input;
		const unserved = versionRefused(v);

		if (unserved !== undefined) {
			return refusal(agent, 422, { ...unserved, code: "plugin.version_unsupported" });
		}

		if (agent.refusedAll === true) {
			return hookText(NOTHING);
		}

		const name = async (core: CoreCalls) => {
			const outcome = await core.sessionProject(agent.caller, input);

			if (outcome.outcome === "named") {
				return hookText(NOTHING);
			}

			return v === undefined
				? unanswered(agent, outcome.status, outcome, NOTHING)
				: refusal(agent, outcome.status, outcome);
		};

		return v === undefined ? hooked(agent, v, NOTHING, name) : attempt(agent, name);
	},
	// An agent's report of a problem with Loopback, sent on to the deployment's feedback sink, and
	// answered at once with its receipt, never a task. It reaches no core, and opens nothing, so no
	// refusal of new asks stops it. A deployment with no sink has no such route, and no such tool
	// (`LoopbackMcpServer`), so on MCP no call reaches this without one.
	submit_feedback: (agent, input) =>
		agent.feedback === undefined
			? refusal(agent, 404, { code: "not_found", message: NO_ROUTE.message })
			: submitted(agent, agent.feedback, input),
	create_upload: (agent, input) =>
		attempt(agent, async (core) => {
			const issued = await core.createUpload(agent.caller, input.contentType);

			if (issued.outcome === "paused") {
				return pausedCall(issued);
			}

			if (issued.outcome === "refused") {
				return refusal(agent, issued.status, issued);
			}

			const ticket = ticketOf(agent.origin, agent.access.workspace, issued);

			return agent.surface === "mcp"
				? ({ status: 201, contentType: "text/plain", body: ticketText(ticket) } as const)
				: ({ status: 201, contentType: "application/json", body: ticket } as const);
		}),
} satisfies Tools<AgentCaller>;
