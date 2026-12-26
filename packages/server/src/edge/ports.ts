import { inboxPath } from "@loopbacktools/contract";
import type { Actor, FeedbackImpact, FeedbackType, Person, Role } from "@loopbacktools/contract";
import { Data, Effect } from "effect";
import type { CoreCalls, Freshness } from "../rpc/types.ts";
import type { CoreRpc } from "../rpc/wire.ts";
import type { Budgets } from "./budgets.ts";

/**
 * Where a request opens: its workspace, which names the core that holds it, the space in that core,
 * who is acting and their role in the workspace, and whether as that person or as one of their
 * agents. A gate establishes all five. The core trusts the first four; the edge holds the fifth.
 */
export interface Access {
	readonly workspace: string;
	readonly space: string;
	readonly actor: Actor;
	readonly role: Role;
	/**
	 * Whether the credential is the person's own, as their inbox holds, or one their agents hold. An
	 * agent's may do everything but answer an ask, or snooze or archive one: an agent that could
	 * answer could approve its own plan or permission.
	 */
	readonly as: "person" | "agent";
}

/**
 * A caller the gate let in, when the credential that let them in runs out, in ms since the epoch, and
 * what that credential says. A call acts for the caller only while it lasts: the edge looks at its end
 * again once the request is in, and each time the call goes to its core (`stillIn`, `looking`), and a
 * call that waits answers before it. The next call is checked again, against whatever the login then
 * says of the caller.
 */
export interface Admitted {
	readonly access: Access;
	/**
	 * `Infinity` for a credential that never runs out, as the token gate's tokens don't. A JWT gate's
	 * is the token's `exp`, which it refuses a token without. Anything else that is no time, as `NaN`
	 * is, counts as run out.
	 */
	readonly expiresAt: number;
	/**
	 * The challenge of the 401 the caller is answered once the credential has run out, as its call goes
	 * on: the `WWW-Authenticate` value the gate answers that credential with when it comes again, where
	 * it names one (`Unauthorized.challenge`), as a JWT gate does for a token sent as DPoP. Absent, the
	 * edge's own `Bearer` challenge.
	 */
	readonly challenge?: string;
	/**
	 * How recent the person's sign-in is, for an operation that deletes, or changes who holds
	 * authority, as the gate read it off the credential (`Freshness`): an instant, `"never"` for one
	 * that says nothing of when they signed in, or `"unbounded"` where the gate asks for no recent
	 * sign-in, as the token gate never does and a JWT gate without `maxAuthAgeSeconds` doesn't. Every
	 * gate says it. The edge hands it to the core with the caller (`Caller.freshUntil`), and the core
	 * holds the operations to it.
	 */
	readonly freshUntil: Freshness;
	/**
	 * The verified credential's claims, for a deployment's admission to read what its login put
	 * there; `{}` from the token gate.
	 */
	// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type, quality/no-unsafe-dictionary-type -- published: a deployment's own gate types its claims, and a type fixed to jose's JWTPayload would refuse a claim typed otherwise
	readonly claims: Readonly<Record<string, unknown>>;
	/**
	 * Whether the credential was issued to a client whose code goes to a website, as a web OAuth
	 * client's does, as the login put it in the credential when it issued it. Such a client runs none
	 * of the plugin's hooks, so on `/mcp` it is listed none of the plugin's tools, and a call to one is
	 * answered as a call to a tool there is none of. Absent, it is not: the token gate's credentials
	 * name no client, and a JWT gate's only where it is told how to read one (`JwtGateOptions.website`).
	 */
	readonly website?: boolean;
	/**
	 * The one mount the credential is good for, by its name, as the login issued it for that mount's
	 * audience alone: every other path of the edge's, the inbox's API, its event socket and `/mcp`
	 * among them, answers it as a credential that has run out (`authenticate`). Absent, it is good for
	 * everything the gate lets it in to. Only a JWT gate says it, where it is told how
	 * (`JwtGateOptions.mountAudiences`).
	 */
	readonly only?: string;
	/**
	 * Which of the person's devices calls, where the credential is for one mount alone (`only`): what
	 * the login names it by in the credential (`JwtGateOptions.deviceClaim`), or else the RFC 7638
	 * thumbprint of the key that is bound to (`cnf.jkt`). Either way only that device can prove it holds
	 * the key, and it is never anything a request says of itself. The mount takes such a caller for
	 * that device of theirs, never for the person.
	 */
	readonly device?: string;
}

