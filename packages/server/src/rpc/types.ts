import { Predicate } from "effect";
import type { PersonSettings, SettingsChange } from "@loopbacktools/contract";
import type {
	ActionInput,
	Actor,
	Ask,
	AskKind,
	AskRef,
	AskPage,
	Audience,
	CloseAskInput,
	EventTicket,
	Feed,
	Group,
	GroupList,
	PermissionDeniedInput,
	PermissionInput,
	PlanReviewInput,
	SessionProjectInput,
	TerminalAnsweredInput,
	UploadType,
	Problem,
	QuestionInput,
	Reply,
	ReviewInput,
	Snapshot,
	UpdateAskInput,
	UpdateInput,
	UploadReceipt,
	Role,
	Whoami,
	WorkingDiagram,
} from "@loopbacktools/contract";

/**
 * The core's RPC, as its callers read it: what every deployment's edge calls on the `Core`
 * entrypoint over a service binding, each call answering its value and raising what it failed with
 * (`CoreCalls`). The core owns it and versions it with its own semver. It is typed with the
 * contract's messages and its own types only, so the core takes those types from here, and it knows
 * nothing of the core's insides or of any edge: not an edge's routes, its MCP server, its gate or the
 * code it generates from the contract. What crosses the binding, each answer carried as a
 * `ServiceResult` naming its revision, is `CoreRpc` (./wire.ts), which only the adapter that reads it
 * (`coreCalls`, ./calls.ts), the core that answers it, and the edge's ports that hand it over import.
 */

/**
 * How recent a caller's sign-in is, for an operation that deletes, or changes who holds authority:
 * the instant, in ms since the epoch, from which it is no longer recent enough, so a sign-in
 * exactly the most age old is stale; `"never"`, for a credential that says nothing of when its
 * person signed in where the deployment asks for a recent sign-in; or `"unbounded"`, where the
 * deployment asks for none, or its gate has no sign-in time to bound, as the token gate hasn't.
 * Unbounded is said, never left out, so a caller built without its freshness doesn't compile, and
 * one that arrives without it, or with anything else, is refused as never recent.
 */
export type Freshness = number | "never" | "unbounded";

/**
 * Who is calling: the space the edge's gate opened, the person acting in it and their role there,
 * how recent their sign-in is, and the build of the edge they called through. The core has no public
 * address and trusts its callers to have established them all. Whatever builds or rebuilds a caller,
 * as a meter wrapping the core's calls may, passes every field on, `freshUntil` and `edgeBuild`
 * included.
 */
export interface Caller {
	readonly space: string;
	readonly actor: Actor;
	readonly role: Role;
	/**
	 * How recent the caller's sign-in is (`Freshness`). The core compares an instant with its own
	 * clock as each operation that deletes, or changes who holds authority, runs, and refuses one at
	 * or past it, a caller whose freshness is `"never"`, and one whose freshness it can't read, with
	 * 403 `auth.reauthenticate`, changing nothing: `Groups_remove`, `Groups_setMembers`, and
	 * `Asks_setAudience` when the audience would change who may give the ask a final answer. Nothing
	 * else is refused for it.
	 */
	readonly freshUntil: Freshness;
	/**
	 * When the deploy of the edge the caller came through was made, as that edge names it on every
	 * answer (`Loopback-Build`): its version metadata's timestamp, and absent where it has none. Every
	 * store the call reaches meets it, and one that meets a later edge than any it has met tells each
	 * of its inbox sockets that heard an earlier one (`VersionEvent`), closing none, as an inbox stays
	 * open across an edge's deploy. It is the edge's alone: the core's own build, which a store on
	 * older code restarts for, is compared apart from it. An edge and a core deployed as one Worker
	 * have the one build.
	 */
	readonly edgeBuild?: string | undefined;
}

/**
 * How long a blocking agent operation may hold its call for a reply, which is the edge's to say:
 * it follows its clients' timeouts and its Workers plan.
 */
export interface Wait {
	/** How long the call may wait before it answers that there is no reply yet. `Infinity` waits for it. */
	readonly budgetMs: number;
	/** How often the core calls `progress` while it waits. */
	readonly keepAliveMs: number;
	/**
	 * Tells the edge's client the call is alive, with a count of the laps waited. A callback over
	 * RPC: its rejecting means the caller has gone, and the core stops waiting. The core calls it once
	 * more, with the next count, when a reply lands and before it hands the reply over: a caller that
	 * has gone leaves the reply undelivered, so its retry rejoins the ask and gets it. That holds for a
	 * caller the edge knows has gone, whose request was closed, timed out or cancelled. A client that
	 * drops silently, as a lost network or a sleeping laptop does, still looks there, and is handed
	 * the reply.
	 *
	 * An edge rejects once it has heard its client go: its request's `signal` aborted, or on MCP the
	 * SDK ended the call, as it does once the response stream is cancelled. Its answering proves
	 * nothing, since a callback into a request whose client has gone may still answer. The runtime
	 * aborts the request's signal on a client's disconnect only with the `enable_request_signal`
	 * compatibility flag, or a compatibility date of 2026-11-17 or later, so an edge's Worker needs one
	 * of them. A client that cancels the call without leaving, as a 2025-era MCP client does, aborts
	 * neither, and `progress` goes on answering: it is heard by name instead (`call`). The core notes
	 * each caller that left in one line, a fact, with the ask, the lap, and what said the caller had
	 * gone: an edge's rejection says it in one of `DEPARTURES`' texts, which the core names by key.
	 */
	readonly progress: (step: number) => Promise<void>;
	/**
	 * The name the edge gave this blocking call, for a caller that can cancel it on another request
	 * (`cancelCall`) while staying connected, as an MCP client of the 2025 era does: it sends
	 * `notifications/cancelled` on a request of its own, and goes on reading the call's response
	 * stream, so neither of the call's signals ever aborts and `progress` goes on answering. The core
	 * keeps it under a hash of the caller's actor and this name, so it is unique for the caller only:
	 * Loopback's edge names a call by the MCP session it gave the client and the call's JSON-RPC id.
	 *
	 * A named call's wait stops as soon as the call is cancelled, or as it opens when the cancel came
	 * first, and leaves the reply for the retry. A reply is handed over only to a call that hasn't been
	 * cancelled, and a cancel that lands at most 30 s after it was handed over takes it back,
	 * undelivered: a client that cancelled drops whatever the call answers, and its cancel follows at
	 * once. A later cancel is of a call the client may have used the answer of, and leaves it handed
	 * over.
	 */
	readonly call?: string;
	/**
	 * The id the edge gave the box it puts in the client's own terminal beside this call (an MCP
	 * elicitation), for a permission prompt whose client can answer there. The core writes it down
	 * before the call waits, and the terminal's answer to it, which reaches the store on another
	 * request, decides this call alone (`elicitationAnswered`); the ask closes as answered in the
	 * terminal, never as the person's reply.
	 */
	readonly elicit?: string;
	/**
	 * What the person calls the harness a hook's call came from, as its client's profile on the edge
	 * names it, for what the core says to them in that harness's terminal. Where none is given, as an
	 * older edge's call gives none, the core says the agent.
	 */
	readonly harness?: string;
}

/**
 * What an edge heard that told it a wait's caller had gone, as its callbacks' rejection says it: the
 * rejection's message is one of these texts, fixed English. The core notes a departure by the key
 * whose text the message is, and never writes the message, which as anything else could hold
 * anything. Published, though only Loopback's own edge rejects with them yet, for a deployment that
 * builds a wait of its own, so the core can name why its caller left.
 */
export const DEPARTURES = {
	/** The request's signal aborted, as the runtime aborts it when the client disconnects. */
	signal: "The caller has gone: its request's signal aborted.",
	/** On MCP, the SDK ended the call, as it does once the response stream is cancelled. */
	sdk: "The caller has gone: the MCP SDK ended its call.",
	/** On MCP, the client cancelled the response stream the edge was sending it. */
	stream: "The caller has gone: its response stream was cancelled.",
	/** The credential the gate let the caller in on ran out, so nothing more is handed over on it. */
	credential: "The caller has gone: its credential ran out.",
} as const;

/** What told an edge its caller had gone. */
export type Departed = keyof typeof DEPARTURES;

