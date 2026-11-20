import "@typespec/http";
import "@typespec/openapi";
import "@typespec/versioning";

using Http;
using Versioning;
using OpenAPI;

// The Loopback contract. Everything the HTTP API accepts or returns, the shapes MCP tools take and
// give back, and the frames the event socket sends are declared here, and only here.

/**
 * Loopback puts what an agent needs from a person in front of them and hands the reply back.
 *
 * An agent asks over MCP; a person answers through this API, usually from the web inbox. Live updates
 * arrive over the WebSocket at `/api/v1/events`, which sends a `SnapshotEvent` and then `AskEvent`s.
 *
 * Every response names the code that answered: `Loopback-Revision`, the revision of this contract the
 * server writes, and `Loopback-Build`, when the deploy it is from was made. A client that names the
 * revision it writes in `Loopback-Revision` on its requests learns when the server is newer than
 * itself, and is refused with `409` and the code `reload` when it is the newer, as after a rollback.
 */
@versioned(Revisions)
@service(#{ title: "Loopback" })
@server("/api/v1", "Loopback API")
namespace Loopback;

/**
 * The contract's revisions, oldest first. Change the shape of any message and declare it here as a
 * new revision, marking what changed with `@added`, `@removed`, `@renamedFrom` or `@typeChangedFrom`:
 * every part of a deployment names the revision it writes, and newer code upgrades older messages.
 * Never edit a revision that has shipped; `revisions/` holds each one frozen, and a test fails when
 * the contract no longer emits it unchanged. See docs/design/versioned-messages.md.
 */
enum Revisions {
	r1: "1",

	/** Declares what an agent does, from which every edge generates its MCP tools. */
	r2: "2",

	/**
	 * Upload addresses and event tickets name the workspace, then the core's id for the space:
	 * `/uploads/<workspace>/<spaceId>/<secret>` and `<workspace>.<spaceId>.<secret>`, in every
	 * deployment.
	 */
	r3: "3",

	/**
	 * Asks belong to the person whose agent raised them, who may share them with groups or the whole
	 * workspace; lists page by position. An agent's operations answer an MCP client in short text,
	 * `text/plain`: a header line, only what is new, and the move owed next; a refusal is its message
	 * alone, and `open_inbox` the address alone. Over HTTP they answer `AgentReply` as before, its
	 * `message` the same text, and a refusal its `Problem`. New asks and uploads get short ids, eight
	 * characters of lowercase base32. An agent makes its own next move on an ask with `update_ask`,
	 * which answers what the person asked back or changes what the ask shows, as a new version, and
	 * closes it with `close_ask`. A review goes round after round: the person leaves notes on any
	 * part of what it shows, and a request for changes hands the move to the agent, whose
	 * `update_ask` sends the next round and settles each note. Briefings are gone: what the person
	 * wants to talk about, they leave a note on. A briefing kept from an earlier revision reads as a
	 * closed review, its points listed in one markdown block and each reply on a point a note quoting
	 * the point's title. An agent asks the person to do something only they can, outside the inbox,
	 * with `request_action`: they mark it done, with a note if they like, or say they can't and why,
	 * which hands the move back for another way. An agent tells the person something that needs no
	 * answer with `send_update`: they mark it read, which closes it, or ask something back about it,
	 * which the agent answers with `update_ask`, and until then the agent may change it in place. A
	 * call without Tasks is answered at once; a client with Tasks follows it as a task, which brings
	 * their first reply. The Loopback plugin's hooks put Claude Code's plan mode and its permission
	 * prompts to the person: `review_plan` opens a review marked `plan`, whose approval may choose
	 * the mode Claude Code works in next, and `ask_permission` a question offering Allow and Deny,
	 * carrying the tool call it is about (`permission`). Each answers with the hook's decision, as
	 * JSON in text, and is keyed by the subagent it is from, when it is from one (`agent`).
	 * `terminal_answered` closes a hook's ask once Claude Code's own prompt has answered it first: a
	 * plan's review as soon as the plan goes ahead, and the rest when the agent's turn ends. A close
	 * says who made it (`AgentEntry.origin`, `ClosedChange.origin`). A workspace's owners and admins
	 * make its groups, `/groups`, of the people `/people` lists, each person in at most a hundred. A
	 * note on lines of a diff of several files names the file they are in (`LineRange.file`). Being
	 * built: not frozen until released.
	 */
	r4: "4",
}

// --- vocabulary -----------------------------------------------------------------------------------

/**
 * What an agent is asking for: an answer to a question, a verdict on something it produced,
 * something done outside the inbox, or only to be read.
 */
enum AskKind {
	question,
	review,

	/** Something only the person can do, outside the inbox: done, or can't and why. */
	@added(Revisions.r4) action,

	/**
	 * Something the person would want to know, which needs no answer: they mark it read, or ask
	 * something back about it.
	 */
	@added(Revisions.r4) update,

	/** The person's word on each point of something the agent explained. */
	@removed(Revisions.r4) briefing,
}

/** Where an ask stands. While it is open, it is either the person's move or the agent's. */
enum AskStatus {
	awaiting_human,
	awaiting_agent,
	closed,
}

/** What an agent may upload to show in an ask: an image up to 10 MB, or a video up to 50 MB. */
@renamedFrom(Revisions.r4, "ImageType")
union UploadType {
	png: "image/png",
	jpeg: "image/jpeg",
	webp: "image/webp",
	gif: "image/gif",
	@added(Revisions.r4) mp4: "video/mp4",
	@added(Revisions.r4) webm: "video/webm",
}

/**
 * Who closed an ask without the person's reply: its agent (`close_ask`), the hooks job, when nothing
 * waited on a hook's ask for an hour (`expiry`), or Claude Code's own prompt, which answered a hook's
 * ask first (`terminal`, through `terminal_answered`). Only the server records the last two.
 */
@added(Revisions.r4)
union CloseOrigin {
	agent: "agent",
	expiry: "expiry",
	terminal: "terminal",
}

/**
 * The mode Claude Code works in once the person approves its plan: asking before each edit and
 * command, as by default; accepting edits; or deciding for itself, as `auto` does.
 */
@added(Revisions.r4)
union PermissionMode {
	`default`: "default",
	acceptEdits: "acceptEdits",
	auto: "auto",
}

// --- content --------------------------------------------------------------------------------------

/** Prose, copy or a plan, as GitHub-flavoured markdown. */
model MarkdownBlock {
	type: "markdown";
	@minLength(1) text: string;

	/** The file it's from, such as `docs/plan.md`. */
	@added(Revisions.r4) filename?: string;
}

/** Source code, shown highlighted. */
model CodeBlock {
	type: "code";
	@minLength(1) code: string;

	/** A language name the highlighter knows, such as `ts` or `python`. */
	language?: string;

	filename?: string;

	/** The file's line the excerpt starts at, so notes name the file's lines. */
	@added(Revisions.r4) @minValue(1) startLine?: int32;
}

/** A unified diff, as `git diff` prints it. */
model DiffBlock {
	type: "diff";
	@minLength(1) diff: string;
	filename?: string;
}

/** An image, uploaded first with `create_upload`. */
model ImageBlock {
	type: "image";
	@minLength(1) uploadId: string;
	caption?: string;

	/** The width and height regions are measured in, such as the image's pixels. */
	@added(Revisions.r4) @minValueExclusive(0) width?: float64;

	@added(Revisions.r4) @minValueExclusive(0) height?: float64;

	/**
	 * Parts of the image worth naming, so a note on a spot comes back naming the part. They need the
	 * block's width and height.
	 */
	@added(Revisions.r4) @maxItems(200) regions?: Region[];
}

/**
 * A named part of an image, within its block's width and height. A spot inside several regions
 * belongs to the smallest.
 */
@added(Revisions.r4)
model Region {
	/** What you'll know it by, such as a design tool's node id. Unique within the block. */
	@minLength(1) @maxLength(100) id: string;

	/** What the person and you call it, such as "Pricing card › CTA". */
	@minLength(1) @maxLength(80) label: string;

	@minValue(0) x: float64;
	@minValue(0) y: float64;
	@minValueExclusive(0) width: float64;
	@minValueExclusive(0) height: float64;
}

/** A video, such as a screen recording, uploaded first with `create_upload`. */
@added(Revisions.r4)
model VideoBlock {
	type: "video";
	@minLength(1) uploadId: string;
	caption?: string;
}

/** A diagram, as its source, which the inbox draws. A note on a node names its id in the source. */
@added(Revisions.r4)
model DiagramBlock {
	type: "diagram";
	syntax: "mermaid" | "dot";
	@minLength(1) source: string;
	caption?: string;
}

/** One piece of what is shown to the person. */
union Block {
	markdown: MarkdownBlock,
	code: CodeBlock,
	diff: DiffBlock,
	image: ImageBlock,
	@added(Revisions.r4) video: VideoBlock,
	@added(Revisions.r4) diagram: DiagramBlock,
}

/** A choice offered with a question. */
model Choice {
	@minLength(1) @maxLength(80) label: string;
	description?: string;

	/** An uploadId from `create_upload`, for a picture choice. */
	@added(Revisions.r4) image?: string;
}

/** One question, with the choices it offers. */
@added(Revisions.r4)
model Question {
	/** The question, as markdown. */
	@minLength(1) question: string;

	/** A short label, such as "Database". Replies name the question by it. Unique within the ask when given. */
	@minLength(1) @maxLength(12) header?: string;

	/** The choices to offer, when there are clear ones. */
	@minItems(2) @maxItems(6) options?: Choice[];

	/** Whether the person may pick more than one choice. */
	multiSelect?: boolean;

	/** The label of the option you'd pick; give one whenever you lean one way. Must be one of options. */
	recommended?: string;
}

/** One point of a briefing: a line the person sees folded, and what opens beneath it. */
@removed(Revisions.r4)
model BriefingPoint {
	/** The point in one line, shown while it is folded. */
	@minLength(1) @maxLength(200) title: string;

	/** The point explained, as markdown, shown when the person opens it. */
	detail?: string;

	/** Anything to look at with it: code, a diff or an image. */
	content?: Block[];
}

/** A list of points under an optional heading. */
@removed(Revisions.r4)
model BriefingSection {
	title?: string;
	@minItems(1) points: BriefingPoint[];
}

// --- what agents send -----------------------------------------------------------------------------

/**
 * Questions for the person, answered together. They may always answer in their own words. All of it
 * together may be at most 256 KiB.
 */
model QuestionInput {
	/** The question, as markdown. */
	@removed(Revisions.r4) @minLength(1) question: string;

	/** Between two and six choices, offered as buttons. */
	@removed(Revisions.r4) @minItems(2) @maxItems(6) options?: Choice[];

	/** Whether the person may pick more than one choice. */
	@removed(Revisions.r4) multiple?: boolean;

	/** Your questions, in the same shape as Claude Code's AskUserQuestion. */
	@added(Revisions.r4) @minItems(1) @maxItems(6) questions: Question[];

	/** Background for every question, as markdown. */
	context?: string;

	/** What you can't carry on with until they answer, if anything is. */
	@added(Revisions.r4) @maxLength(200) blocking?: string;

	/** The name of the folder your repository is checked out in (the main checkout's, from a worktree). */
	@minLength(1) project: string;
}

/**
 * Work put in front of the person for approval or feedback. All of it together may be at most
 * 256 KiB: show the part that matters, or split it into several reviews.
 */
model ReviewInput {
	@minLength(1) @maxLength(200) title: string;

	/**
	 * The work itself, in order. For a design, upload the frame exported at 1x, and send an image
	 * block with its width and height and a region for each part worth naming: its node id, its name
	 * as the label, and its position and size within the frame.
	 */
	@minItems(1) content: Block[];

	/** What changed, or what to look at. */
	summary?: string;

	/** The id of the review this one revises, after changes were requested. */
	@removed(Revisions.r4) revises?: string;

	/** What you can't carry on with until they answer, if anything is. */
	@added(Revisions.r4) @maxLength(200) blocking?: string;

	/** The name of the folder your repository is checked out in (the main checkout's, from a worktree). */
	@minLength(1) project: string;
}

/**
 * Something only the person can do, outside the inbox, put to them as an instruction. All of it
 * together may be at most 256 KiB.
 */
@added(Revisions.r4)
model ActionInput {
	/** What to do, as an instruction, such as "Add STRIPE_KEY to the Loopback vault". */
	@minLength(1) @maxLength(200) title: string;

	/** How, as markdown. Put a message they should pass on in a `>` quote: the inbox gives it a Copy button. */
	steps?: string;

	/** What you can't carry on with until they answer, if anything is. */
	@maxLength(200) blocking?: string;

	/** The name of the folder your repository is checked out in (the main checkout's, from a worktree). */
	@minLength(1) project: string;
}

/**
 * Something the person would want to know, which needs no answer: progress on long work, that you
 * have finished, something they would want to know while away. All of it together may be at most
 * 256 KiB.
 */
@added(Revisions.r4)
model UpdateInput {
	/** The update in one line. */
	@minLength(1) @maxLength(200) title: string;

	/** More, as markdown. In a live checklist, a short detail after ` · ` sits at the item's right, as `- [x] Deploy · 12 min`. */
	body?: string;

	/** Anything to show beside it, in order. */
	content?: Block[];

	/** The name of the folder your repository is checked out in (the main checkout's, from a worktree). */
	@minLength(1) project: string;
}

/**
 * Something explained as points the person can reply on one at a time: findings, options, steps, a
 * list of changes. They may write on any point, or mark it resolved, and you answer on each point
 * they wrote on until every point is resolved. Points are numbered for you, straight through every
 * section: at most fifty. All of it together may be at most 256 KiB.
 */
@removed(Revisions.r4)
model BriefingInput {
	@minLength(1) @maxLength(200) title: string;

	/** What this explains, and why, as markdown. */
	summary?: string;

	/** The points, in lists under optional headings. */
	@minItems(1) sections: BriefingSection[];

	/** The name of the folder your repository is checked out in (the main checkout's, from a worktree). */
	@minLength(1) project: string;
}

/** Your answer on one point of a briefing. */
@removed(Revisions.r4)
model PointAnswer {
	/** The point's id, such as `3` or `3.1`. */
	@minLength(1) point: string;

	/** The answer, as markdown. */
	@minLength(1) answer: string;

	/** Anything new to look at alongside the answer. */
	content?: Block[];

	/**
	 * Sub-points this point breaks into, numbered beneath it (`3.1`, `3.2`, …), each of which the
	 * person can reply on in turn. Points go at most three levels deep.
	 */
	points?: BriefingPoint[];
}

/**
 * Your answers on a briefing, one per point: every point the person wrote on without resolving it,
 * and any other open point you have more to say on. All of it together may be at most 256 KiB.
 */
@removed(Revisions.r4)
model BriefingAnswerInput {
	@minLength(1) askId: string;
	@minItems(1) answers: PointAnswer[];
}

/** The agent's answer to a question the person asked back, with its content at most 256 KiB. */
@removed(Revisions.r4)
model FollowUpInput {
	@minLength(1) askId: string;

	/** The answer, as markdown. */
	@minLength(1) answer: string;

	/** Anything new to look at alongside the answer. */
	content?: Block[];
}

/** Your move on one open note of a review: exactly one of `done` or `reply`. */
@added(Revisions.r4)
model NoteMove {
	/** The note, such as `n2`. */
	@minLength(1) id: string;

	/** You dealt with it, so it drops away. */
	done?: true;

	/** Your reply on it, as markdown, to keep talking about it. */
	@minLength(1) reply?: string;
}

/**
 * Your next move on an ask you opened: an answer to what the person asked back, a change to what it
 * shows, or both. Each field after `message` is for the kinds of ask it names; a change to what an
 * ask shows makes its next version. All of it together may be at most 256 KiB.
 */
@added(Revisions.r4)
model UpdateAskInput {
	@minLength(1) askId: string;

	/** Your answer to what they asked, or what changed, as markdown. */
	@minLength(1) message?: string;

	/** For a question: the questions, replacing them all. */
	@minItems(1) @maxItems(6) questions?: Question[];

	/** For a question: background for every question, as markdown. */
	context?: string;

	/** For a review, an action or an update: its title. */
	@minLength(1) @maxLength(200) title?: string;

	/** For a review: what to look at, or what changed, as markdown. */
	summary?: string;

	/** For a review or an update: what it shows, in order. A review's is its next round. */
	@minItems(1) content?: Block[];

	/** For an action: how to do it, as markdown, replacing the steps. */
	steps?: string;

	/** For an update: more, as markdown, replacing what it said. */
	body?: string;

	/** For a question, a review or an action: what you can't carry on with until they answer. Send "" to clear it. */
	@maxLength(200) blocking?: string;

	/** For a review: your move on each open note. After changes were requested, each note they wrote needs one. */
	notes?: NoteMove[];
}

/** An ask you opened that no longer needs the person, and why. */
@added(Revisions.r4)
model CloseAskInput {
	@minLength(1) askId: string;

	/** Why it no longer needs them. They see it. */
	@minLength(1) @maxLength(200) reason: string;
}

/**
 * The plan Claude Code's plan mode would leave with, as the Loopback plugin's hook passes it on. A
 * session's plan reviews are one thread: a changed plan is the open review's next round.
 */
@added(Revisions.r4)
model PlanReviewInput {
	/** `${tool_input.plan}` */
	@minLength(1) plan: string;

	/** `${tool_input.planFilePath}` */
	@minLength(1) planFile: string;

	/** `${session_id}` */
	@minLength(1) session: string;

	/** `${agent_id}`: the subagent it is from; empty for the main agent. */
	agent?: string;

	/** `${cwd}`: its last part names the project. */
	@minLength(1) cwd: string;
}

/** A tool call Claude Code asks permission for, as the Loopback plugin's hook passes it on. */
@added(Revisions.r4)
model PermissionInput {
	/** `${tool_name}` */
	@minLength(1) tool: string;

	/** `${tool_input}`: the tool's input as JSON. */
	input: string;

	/** `${session_id}` */
	@minLength(1) session: string;

	/** `${agent_id}`: the subagent it is from; empty for the main agent. */
	agent?: string;

	/** `${cwd}`: its last part names the project. */
	@minLength(1) cwd: string;
}

/**
 * What Claude Code's own prompt answered before the Loopback plugin's hooks did, as they pass it
 * on. Each close is the terminal's (`CloseOrigin`), and never an allow; with nothing to close, it
 * changes nothing.
 *
 * - `plan`: ExitPlanMode went ahead, so its plan was approved. The open plan review of that agent
 *   and session, while it shows that plan, closes "Approved in the terminal.".
 * - `turn`: the main agent's turn ended, so every prompt in it was answered. Each of its hooks' asks
 *   still open closes "Closed when the agent's turn ended.", but for a plan's review that owes the
 *   agent a reply no call has taken, which waits for its next call. A reply no call took on a
 *   permission prompt closed already is voided, so the same call in a later turn asks afresh. A
 *   subagent's asks never close with it.
 * - `subagent_turn`: the same for the subagent or teammate `agent` names. With no agent, it closes
 *   nothing, as it can't be told from the main agent's.
 */
@added(Revisions.r4)
model TerminalAnsweredInput {
	/** `"plan"` on PostToolUse for ExitPlanMode; `"turn"` on Stop; `"subagent_turn"` on SubagentStop, StopFailure and TeammateIdle. */
	event: "plan" | "turn" | "subagent_turn";

	/** `${session_id}` */
	@minLength(1) session: string;

	/** For a plan or a subagent's turn: `${agent_id}`, empty for the main agent. */
	agent?: string;

	/** For a plan: `${tool_response.plan}`. */
	plan?: string;
}

/** A request for somewhere to upload an image or a video. */
model UploadRequest {
	contentType: UploadType;
}

/** Where to upload an image or a video, once, before it expires. */
model UploadTicket {
	uploadId: string;

	/** Send the file here with `PUT` and its `Content-Type`. No credentials needed. */
	uploadUrl: string;

	expiresAt: utcDateTime;
	maxBytes: int32;

	/** A ready-to-run command that performs the upload; replace `FILE` with the file's path. */
	command: string;
}

/** A request for the address of the person's inbox. */
model InboxRequest {
	/** An ask to open directly. Leave it out for the inbox itself. */
	askId?: string;
}

/** Where the person reads and answers everything agents ask. */
model InboxLink {
	url: string;
}

// --- what people send -----------------------------------------------------------------------------

/**
 * Answers to a question ask, one for each of its questions, given together. Every question needs a
 * choice or words of their own.
 */
model Answered {
	outcome: "answered";

	/** The version of the ask answered. An answer to an older one is refused with 409 `ask.changed`. */
	@added(Revisions.r4) @minValue(1) version: int32;

	@removed(Revisions.r4) selected: string[];
	@removed(Revisions.r4) text?: string;

	/** One answer for each question. */
	@added(Revisions.r4) @minItems(1) @maxItems(6) answers: QuestionAnswer[];

	/** A word on the answers as a whole. */
	@added(Revisions.r4) comment?: string;
}

/** The answer to one question: the choices picked, words of their own, or both. */
@added(Revisions.r4)
model QuestionAnswer {
	/** The question's header, or its number, counting from 1, when it has none. */
	@minLength(1) question: string;

	/** The labels of the choices picked. */
	selected: string[];

	text?: string;
}

/**
 * A review approved, with a comment and notes if they like. The agent reads them, and owes no move:
 * the review is closed.
 */
model Approved {
	outcome: "approved";

	/** The version of the review approved: its round. One on an older version is refused with 409 `ask.changed`. */
	@added(Revisions.r4) @minValue(1) version: int32;

	@removed(Revisions.r4) note?: string;

	/** A word on the review as a whole. */
	@added(Revisions.r4) comment?: string;

	@added(Revisions.r4) notes?: NewNote[];

	/**
	 * For a plan only: the mode Claude Code works in from here on, which the plan-mode hook sets for
	 * the session. Left out, it works as it did before plan mode.
	 */
	@added(Revisions.r4) mode?: PermissionMode;
}

/**
 * A review sent back: a comment on the whole, new notes, or replies on notes already made, at least
 * one of the three. The move is the agent's then: its next round, and a move on every note with it.
 */
model ChangesRequested {
	outcome: "changes_requested";

	/** The version of the review sent back: its round. One on an older version is refused with 409 `ask.changed`. */
	@added(Revisions.r4) @minValue(1) version: int32;

	@removed(Revisions.r4) @minLength(1) feedback: string;

	/** A word on the review as a whole. */
	@added(Revisions.r4) comment?: string;

	@added(Revisions.r4) notes?: NewNote[];
	@added(Revisions.r4) replies?: NoteReply[];
}

/**
 * A note the person leaves on one part of what a review shows. The server numbers notes `n1`, `n2`,
 * … within the ask, in the order they arrive, and folds where each stands from the thread.
 */
@added(Revisions.r4)
model NewNote {
	on: Anchor;
	@minLength(1) text: string;
}

/** The person on a note already made: words, resolved, or both. Words on a done note reopen it. */
@added(Revisions.r4)
model NoteReply {
	/** The note, such as `n2`. */
	@minLength(1) note: string;

	text?: string;

	/** Whether they are done with the note. */
	resolved?: boolean;
}

/**
 * What a note is on: one block of the version the note is on, and the part of it pointed at. Text
 * notes carry `quote`, line notes `lines`, and image notes `point`, plus `region` when the spot falls
 * in one. A note on the whole block carries none of them.
 */
@added(Revisions.r4)
model Anchor {
	/** The block, counting from 1, in the version the note is on. */
	@minValue(1) block: int32;

	/** The words selected, exactly as shown. */
	@minLength(1) @maxLength(1000) quote?: string;

	/** Lines of a code block or a diff, as the block numbers them. */
	lines?: LineRange;

	/** A region's id, or a diagram node's id. */
	@minLength(1) @maxLength(100) region?: string;

	/** A spot on an image or a frame of video. */
	point?: Spot;

	/** Seconds into a video. */
	@minValue(0) time?: float64;
}

/**
 * Lines of a code block or a diff, as the block numbers them, from `start` to `end`. In a diff of
 * several files, each numbers its own lines, so a note names the file they are in.
 */
@added(Revisions.r4)
model LineRange {
	@minValue(1) start: int32;
	@minValue(1) end: int32;

	/** For a diff: the old file's lines or the new file's. The new, when left out. */
	side?: "old" | "new";

	/** For a diff of several files: the path of the file the lines are in, as the diff names it. */
	@minLength(1) @maxLength(1000) file?: string;
}

/** A spot on an image or a frame of video, as fractions of its width and height. */
@added(Revisions.r4)
model Spot {
	@minValue(0) @maxValue(1) x: float64;
	@minValue(0) @maxValue(1) y: float64;
}

/**
 * An action done, with a note if they have something to tell the agent. The agent owes no move: the
 * action is closed.
 */
@added(Revisions.r4)
model Done {
	outcome: "done";

	/** The version of the action done. One on an older version is refused with 409 `ask.changed`. */
	@minValue(1) version: int32;

	/** What they have to tell the agent, such as where they put a key. */
	note?: string;
}

/**
 * An action the person can't do, and why. The move is the agent's then: another way, as the action's
 * next version, or a close.
 */
@added(Revisions.r4)
model CantDo {
	outcome: "cant_do";

	/** The version of the action they can't do. One on an older version is refused with 409 `ask.changed`. */
	@minValue(1) version: int32;

	/** Why they can't. */
	@minLength(1) reason: string;
}

/**
 * An update read. The agent owes no move: the update is closed, and only a task following it, as a
 * client with Tasks follows `send_update`, hears of it.
 */
@added(Revisions.r4)
model Read {
	outcome: "read";

	/** The version of the update read. One on an older version is refused with 409 `ask.changed`. */
	@minValue(1) version: int32;
}

/** A question asked back before deciding. The ask stays open until the agent answers. */
model FollowUp {
	outcome: "follow_up";
	@minLength(1) question: string;
}

/** Declined without an answer. */
model Dismissed {
	outcome: "dismissed";
}

/** The person on one point of a briefing: words, resolved, or both. */
@removed(Revisions.r4)
model PointReply {
	@minLength(1) point: string;

	/** What they said: a question, a push-back or a comment. */
	text?: string;

	/** Whether they are done with the point, and everything beneath it. */
	resolved?: boolean;
}

/**
 * Replies on the points of a briefing. The agent answers every point written on and left unresolved;
 * the briefing closes once every point is resolved.
 */
@removed(Revisions.r4)
model Responded {
	outcome: "responded";
	@minItems(1) points: PointReply[];
}

/**
 * What a person replies. A `follow_up` hands the move to the agent, and so do a `changes_requested`
 * and a `cant_do`. Every other reply closes the ask.
 */
union Reply {
	answered: Answered,
	approved: Approved,
	changes_requested: ChangesRequested,
	@added(Revisions.r4) done: Done,
	@added(Revisions.r4) cant_do: CantDo,
	@added(Revisions.r4) read: Read,
	follow_up: FollowUp,
	dismissed: Dismissed,
	@removed(Revisions.r4) responded: Responded,
}

// --- asks -----------------------------------------------------------------------------------------

/** Questions as they are shown to the person, answered together. */
model QuestionPrompt {
	@removed(Revisions.r4) question: string;
	@removed(Revisions.r4) options: Choice[];
	@removed(Revisions.r4) multiple: boolean;
	@added(Revisions.r4) questions: Question[];
	context?: string;
}

/** A review as it is shown to the person. */
model ReviewPrompt {
	title: string;
	content: Block[];
	summary?: string;
}

/** An action as it is shown to the person: what to do, and how. */
@added(Revisions.r4)
model ActionPrompt {
	title: string;
	steps?: string;
}

/** An update as it is shown to the person: its line, and anything more it says or shows. */
@added(Revisions.r4)
model UpdatePrompt {
	title: string;
	body?: string;
	content?: Block[];
}

/** A point of a briefing as it is shown, with the id replies name it by. */
@removed(Revisions.r4)
model Point {
	/** `3` for the third point of the briefing, `3.1` for the first beneath it. */
	id: string;

	...BriefingPoint;
}

/** A list of a briefing's points as it is shown. */
@removed(Revisions.r4)
model BriefingPromptSection {
	title?: string;
	points: Point[];
}

/** A briefing as it is shown to the person, before any sub-points the agent adds while answering. */
@removed(Revisions.r4)
model BriefingPrompt {
	title: string;
	summary?: string;
	sections: BriefingPromptSection[];
}

/** Someone a deployment's gate recognised: a person, or the agent they authorised. */
model Actor {
	/** Stable within the deployment, as its gate names them. */
	id: string;

	/** How to show them, when the gate knows. */
	name?: string;
}

/** A reply the person gave. */
model HumanEntry {
	author: "human";
	reply: Reply;

	/** Who replied, when the deployment knows. */
	by?: Actor;

	at: utcDateTime;
}

/** A question as it stood at one of its versions. */
@added(Revisions.r4)
model RevisedQuestion {
	kind: "question";
	@minValue(1) version: int32;
	prompt: QuestionPrompt;
}

/** A review as it stood at one of its versions. */
@added(Revisions.r4)
model RevisedReview {
	kind: "review";
	@minValue(1) version: int32;
	prompt: ReviewPrompt;
}

/** An action as it stood at one of its versions. */
@added(Revisions.r4)
model RevisedAction {
	kind: "action";
	@minValue(1) version: int32;
	prompt: ActionPrompt;
}

/** An update as it stood at one of its versions. */
@added(Revisions.r4)
model RevisedUpdate {
	kind: "update";
	@minValue(1) version: int32;
	prompt: UpdatePrompt;
}

/**
 * An ask as it stood at a version an agent's move replaced, kept as that move's `replaced`: what the
 * person saw until then. The latest version is the ask's own prompt, and each earlier one is in the
 * `replaced` of the move that superseded it.
 */
@added(Revisions.r4)
union Revised {
	question: RevisedQuestion,
	review: RevisedReview,
	action: RevisedAction,
	update: RevisedUpdate,
}

/**
 * A move the agent made: an answer to what the person asked back, a change to what the ask shows, a
 * move on a review's notes, or a close.
 */
model AgentEntry {
	author: "agent";
	@removed(Revisions.r4) answer: string;

	/** What the agent said: its answer to what they asked, or what changed, as markdown. */
	@added(Revisions.r4) message?: string;

	/** The agent's move on each note it moved on: done, or a reply. */
	@added(Revisions.r4) notes?: NoteMove[];

	/** Anything the agent showed beside its answer on a point of a briefing. */
	@removed(Revisions.r4) content?: Block[];

	// When the move changed what the ask shows: the version this move replaced (see `Revised`).
	@added(Revisions.r4) replaced?: Revised;

	/**
	 * Why the ask closed, when this move closed it: the agent's reason, or for a hook's ask closed
	 * with no one's decision, "Expired: nothing waited on it for an hour.", "Approved in the
	 * terminal." or "Closed when the agent's turn ended.". Who closed it is `origin`'s to say: an
	 * agent may word its reason as it likes.
	 */
	@added(Revisions.r4) closed?: string;

	/** Who closed the ask, when this move closed it. */
	@added(Revisions.r4) origin?: CloseOrigin;

	/** The briefing point this answers. */
	@removed(Revisions.r4) point?: string;

	/** Sub-points the answer broke the point into, with their ids. */
	@removed(Revisions.r4) points?: Point[];

	at: utcDateTime;
}

/** One turn in an ask's thread after it was opened. */
union Entry {
	human: HumanEntry,
	agent: AgentEntry,
}

/** Who an ask is shared with, beyond the person who asked. */
@added(Revisions.r4)
model Audience {
	/** Everyone in the workspace. */
	workspace: boolean;

	/** The ids of the groups it is shared with, each once, at most a hundred. */
	@maxItems(100) groups: string[];

	/** Whether the people it is shared with may give a final answer, not only ask back. */
	canDecide: boolean;
}

/** What a person is in a workspace. */
@added(Revisions.r4)
enum Role {
	owner,
	admin,
	member,
}

/** What every ask carries, whatever its kind. */
model AskCommon {
	id: string;
	status: AskStatus;

	/**
	 * Which version of what the ask shows this is, counting from 1. A reply names the version it
	 * answers.
	 */
	@added(Revisions.r4) @minValue(1) version: int32;

	/** What the agent can't carry on with until the person answers, when it said. */
	@added(Revisions.r4) blocking?: string;

	/** Whether an agent is following this ask right now: waiting on its call, or polling it as a background task. */
	waiting: boolean;

	project?: string;

	/** The MCP client that asked, such as `claude-code 2.1.0`. */
	client?: string;

	/** Whose agent asked: the person its credential belongs to, when the deployment knows. */
	raisedBy?: Actor;

	/**
	 * The person whose store holds the ask; absent on an ask from before audiences, which the
	 * workspace's store holds.
	 */
	@added(Revisions.r4)
	owner?: string;

	/**
	 * Who the asker shares it with beyond themselves; absent on an ask from before audiences, which
	 * everyone in the workspace sees.
	 */
	@added(Revisions.r4)
	audience?: Audience;

	/** Every turn after the ask was opened, oldest first. */
	thread: Entry[];

	createdAt: utcDateTime;
	updatedAt: utcDateTime;
	closedAt?: utcDateTime;

	/**
	 * Until when the person reading the ask snoozed it: the inbox hides it until then, and the agent
	 * still waits. Each person's own, so it shows only to them, and only while the ask is open.
	 */
	@added(Revisions.r4) snoozedUntil?: utcDateTime;

	/**
	 * When the person reading the ask archived it: it is left out of their inbox's closed asks, the
	 * snapshot's and every page after, and can still be read. A search finds it among the person's
	 * own asks; one from before people had asks of their own is found by no search. Each person's
	 * own, so it shows only to them.
	 */
	@added(Revisions.r4) archivedAt?: utcDateTime;
}

/**
 * The tool call a permission prompt is about, as the Loopback plugin's hook passed it on: drawn by
 * the inbox, worded by the server in the question.
 */
@added(Revisions.r4)
model PermissionRequest {
	tool: string;

	/** The tool's input as Claude Code passed it: compact JSON, whole. */
	input: string;

	cwd: string;
}

/** A question an agent asked. */
model QuestionAsk {
	kind: "question";
	prompt: QuestionPrompt;

	/** When the permission hook opened it. */
	@added(Revisions.r4) permission?: PermissionRequest;

	...AskCommon;
}

/** Work an agent put up for review. */
model ReviewAsk {
	kind: "review";
	prompt: ReviewPrompt;

	/** The id of the review this one revises. */
	@removed(Revisions.r4) revises?: string;

	/**
	 * Whether it is a plan Claude Code's plan mode put to the person, through the Loopback plugin's
	 * hook: its approval may choose the mode Claude Code works in next (`Approved.mode`).
	 */
	@added(Revisions.r4) plan: boolean;

	...AskCommon;
}

/** Something an agent asked the person to do, outside the inbox. */
@added(Revisions.r4)
model ActionAsk {
	kind: "action";
	prompt: ActionPrompt;
	...AskCommon;
}

/** Something an agent told the person, which needs no answer but their reading it. */
@added(Revisions.r4)
model UpdateAsk {
	kind: "update";
	prompt: UpdatePrompt;
	...AskCommon;
}

/** Points an agent explained, for the person to reply on one at a time. */
@removed(Revisions.r4)
model BriefingAsk {
	kind: "briefing";
	prompt: BriefingPrompt;
	...AskCommon;
}

/** Something an agent needs from a person: a short thread that ends with a reply. */
union Ask {
	question: QuestionAsk,
	review: ReviewAsk,
	@added(Revisions.r4) action: ActionAsk,
	@added(Revisions.r4) update: UpdateAsk,
	@removed(Revisions.r4) briefing: BriefingAsk,
}

/** What a blocking MCP tool returns: the reply that ended its wait. */
model ToolReply {
	askId: string;
	reply: Reply;
}

/**
 * What a call that waits for the person answers: their reply and what it means for you, or, once the
 * call has waited as long as it may, that no reply has come yet.
 */
@added(Revisions.r2)
model AgentReply {
	askId: string;

	/** The reply that ended the wait, or `null` when the call stopped waiting first. */
	reply: Reply | null;

	/**
	 * What it means for you, in words: one line saying what happened, which ask it was and its id,
	 * then only what is new, then the move owed next, if one is. Or that no reply has come yet, and
	 * how to keep waiting. An MCP client is answered with this text alone.
	 */
	message: string;
}

/**
 * What an agent's operation answers in plain text: the `message` of the JSON it answers over HTTP,
 * alone. An agent's MCP tools answer with it, as one block of text, so a reply reaches the agent once
 * and short, not as JSON with the same reply again in words.
 */
@added(Revisions.r4)
model AgentText {
	@header contentType: "text/plain";
	@body text: string;
}

/**
 * What a call that waits for the person answers: the reply and what it means, as JSON over HTTP, or
 * what it means alone, as text, to an MCP client.
 */
@added(Revisions.r2)
union AgentAnswer {
	reply: AgentReply,
	@added(Revisions.r4) text: AgentText,
}

/** What `search_asks` answers over HTTP: the asks found, and the same in words. */
@added(Revisions.r4)
model AgentSearch {
	/** The asks found: the best matches first, or with no words to look for, the newest first. */
	asks: Ask[];

	/** The asks found, one line each, as an MCP client is answered. */
	message: string;
}

/** What `search_asks` answers: the asks as JSON over HTTP, or one line each as text to an MCP client. */
@added(Revisions.r4)
union SearchAnswer {
	found: AgentSearch,
	text: AgentText,
}

/** What `read_ask` answers over HTTP: the ask, and the whole of it in words. */
@added(Revisions.r4)
model AgentRead {
	ask: Ask;

	/** The ask in full, in plain text, as an MCP client is answered. */
	message: string;
}

/** What `read_ask` answers: the ask as JSON over HTTP, or in full as text to an MCP client. */
@added(Revisions.r4)
union ReadAnswer {
	read: AgentRead,
	text: AgentText,
}

/** An upload ticket as JSON over HTTP. */
@added(Revisions.r4)
model UploadTicketReply {
	@statusCode statusCode: 201;
	@body body: UploadTicket;
}

/** An upload ticket as text, for an MCP client: the upload id, the command to run, and the expiry. */
@added(Revisions.r4)
model UploadTicketText {
	@statusCode statusCode: 201;
	@header contentType: "text/plain";
	@body text: string;
}

/** What `create_upload` answers: the ticket as JSON over HTTP, or in a few lines of text to an MCP client. */
@added(Revisions.r4)
union UploadAnswer {
	ticket: UploadTicketReply,
	text: UploadTicketText,
}

// A refusal as an MCP client reads it: the problem's `message` alone, as text, which the tool's result
// marks an error. Over HTTP the same refusal is its `Problem`, as JSON. Undocumented, as the other
// refusals are, so each operation's own description says when it answers it.
@added(Revisions.r4)
@error
model RefusalText<Status> {
	@statusCode statusCode: Status;
	@header contentType: "text/plain";
	@body text: string;
}

// What an agent's call is refused with: the problem as JSON over HTTP, or, from revision 4, its
// message alone as text to an MCP client, as `AgentAnswer` answers `text`. Each is added with the
// first operation that answers it, so no revision declares one it doesn't use. Not doc comments: a
// union's doc would describe each of its responses.
@added(Revisions.r4)
union AgentNotFound {
	NotFound,
	RefusalText<404>,
}

@added(Revisions.r4)
union AgentConflict {
	Conflict,
	RefusalText<409>,
}

@added(Revisions.r2)
union AgentUnprocessable {
	Unprocessable,
	@added(Revisions.r4) RefusalText<422>,
}

// What an agent's call is refused with when its credential doesn't let it in, at the edge, or, from
// revision 4, when its person's own store can no longer be reached, as their removal from the
// workspace, or its erasure, is under way: the problem as JSON over HTTP, and from revision 4 its
// message alone as text to an MCP client.
@added(Revisions.r2)
union AgentUnauthorized {
	Unauthorized,
	@added(Revisions.r4) RefusalText<401>,
}

/**
 * The address of the person's inbox: `InboxLink` as JSON over HTTP, or the URL alone as text to an
 * MCP client.
 */
@added(Revisions.r2)
union InboxAnswer {
	link: InboxLink,
	@added(Revisions.r4) text: AgentText,
}

/** How long the person snoozes an ask for. */
@added(Revisions.r4)
model Snooze {
	/** When the inbox shows the ask again: a time in the future. */
	until: utcDateTime;
}

/**
 * The newest open asks and the most recently closed the caller hasn't archived, fifty of each, and
 * where each list carries on. Each ask carries the caller's own `snoozedUntil` and `archivedAt`. A
 * cursor reads `<at>_<id>`: `at` is when the ask was created (open) or closed (closed), in ms since
 * the epoch, then its id; `<at>_` alone means "before this moment".
 */
model Snapshot {
	open: Ask[];
	recent: Ask[];

	/** Pass as `before`, with `open=true`, for the open asks past these. Absent at the end. */
	@added(Revisions.r4)
	nextOpen?: string;

	/** Pass as `before` for the closed asks past these. Absent at the end. */
	@added(Revisions.r4)
	nextRecent?: string;
}

/**
 * A page of asks, newest first: of a search, the best matches first, or with no words to look for,
 * the newest first, by when each last changed, which for a closed ask is when it closed.
 */
model AskPage {
	items: Ask[];

	/**
	 * Pass as `before` for the next page. Absent on the last page, and on a search by words, whose
	 * best matches come in one page. A page that carries on may hold fewer asks than `limit`, or none.
	 * Up to revision 3 it is the date the next page starts before; from revision 4 it is a cursor, as
	 * a snapshot's.
	 */
	@typeChangedFrom(Revisions.r4, utcDateTime)
	nextBefore?: string;
}

/**
 * A one-time pass onto the event socket, for a client that cannot send headers there, as a browser
 * cannot. Offer it as the subprotocol `loopback.ticket.<ticket>` alongside `loopback.v1`. It works
 * once, within a minute, so a copy that turns up in a log is of no use to anyone. The ticket is an
 * opaque string: hand it back as you got it. It reads `<workspace>.<spaceId>.<secret>`, where
 * `spaceId` is the core's id for the store of the feed it opens, not its name.
 */
model EventTicket {
	ticket: string;
	expiresAt: utcDateTime;
}

/**
 * Which of an inbox's two feeds an event ticket opens: `own`, the asks the caller's agents raise,
 * or `workspace`, the asks from before people had stores of their own. An inbox follows both, and
 * merges them.
 */
@added(Revisions.r4)
enum Feed {
	own,
	workspace,
}

/** Who the caller is. */
model Whoami {
	space: string;
	actor: Actor;

	/** The caller's role in the workspace; absent, they are a member. */
	@added(Revisions.r4)
	role?: Role;

	/**
	 * The kind of credential that made the call: `person`, the person's own, or `agent`, one of their
	 * agents'. An inbox's sign-in refuses an agent's. Absent from an older server's answer, which
	 * does not say.
	 */
	@added(Revisions.r4)
	credential?: "person" | "agent";
}

/** A stored upload. */
model UploadReceipt {
	uploadId: string;
	contentType: UploadType;
	size: int32;
}

// --- event socket frames --------------------------------------------------------------------------

/** The first frame on the event socket, and the state to start from. */
model SnapshotEvent {
	type: "snapshot";
	snapshot: Snapshot;
}

/** An ask was opened, or changed: a new turn, a close, or an agent starting or stopping following it. */
model AskEvent {
	type: "ask.opened" | "ask.updated";
	ask: Ask;
}

/**
 * An ask the inbox held left it: one shared with the person that no longer is, by its owner. An
 * inbox drops the ask with this owner and id from everything it holds, the pages it loaded
 * included.
 */
@added(Revisions.r4)
model AskRemovedEvent {
	type: "ask.removed";
	askId: string;

	/** The person whose store holds it; absent for an ask from before audiences. */
	owner?: string;
}

/** A frame on the event socket. */
union ServerEvent {
	snapshot: SnapshotEvent,
	ask: AskEvent,
	@added(Revisions.r4) removed: AskRemovedEvent,
}

// --- changes to an ask ----------------------------------------------------------------------------

/**
 * What every change to an ask carries, whatever its type: what the core hands its host's ask-events
 * port, one change for each thing that happened to the ask, in the order they happened.
 */
@added(Revisions.r4)
model ChangeCommon {
	/** The change's own id, unique: a change handed over again is known by it. */
	id: string;

	/**
	 * Where it falls in the order its store made changes in: 1 for the store's first, then one more
	 * for each, never used again. Changes to one ask are ordered by it, those one move made and
	 * which share an `at` among them; a batch is handed over in its order, but may be handed over
	 * again, so a reader orders by it rather than by arrival. Erasing the store starts it again
	 * from 1.
	 */
	@minValue(1) seq: safeint;

	/** When it happened. */
	at: utcDateTime;

	/** The workspace whose ask it is. */
	workspace: string;

	/** The person whose store holds the ask: its owner. */
	person: string;

	/** The ask, by its id in its owner's store. */
	askId: string;

	/**
	 * Who made it: the person, for a reply or a share; for an open, a move or a close by an agent or
	 * a hook, whose agent raised the ask, which is its owner.
	 */
	actor: Actor;
}

/**
 * An ask opened: a question, a review, an action or an update an agent raised, or a hook's plan or
 * permission prompt. A call that rejoins an ask it, or a retry of it, opened is no change. `ask` is
 * the ask as it opened, with its thread empty: every turn after travels as a change of its own.
 */
@added(Revisions.r4)
model OpenedChange {
	type: "opened";

	// Undocumented, as a documented reference to a schema holding a growable union generates a
	// codec that doesn't typecheck: the model's own doc says what it is.
	ask: Ask;

	...ChangeCommon;
}

/**
 * The agent's move made the ask's next version: the `answered` change before it holds the move, and
 * the version it replaced. `ask` is the ask as it now shows, at its new version, with its thread
 * empty: every turn travels as a change of its own.
 */
@added(Revisions.r4)
model RevisedChange {
	type: "revised";
	ask: Ask;

	...ChangeCommon;
}

/**
 * The person replied with anything but a question back: an answer, an approval, changes asked for,
 * done, can't do, read or dismissed, as the ask's thread keeps it (`entry`). One that closes the ask
 * is followed by `closed`.
 */
@added(Revisions.r4)
model RepliedChange {
	type: "replied";
	entry: HumanEntry;

	...ChangeCommon;
}

/**
 * The person asked a question back before deciding, as the ask's thread keeps it (`entry`): the move
 * is the agent's.
 */
@added(Revisions.r4)
model AskedBackChange {
	type: "asked_back";
	entry: HumanEntry;

	...ChangeCommon;
}

/**
 * The agent's move, or a hook's next round of a plan: an answer, a message, a move on notes, or a
 * change to what the ask shows, as the ask's thread keeps it (`entry`), with the version it replaced
 * when it made a new one, which `revised` follows. A retry of a move already made is no change.
 */
@added(Revisions.r4)
model AnsweredChange {
	type: "answered";
	entry: AgentEntry;

	...ChangeCommon;
}

/**
 * The asker changed who the ask is shared with: `shared` names the principals it now reaches that it
 * didn't, and `unshared` those it no longer reaches. One change of the audience can be both, `shared`
 * first. A change to `canDecide` alone moves no principal, and is `shared` with none. `audience` is
 * the truth from then on, and `principals` only what moved.
 */
@added(Revisions.r4)
model AudienceChange {
	type: "shared" | "unshared";

	/** Who the ask is shared with now, whole: the workspace, the groups and `canDecide`. */
	audience: Audience;

	/**
	 * The principals it reached or stopped reaching: `w` for the whole workspace, `g:<id>` for a
	 * group. None when only `canDecide` changed.
	 */
	principals: string[];

	...ChangeCommon;
}

/**
 * The ask closed: by the person's reply, the `replied` change before it; by the agent, with its
 * reason; by the hooks job, when nothing waited on a hook's ask for an hour; or, for a hook's ask,
 * when Claude Code's own prompt answered it first (`terminal_answered`).
 */
@added(Revisions.r4)
model ClosedChange {
	type: "closed";

	/** Why it closed (`AgentEntry.closed`); none when the person's reply closed it. */
	reason?: string;

	/** Who closed it (`AgentEntry.origin`); none when the person's reply closed it. */
	origin?: CloseOrigin;

	...ChangeCommon;
}

/** One change to an ask, as the core hands it to its host's ask-events port. */
@added(Revisions.r4)
union AskChange {
	opened: OpenedChange,
	revised: RevisedChange,
	replied: RepliedChange,
	askedBack: AskedBackChange,
	answered: AnsweredChange,
	audience: AudienceChange,
	closed: ClosedChange,
}

// --- errors ---------------------------------------------------------------------------------------

/** Why a request was refused. */
model Problem {
	/** A stable, machine-readable reason, such as `ask.closed`. */
	code: string;

	message: string;
}

@error
model Unauthorized {
	@statusCode statusCode: 401;
	@body body: Problem;
}

// A caller that may not do this: an agent's credential, on what only the person may do, which is to
// answer an ask, snooze it, archive it or share it, or to make, rename, fill or remove a group
// (`reply.not_a_person`); a member of the workspace, on changing its groups, which only its owners
// and admins do (`groups.not_allowed`); or someone an ask is shared with, on a reply its audience
// doesn't let them give (`ask.denied`). Undocumented, as the other refusals are, so each
// operation's own description says when it answers it.
@added(Revisions.r4)
@error
model Forbidden {
	@statusCode statusCode: 403;
	@body body: Problem;
}

@error
model NotFound {
	@statusCode statusCode: 404;
	@body body: Problem;
}

@error
model Conflict {
	@statusCode statusCode: 409;
	@body body: Problem;
}

@error
model Gone {
	@statusCode statusCode: 410;
	@body body: Problem;
}

@error
model TooLarge {
	@statusCode statusCode: 413;
	@body body: Problem;
}

@error
model Unprocessable {
	@statusCode statusCode: 422;
	@body body: Problem;
}

// What a reply answers: the ask it moved on, or why it was refused. The reply is older than
// `Forbidden`, which it answers from revision 4, as `AgentAnswer` answers `text`. Not a doc comment:
// a union's doc would describe each of its responses.
union ReplyAnswer {
	Ask,
	NotFound,
	Conflict,
	Unprocessable,
	Unauthorized,
	@added(Revisions.r4) Forbidden,
}

// --- operations -----------------------------------------------------------------------------------

@route("/whoami")
@useAuth(BearerAuth)
interface Session {
	/** The space the credentials open. */
	@get whoami(): Whoami | Unauthorized;
}

@route("/events/tickets")
@useAuth(BearerAuth)
interface EventTickets {
	/**
	 * A one-time pass onto the event socket, `/api/v1/events`, for one feed. A caller naming revision
	 * 3 or older names none, and is given one for its own feed.
	 */
	@post issue(@added(Revisions.r4) @query feed: Feed): {
		@statusCode statusCode: 201;
		@body body: EventTicket;
	} | Unauthorized;
}

@route("/snapshot")
@useAuth(BearerAuth)
interface Snapshots {
	/**
	 * Every open ask and the fifty most recently closed the caller hasn't archived: what an inbox
	 * starts from.
	 */
	@get read(): Snapshot | Unauthorized;
}

@route("/asks")
@useAuth(BearerAuth)
interface Asks {
	/**
	 * With `query` or `project`, the caller's own asks found by words or by project: by words, those
	 * matching any of them, the best matches first, in one page, or with no words to look for, the
	 * newest first, by when each last changed. The same search an agent makes with `search_asks`.
	 * Otherwise closed asks, the caller's and the workspace's, most recently closed first, for paging
	 * back through history; with `open=true`, open asks, newest created first. Each ask carries the
	 * caller's own `snoozedUntil` and `archivedAt`: the closed asks leave out those they archived, and
	 * a search of their own asks finds them. A page reads on past the asks it leaves out, but only so
	 * far: it may come back short, even empty, with `nextBefore`, and the list carries on from there.
	 * Refused with 422 and the code `asks.cursor_invalid` when `before` is not a cursor this API wrote.
	 */
	@get
	@returnTypeChangedFrom(Revisions.r4, AskPage | Unauthorized)
	list(
		/**
		 * Words to look for, in what was asked and in every reply and note, each matched as a word
		 * and never read as query syntax: asks matching any of them, those matching more first. An
		 * open ask's turns are found from its close on.
		 */
		@added(Revisions.r4) @query @maxLength(500) query?: string,

		/** Only the asks of this project. */
		@added(Revisions.r4) @query project?: string,

		/**
		 * Page through the open asks instead of the closed. A search finds only open asks (true), or
		 * only closed ones (false).
		 */
		@added(Revisions.r4) @query open?: boolean,

		/**
		 * Only asks before this position: a cursor from a snapshot or a page. A search reads it as the
		 * moment it names: only asks that last changed before it. Up to revision 3, a moment: only
		 * asks closed before it.
		 */
		@typeChangedFrom(Revisions.r4, utcDateTime) @query before?: string,

		@query @minValue(1) @maxValue(100) limit?: int32,
	): AskPage | Unprocessable | Unauthorized;

	/**
	 * One ask. Name its `owner`, the person whose store holds it, as the ask says; leave it out for
	 * an ask from before audiences, which has none. A caller naming revision 3 or older that leaves
	 * it out reaches its own asks.
	 */
	@get read(
		@path id: string,
		@added(Revisions.r4) @query owner?: string,
	): Ask | NotFound | Unauthorized;

	/**
	 * Reply to an ask. Refused with 409 when the ask is closed or it is the agent's turn, except that
	 * any ask may be dismissed whoever's turn it is, and with 409 `ask.changed` when an answer, a
	 * verdict, a done, a can't or a read names a version of the ask other than its own. Refused with
	 * 422 when the reply does not fit: `answered` is for questions, and answers each of them once, by
	 * its header or number, with a choice or text, its choices among those that question offers and
	 * only one unless it allows several; `approved` and `changes_requested` are for reviews, each new
	 * note on a part of a block that version shows, and each reply on a note the review has, once,
	 * with words or resolved, and an approval's `mode` only for a plan; `done` and `cant_do` are for
	 * actions, and a `cant_do` says why; `read` is for updates, which take no other reply but a
	 * question back and `dismissed`. Refused with 422 `reply.too_large` when the reply, its words,
	 * notes and answers together, passes 256 KiB as JSON, as an ask may not. Refused with 403
	 * `reply.not_a_person` for an agent's credential: only the person answers, so an agent can't
	 * answer its own ask. Refused with 403 `ask.denied` when the caller isn't the asker and the ask's
	 * audience doesn't let them give that reply: someone it is shared with may ask back, give a final
	 * answer only when `canDecide` lets them, and never dismiss it. Name the ask's `owner` as `read`
	 * does.
	 */
	@route("/{id}/reply")
	@post
	reply(
		@path id: string,
		@added(Revisions.r4) @query owner?: string,
		@body reply: Reply,
	): ReplyAnswer;

	/**
	 * Snooze an open ask until `until`, for the caller alone: their inbox hides it until then, and
	 * the agent still waits. Snoozing it again moves the time. Refused with 409 when the ask is
	 * closed, with 422 when `until` isn't in the future, and with 403 `reply.not_a_person` for an
	 * agent's credential, as a reply is. Name the ask's `owner` as `read` does.
	 */
	@added(Revisions.r4)
	@route("/{id}/snooze")
	@post
	snooze(
		@path id: string,
		@query owner?: string,
		@body snooze: Snooze,
	): Ask | NotFound | Conflict | Unprocessable | Unauthorized | Forbidden;

	/**
	 * Wake an ask the caller snoozed. One they haven't snoozed is answered as it is. Refused with 403
	 * `reply.not_a_person` for an agent's credential, as a reply is. Name the ask's `owner` as `read`
	 * does.
	 */
	@added(Revisions.r4)
	@route("/{id}/snooze")
	@delete
	wake(@path id: string, @query owner?: string): Ask | NotFound | Unauthorized | Forbidden;

	/**
	 * Archive a closed ask, for the caller alone: it is left out of their inbox's closed asks, and
	 * can still be read. Archiving it again keeps the first time. Refused with 409 when the ask is
	 * open, and with 403 `reply.not_a_person` for an agent's credential, as a reply is. Name the
	 * ask's `owner` as `read` does.
	 */
	@added(Revisions.r4)
	@route("/{id}/archive")
	@post
	archive(
		@path id: string,
		@query owner?: string,
	): Ask | NotFound | Conflict | Unauthorized | Forbidden;

	/**
	 * Unarchive an ask the caller archived. One they haven't archived is answered as it is. Refused
	 * with 403 `reply.not_a_person` for an agent's credential, as a reply is. Name the ask's `owner`
	 * as `read` does.
	 */
	@added(Revisions.r4)
	@route("/{id}/archive")
	@delete
	unarchive(@path id: string, @query owner?: string): Ask | NotFound | Unauthorized | Forbidden;

	/**
	 * Share one of the caller's own asks: who it is shared with beyond them, the whole workspace or
	 * some of its groups, and whether those people may give a final answer as well as ask back.
	 * Name the ask's `owner`, as `read` does: only the caller's own can be shared. It replaces the
	 * audience the ask had, keeping each group once, in order. The people it reaches find it in
	 * their inbox, read from the caller's, and those it no longer reaches lose it. Refused with 404
	 * for an ask that isn't the caller's own, another `owner` among them; with 400
	 * `request.invalid` for more than a hundred groups, as `Audience` allows no more (a core called
	 * directly refuses them with 422 `audience.too_many_groups`); with 422 `audience.unknown_group`
	 * for a group the workspace doesn't have, which the message names; with 422
	 * `audience.hook_undecidable` for `canDecide` on an ask a hook opened, a permission prompt or a
	 * plan's review, which only the person decides, though it may be shared for others to see and
	 * ask back; and with 403 `reply.not_a_person` for an agent's credential: only the person shares,
	 * so an agent can't change who sees its ask.
	 */
	@added(Revisions.r4)
	@route("/{id}/audience")
	@put
	setAudience(
		@path id: string,
		@query owner: string,
		@body audience: Audience,
	): Ask | NotFound | Forbidden | Unprocessable | Unauthorized;
}

@route("/files")
@useAuth(BearerAuth)
interface Files {
	/**
	 * An uploaded image or video. Name the `owner` of an ask that shows it, as `Asks.read` does;
	 * leave it out for an image an ask from before audiences shows.
	 */
	@get read(@path uploadId: string, @added(Revisions.r4) @query owner?: string): {
		@header contentType: UploadType;
		@body body: bytes;
	} | NotFound | Unauthorized;
}

/** A person's id, as the deployment's gate names them and `/people` lists them. */
@added(Revisions.r4)
@minLength(1)
@maxLength(256)
scalar PersonId extends string;

/** Some of a workspace's people, whom an ask can be shared with together. */
@added(Revisions.r4)
model Group {
	/** Ten characters of lowercase base32, unique in the workspace. */
	id: string;

	name: string;

	/** The ids of the people in it, in order of their ids. */
	members: PersonId[];
}

/** What a group is called. */
@added(Revisions.r4)
model GroupInput {
	@minLength(1) @maxLength(80) name: string;
}

/** Everyone in a group: who it holds from now on. */
@added(Revisions.r4)
model GroupMembers {
	@maxItems(1000) members: PersonId[];
}

/** The workspace's groups, by name. */
@added(Revisions.r4)
model GroupList {
	groups: Group[];
}

/** Everyone a group can hold. */
@added(Revisions.r4)
model PeopleList {
	people: Actor[];
}

/**
 * The workspace's groups, which an ask can be shared with. Anyone in the workspace lists them, as
 * either of a person's credentials. Only its owners and admins make, rename, fill and remove them,
 * and only with the person's own credential: a member is refused with 403 `groups.not_allowed`, and
 * an agent's credential with 403 `reply.not_a_person`, so an agent can't change who sees what.
 */
@added(Revisions.r4)
@route("/groups")
@useAuth(BearerAuth)
interface Groups {
	/** Every group in the workspace, by name, with the people in it. */
	@get list(): GroupList | Unauthorized;

	/** Make a group, with no one in it yet. */
	@post create(@body group: GroupInput): {
		@statusCode statusCode: 201;
		@body body: Group;
	} | Forbidden | Unauthorized;

	/** Rename a group. */
	@route("/{id}")
	@put
	rename(@path id: string, @body group: GroupInput): Group | NotFound | Forbidden | Unauthorized;

	/** Remove a group. Everyone in it leaves it, and an ask shared with it is no longer theirs to see. */
	@route("/{id}")
	@delete
	remove(@path id: string): {
		@statusCode statusCode: 204;
	} | NotFound | Forbidden | Unauthorized;

	/**
	 * Set who is in a group: the people named, each once, and no one else. A person is in at most a
	 * hundred groups: refused with 422 `groups.too_many`, changing nothing, when it would put anyone
	 * in more, whom the message names.
	 */
	@route("/{id}/members")
	@put
	setMembers(
		@path id: string,
		@body members: GroupMembers,
	): Group | NotFound | Forbidden | Unprocessable | Unauthorized;
}

/** Who a workspace's groups can hold. */
@added(Revisions.r4)
@route("/people")
@useAuth(BearerAuth)
interface People {
	/** Everyone in the workspace a group can hold, each once, as the deployment knows them. */
	@get list(): PeopleList | Unauthorized;
}

@route("/uploads")
@useAuth(NoAuth)
interface Uploads {
	/**
	 * Store an image against an upload ticket, at `/uploads/<workspace>/<spaceId>/<secret>`, where
	 * `spaceId` is the core's id for the space, not its name. The URL is the credential: it works
	 * once, for fifteen minutes, for the declared content type, up to the ticket's `maxBytes`.
	 */
	@put store(
		@added(Revisions.r3) @path workspace: string,
		@path spaceId: string,
		@path token: string,
		@header contentType: string,

		/** The image's size in bytes. An image sent without it is refused with 422. */
		@added(Revisions.r2) @header contentLength?: safeint,

		@body body: bytes,
	): {
		@statusCode statusCode: 201;
		@body body: UploadReceipt;
	} | NotFound | Gone | TooLarge | Unprocessable;
}

/**
 * What an agent does: put something in front of the person and wait for their reply, or tell them
 * something that needs none; make its next move on an ask, or close it; look up what the person
 * already said; upload an image or a video to show them; and find their inbox. Each operation is
 * also an MCP tool, named by its operation id, with its summary as the title and its description
 * word for word. A tool answers in text, and a refusal with its message alone, as a tool error.
 *
 * A call that waits answers with the reply once the person gives it. One that has waited as long as
 * it may answers with no reply yet, and calling it again with the same arguments rejoins the same ask.
 *
 * Three operations are for the Loopback plugin's hooks, not for agents: `review_plan` puts the plan
 * Claude Code's plan mode would leave with to the person, and `ask_permission` a tool call it asks
 * permission for. Each waits for the person, as a blocking call, never a task, and answers with the
 * hook's decision as its JSON, as text on either surface, or nothing for no decision, so Claude
 * Code's own prompt decides. `terminal_answered` closes their asks once Claude Code's own prompt
 * has answered first, as the plan goes ahead or the agent's turn ends, and answers nothing, at once.
 */
@added(Revisions.r2)
@tag("Agent")
@route("/agent")
@useAuth(BearerAuth)
interface Agent {
	#suppress "typespec-hono/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text, and so is a refusal: its Problem, or its message alone. The emitters keep one schema per status, so the text is typed a string in each handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text, and so is a refusal: its Problem, or its message alone. The emitters keep one schema per status, so the text is typed a string in each handler's result and answered as it is."
	@summary("Ask the person a question")
	@doc("Ask the person one or more questions and get their answers back together. Use it for a decision, a preference or something only they know: whenever you would otherwise ask in your reply, guess, or use a built-in question prompt. They can answer in their own words, ask you something back, or dismiss it.")
	@operationId("ask_question")
	@route("/questions")
	@put
	askQuestion(@body question: QuestionInput): AgentAnswer | AgentUnprocessable | AgentUnauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text, and so is a refusal: its Problem, or its message alone. The emitters keep one schema per status, so the text is typed a string in each handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text, and so is a refusal: its Problem, or its message alone. The emitters keep one schema per status, so the text is typed a string in each handler's result and answered as it is."
	@summary("Show the person work for review")
	@doc("Show the person work to approve or mark up (a plan, a doc, copy, code, a diff, a screenshot, a design or a diagram) instead of pasting it in your reply. Use it when they ask to see your work (\"show me\") or to approve it before you go on (\"run it by me\"), and before you finalise anything they should sign off. They approve it, request changes, or ask you something, and can leave notes on any part of it: a passage, lines of code, a spot on an image, a node of a design. Each note comes back tied to what it's on.")
	@operationId("request_review")
	@route("/reviews")
	@put
	requestReview(@body review: ReviewInput): AgentAnswer | AgentUnprocessable | AgentUnauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text, and so is a refusal: its Problem, or its message alone. The emitters keep one schema per status, so the text is typed a string in each handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text, and so is a refusal: its Problem, or its message alone. The emitters keep one schema per status, so the text is typed a string in each handler's result and answered as it is."
	@summary("Ask the person to do something")
	@doc("Ask the person to do something only they can, outside the inbox: grant access, sign in somewhere, add a key, approve a payment, run something on their machine. They mark it done, with a note if they have something to tell you, or say they can't and why. Have them put secrets where you can read them (a password manager, an env file), not in their reply.")
	@operationId("request_action")
	@route("/actions")
	@put
	@added(Revisions.r4)
	requestAction(@body action: ActionInput): AgentAnswer | AgentUnprocessable | AgentUnauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text, and so is a refusal: its Problem, or its message alone. The emitters keep one schema per status, so the text is typed a string in each handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text, and so is a refusal: its Problem, or its message alone. The emitters keep one schema per status, so the text is typed a string in each handler's result and answered as it is."
	@summary("Tell the person something")
	@doc("Tell the person something that needs no answer: progress on long work, that you have finished, something they would want to know while away. Nothing comes back unless they ask you something about it.")
	@operationId("send_update")
	@route("/updates")
	@put
	@added(Revisions.r4)
	sendUpdate(@body update: UpdateInput): AgentAnswer | AgentUnprocessable | AgentUnauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text. The emitters keep one schema per status, so the text is typed a string in each handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text. The emitters keep one schema per status, so the text is typed a string in each handler's result and answered as it is."
	@summary("Answer the person's question")
	@doc("Answer a question the person asked back about one of your asks (a reply whose outcome is follow_up), then get their decision the same way the ask itself brings it. Include content when the answer involves something new to look at.")
	@operationId("answer_follow_up")
	@route("/follow-ups")
	@put
	@removed(Revisions.r4)
	answerFollowUp(
		@body answer: FollowUpInput,
	): AgentAnswer | NotFound | Conflict | Unprocessable | Unauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text, and so is a refusal: its Problem, or its message alone. The emitters keep one schema per status, so the text is typed a string in each handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text, and so is a refusal: its Problem, or its message alone. The emitters keep one schema per status, so the text is typed a string in each handler's result and answered as it is."
	@summary("Make your next move on an ask")
	@doc("Your next move on an ask you opened. Use it to:\n- answer what the person asked back;\n- send the next round of a review, or new steps for an action, after they asked for changes or said they couldn't;\n- change an update you sent, such as its progress line, or any open ask, when what you know changes.\n\nWhen it's their move next, their reply reaches you the way the ask's first one did.")
	@operationId("update_ask")
	@route("/moves")
	@put
	@added(Revisions.r4)
	updateAsk(
		@body move: UpdateAskInput,
	): AgentAnswer | AgentNotFound | AgentConflict | AgentUnprocessable | AgentUnauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text, and so is a refusal: its Problem, or its message alone. The emitters keep one schema per status, so the text is typed a string in each handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text, and so is a refusal: its Problem, or its message alone. The emitters keep one schema per status, so the text is typed a string in each handler's result and answered as it is."
	@summary("Close an ask you opened")
	@doc("Close an ask you opened that no longer needs the person: you settled it another way, or it no longer applies.")
	@operationId("close_ask")
	@route("/closes")
	@put
	@added(Revisions.r4)
	closeAsk(@body close: CloseAskInput): AgentAnswer | AgentNotFound | AgentConflict | AgentUnauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "What search_asks answers is AgentSearch as JSON, or its message alone as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "What search_asks answers is AgentSearch as JSON, or its message alone as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and answered as it is."
	@summary("Search the person's asks")
	@doc("Look up what the person has already said: their decisions, approvals and notes, and the asks still open. Use it before asking something they may have answered, and to pick work back up after your context was compacted. One line per ask.")
	@operationId("search_asks")
	@route("/asks")
	@get
	@added(Revisions.r4)
	searchAsks(
		/** Words to look for, in what was asked and in every reply and note. */
		@query @maxLength(500) query?: string,

		/** Only the asks of this project. */
		@query project?: string,

		/** Only open asks (true), or only closed ones (false). */
		@query open?: boolean,

		@query @minValue(1) @maxValue(50) limit?: int32 = 10,
	): SearchAnswer | AgentUnauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "What read_ask answers is AgentRead as JSON, or its message alone as text, and so is a refusal: its Problem, or its message alone. The emitters keep one schema per status, so the text is typed a string in the handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "What read_ask answers is AgentRead as JSON, or its message alone as text, and so is a refusal: its Problem, or its message alone. The emitters keep one schema per status, so the text is typed a string in the handler's result and answered as it is."
	@summary("Read one ask in full")
	@doc("Read one ask in full: what was asked, every turn since, its notes, and whose move it is.")
	@operationId("read_ask")
	@route("/asks/{askId}")
	@get
	@added(Revisions.r4)
	readAsk(@path askId: string): ReadAnswer | AgentNotFound | AgentUnauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text. The emitters keep one schema per status, so the text is typed a string in each handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text. The emitters keep one schema per status, so the text is typed a string in each handler's result and answered as it is."
	@summary("Brief the person, point by point")
	@doc("Explain something that breaks into several points (findings, options, steps, a list of changes) so the person can reply on each point on its own: ask about one, push back on another, resolve the rest. Use it when they ask you to explain or walk them through something, instead of writing the list in your reply. Give each point a one-line title, which they see folded, and its detail beneath. Points are numbered for you, 1, 2, 3 and on, straight through every section, and their replies come back keyed to those numbers: answer them with answer_briefing. Returns at once as a background task where your client supports it; otherwise waits for their replies.")
	@operationId("send_briefing")
	@route("/briefings")
	@put
	@removed(Revisions.r4)
	sendBriefing(@body briefing: BriefingInput): AgentAnswer | Unprocessable | Unauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text. The emitters keep one schema per status, so the text is typed a string in each handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text. The emitters keep one schema per status, so the text is typed a string in each handler's result and answered as it is."
	@summary("Answer the person, point by point")
	@doc("Answer the person's replies on a briefing: one answer for every point they wrote on without resolving it, and for any other open point you have more to say on. When a point needs drilling into, break it into sub-points, numbered beneath it (3.1, 3.2), which they can reply on in turn. Then get their next replies the same way the briefing brought these. The briefing closes once they resolve every point.")
	@operationId("answer_briefing")
	@route("/briefing-answers")
	@put
	@removed(Revisions.r4)
	answerBriefing(
		@body answers: BriefingAnswerInput,
	): AgentAnswer | NotFound | Conflict | Unprocessable | Unauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "What open_inbox answers is InboxLink as JSON, or its URL alone as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "What open_inbox answers is InboxLink as JSON, or its URL alone as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and answered as it is."
	@summary("Open the person's inbox")
	@doc("Get the address of the person's Loopback inbox. Use it when they ask where their inbox is, or to point them at one ask by its askId. Open the address for them with the system's open command if you can; otherwise give it to them.")
	@operationId("open_inbox")
	@route("/inbox")
	@get
	openInbox(
		/** An ask to open directly. Leave it out for the inbox itself. */
		@query askId?: string,
	): InboxAnswer | Unauthorized;

	@summary("Upload an image for a review")
	@doc("Get a one-time URL for uploading an image, such as a screenshot, to show in request_review. Run the command it returns with the file's path, then put the uploadId in an image block. The URL expires after fifteen minutes.")
	@operationId("create_image_upload")
	@route("/uploads")
	@sharedRoute
	@post
	@removed(Revisions.r4)
	createImageUpload(@body request: UploadRequest): {
		@statusCode statusCode: 201;
		@body body: UploadTicket;
	} | Unauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "An upload's ticket is UploadTicket as JSON, or its command and expiry as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "An upload's ticket is UploadTicket as JSON, or its command and expiry as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and answered as it is."
	@summary("Upload an image or a video for an ask")
	@doc("Get a one-time URL to upload an image or a video to show in an ask: a screenshot, a design export, a screen recording. It answers with the command that uploads the file, and the uploadId to put in an image or video block.")
	@operationId("create_upload")
	@route("/uploads")
	@sharedRoute
	@post
	@added(Revisions.r4)
	createUpload(@body request: UploadRequest): UploadAnswer | AgentUnauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "A hook's refusal is its Problem as JSON over HTTP, or its message alone as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "A hook's refusal is its Problem as JSON over HTTP, or its message alone as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and answered as it is."
	@summary("Plan-mode hook")
	@doc("For the Loopback plugin's plan-mode hook. Agents show plans with request_review.")
	@operationId("review_plan")
	@route("/plans")
	@put
	@added(Revisions.r4)
	reviewPlan(@body plan: PlanReviewInput): AgentText | AgentUnprocessable | AgentUnauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "A hook's refusal is its Problem as JSON over HTTP, or its message alone as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "A hook's refusal is its Problem as JSON over HTTP, or its message alone as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and answered as it is."
	@summary("Permission hook")
	@doc("For the Loopback plugin's permission hook. Agents ask with ask_question.")
	@operationId("ask_permission")
	@route("/permissions")
	@put
	@added(Revisions.r4)
	askPermission(
		@body permission: PermissionInput,
	): AgentText | AgentUnprocessable | AgentUnauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "A hook's refusal is its Problem as JSON over HTTP, or its message alone as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "A hook's refusal is its Problem as JSON over HTTP, or its message alone as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and answered as it is."
	@summary("Terminal hook")
	@doc("For the Loopback plugin's hooks only: closes their asks once Claude Code's own prompt answered first. Agents close asks with close_ask.")
	@operationId("terminal_answered")
	@route("/terminal")
	@put
	@added(Revisions.r4)
	terminalAnswered(
		@body answered: TerminalAnsweredInput,
	): AgentText | AgentUnprocessable | AgentUnauthorized;
}