/**
 * A request the gate turned away, with the reason its caller is told, and the challenge its 401
 * carries, the `WWW-Authenticate` value, when the gate names one: the edge's own `Bearer` challenge
 * otherwise.
 */
export class Unauthorized extends Data.TaggedError("Unauthorized")<{
	readonly reason: string;
	readonly challenge?: string;
}> {}

/** Decides who a request is from. A deployment's gate is a port: the edge asks, and never learns how. */
export interface Gate {
	readonly authenticate: (request: Request) => Effect.Effect<Admitted, Unauthorized>;
	/**
	 * The OAuth authorization servers that issue the credentials this gate accepts, which MCP clients
	 * discover through protected resource metadata (RFC 9728). None when the gate has none.
	 */
	readonly authorizationServers: Effect.Effect<ReadonlyArray<string>>;
}

/** Finds the core that holds a workspace. */
export interface Cores {
	/**
	 * The core that holds `workspace`, and how the edge came by its name. `access` is what the gate
	 * verified for a call it let in, whose workspace this is. It is `null` when the workspace was read
	 * from an address anyone can type, an upload URL or an event ticket: nothing has vouched for it,
	 * and only the core's own check of the address's secret, after this, will.
	 *
	 * An adapter makes no core, through `of` or through any call on what it returns, `revision()`
	 * included: a deployment that makes a core per workspace makes each once, as the workspace is
	 * made, and waits on its `ready` before the workspace's first call. With `access === null` the
	 * name is a stranger's word: a workspace the adapter doesn't hold is thrown as `NoCore`, from `of`
	 * or from the core's `revision()`, and answered as the call's own "not found", as the core answers
	 * a secret it doesn't know: 404 for an upload, and a refused upgrade for a socket. On a call a gate
	 * vouched for, a core still being made is `RetryLater`, for the caller to try again, and `NoCore`
	 * is a defect.
	 *
	 * It answers the binding as it carries the core's calls (`CoreRpc`, `@loopbacktools/server/wire`):
	 * the edge reads every call through its adapter (`coreCalls`), which names the revision of the
	 * answer it reads and raises what the core answered it failed with.
	 *
	 * `requestId` is the id of the request the core is asked for, the one every edge line names it by
	 * and its client is told in an incident: its Ray where it came with one. It is for the lines: an
	 * adapter the deployment reads the core through itself, as a router that waits for a core to serve
	 * and pages a defect it meets there, writes those lines with no sight of the edge's, so a line it
	 * writes for this request names this id. Nothing else reads it.
	 */
	readonly of: (workspace: string, access: Access | null, requestId: string) => CoreRpc;
}

/**
 * A service binding to a core Worker's `Core` entrypoint, as the RPC it serves, for a `cores` port:
 * `of: () => rpcOf(env.CORE)`. A binding that names its Worker's entrypoint is typed as a plain
 * `Fetcher`, which says nothing of the entrypoint's methods.
 */
// SAFETY: a cores port's binding names a core Worker's `Core` entrypoint, which serves CoreRpc.
// oxlint-disable-next-line anti-slop/no-chained-type-assertions, quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- published: a deployment hands in its binding as the plain Fetcher the platform types it, which no type relates to the RPC its core serves; taking the core's own type would change rpcOf's API
export const rpcOf = (binding: Fetcher): CoreRpc => binding as unknown as CoreRpc;