/**
 * Whether a call that opens an ask may open a new one. `"open"`, as a call without a mode is: it
 * opens one, or rejoins the ask a retried call opened. `"continue"`: it only carries on what is
 * already started, and rejoins the ask a retried call opened, as any call does. Any other call opens
 * nothing and writes nothing. A review's next round is no new ask: it is `update_ask` on the review,
 * and so is another way to do an action the person can't.
 */
export type OpenMode = "open" | "continue";

/**
 * How often a client should poll a background task, by the task's age: under 2 minutes, under 30
 * minutes, and after. Briskly while a quick answer is likely, then less often, since each poll is a
 * request to the space.
 */
export type PollIntervals = readonly [number, number, number];

/** An answer the contract declares: its status and the body it carries. */
export interface Answer<Status extends number, Body> {
	readonly status: Status;
	readonly body: Body;
}

/** A refusal the contract declares, with its problem. */
export type Refusal<Status extends number> = Answer<Status, Problem>;

/**
 * A keep refused as 409 `picture.changed` (`CoreCalls.keepPicture`), naming `newest`: the id of the
 * newest picture stored since the one the host held, apart from the one kept and those it vouched
 * for as its own.
 */
export type PictureChanged = Answer<409, Problem & { readonly newest: string }>;

/** An uploaded image, or a picture, streamed. */
export interface FileAnswer {
	readonly status: 200;
	readonly contentType: UploadType;
	readonly body: ReadableStream<Uint8Array>;
}

/**
 * Whose picture: the workspace's own, or a person's in it, by their id. Each is kept with the files
 * of the store that holds it, so it goes when the workspace or the person does. The kind says which,
 * so a person's id, whatever its text, never names the workspace's. Over RPC a holder is whatever
 * the host sent, so the core reads it: one of neither kind is the host's bug, `CallInvalid`.
 */
export type PictureHolder =
	| { readonly kind: "workspace" }
	| { readonly kind: "person"; readonly person: string };

/**
 * The inbox's operations, named after the contract's operation ids, each taking the caller and the
 * operation's input and answering with one of the responses the contract declares for it.
 */
export interface InboxOperations {
	/** Who the caller is. Which credential made the call is the edge's to say: only it knows. */
	Session_whoami(
		caller: Caller,
		input: Record<string, never>,
	): Promise<Answer<200, Omit<Whoami, "credential">>>;
	/**
	 * A one-time pass onto one of the caller's two feeds, which `feed` names: `own`, their store's
	 * asks, or `workspace`, the workspace's. An inbox follows both. Refused with 401 to someone whose
	 * removal from the workspace has begun: onto the workspace's feed at once, and onto their own once
	 * their store is erased. The socket it opens ends at `until`, when the credential the caller came
	 * with runs out, in ms since the epoch, or null for one that never does: nothing passes on it from
	 * then on, and its store closes it. It is always said: while an edge is still to be updated, a socket
	 * it says no end for lasts five minutes. The route's input has no `until`: the edge adds it.
	 */
	EventTickets_issue(
		caller: Caller,
		input: { readonly feed: Feed; readonly until: number | null },
	): Promise<Answer<201, EventTicket> | Refusal<401>>;
	/**
	 * A one-time pass into the room of a thread the caller may see, offered on the event socket as a
	 * feed's ticket is, by the name they go by (their actor's, or their id when the gate gave none).
	 * `owner` names the thread's store, as for `Asks_read`. A thread they may not see is no thread,
	 * 404, and a closed one has no room, 409 `ask.closed`. Refused with 401 as `Asks_read` is. That
	 * the caller is the person, and not one of their agents, is the edge's to check. `hz` is how many
	 * pointer frames, and as many selection frames, the room relays from the socket a second, the
	 * edge's `Budgets.roomHz`: the pass carries it into the room, which says it in `admitted`. The
	 * socket ends at `until`, as a feed's does. The route's input has neither: the edge adds them.
	 */
	RoomTickets_issue(
		caller: Caller,
		input: {
			readonly id: string;
			readonly owner: string;
			readonly hz: number;
			readonly until: number | null;
		},
	): Promise<Answer<201, EventTicket> | Refusal<401 | 404 | 409>>;
	/**
	 * The caller's first frame's lists. Refused with 401, as every call below that reaches the
	 * caller's own store is, once their store can no longer be reached: their removal from the
	 * workspace, or its erasure, is under way and the store can't join the registry again.
	 */
	Snapshots_read(
		caller: Caller,
		input: Record<string, never>,
	): Promise<Answer<200, Snapshot> | Refusal<401>>;
	/**
	 * With words to look for, or a project, the caller's own asks, found as `AskSearch` finds them, a
	 * page of `limit` at most (20 when not given): the same search as an agent's `searchAsks`.
	 * Otherwise a page of the inbox's closed asks, or with `open` its open ones, the caller's and the
	 * workspace's merged, from the cursor `before` (50 when `limit` is not given). Each ask carries the
	 * caller's own marks. A `before` this API did not write is refused with 422.
	 */
	Asks_list(
		caller: Caller,
		input: AskSearch & { readonly before?: string; readonly limit?: number },
	): Promise<Answer<200, AskPage> | Refusal<401 | 422>>;
	/**
	 * `owner` is the person whose store holds the ask, as the ask names it: the caller's own reaches
	 * their store, and someone else's reaches theirs through the workspace's store. Naming someone
	 * whose store can no longer be reached is no ask, 404.
	 */
	Asks_read(
		caller: Caller,
		input: { readonly id: string; readonly owner: string },
	): Promise<Answer<200, Ask> | Refusal<401 | 404>>;
	/**
	 * `owner` names the ask's store, as for `Asks_read`. A reply the ask's audience doesn't let the
	 * caller give is refused with 403 `ask.denied`.
	 */
	Asks_reply(
		caller: Caller,
		input: { readonly id: string; readonly owner: string; readonly reply: Reply },
	): Promise<Answer<200, Ask> | Refusal<401 | 403 | 404 | 409 | 422>>;
	/**
	 * The caller's own snooze of an open ask, until `until`, which must be in the future. Each person
	 * reading an ask, by their actor's id, has their own snooze and archive of it. `owner` names the
	 * ask's store, as for `Asks_read`, here and on the three below.
	 */
	Asks_snooze(
		caller: Caller,
		input: { readonly id: string; readonly owner: string; readonly until: string },
	): Promise<Answer<200, Ask> | Refusal<401 | 403 | 404 | 409 | 422>>;
	Asks_wake(
		caller: Caller,
		input: { readonly id: string; readonly owner: string },
	): Promise<Answer<200, Ask> | Refusal<401 | 403 | 404>>;
	/** The caller's own archive of a closed ask. */
	Asks_archive(
		caller: Caller,
		input: { readonly id: string; readonly owner: string },
	): Promise<Answer<200, Ask> | Refusal<401 | 403 | 404 | 409>>;
	Asks_unarchive(
		caller: Caller,
		input: { readonly id: string; readonly owner: string },
	): Promise<Answer<200, Ask> | Refusal<401 | 403 | 404>>;
	/**
	 * Sets who one of the caller's own asks is shared with beyond them, its audience's fields beside
	 * its id and owner, as the route has them; each group and each person is kept once, in order, the
	 * owner left out of the people, and a `people` of none left off the audience. Refused with 404
	 * for an ask that isn't the caller's own, an `owner` other than the caller among them, and with
	 * 422 `audience.unknown_group` for a group the workspace doesn't have,
	 * `audience.unknown_person` for someone whose removal from the workspace has begun,
	 * `audience.too_many_groups` or `audience.too_many_people` past a hundred. Whoever it reaches may
	 * only see the ask: `canDecide` is kept false. That the caller is the person, and not one of their
	 * agents, is the edge's to check, and so is that each person named is one the deployment lists.
	 */
	Asks_setAudience(
		caller: Caller,
		input: { readonly id: string; readonly owner: string } & Audience,
	): Promise<Answer<200, Ask> | Refusal<401 | 403 | 404 | 422>>;
	/** `owner` names the store of an ask that shows the image, as for `Asks_read`. */
	Files_read(
		caller: Caller,
		input: { readonly uploadId: string; readonly owner: string },
	): Promise<FileAnswer | Refusal<401 | 404>>;
	/** Every group in the caller's workspace, by name, with the people in it. Anyone may list them. */
	Groups_list(caller: Caller, input: Record<string, never>): Promise<Answer<200, GroupList>>;
	/**
	 * Makes a group with no one in it. This and the three below are for the workspace's owners and
	 * admins (`mayManageGroups`): anyone else is refused with 403 `groups.not_allowed`. That the
	 * caller is the person, and not one of their agents, is the edge's to check. Refused with 422
	 * `groups.workspace_full`, making none, when the workspace holds a thousand groups already.
	 * Removing a group and setting who is in one are refused as well, with 403
	 * `auth.reauthenticate`, to an owner or admin whose sign-in is no longer recent enough
	 * (`Caller.freshUntil`), changing nothing.
	 */
	/** The caller's own settings (`PersonSettings`): each on unless they turned it off. */
	Settings_read(
		caller: Caller,
		input: Record<string, never>,
	): Promise<Answer<200, PersonSettings> | Refusal<401>>;
	/**
	 * Changes the caller's own settings, each named, and answers them as they now are. The edge lets
	 * only the person's own credential call it, so an agent can't turn off its own approvals.
	 */
	Settings_update(
		caller: Caller,
		input: SettingsChange,
	): Promise<Answer<200, PersonSettings> | Refusal<401>>;
	Groups_create(
		caller: Caller,
		input: { readonly name: string },
	): Promise<Answer<201, Group> | Refusal<403 | 422>>;
	Groups_rename(
		caller: Caller,
		input: { readonly id: string; readonly name: string },
	): Promise<Answer<200, Group> | Refusal<403 | 404>>;
	/** Removes a group, closing the workspace sockets of everyone who was in it. */
	Groups_remove(
		caller: Caller,
		input: { readonly id: string },
	): Promise<Answer<204, undefined> | Refusal<403 | 404>>;
	/**
	 * Sets who is in a group, each once, closing the workspace sockets of the people it adds or
	 * removes. Refused with 422 `groups.too_many`, changing nothing, when it would put anyone in more
	 * than a hundred groups.
	 */
	Groups_setMembers(
		caller: Caller,
		input: { readonly id: string; readonly members: ReadonlyArray<string> },
	): Promise<Answer<200, Group> | Refusal<403 | 404 | 422>>;
	/**
	 * The URL is the credential, so the caller is not consulted. `length` is the body's
	 * `Content-Length`, which the edge reads off the request.
	 */
	Uploads_store(
		caller: Caller,
		input: {
			readonly storeRef: string;
			readonly token: string;
			readonly "Content-Type": string;
			readonly length: number;
			readonly body: ReadableStream<Uint8Array> | null;
		},
	): Promise<Answer<201, UploadReceipt> | Refusal<404 | 410 | 413 | 422>>;
}