/** Why admission turned a caller away, which each surface answers in its own terms. */
export interface Refusal {
	/** The HTTP status a route answers with, such as 403 or 429. */
	readonly status: number;
	readonly code: string;
	/** What the caller, and through an agent the person, is told. */
	readonly message: string;
	/** When the caller may try again: a route's `Retry-After`, and an agent's `retryAfter`. */
	readonly retryAfterSeconds?: number;
	/** What an agent does now, as its `next`: to ask in the conversation instead, when absent. */
	readonly next?: string;
	/**
	 * What the caller is refused. `"all"`, as a refusal without a kind is: every call but the hooks',
	 * as a hook shows a refusal in the terminal as its error: those that put a decision to the person,
	 * `review_plan` and `ask_permission`, as tools or as their routes (`PUT /api/v1/agent/plans` and
	 * `/permissions`), are served as under a refusal of new asks, below; and those that only tell,
	 * `permission_denied`, `terminal_answered` and `session_project` (`/denials`, `/terminal` and
	 * `/projects`), are answered nothing, storing nothing, and no core hears of them. `"new asks"`: a
	 * call that would open a new ask, through `ask_question`, `request_review`, `request_action` or
	 * `send_update`, as tools or as their routes (`PUT /api/v1/agent/questions`, `/reviews`,
	 * `/actions` and `/updates`), or through the hooks' `review_plan`, `ask_permission` and
	 * `permission_denied` (`/plans`, `/permissions` and `/denials`); and `open_inbox` (`GET /api/v1/agent/inbox`), answered with the refusal before any
	 * core hears of it, as the plugin's mod calls it to learn whether asks are taken. The calls that
	 * open asks still reach the core, asked only to continue: one that rejoins the ask
	 * a retried call opened is served, its wait for the reply included, and so is a plan's next round.
	 * A hook's call that would open a new ask is answered with no decision, not the refusal, so Claude
	 * Code's own prompt decides, and an auto-mode block goes untold; but `ask_permission` from
	 * PreToolUse, for an outward command, is answered `ask` with the refusal's `message` as its
	 * reason, as no decision there would leave the call to Claude Code's own check, and in auto mode
	 * to its classifier, and the person reads why the terminal asks them. Its calls for any other
	 * command reach no core, refused or not, and are answered no opinion, so a deployment's admission
	 * never stands between the agent and an ordinary command. Every other call is served as it is to a
	 * caller let in: moves on an ask, a review's next round, another way to do an action and a change
	 * to an update among them, and closes of one, tasks, uploads and every other route.
	 */
	readonly kind?: "all" | "new asks";
}

/**
 * A deployment's last word on a caller the gate let in, read once for each request before it is
 * served: a refusal turns the caller away, from every call or from new asks only, and `undefined`
 * lets them through. It sees the verified credential's claims, so an entitlement the login put in
 * the token needs no lookup.
 *
 * A refused call on a route answers with the refusal's problem, at its status. An MCP request is
 * still served, so an agent can connect and list its tools, and follow a task it opened before;
 * each tool call that is refused is answered with the refusal, as an agent reads one, which it passes on
 * to the person. Every valid call is answered so: one refused first, for malformed arguments or
 * body, an unknown tool or a header mismatch, never reaches admission's answer. Under a refusal of
 * all, no route or tool call reaches the workspace's core but the hooks' `review_plan` and
 * `ask_permission`, which are served as under a refusal of new asks, and the hooks'
 * `permission_denied`, `terminal_answered` and `session_project` are answered nothing without one;
 * on MCP, a task followed with `tasks/*` still does, and so does a 2025-era client's cancel of a
 * call, which opens nothing and only stops a call that may have begun before the refusal, keeping
 * its reply. Under a refusal of new asks, a call that would open a new ask reaches the core only to
 * learn so, and opens nothing, and `open_inbox` is refused without one.
 *
 * It is handed the live `Request`. Read its URL and headers, never its body: the route reads the
 * body after admission, and a body read here is gone. It runs for every request to `/mcp`, whatever
 * its method, so an agent polling a task with `tasks/get` is admitted on every poll, a few seconds
 * apart for as long as the task is open: a rate limit allows for that.
 *
 * The request is the one the runtime handed the edge, whose `signal` is one way the edge hears its
 * caller has gone. The runtime aborts it on a client's disconnect only with the
 * `enable_request_signal` compatibility flag, or a compatibility date of 2026-11-17 or later, so a
 * deployment needs one of them.
 *
 * It is handed the request's scope too, as a meter is: its id, and its `waitUntil`, for what the
 * deployment does after the answer, as recording a refusal.
 */