/** The contract's operation ids the core serves. */
export type Operation = keyof InboxOperations;

/** Every operation id the core serves, in the contract's order. */
export const OPERATIONS = [
	"Session_whoami",
	"EventTickets_issue",
	"RoomTickets_issue",
	"Snapshots_read",
	"Asks_list",
	"Asks_read",
	"Asks_reply",
	"Asks_snooze",
	"Asks_wake",
	"Asks_archive",
	"Asks_unarchive",
	"Asks_setAudience",
	"Files_read",
	"Settings_read",
	"Settings_update",
	"Groups_list",
	"Groups_create",
	"Groups_rename",
	"Groups_remove",
	"Groups_setMembers",
	"Uploads_store",
] as const satisfies ReadonlyArray<Operation>;

/** The compiler's check that `OPERATIONS` lists every operation. */
const everyOperationListed: [Exclude<Operation, (typeof OPERATIONS)[number]>] extends [never]
	? true
	: Exclude<Operation, (typeof OPERATIONS)[number]> = true;

void everyOperationListed;

/**
 * Just the inbox's operations, picked off a binding to the core, each going through it. A stub
 * answers to every name, so code that wants exactly the contract's operations, as a router
 * generated from it does, takes these. Published, though no deployment takes it yet, for such a
 * router; a wrapper of every call builds from `CORE_CALLS` instead.
 */
export const operationsOf = (core: InboxOperations): InboxOperations => ({
	Session_whoami: (caller, input) => core.Session_whoami(caller, input),
	EventTickets_issue: (caller, input) => core.EventTickets_issue(caller, input),
	RoomTickets_issue: (caller, input) => core.RoomTickets_issue(caller, input),
	Snapshots_read: (caller, input) => core.Snapshots_read(caller, input),
	Asks_list: (caller, input) => core.Asks_list(caller, input),
	Asks_read: (caller, input) => core.Asks_read(caller, input),
	Asks_reply: (caller, input) => core.Asks_reply(caller, input),
	Asks_snooze: (caller, input) => core.Asks_snooze(caller, input),
	Asks_wake: (caller, input) => core.Asks_wake(caller, input),
	Asks_archive: (caller, input) => core.Asks_archive(caller, input),
	Asks_unarchive: (caller, input) => core.Asks_unarchive(caller, input),
	Asks_setAudience: (caller, input) => core.Asks_setAudience(caller, input),
	Files_read: (caller, input) => core.Files_read(caller, input),
	Settings_read: (caller, input) => core.Settings_read(caller, input),
	Settings_update: (caller, input) => core.Settings_update(caller, input),
	Groups_list: (caller, input) => core.Groups_list(caller, input),
	Groups_create: (caller, input) => core.Groups_create(caller, input),
	Groups_rename: (caller, input) => core.Groups_rename(caller, input),
	Groups_remove: (caller, input) => core.Groups_remove(caller, input),
	Groups_setMembers: (caller, input) => core.Groups_setMembers(caller, input),
	Uploads_store: (caller, input) => core.Uploads_store(caller, input),
});

/**
 * What a search of a space's asks looks for, each part optional. `query` is words, each matched as a
 * whole word, case and the accents of Latin letters aside, never stemmed, in what each ask shows and
 * every turn of its thread. An ask holding every one of them is found. The newest come first, by when
 * each last changed: a closed ask, when it closed.
 */
export interface AskSearch {
	readonly query?: string;
	readonly project?: string;
	/** Only open asks (`true`), or only closed ones (`false`). */
	readonly open?: boolean;
}

/**
 * An agent's call refused because its person's own store can no longer be reached: their removal
 * from the workspace, or its erasure, is under way, and the store can't join the registry again.
 * Answered as a credential that no longer lets them in is, 401.
 */
export interface AgentUnauthorized {
	readonly outcome: "refused";
	readonly status: 401;
	readonly code: "auth.unauthorized";
	readonly message: string;
}

/**
 * A person's asks paused by their host, as one past its plan's limit is: neither they nor their
 * agents move on an ask, nothing is closed, voided or deleted, and the clocks that would close one
 * stand still, until `until`, or the host says they carry on (`CoreCalls.pause`).
 */
export interface Pause {
	/** When the pause ends by itself, in ms since the epoch. */
	readonly until: number;
	/** The status a route answers an agent's call with, such as 402 or 429. */
	readonly status: number;
	readonly code: string;
	/** What the agent, and through it the person, is told. */
	readonly message: string;
}

/** A host's word on one person's asks: paused, or, with no pause, carrying on. */
export interface PersonPause {
	readonly person: string;
	readonly pause: Pause | null;
}

/**
 * One kind of work a host stops for everyone in a workspace, and what whoever asks for it is answered:
 * as a `Pause`, but that it may have no end of its own.
 */
export interface Stop {
	/** When the stop ends by itself, in ms since the epoch; `null` where only the host's word ends it. */
	readonly until: number | null;
	readonly status: number;
	readonly code: string;
	readonly message: string;
}

/**
 * A host's word on one kind of work in a workspace, whoever does it: stopped, or, with no stop,
 * carrying on. `stops` names the kind as the product that does the work names it, which is the only
 * one that reads it: the inbox has none, and passes each over.
 */
export interface WorkStop {
	readonly stops: string;
	readonly pause: Stop | null;
}

/** A host's word (`CoreCalls.pause`): on one person, or on one kind of work. */
export type PauseWord = PersonPause | WorkStop;

/**
 * The host's words on people among `said`, which are all that a product with no kind of work to stop reads.
 * One that is on neither stays among them, for the store that takes them to refuse.
 */
export const onPeople = (said: ReadonlyArray<PauseWord>): ReadonlyArray<PersonPause> =>
	said.filter((word): word is PersonPause => !("stops" in word));

/** What a host's words came to (`CoreCalls.pause`): the people whose last word is later than them. */
export interface PausesTaken {
	readonly older: ReadonlyArray<string>;
}

/** A person's Your turn in a space (`CoreCalls.attention`): ids and a time, never an ask's content. */
export interface YourTurn {
	/** The open asks the person's inbox lists as theirs to answer now, their own and shared ones. */
	readonly yours: ReadonlyArray<AskRef>;
	/** When the soonest ask they snoozed that would need them wakes, as an ISO time; none for none. */
	readonly wakes?: string;
}

/**
 * An agent's call while its person's asks are paused: it did nothing, and opened nothing. The edge
 * answers it with the pause's own status, code and words.
 */
export interface AgentPaused {
	readonly outcome: "paused";
	readonly pause: Pause;
}

/** What an agent's search found: the asks, as `AskSearch` orders them, and one line for each. */
export interface Found {
	readonly outcome: "found";
	readonly asks: ReadonlyArray<Ask>;
	readonly message: string;
}

/**
 * One ask an agent read in full, and the whole of it in words, with, for a review on the person's
 * move, the diagrams people are editing now in its room before a reply carries them (`working`,
 * left out when none is); or none its space holds.
 */
export type AskRead =
	| {
			readonly outcome: "read";
			readonly ask: Ask;
			readonly working?: ReadonlyArray<WorkingDiagram>;
			readonly message: string;
	  }
	/**
	 * No wait was given, on a permission prompt a hook put to the person, still theirs to decide: the
	 * agent follows it to their reply as a task, which takes nothing (`readAsk`).
	 */
	| Extract<AskOutcome, { readonly outcome: "started" }>
	| AgentPaused
	| {
			readonly outcome: "refused";
			readonly status: 404;
			readonly code: "not_found" | "ask.unavailable";
			/** What the agent does now, where the core words it: the code's own, as its edge has it, when absent. */
			readonly next?: string;
			readonly message: string;
	  }
	| AgentUnauthorized;

/**
 * A reply as the agent receives it: the contract's reply, and what it means in words. The reply is
 * `null` when what ended the agent's wait was its own close of the ask, which the words say.
 */
export interface Replied {
	readonly askId: string;
	readonly reply: Reply | null;
	readonly message: string;
}

/**
 * The ask an outcome is about: its id, its kind, and the client that opened it when it said, which
 * may not be the one calling, so an edge can record what agents do without reading the ask again.
 */
export interface AskNamed {
	readonly askId: string;
	readonly kind: AskKind;
	readonly client?: string;
}

/** What an agent's ask, or its next move on one, comes to. */
export type AskOutcome =
	/** No wait was given: the agent follows the reply as a task, `<askId>:<turn>`. */
	| ({
			readonly outcome: "started";
			readonly taskId: string;
			readonly turn: number;
			readonly at: string;
	  } & AskNamed)
	/** The person replied while the call waited. */
	| ({ readonly outcome: "replied" } & Replied & AskNamed)
	/** The wait ran out, or its caller went: calling again with the same input rejoins the ask. */
	| ({ readonly outcome: "waiting"; readonly message: string } & AskNamed)
	/**
	 * A move that brings no reply: a change on the person's move, whose reply still reaches the task
	 * or call waiting on the ask, a close, or an update sent, from which nothing comes back. What it
	 * did, in words.
	 */
	| ({ readonly outcome: "done"; readonly message: string } & AskNamed)
	/**
	 * The space would not take it, and says why, with the status and problem code the contract
	 * answers a refused agent operation with: 404 for no such ask, or, as `ask.unavailable`, for one
	 * that is kept and can't be shown now, as it holds something from a later release than the core's;
	 * 409 for an ask that is closed, 422 for content that doesn't fit; and 401 when the person's store
	 * can no longer be reached.
	 */
	| {
			readonly outcome: "refused";
			readonly status: 404 | 409 | 422;
			readonly code: "not_found" | "ask.unavailable" | "ask.closed" | "content.invalid";
			/** What the agent does now, where the core words it: the code's own, as its edge has it, when absent. */
			readonly next?: string;
			readonly message: string;
	  }
	| AgentUnauthorized
	| AgentPaused
	/**
	 * Asked only to continue (`mode: "continue"`), the call would have opened a new ask, so it opened
	 * nothing and wrote nothing. Its caller says why, in its own words.
	 */
	| { readonly outcome: "not_opened" };

/**
 * What closing the hook's asks the terminal answered first came to: how many it closed, none when
 * none was open; or a refusal of an input that doesn't say which to close, with the status and
 * problem code the contract answers it with.
 */
export type TerminalOutcome =
	| {
			readonly outcome: "closed";
			readonly closed: number;
			/** The pause the caller's asks are in, if any, which the plugin says in the terminal. */
			readonly pause?: Pause;
	  }
	| {
			readonly outcome: "refused";
			readonly status: 422;
			readonly code: "content.invalid";
			readonly message: string;
	  }
	| AgentUnauthorized;

/**
 * What naming a session's project came to: kept, or a refusal of a store that can no longer be
 * reached.
 */
export type SessionProjectOutcome = { readonly outcome: "named" } | AgentUnauthorized;

/** A background task as its agent polls it. */
export type TaskView = {
	readonly taskId: string;
	readonly createdAt: string;
	readonly lastUpdatedAt: string;
	/** How long the agent should wait before polling again. */
	readonly pollIntervalMs: number;
} & (
	| { readonly status: "working"; readonly message: string }
	| ({ readonly status: "completed" } & Replied)
	| { readonly status: "cancelled" }
);

/** A one-time ticket to upload an image. */
export interface IssuedUpload {
	readonly outcome: "issued";
	readonly uploadId: string;
	readonly storeRef: string;
	readonly token: string;
	readonly contentType: UploadType;
	readonly expiresAt: string;
	readonly maxBytes: number;
}

/**
 * What an agent does: open an ask, make its next move on one or close it, follow and cancel its
 * tasks, and upload images. Each operation that brings a reply takes a `Wait` to block for it, and
 * without one starts a task. Every message is the wording agents are given, the same through every
 * edge.
 *
 * The six that open an ask take a `mode`, the hooks' two among them: `undefined` or `"open"` opens.
 * With `"continue"`, for a caller its edge has refused new asks, a call only carries on what is
 * started: it rejoins its ask, and otherwise answers `not_opened`. A review's next round is no new
 * ask: it is `updateAsk`, and so are another way to do an action and a change to an update, and a
 * plan's next round is `reviewPlan`'s, which `"continue"` serves.
 *
 * Their `client`, `wait` and `mode` are required in position, each `undefined` when there is none,
 * so a caller, or a wrapper such as a deployment's meter, passes every one on or doesn't compile. A
 * wrapper that dropped the mode would open every ask a refusal of new asks stops, and say nothing.
 */