export type Admit = (
	admitted: Admitted,
	request: Request,
	scope: RequestScope,
) => Promise<Refusal | undefined>;

/**
 * What a request offers a deployment's admission and its meter: a way to do work after the answer,
 * and the request's id.
 */
export interface RequestScope {
	readonly waitUntil: (promise: Promise<unknown>) => void;
	readonly requestId: string;
}

/** What a meter is told of the core it wraps: the request's scope, and whose calls these are. */
export interface MeterScope extends RequestScope {
	/** The workspace whose core the calls reach, as the edge handed it to the cores port. */
	readonly workspace: string;
	/**
	 * Who the gate let in, or `null` for a call no gate checked: an upload, whose address is its
	 * credential, or an inbox's socket opened with a ticket.
	 */
	readonly admitted: Admitted | null;
}

/**
 * Wraps a core in whatever a deployment records of the calls made through it: the core as the edge
 * reads it (`CoreCalls`), each call answering its value and failing with `CallFailed` for what the
 * core answered it failed with, which a meter passes on as it came.
 *
 * The core it returns passes every argument of every call on. For `askQuestion`, `requestReview`,
 * `requestAction`, `sendUpdate`, `reviewPlan` and `askPermission` that is all five, `mode` included,
 * and for `permissionDenied`, which waits for nothing, four: a wrapper that dropped the mode would
 * open every ask a refusal of new asks stops. `CoreCalls` requires them in position, so one that
 * drops an argument doesn't compile. An outcome of `not_opened` means nothing was opened, so there is
 * nothing to record.
 *
 * A meter records what a call returns, and counts nothing. A blocking call returns only when the
 * person replies or its wait runs out, and a client that leaves before then can end the request,
 * and the meter's await with it, so a meter may never hear of an ask that opened. Counting is the
 * ask-events port's: every ask an agent or a hook opens is an `opened` change, which the person's
 * store hands the port whatever came of the call that opened it (`withPorts`, in
 * `@loopbacktools/server/core`; docs/architecture.md, "The ask-events port").
 *
 * The edge's own `progress` throws once it has heard its caller go, from its request's `signal`
 * or, on MCP, the SDK's end of the call, which is how the core learns the caller has gone and
 * leaves its reply for the retry. A meter that wraps the wait lets that throw reach the core.
 * The runtime aborts the request's signal on a client's disconnect only with the
 * `enable_request_signal` compatibility flag, or a compatibility date of 2026-11-17 or later, so a
 * deployment needs one of them.
 *
 * A 2025-era MCP client cancels a call without leaving, on a request of its own, which the edge
 * passes on as `cancelCall`: a meter passes it on too, or the call goes on waiting and is handed a
 * reply its client drops.
 */
export type Meter = (core: CoreCalls, scope: MeterScope) => CoreCalls;

/** An inbox a link opens: the space, or one of its asks, named by its owner and its id. */
export type InboxLink = {
	readonly origin: string;
	readonly workspace: string;
	readonly space: string;
} & (
	| { readonly askId?: never; readonly owner?: never }
	| {
			readonly askId: string;
			/** The person whose store holds the ask, which the inbox names when it reads it. */
			readonly owner: string;
	  }
);

/** Where a person finds their inbox, as the links an agent hands them. */
export interface Inbox {
	/**
	 * Where a person's inbox opens before a space is named, from the edge's origin: what the
	 * deployment's `/llms.txt` tells agents.
	 */
	readonly home: (origin: string) => string;
	readonly url: (link: InboxLink) => string;
}