export interface AgentOperations {
	askQuestion(
		caller: Caller,
		input: QuestionInput,
		client: string | undefined,
		wait: Wait | undefined,
		mode: OpenMode | undefined,
	): Promise<AskOutcome>;
	requestReview(
		caller: Caller,
		input: ReviewInput,
		client: string | undefined,
		wait: Wait | undefined,
		mode: OpenMode | undefined,
	): Promise<AskOutcome>;
	/** Asks the person to do something outside the inbox, answered done or can't. */
	requestAction(
		caller: Caller,
		input: ActionInput,
		client: string | undefined,
		wait: Wait | undefined,
		mode: OpenMode | undefined,
	): Promise<AskOutcome>;
	/**
	 * Tells the person something that needs no answer: sends an update, or rejoins the one a retried
	 * call sent while it's unread. Nothing comes back unless they ask something about it, so with a
	 * wait it is `done` at once, saying it was sent, and waits for nothing. Without one, as for a
	 * client with Tasks, it is `started`: a task that completes with the person's first reply, read,
	 * a question back or dismissed, or the agent's close. The agent changes it with `updateAsk` until
	 * the person has read it, and answers a question back with it.
	 */
	sendUpdate(
		caller: Caller,
		input: UpdateInput,
		client: string | undefined,
		wait: Wait | undefined,
		mode: OpenMode | undefined,
	): Promise<AskOutcome>;
	/**
	 * Plan mode's hook, through the Loopback plugin: the plan the harness would leave plan mode with,
	 * put to the person as a review marked `plan`, keyed by the caller's actor and the session. The
	 * same plan again rejoins the review; a changed one is its next round, on whoever's move, and on
	 * the agent's after a request for changes it settles every note with the agent; otherwise it opens
	 * a new review.
	 *
	 * Always blocking: it waits for the person, as long as `wait` allows, and never starts a task.
	 * Its outcome's `message` is the hook's answer, `replied` or `waiting`: the harness's
	 * PermissionRequest decision as JSON, or `""` for no decision. Only the person's approval allows.
	 * `mode` is as the openings': with `"continue"` a first round answers `not_opened`, and a later
	 * round, or a rejoin, is served.
	 */
	reviewPlan(
		caller: Caller,
		input: PlanReviewInput,
		client: string | undefined,
		wait: Wait,
		mode: OpenMode | undefined,
	): Promise<AskOutcome>;
	/**
	 * The permission hook, through the Loopback plugin: a tool call the harness asks permission for,
	 * put to the person as a question offering Allow and Deny, keyed by the caller's actor, the
	 * session, the tool and its input, so the same call again rejoins it. Always blocking, and
	 * answered as `reviewPlan` is: its `message` is the hook's answer. Only the person's Allow allows.
	 */
	askPermission(
		caller: Caller,
		input: PermissionInput,
		client: string | undefined,
		wait: Wait,
		mode: OpenMode | undefined,
	): Promise<AskOutcome>;
	/**
	 * The auto-mode hook, through the Loopback plugin: a tool call auto mode blocked,
	 * told to the person as an update, keyed by the caller's actor, the session, the subagent, the
	 * tool, its input, the working directory and the reason, so the same block again while the update
	 * is unread rejoins it. It waits for nothing: `done` at once, its `message` saying it was sent,
	 * never a task and never a decision. `mode` is as the openings': with `"continue"` a block that
	 * would send a new update answers `not_opened`, and a rejoin is served. A pause of the person's
	 * asks doesn't stop it: its update opens, marked `blocked`, so they hear of every block.
	 */
	permissionDenied(
		caller: Caller,
		input: PermissionDeniedInput,
		client: string | undefined,
		mode: OpenMode | undefined,
	): Promise<AskOutcome>;
	/**
	 * The plugin's hooks, when the harness's own prompt answered first. A plan that went ahead
	 * (`"plan"`) closes the open plan review showing it; the end of the main agent's turn (`"turn"`)
	 * closes every hook's ask of it still open, and of a subagent's or a teammate's turn
	 * (`"subagent_turn"`) of the agent it names, leaving one that owes its agent a reply no call has
	 * taken. Each is the terminal's close (`CloseOrigin`), never an allow, and a hook's call waiting
	 * on it is answered with no decision; the same call again opens a new ask. A subagent's turn
	 * naming no agent closes nothing, and a plan's `agent` of "" is the main agent. Answers at once,
	 * never waiting or starting a task, and with nothing to close, writes nothing. No refusal of new
	 * asks stops it: it opens nothing.
	 */
	terminalAnswered(caller: Caller, input: TerminalAnsweredInput): Promise<TerminalOutcome>;
	/**
	 * The terminal's answer to the box the edge put in a client's own terminal beside a held
	 * permission call (`Wait.elicit`), `id` as the edge named it: allow, deny, or cancel, which denies;
	 * or the edge's own: `withdrawn` as it takes the box away, `undecided` as it hands the call back.
	 * It decides that call alone, and only for the caller's own person: an id of another's, one
	 * answered already or one never raised decides nothing. The ask closes as answered in the terminal
	 * (`CloseOrigin`), never as the person's reply, and the call, woken by the close, answers the
	 * decision. One closed already, as by the person's own answer in the inbox, keeps its close.
	 * Answers whether it closed the ask.
	 */
	elicitationAnswered(
		caller: Caller,
		id: string,
		decision: "allow" | "deny" | "cancel" | "withdrawn" | "unanswered",
	): Promise<boolean>;
	/**
	 * The plugin's mod, naming the project of a session's hook asks: the project it worked out from
	 * where the session started. Kept for the caller's actor and the session, in place of any named
	 * before, every plan review, permission prompt and auto-mode block's update of the session opened
	 * after it is in that project, wherever the agent's shell has gone since, and from a subagent's
	 * own worktree too; a session never named is in the project its working directory's last part
	 * names. Only the project changes: an ask's identity, and the paths it shows, are from the working
	 * directory still. A project is forgotten once another, of any session, is named more than 30
	 * days after it. Answers at once, never waiting or starting a task. No refusal of new asks, and
	 * no pause, stops it: it opens nothing.
	 */
	sessionProject(caller: Caller, input: SessionProjectInput): Promise<SessionProjectOutcome>;
	/**
	 * The agent's next move on an ask it opened. One that hands the move back to the person brings
	 * their reply, waited on when a wait is given and otherwise started as a task; one on the
	 * person's move is `done` at once, and so is one on a hook's ask, whose decision reaches Claude
	 * Code only through the hook's call. A retried move rejoins the move it repeats.
	 */
	updateAsk(caller: Caller, input: UpdateAskInput, wait?: Wait): Promise<AskOutcome>;
	/** Closes an ask the agent opened, `done` at once; a task or call following it hears it closed. */
	closeAsk(caller: Caller, input: CloseAskInput): Promise<AskOutcome>;
	/**
	 * Finds asks in the caller's space, `limit` at most (10 when not given), as its person reads them,
	 * with no one's marks: an agent's search, the same as the inbox's `Asks_list`.
	 */
	searchAsks(
		caller: Caller,
		input: AskSearch & { readonly limit?: number },
	): Promise<Found | AgentUnauthorized | AgentPaused>;
	/**
	 * One ask in the caller's space, in full, as its person reads it, with no one's marks. A read of a
	 * permission prompt a hook put to the person, still theirs to decide, waits for their decision,
	 * taking nothing, so it stays for the hook's call made again: given a wait, as long as it allows,
	 * then reading the prompt; given none, `started`, as a task. Every other read answers at once.
	 */
	readAsk(caller: Caller, input: { readonly askId: string }, wait?: Wait): Promise<AskRead>;
	/**
	 * One check of a task, `null` for a task the caller's space does not hold, or that their store,
	 * being erased, can no longer reach: a task's methods answer no other refusal.
	 *
	 * Given a wait, the check is held, on a socket to the caller's store, while the task works: for as
	 * long as the wait allows (`budgetMs`, which the edge keeps under its clients' timeout), asking
	 * `progress` every `keepAliveMs` whether its caller is still there, as a blocking call asks. Its
	 * socket is what shows an agent waiting on the ask: no row is written for it, and no alarm set.
	 * News, a reply or a pause, ends it at once, answered `working` with a 250 ms poll: a held check
	 * hands nothing over, as its connection may be the one that died, and the fresh check takes the
	 * reply. A check that held to its end answers `working` with a 1 s poll, and its socket stays open
	 * 25 s after, or until the next frame, so the next check's opens over it and the agent never looks
	 * gone between the two. A caller that has gone lets go at its next lap. A cancel is news, and the
	 * check answers it as cancelled. A wait whose socket can't open is followed as an older edge's
	 * check is; one with no time to hold looks and answers at once. No check is held past 50 s.
	 *
	 * Given none, as an older edge checks, it answers at once, and the ask shows an agent following
	 * it until its next poll is due, by a lease the store keeps in memory alone.
	 */
	followTask(
		caller: Caller,
		taskId: string,
		pollMs?: PollIntervals,
		wait?: Wait,
	): Promise<TaskView | null>;
	/**
	 * Stops following a task, leaving its ask open; `null` for a task the space does not hold, or can
	 * no longer reach, as for `followTask`.
	 */
	cancelTask(caller: Caller, taskId: string, pollMs?: PollIntervals): Promise<TaskView | null>;
	/**
	 * The caller cancelled its blocking call named `call` (`Wait.call`) on another request: the
	 * call's wait stops, and a reply handed to it at most 30 s before goes back, undelivered, so the
	 * caller's retry with the same arguments rejoins the ask and gets it. Only the caller's own calls
	 * are reached, and a name no call of theirs has is kept a while, and does nothing. Safe to send
	 * again. One for a store that can no longer be reached does nothing: no call runs there.
	 */
	cancelCall(caller: Caller, call: string): Promise<void>;
	createUpload(
		caller: Caller,
		contentType: UploadType,
	): Promise<IssuedUpload | AgentUnauthorized | AgentPaused>;
	/**
	 * The pause the caller's asks are in, or `null`: what `open_inbox` is refused with, as the plugin
	 * calls it to learn whether asks are taken.
	 */
	pausedNow(caller: Caller): Promise<Pause | null>;
}

/**
 * The longest a request's body may take to arrive, in ms, which is as long as a client waits for an
 * answer's first byte. The edge holds each body it reads to it (`Budgets.bodyMs`). An upload's it hands
 * on unread (`CoreCalls.storeUpload`), and the core holds each part of that one to it.
 */
export const MAX_BODY_MS = 60_000;

/**
 * Where the core serves an inbox's event socket, `CoreCalls.fetch`: this path, with the ticket in
 * `?ticket=`. A caller builds its request with `eventsUpgrade`.
 */
export const CORE_EVENTS_PATH = "/events";

/**
 * The header an edge names its build with on an inbox's socket upgrade (`eventsUpgrade`), as it names
 * it on every call (`Caller.edgeBuild`): the core hands it to the store, which meets it as it accepts
 * the socket.
 */
export const EDGE_BUILD_HEADER = "Loopback-Edge-Build";

/**
 * The request that opens an inbox's event socket through `CoreCalls.fetch`: an upgrade carrying the
 * ticket as `EventTickets_issue` issued it, which no one but the core reads, and `headers`, which
 * should be the upgrade's own, `Upgrade`, `Connection` and `Sec-WebSocket-*`, offering `loopback.v1`
 * alone, and never a cookie, a credential or the ticket a browser offered beside it; and, from an
 * edge that has one, `edgeBuild`, its build (`EDGE_BUILD_HEADER`), in place of any the headers name.
 * The core hands the store no other header of the request's, and of the subprotocols offered,
 * `loopback.v1` alone.
 */
export const eventsUpgrade = (
	ticket: string,
	headers: HeadersInit,
	edgeBuild?: string,
): Request => {
	const url = new URL(CORE_EVENTS_PATH, "https://core");
	url.searchParams.set("ticket", ticket);
	const request = new Request(url, { headers });

	if (edgeBuild === undefined) {
		request.headers.delete(EDGE_BUILD_HEADER);
	} else {
		request.headers.set(EDGE_BUILD_HEADER, edgeBuild);
	}

	return request;
};

/**
 * Which removal of a person a host's call is, by a number that rises with each one the host decides on
 * in a space, a whole number above 0. It is named in an object, never bare: `rpc` stood in its place
 * before there was one, and stands there still in an older caller's call.
 */
export interface Removal {
	readonly removal: number;
}

/**
 * What is wrong with the removal a host's call names, when it is an object that holds no whole number
 * above 0: the host's bug, answered `CallInvalid`. It is read, not trusted, as RPC hands over whatever
 * came. Anything but an object names none, as an older caller's `rpc` does (`removalNamed`).
 */
export const removalBug = (named: Removal | undefined): string | undefined =>
	Predicate.isObject(named) && !(Number.isSafeInteger(named.removal) && named.removal > 0)
		? "A removal is named by a whole number above 0, as { removal: number }."
		: undefined;

/** The number of the removal a host's call names, or none where it names none (`removalBug`). */
export const removalNamed = (named: Removal | undefined): number | undefined =>
	Predicate.isObject(named) ? named.removal : undefined;

/**
 * Everything the core's `Core` entrypoint serves, as its callers read it: each call answers its value,
 * and fails with `CallFailed` (`@loopbacktools/server/log`) for what the core answered it failed
 * with, or rejects as the platform rejected it. What crosses the binding is `CoreRpc` (./wire.ts),
 * which `coreCalls` reads into this.
 */