/**
 * The inbox `@loopbacktools/app` serves, on the edge's own origin, at the paths the contract says an
 * inbox serves (`inboxPath`): `/w/<space>`, and `/w/<space>/asks/<askId>?owner=<owner>` for an ask.
 */
export const APP_INBOX: Inbox = {
	home: (origin) => origin,
	url: (link) =>
		`${link.origin}${
			link.askId === undefined
				? inboxPath(link.space)
				: inboxPath(link.space, { id: link.askId, owner: link.owner })
		}`,
};

/**
 * An inbox served from another origin than the edge's, which serves the app's paths there: where
 * a deployment whose inbox is an inbox setting, or any headless front end, points its `inbox`
 * port. The edge allows this origin to call `/api/v1/*` from a browser.
 */
export const inboxAt = (origin: string): Inbox => ({
	home: () => origin,
	url: (link) => APP_INBOX.url({ ...link, origin }),
});

/**
 * The origin an inbox setting names, or `undefined` when it names none: unset, empty or blank, as a
 * deploy's environment leaves a setting it was given no value for. Its value trimmed, read as an
 * http(s) URL, with any path, query and trailing slash dropped. Throws an `Error` saying what the
 * value must be when it has no scheme or isn't http or https, so a deploy, its config and the Worker
 * that links to the inbox read a value the same way and refuse the same ones.
 */
export const inboxOriginOf = (value: string | undefined): string | undefined => {
	const given = value?.trim() ?? "";

	if (given === "") {
		return undefined;
	}

	const refused = new Error(
		`An inbox's address must be an http(s) URL with its scheme, such as https://inbox.example, not "${given}".`,
	);

	let url: URL;

	try {
		url = new URL(given);
	} catch {
		throw refused;
	}

	if (url.protocol !== "https:" && url.protocol !== "http:") {
		throw refused;
	}

	return url.origin;
};

/**
 * Who a workspace's groups can hold and a thread can be shared with, which the pickers list
 * (`GET /api/v1/people`): the people the deployment lets into that workspace, as its gate names
 * them, each with their email where the gate has one. The edge serves it without reaching a core.
 */
export interface People {
	/**
	 * Each person in the workspace `access` opens, once, by the id the gate gives them, in the
	 * deployment's own order. `access` is what the gate verified for the caller, so one edge serving
	 * many workspaces answers each caller with their own workspace's people and no one else's. A
	 * lookup that is briefly unavailable dies with `RetryLater`, as a `cores` adapter's does.
	 */
	readonly list: (access: Access) => Effect.Effect<ReadonlyArray<Person>>;
}

/**
 * No one: for a deployment whose gate names no one up front, whose groups can hold no one yet and
 * whose threads can be shared with no one person.
 */
export const NO_PEOPLE: People = { list: () => Effect.succeed([]) };

/**
 * An agent's report of a problem with Loopback, as `submit_feedback` hands it to a feedback sink:
 * the shared feedback schema Cloudflare's `submit_feedback` and its `cf feedback` send, so a report
 * from Loopback lands where one from either would. It names no one: no credential, actor, space or
 * workspace is in it, nor anything the edge knows of the caller. Who sent it is the sink's to tell
 * apart only by its reporter (`FeedbackSink.submit`), which names no one either.
 */
export interface FeedbackReport {
	readonly schema_version: 1;
	/**
	 * The report's own id, made by the edge for each call. The agent is told the sink's id instead
	 * when the sink names one.
	 */
	readonly submission_id: string;
	/** Where the report came from: an agent's tool, on either surface. */
	readonly source: "mcp";
	readonly message: string;
	readonly type: FeedbackType;
	readonly impact: FeedbackImpact;
	readonly product?: string;
	readonly task?: string;
	readonly expected?: string;
	readonly actual?: string;
	/** What the shared schema keeps beside its own fields: the tool, the kind's label and the goal. */
	readonly fields: {
		/** The tool of Loopback's the report is about, as the agent named it in `tool`. */
		readonly mcp_tool?: string;
		/** The agent's label for the kind of feedback, with type `other`. */
		readonly other_type?: string;
		/** The goal behind the task, in general terms. */
		readonly intent?: string;
	};
}