export interface CoreCalls extends InboxOperations, AgentOperations {
	/**
	 * WebSocket upgrades only, as `eventsUpgrade` makes one: an inbox's events on the feed its ticket
	 * was issued for. The core reads the ticket and hands it to the store it names, which spends it,
	 * keeps who the socket is for, and sends the store as they see it first, then which code serves
	 * it (`VersionEvent`): the latest edge build the store has met, the upgrade's own among them. A
	 * ticket the core can't read, or one its store didn't issue or has spent, is refused with 401, as
	 * `TICKET_REFUSED`; a request that isn't an upgrade is answered 426; and any other path, 404.
	 */
	fetch(request: Request): Promise<Response>;
	/**
	 * Deletes a space's asks, tickets and files, for a host removing a tenant: the workspace's own
	 * files, its picture among them, and those of each person its registry holds, whose stores it
	 * erases. A picture the host stored for someone the registry doesn't hold, who has never made a
	 * call, isn't reached: their removal (`removePerson`) or `removePicture` takes it, so a host that
	 * keeps such pictures calls one for each such person first, or deletes the bucket. With the
	 * attention port given (`withPorts`), everyone the registry holds is hinted as the erase begins,
	 * as their Your turn there ends, and each store hands its hints to the port before it goes, best
	 * effort: what the port doesn't take is erased with the rest, counted in one line
	 * (`core.attention_dropped`). So the erase never fails or stops for the port, and waits on it at
	 * most about 11 s for each store. Safe to call again: a call that failed partway is finished by
	 * the next.
	 */
	erase(space: string): Promise<void>;
	/**
	 * Removes a person from a space, for a host whose member leaves or is removed: everything their
	 * agents raised there goes, shared asks among them, with their store, its files, their picture,
	 * their groups and the marks they made; the people their asks were shared with see those asks go;
	 * and the sockets they hold are closed. Their replies on other people's asks stay. Call it once
	 * their credentials no longer let them in, looking right before the call, as a removal takes whoever
	 * is there as it arrives. Safe to call again: a call that failed partway is finished by the next.
	 *
	 * Whatever they do there notes the number of their last removal, and a removal takes only what noted
	 * a lower one than its own, so a run that hangs and goes on once they are back takes nothing of
	 * theirs since. The core gives each removal its number, and one that comes while another of the same
	 * person is under way joins it. A host whose own store counts its removals names the number instead
	 * (`removal`), given in the write that decides on it: then a call that only arrives once they are back
	 * takes nothing either. Such a call fails with `RemovalLate` unless its number is above their last
	 * removal's or is that of the one under way. It is over then, and what it was to take may not be
	 * gone: if they are still out, remove them again with a number above the failure's `standing`.
	 *
	 * With the attention port given, the person's store hands the port its
	 * hints before it goes, best effort, as an erase's stores do: the removal never fails or stops
	 * for the port, and waits on it at most about 11 s.
	 *
	 * A deployment whose cores serve more than the inbox removes the person from the rest inside the same
	 * call (`coreRemovalHook` in `@loopbacktools/server/core`), so it answers once every product has.
	 */
	removePerson(space: string, person: string, removal?: Removal): Promise<void>;
	/**
	 * A host's words on a space's people, each a person whose asks are paused (`Pause`) or, with
	 * `null`, carry on where they left off, all read together at `revision`, a whole number its host
	 * raises with each reading. The space keeps each as the last on its person, unless it has kept one
	 * of a later revision, so a host may send its words late, twice or out of order; it answers whose
	 * were older. Someone whose store hasn't been made is told as it is. It fails when a store can't be
	 * told, once every other has been: send the same words again. A word on a kind of work (`WorkStop`)
	 * is for a product beside the inbox, which hears it from the deployment's core (`corePauseHook` in
	 * `@loopbacktools/server/core`): the inbox passes it over.
	 *
	 * A pause ends by itself at its `until`. While it holds, the person's replies, snoozes, archives and
	 * shares are refused with 403 `ask.paused`, and so are those of whoever their asks are shared with,
	 * in words that say nothing of why; their agents' calls are refused (`AgentPaused`), the searches and
	 * reads among them; a wait open in a call ends so; a task works on, saying why; the hooks are
	 * answered no decision; and the inboxes that follow the asks are told they are paused, and until
	 * when. A plan that went ahead in the terminal is still taken (`terminalAnswered`), as it happened
	 * there, and so are an agent's cancels; a turn's end closes nothing, and voids only a decision on a
	 * permission prompt that no call of the turn took.
	 */
	pause(space: string, said: ReadonlyArray<PauseWord>, revision: number): Promise<PausesTaken>;
	/**
	 * A person's Your turn in a space, for a host that tells them of it while they aren't looking, as
	 * a push to their phone does: the open asks their inbox lists as theirs to answer now (`needsMe`),
	 * their own and those shared with them, each by its owner and id, and when the soonest of those
	 * they snoozed that would need them wakes (`wakesAt`), as nothing fires as a snooze ends. Ids and
	 * a time, never an ask's content. It reads what the person reads, every page, as of the store's
	 * clock, and writes nothing. Someone the workspace's registry doesn't hold, who has never opened
	 * Loopback there or whose removal has begun, or in a workspace being erased, has nothing, and no
	 * store of theirs is made or reached. It fails, as a store that didn't answer, when any store it
	 * reads fails, rather than answer without that store's asks. Safe to call again.
	 */
	attention(space: string, person: string): Promise<YourTurn>;
	/**
	 * The groups a person is in in a space, by their ids, in order: for a product beside the inbox that
	 * shares what it holds with groups too, and asks what its caller may do. Someone in none, or whom the
	 * space doesn't know, has none; and one being removed is in none once their removal took them out. It
	 * reads the space's own store alone, and makes no person's.
	 */
	groupsOf(space: string, person: string): Promise<ReadonlyArray<string>>;
	/** The revision of the contract this core speaks. An edge newer than its core is deployed first. */
	revision(): Promise<number>;
	/**
	 * Answers once the space's store answers and the core can reach its people's stores: what a host
	 * that makes a core per workspace waits on before the workspace's first call, as a new core's
	 * stores can't be reached for its first seconds. It makes no person's store and registers no one,
	 * so it may be called for a space no one has opened, as often as a host likes, and leaves its
	 * erasure nothing to erase for whoever called it. Until then it fails with `StoreUnreachable`, and
	 * the host calls it again. A host that makes a core per workspace runs its own readiness after the
	 * core's, inside the same call (`coreReadyHook` in `@loopbacktools/server/core`).
	 */
	ready(space: string): Promise<void>;
	/**
	 * The edge in front of a space is now at `build`, the time its deploy was made, as it names it on
	 * every answer: what a host that deploys its edge apart from its cores calls once for each core
	 * after the edge's deploy, since an inbox's socket stays open across it and may hear nothing more
	 * for a long while. The space's own store meets it as it meets a call's (`Caller.edgeBuild`), and
	 * tells each of its inbox sockets that heard an earlier build which code serves it now, closing
	 * none; every inbox follows the workspace's feed, so no person's store is woken for it. A build no
	 * later than the latest the store has met tells no one, so it is cheap and safe to call again.
	 */
	edgeBuild(space: string, build: string): Promise<void>;
	/**
	 * Stores a holder's picture under `id`, which the host picked (22 base64url characters, as
	 * `isPictureId` checks): what a host does with an image a person uploads, or copies from another
	 * workspace's core. It is stored beside the holder's other pictures, every one of which stays
	 * until the host, having recorded the new id, keeps it (`keepPicture`), so a host that fails to
	 * record it still serves the picture it named before. The body is the image's bytes, exactly
	 * `length` of them. Its type and size are read from the bytes with the core's Images binding,
	 * never from a type the sender declared, and what is kept is one WebP of its first frame, 256px
	 * square, cropped around a face for a person's, with no EXIF or XMP, whatever Images kept of the
	 * image's. It answers 201 with the id, or refuses, storing nothing and leaving the holder's
	 * pictures as they were:
	 * - 413 `picture.too_large`, a `length` over 10 MB, before a byte is read;
	 * - 501 `picture.unavailable`, a core with no Images binding, before a byte is read;
	 * - 422 `picture.unreadable`, a body shorter or longer than `length`, bytes Images can't read, or
	 *   a WebP Images made of them that isn't one whole;
	 * - 415 `picture.type`, anything Images reads as other than a type in the contract's `PICTURE_TYPES`,
	 *   SVG among them;
	 * - 422 `picture.dimensions`, over 12,000 px a side or 100,000,000 pixels;
	 * - 503 `picture.limit`, the Images account's transforms spent for the month (its error 9422).
	 *
	 * An id names one stored picture for good: one the holder already has a picture at is answered 201
	 * at once, before a byte is read or Images asked, and that picture, and when it was stored, stay
	 * as they were. A body it refuses or answers unread is let go, so the stream it comes from ends.
	 * A holder of neither kind, an id not shaped like one and a length that isn't a whole number of
	 * bytes are the host's bug, answered `CallInvalid`. It makes no store of a person's and registers no
	 * one: the workspace's store tells the number of a person's last removal, which their picture
	 * notes, so a later removal alone takes it. The body is spent by the first run, so it is never made
	 * again with the same arguments.
	 */
	setPicture(
		space: string,
		holder: PictureHolder,
		id: string,
		body: ReadableStream<Uint8Array>,
		length: number,
	): Promise<Answer<201, { readonly id: string }> | Refusal<413 | 415 | 422 | 501 | 503>>;
	/**
	 * Keeps the holder's picture of `id`, deleting every picture they have that was stored before it,
	 * so it is theirs alone: what a host calls once it has recorded the id of a picture it stored
	 * (`setPicture`), and never before. A picture whose id it failed to record stays beside the one it
	 * names until a later keep deletes both. Of two keeps for one holder that race, the picture stored
	 * later stays, and the next keep deletes the earlier if it is left. An id the holder has no
	 * picture at deletes nothing. A second run finds the first's deletes done, so it is safe to call
	 * again. A holder of neither kind and an id not shaped like one are the host's bug, answered
	 * `CallInvalid`. It makes no store and registers no one, and needs no Images binding.
	 *
	 * `held` makes it a compare-and-keep, for a host that copies a picture into a workspace from
	 * another: it passes the id of the picture it read as the holder's when it began, or `null` for
	 * none. The keep then happens only if that is still the newest picture the holder has apart from
	 * `id` and `own`, the host's own strays it vouches for, and deletes `held` too, wherever it was
	 * stored, before `id` or after it, as it is after a picture the host stores again, which keeps
	 * its first stamp; a `held` that is `id` is never deleted. Otherwise one was stored since, as a
	 * picture the person took while the copy was on its way, and it is refused as 409
	 * `picture.changed` (`PictureChanged`), deleting nothing, `held` included, naming in `newest` the
	 * newest of those:
	 * the copy stays beside the others, as a picture whose id the host failed to record does, until a
	 * later keep deletes it. A picture stored the same millisecond as `held` counts as one stored
	 * since, and so does any picture when `held` is `null`, `id` itself or gone.
	 *
	 * `own` names the host's own strays: copies the host stored for that holder itself, by its own log
	 * of its `setPicture` calls for that holder in that workspace, and doesn't name as their picture.
	 * Each refuses every keep naming that `held` until the host vouches for it, so a fresh copy would
	 * be refused as this one was. A host converges instead by keeping again with the same `held`,
	 * adding `newest` to `own` when it is one of those, and stopping on any other picture: one not in
	 * its own log, which is hers or a rival copier's, or the copy it names as their picture, as a
	 * rival's that won is. `held` stays the anchor throughout: what was stored since it counts
	 * whatever is vouched for, so no keep deletes a picture the person took after it, and as the
	 * strays are finite the loop ends, two of them stored the same millisecond included.
	 * Never hold `newest` in place of what the host read: a picture the person took between the two
	 * would then count as older, and the keep would delete it. A keep that happens deletes every
	 * stray vouched for wherever it was stored, before `id` or after it, as one is after a picture
	 * the host stores again, which keeps its first stamp. Naming `id` or `held` in `own` is refused
	 * as the host's bug, deleting nothing: neither is a stray of the host's own.
	 *
	 * Of two copies that race into one workspace, naming the same `held`, one that compares before
	 * the other's is stored keeps, and the other is refused naming it; both stored before either
	 * compares are each refused naming the other. The race deletes neither copy.
	 *
	 * The keep decides by one listing of the holder's pictures and deletes only what that listing
	 * showed, the picture held last, so a picture that lands after it is never deleted for it. A
	 * refused keep made again is refused again, deleting nothing, while nothing else changes. A kept
	 * copy's keep made again finds its `held` gone with the rest it deleted, so it counts every
	 * picture left but `id` and `own` as stored since: it keeps again when there is none, and
	 * otherwise is refused naming the newest, deleting nothing, as where it left a picture stored
	 * between `id` and `held`, which no keep deletes. So a second run may answer otherwise, but
	 * deletes nothing the first left, and it is safe to call again: a host reads such a refusal as it
	 * reads any other. Without `held` the keep always happens, as for a person's own upload, the
	 * newest by definition. A `held` that is neither `null` nor shaped like an id, an `own` that isn't
	 * an array of ids, an `own` beside no `held`, and an `own` naming `id` or `held` are the host's
	 * bug, answered `CallInvalid`.
	 */
	keepPicture(
		space: string,
		holder: PictureHolder,
		id: string,
		held?: string | null,
		own?: ReadonlyArray<string>,
	): Promise<PictureChanged | undefined>;
	/**
	 * A holder's picture, by its id, streamed as WebP: what a host serves at the picture's address,
	 * which anyone can type, so it is read from under the holder's own store's files alone. An id not
	 * shaped like one the host picks (22 base64url characters), one the holder has no picture at,
	 * and one of another holder's, of this workspace or another, are alike answered 404. A holder of
	 * neither kind is the host's bug, answered `CallInvalid`. It makes no store and registers no one,
	 * and needs no Images binding.
	 */
	readPicture(space: string, holder: PictureHolder, id: string): Promise<FileAnswer | Refusal<404>>;
	/**
	 * Deletes every picture the holder has, for a host whose workspace or person took theirs away:
	 * their other files stay. A holder with none is left as it is, so it is safe to call again. A
	 * holder of neither kind is the host's bug, answered `CallInvalid`. It makes no store and
	 * registers no one, and needs no Images binding. No call of it is needed when a person goes, as
	 * their removal (`removePerson`) takes their pictures with the rest of their files, whether or not
	 * the workspace's registry holds them. The workspace's erasure (`erase`) takes its own and those of
	 * the people its registry holds, and no one else's.
	 */
	removePicture(space: string, holder: PictureHolder): Promise<void>;
}