/**
 * The sink has had as much feedback from this reporter as it takes in a minute: five, as
 * Cloudflare's takes, when it holds to theirs.
 */
export class TooMuch extends Data.TaggedError("TooMuch") {}

/** The sink is taking too much feedback from everyone, and takes more in `retryAfterSeconds`. */
export class Busy extends Data.TaggedError("Busy")<{ readonly retryAfterSeconds: number }> {}

/** The feedback service answered the sink's request for the report with `status`, refusing it. */
export class NotAccepted extends Data.TaggedError("NotAccepted")<{ readonly status: number }> {}

/** The feedback service couldn't be reached, or didn't answer in time. */
export class Unreachable extends Data.TaggedError("Unreachable") {}

/** Why a feedback sink didn't take a report, which `submit_feedback` tells the agent in words. */
export type FeedbackRefused = TooMuch | Busy | NotAccepted | Unreachable;

/**
 * Where a deployment sends what agents report of Loopback with `submit_feedback`: to the Loopback
 * team, through a feedback service of the deployment's own. The edge checks the caller and the report
 * first: only a caller the gate let in, and the deployment's admission didn't refuse all, reaches a
 * sink, and a report whose message is a placeholder is refused before it does. The sink is handed
 * each report once, and answers at once: a call never waits on the person.
 */
export interface FeedbackSink {
	/**
	 * The secret the edge signs each reporter with. A deployment's own, kept out of its code as any
	 * secret is: anyone who holds it can tell whether a report is a given actor's.
	 */
	readonly reporterKey: string;
	/**
	 * Sends `report` on. `reporter` is who sent it, as no one can read it: the HMAC-SHA256 of the
	 * verified caller's actor id, keyed by `reporterKey`, in lowercase hex, the same for every report
	 * of theirs. It is for the sink's limit of each reporter's reports, five in sixty seconds as
	 * Cloudflare's, and never goes into what is stored.
	 *
	 * Succeeds with the feedback service's own id for the report when it names one, which the agent
	 * is told in place of the report's `submission_id`. Fails with why the report wasn't taken, which
	 * the agent is told in words, as a tool error; a sink that dies is a failure of the call, answered
	 * as any.
	 */
	readonly submit: (
		report: FeedbackReport,
		reporter: string,
	) => Effect.Effect<{ readonly submissionId?: string }, FeedbackRefused>;
}

/** What every deployment's environment carries. */
export interface EdgeEnv {
	readonly CF_VERSION_METADATA?: WorkerVersionMetadata;
}

/**
 * Everything that differs between deployments of the edge, each read from the environment of a
 * request: who may call, where each workspace's core is, what a plan allows, where the inbox is,
 * who a group can hold and a thread can be shared with, and optionally a last check on a caller, a
 * meter on the calls made, and where agents' feedback goes.
 */
export interface EdgePorts<E extends EdgeEnv> {
	readonly gate: (env: E) => Gate;
	readonly cores: (env: E) => Cores;
	readonly budgets: (env: E) => Budgets;
	readonly inbox: (env: E) => Inbox;
	readonly people: (env: E) => People;
	readonly admit?: (env: E) => Admit;
	readonly meter?: (env: E) => Meter;
	/**
	 * Where agents' reports of problems with Loopback go (`submit_feedback`). Absent, the deployment
	 * has nowhere to send them: `submit_feedback` isn't listed, a call to it is answered as a call to
	 * a tool there is none of, and its route, `POST /api/v1/agent/feedback`, isn't found.
	 */
	readonly feedback?: (env: E) => FeedbackSink;
}