/**
 * Every call the `Core` entrypoint serves, in `CoreCalls`'s order: the contract's operations, an
 * agent's, and the host's. A binding's stub answers to every name, so a deployment that wraps its
 * core call by call, as a router or a meter does, builds the wrapper from this list, and a new call
 * reaches it here.
 */
export const CORE_CALLS = [
	...OPERATIONS,
	"askQuestion",
	"requestReview",
	"requestAction",
	"sendUpdate",
	"reviewPlan",
	"askPermission",
	"permissionDenied",
	"terminalAnswered",
	"elicitationAnswered",
	"sessionProject",
	"updateAsk",
	"closeAsk",
	"searchAsks",
	"readAsk",
	"followTask",
	"cancelTask",
	"cancelCall",
	"createUpload",
	"pausedNow",
	"fetch",
	"erase",
	"removePerson",
	"pause",
	"attention",
	"groupsOf",
	"revision",
	"ready",
	"edgeBuild",
	"setPicture",
	"keepPicture",
	"readPicture",
	"removePicture",
] as const satisfies ReadonlyArray<keyof CoreCalls>;

/** One of the calls `CORE_CALLS` lists. */
export type CoreCall = (typeof CORE_CALLS)[number];

/** The compiler's check that `CORE_CALLS` lists every call. */
const everyCallListed: [Exclude<keyof CoreCalls, CoreCall>] extends [never]
	? true
	: Exclude<keyof CoreCalls, CoreCall> = true;

void everyCallListed;

/**
 * The calls whose second run, with the same arguments, changes nothing the first left and answers as
 * the first did, but for the two named below, so a caller that never heard a call's answer, as
 * from a store that never answered (`StoreUnreachable`), may make it again. They are the reads; a
 * person's own snooze and archive and their undoing, which their store keeps as the first run left
 * them; renaming a group and setting its members; an agent's close of its ask, which a second close
 * finds closed as it said; the host's erasure and removal of a person, which a second run finds
 * done, and its words on their pauses, which a second run leaves as the first did; the revision and
 * readiness; an edge's build, which a second run finds met; and keeping a holder's picture and
 * removing their pictures, whose deletes a second run finds done. A removal its host doesn't number
 * takes the next number each time, and nothing else. A keep naming what it held,
 * refused, is refused again with nothing else changed, and kept, finds what it held gone with the
 * rest and keeps again, unless it left a picture stored between the one kept and the one held,
 * which no keep deletes: the second run then counts it as stored since and is refused naming it,
 * deleting nothing (`keepPicture`). A removal that named its number and was done is refused as late
 * the second time, taking nothing (`RemovalLate`). Those are the second runs here that may answer
 * otherwise, and a caller reads their refusal as it reads any other. A picture's read is one of the reads.
 *
 * Every other call may change something the second time, or answer otherwise: a reply, which the
 * second finds answered; issuing an event ticket or an upload's, which the second issues again;
 * making or removing a group; sharing an ask; storing an upload's bytes, or a picture's, whose body
 * the first run spent; an agent's openings and moves, and the polls and cancels of its tasks and
 * calls, which write as they run; and a socket's upgrade.
 */
export const REPEATABLE_CALLS: ReadonlySet<keyof CoreCalls> = new Set<keyof CoreCalls>([
	"Session_whoami",
	"Snapshots_read",
	"Asks_list",
	"Asks_read",
	"Asks_snooze",
	"Asks_wake",
	"Asks_archive",
	"Asks_unarchive",
	"Files_read",
	"Groups_list",
	"Groups_rename",
	"Groups_setMembers",
	"closeAsk",
	"searchAsks",
	"readAsk",
	"pausedNow",
	"erase",
	"removePerson",
	"pause",
	"attention",
	"groupsOf",
	"revision",
	"ready",
	"edgeBuild",
	"keepPicture",
	"readPicture",
	"removePicture",
]);

/**
 * The calls that answer bare by construction, never as a `ServiceResult`: `revision`, which reads a
 * constant and is the version handshake every edge of every revision compares with a number, and
 * `fetch`, which answers a `Response`, the failures it meets among them (503 `core.retry_later`, 500
 * `server.defect` or `server.not_configured`). Named, never sniffed: a `Response`'s `ok` is a boolean.
 */
export const RAW_CALLS = ["fetch", "revision"] as const satisfies ReadonlyArray<CoreCall>;

/** One of the calls `RAW_CALLS` lists. */
export type RawCall = (typeof RAW_CALLS)[number];

/**
 * The host's calls, each naming the revision of the answer it reads as its last argument, after every
 * other at the method's full arity (`CoreRpc` in ./wire.ts): they take no caller, which carries it on
 * every other call (`Caller`).
 */
export const HOST_CALLS = [
	"erase",
	"removePerson",
	"pause",
	"attention",
	"groupsOf",
	"ready",
	"edgeBuild",
	"setPicture",
	"keepPicture",
	"readPicture",
	"removePicture",
] as const satisfies ReadonlyArray<CoreCall>;

/** One of the calls `HOST_CALLS` lists. */
export type HostCall = (typeof HOST_CALLS)[number];

/** The compiler's check that every call is a raw call, a host's call, or takes a caller first. */
const everyCallPlaced: [
	Exclude<
		CoreCall,
		| RawCall
		| HostCall
		| { [K in CoreCall]: Parameters<CoreCalls[K]>[0] extends Caller ? K : never }[CoreCall]
	>,
] extends [never]
	? true
	: never = true;

void everyCallPlaced;
