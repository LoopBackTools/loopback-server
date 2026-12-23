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
 * An agent asks over MCP; a person answers through this API, usually from the web inbox. Live
 * updates arrive over the WebSocket at `/api/v1/events`, which sends a `SnapshotEvent`, a
 * `VersionEvent`, and then `AskEvent`s.
 *
 * Every response names the revision of this contract it answers in, `Loopback-Revision`, and the code
 * that answered, `Loopback-Build`, when the deploy it is from was made. A client names the revision it
 * writes in `Loopback-Revision` on its requests. A server answers it in that revision while it still
 * serves it, as each revision only adds to the one before, and refuses any other with `409` and the
 * code `reload`, as it does a page from newer code after a rollback. A client that names none is
 * answered in the latest. The event socket names the build too (`VersionEvent`), and
 * `GET /api/v1/version` answers both to anyone.
 */
@versioned(Revisions)
@service(#{ title: "Loopback" })
@server("/api/v1", "Loopback API")
namespace Loopback;

/**
 * The contract's revisions, oldest first. Change the shape of any message and declare it here as a
 * new revision, marking what changed with `@added`, `@removed`, `@renamedFrom` or `@typeChangedFrom`:
 * every part of a deployment names the revision it writes. A new revision only adds to the ones still
 * served, so an app installed on an older one works on, and a test refuses anything more.
 * Never edit a revision that has shipped; `revisions/` holds each one frozen, and a test fails when
 * the contract no longer emits it unchanged. See docs/versioned-messages.md.
 */
enum Revisions {
	/**
	 * The first revision, numbered 4 after three from before launch that nothing reads any more.
	 * Released in 0.8.0.
	 */
	r4: "4",

	/**
	 * The plugin closes one permission prompt's ask as soon as the harness's own prompt answers it
	 * (`terminal_answered`'s `prompt`, naming the prompt's `promptId`). Released in 0.8.3.
	 */
	r5: "5",

	/**
	 * A permission prompt names the client whose plugin's hook asks (`ask_permission`'s `client`): one
	 * whose hook makes one call can also be answered in its own terminal, and is denied when nobody
	 * answers in time. A turn's end says who reads its answer (`terminal_answered`'s
	 * `reply`). A person's settings hold each client's approvals (`/settings`), and the version answer
	 * names the server's release and commit. Released in 0.8.5.
	 */
	r6: "6",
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
	action,

	/**
	 * Something the person would want to know, which needs no answer, only their reading it: they read
	 * it, or ask something back about it, and may read it while the agent answers.
	 */
	update,
}

/** Where an ask stands. While it is open, it is either the person's move or the agent's. */
enum AskStatus {
	awaiting_human,
	awaiting_agent,
	closed,
}

/** What an agent may upload to show in an ask: an image up to 10 MB, or a video up to 50 MB. */
union UploadType {
	png: "image/png",
	jpeg: "image/jpeg",
	webp: "image/webp",
	gif: "image/gif",
	mp4: "video/mp4",
	webm: "video/webm",
}

/**
 * Who closed an ask without the person's reply: its agent (`close_ask`), the hooks job, when nothing
 * waited on a hook's ask for an hour (`expiry`), or the harness's own prompt, which answered a hook's
 * ask first (`terminal`, through `terminal_answered`). Only the server records the last two.
 */
union CloseOrigin {
	agent: "agent",
	expiry: "expiry",
	terminal: "terminal",
}

/**
 * The mode the agent works in once the person approves its plan: asking before each edit and
 * command, as by default; accepting edits; or deciding for itself, as `auto` does.
 */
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
	filename?: string;
}

/** Source code, shown highlighted. */
model CodeBlock {
	type: "code";
	@minLength(1) code: string;

	/** A language name the highlighter knows, such as `ts` or `python`. */
	language?: string;

	filename?: string;

	/** The file's line the excerpt starts at, so notes name the file's lines. */
	@minValue(1) startLine?: int32;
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
	@minValueExclusive(0) width?: float64;

	@minValueExclusive(0) height?: float64;

	/**
	 * Parts of the image worth naming, so a note on a spot comes back naming the part. They need the
	 * block's width and height.
	 */
	@maxItems(200) regions?: Region[];
}

/**
 * A named part of an image, within its block's width and height. A spot inside several regions
 * belongs to the smallest.
 */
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
model VideoBlock {
	type: "video";
	@minLength(1) uploadId: string;
	caption?: string;
}

/**
 * A Mermaid diagram, as its source, which the inbox draws. A note on a node names its id. In a review
 * the person can edit it, and their edits come back as its new source.
 */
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
	video: VideoBlock,
	diagram: DiagramBlock,
}

/** A choice offered with a question. */
model Choice {
	@minLength(1) @maxLength(80) label: string;
	description?: string;

	/** An uploadId from `create_upload`, for a picture choice. */
	image?: string;
}

/** One question, with the choices it offers. */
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

// --- what agents send -----------------------------------------------------------------------------

/**
 * Questions for the person, answered together. They may always answer in their own words. All of it
 * together may be at most 256 KiB.
 */
model QuestionInput {
	/** Your questions, in the same shape as Claude Code's AskUserQuestion. */
	@minItems(1) @maxItems(6) questions: Question[];

	/** Background for every question, as markdown. */
	context?: string;

	/** What you can't carry on with until they answer, if anything is. */
	@maxLength(200) blocking?: string;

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

	/** What you can't carry on with until they answer, if anything is. */
	@maxLength(200) blocking?: string;

	@minLength(1) project: string;
}

/**
 * Something only the person can do, outside the inbox, put to them as an instruction. All of it
 * together may be at most 256 KiB.
 */
model ActionInput {
	/** What to do, as an instruction, such as "Add STRIPE_KEY to the Loopback vault". */
	@minLength(1) @maxLength(200) title: string;

	/** How, as markdown. Have them put a secret where you can read it (a password manager, an env file), not in their reply. */
	steps?: string;

	/** What you can't carry on with until they answer, if anything is. */
	@maxLength(200) blocking?: string;

	@minLength(1) project: string;
}

/**
 * Something the person would want to know, which needs no answer: progress on long work, that you
 * have finished, something they would want to know while away. All of it together may be at most
 * 256 KiB.
 */
model UpdateInput {
	/** The update in one line. */
	@minLength(1) @maxLength(200) title: string;

	/** More, as markdown. In a live checklist, a short detail after ` · ` sits at the item's right, as `- [x] Deploy · 12 min`. */
	body?: string;

	/** Anything to show beside it, in order. */
	content?: Block[];

	@minLength(1) project: string;
}

/** Your move on one open note: exactly one of `done` or `reply`. */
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

	/** For a question, a review or an update: your move on each open note. Each note they leave with you needs one. */
	notes?: NoteMove[];
}

/** An ask you opened that no longer needs the person, and why. */
model CloseAskInput {
	@minLength(1) askId: string;

	/** Why it no longer needs them. They see it. */
	@minLength(1) @maxLength(200) reason: string;
}

/**
 * The plan the agent would leave plan mode with, as the Loopback plugin's hook passes it on. A
 * session's plan reviews are one thread: a changed plan is the open review's next round.
 */
model PlanReviewInput {
	/** The version of the plugin's calls. */
	v?: int32;

	/** The prompt's id, the same in every try of it. */
	@minLength(16) @maxLength(64) promptId?: string;

	/** `${tool_input.plan}` */
	@minLength(1) plan: string;

	/** `${tool_input.planFilePath}` */
	@minLength(1) planFile: string;

	/** `${session_id}` */
	@minLength(1) session: string;

	/** `${agent_id}`: the subagent it is from; empty for the main agent. */
	agent?: string;

	/** `${cwd}`: its last part names the project of a session given none (`session_project`). */
	@minLength(1) cwd: string;
}

/**
 * The hook event a permission prompt is put to the person from: `PermissionRequest`, as
 * the harness's own prompt shows in the terminal, or `PreToolUse`, before the harness's own check,
 * where no prompt shows and the hook's decision is the call's.
 */
union PermissionEvent {
	"PermissionRequest",
	"PreToolUse",
}

/**
 * A tool call the harness asks permission for, as the Loopback plugin's hook passes it on. The same
 * call from either event is one prompt: a call from `PreToolUse`, then from `PermissionRequest`,
 * rejoins the one ask.
 */
model PermissionInput {
	/** The version of the plugin's calls. */
	v?: int32;

	/** The prompt's id, the same in every try of it. */
	@minLength(16) @maxLength(64) promptId?: string;

	/** `${tool_name}` */
	@minLength(1) tool: string;

	/** `${tool_input}`: the tool's input as JSON. */
	input: string;

	/** `${session_id}` */
	@minLength(1) session: string;

	/** `${agent_id}`: the subagent it is from; empty for the main agent. */
	agent?: string;

	/** `${cwd}`: its last part names the project of a session given none (`session_project`), and a path in the call is shown from it. The same call from another directory asks afresh. */
	@minLength(1) cwd: string;

	/** `${hook_event_name}`: the event the hook runs on, whose shape its decision takes. `PermissionRequest` when absent. */
	event?: PermissionEvent;

	/** The client whose plugin's hook asks, by the name the server has a profile for: `"codex"` from the Codex plugin's. The Claude Code plugin's when absent, as the released one names none. A name the server has no profile for is refused (`plugin.client_unsupported`). A client whose hook makes one call has it held for the person, with a box in its own terminal beside it where its client can answer one, and denied when nobody answers in time, so nothing runs and the agent may ask again, as a call that is made again is denied when its wait runs out. */
	@added(Revisions.r6)
	@minLength(1)
	@maxLength(64)
	client?: string;
}

/**
 * A tool call the harness's auto mode blocked, as the Loopback plugin's hook passes it on: the
 * person is told of it in an update, and the same block again, while that update is unread, is
 * told once. `PermissionInput`'s fields but `cwd`, whose doc is its own, as nothing here asks, and
 * `event`, as no hook event but PermissionDenied calls it, then why the classifier blocked it, such
 * as `[Destructive or Unwanted Actions]`, which may be empty.
 */
model PermissionDeniedInput {
	...OmitProperties<PermissionInput, "cwd" | "event" | "promptId" | "client">;

	/** `${cwd}`: its last part names the project of a session given none (`session_project`). */
	@minLength(1) cwd: string;

	/** `${reason}` */
	reason: string;
}

/**
 * What the harness's own prompt answered before the Loopback plugin's hooks did, as they pass it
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
 * - `prompt`: the harness's own prompt answered the permission prompt `promptId` names, of the agent
 *   `agent` names (none for the main agent) in that session, so its ask closes "Answered in the
 *   terminal." at once, without waiting for the turn to end, and the prompt is over: a try of it
 *   after opens nothing. Only an ask of the caller's own session and agent can match, so a prompt
 *   of another closes nothing.
 */
model TerminalAnsweredInput {
	/** The version of the plugin's calls. */
	v?: int32;

	/** `"plan"` on PostToolUse for ExitPlanMode; `"turn"` on Stop; `"subagent_turn"` on SubagentStop, StopFailure and TeammateIdle; `"prompt"` as the harness's own prompt is answered. */
	@typeChangedFrom(Revisions.r5, "plan" | "turn" | "subagent_turn")
	event: "plan" | "turn" | "subagent_turn" | "prompt";

	/** `${session_id}` */
	@minLength(1) session: string;

	/** For a plan, a subagent's turn or a prompt: `${agent_id}`, empty for the main agent. */
	agent?: string;

	/** For a plan: `${tool_response.plan}`. */
	plan?: string;

	/** For a prompt: the id the plugin gave it, as its calls of `ask_permission` named it. */
	@added(Revisions.r5)
	@minLength(16)
	@maxLength(64)
	promptId?: string;

	/** Who reads the answer. `"none"`: a hook, as its own output, answered exactly `{}` whatever came of the call, a refusal or a failure among them, which the server logs. `"status"`: the plugin's own code, told whether the caller's new asks are taken, `{ "v": 1, "refused": null }` or the refusal, as a call naming `v` is. Absent: a call naming `v` is told so, and one naming none is answered nothing. */
	@added(Revisions.r6) reply?: "none" | "status";
}

/**
 * The project of a session's hook asks, as the Loopback plugin's mod works it out once, from where
 * the session started. A hook's call names only its working directory, which moves with the agent's
 * shell, and a subagent's worktree has its own, so each hook ask of the session is named by the
 * latest project given for it instead, and by its working directory's last part while none is. A
 * project given more than 30 days ago may be forgotten.
 */
model SessionProjectInput {
	/** The version of the plugin's calls. */
	v?: int32;

	/** `${session_id}` */
	@minLength(1) session: string;

	/** The session's project, worked out by the plugin from where the session started. */
	@minLength(1) project: string;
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

/** What kind of feedback a report is. */
union FeedbackType {
	"bug",
	"friction",
	"feature",
	"docs",
	"praise",
	"other",
}

/** How much the problem a report is about got in the way. */
union FeedbackImpact {
	"blocked",
	"worked_around",
	"friction",
	"none",
}

/**
 * An agent's report of a problem with Loopback, for the Loopback team: the fields of Cloudflare's
 * `submit_feedback`, with their names, kinds and limits, so a report reads the same wherever it
 * lands. It names no one: who sent it is the caller the gate let in, never the report's to say.
 */
model FeedbackInput {
	/** The feedback, in plain words. */
	@minLength(1)
	@maxLength(32000)
	message: string;

	/** What kind of feedback this is. */
	type: FeedbackType;

	/** Only with type "other": a 1-3 word label for the kind of feedback, e.g. "billing", "account access". */
	@maxLength(40)
	@pattern("^\\S+(?:\\s+\\S+){0,2}$")
	other_type?: string;

	/** How much the problem got in the way. */
	impact: FeedbackImpact;

	/** The part of Loopback it is about, e.g. "inbox", "agent-tools", "plugin", "self-host", "hosted", "api". */
	@maxLength(64)
	product?: string;

	/** The tool of this server the feedback is about, e.g. "ask_question". */
	@maxLength(128)
	tool?: string;

	/** The specific operation or step being attempted. */
	@maxLength(2000)
	task?: string;

	/** The broader outcome or goal behind the task, in general terms without project or company details (the "why", not just the failing step or workaround). */
	@maxLength(2000)
	intent?: string;

	/** What should have happened. */
	@maxLength(2000)
	expected?: string;

	/** What happened instead. */
	@maxLength(2000)
	actual?: string;
}

/**
 * A report sent on: its submission id, the feedback service's own when it names one, and what the
 * agent does now, in words.
 */
model FeedbackReceipt {
	/** The report's id, for the person to quote to the Loopback team. */
	submission_id: string;

	/** That it was sent, its id, and that the agent tells the person so at the next natural break. */
	message: string;
}

// --- what people send -----------------------------------------------------------------------------

/**
 * Answers to a question ask, one for each of its questions, given together. Every question needs a
 * choice or words of their own. Notes and replies on notes already made may go with them, as with an
 * approval: the agent reads them, and owes no move, as the question is closed with every note done.
 */
model Answered {
	outcome: "answered";

	/** The version of the ask answered. An answer to an older one is refused with 409 `ask.changed`. */
	@minValue(1) version: int32;

	/** One answer for each question. */
	@minItems(1) @maxItems(6) answers: QuestionAnswer[];

	/** A word on the answers as a whole. */
	comment?: string;

	notes?: NewNote[];
	replies?: NoteReply[];
}

/** The answer to one question: the choices picked, words of their own, or both. */
model QuestionAnswer {
	/** The question's header, or its number, counting from 1, when it has none. */
	@minLength(1) question: string;

	/** The labels of the choices picked. */
	selected: string[];

	text?: string;
}

/**
 * A review approved, with a comment, notes, replies on notes already made and the diagrams they edited,
 * if they like. The agent reads them, and owes no move: the review is closed, with every note done.
 */
model Approved {
	outcome: "approved";

	/** The version of the review approved: its round. One on an older version is refused with 409 `ask.changed`. */
	@minValue(1) version: int32;

	/** A word on the review as a whole. */
	comment?: string;

	notes?: NewNote[];
	replies?: NoteReply[];

	/** The diagrams they edited, each as they left it: approved as edited. */
	diagrams?: EditedDiagram[];

	/**
	 * For a plan only: the mode the agent works in from here on, which the plan-mode hook sets for
	 * the session. Left out, it works as it did before plan mode.
	 */
	mode?: PermissionMode;
}

/**
 * A review sent back: a comment on the whole, new notes, replies on notes already made, or edited
 * diagrams, at least one of the four. The move is the agent's then: its next round, and a move on
 * every note with it.
 */
model ChangesRequested {
	outcome: "changes_requested";

	/** The version of the review sent back: its round. One on an older version is refused with 409 `ask.changed`. */
	@minValue(1) version: int32;

	/** A word on the review as a whole. */
	comment?: string;

	notes?: NewNote[];
	replies?: NoteReply[];

	/** The diagrams they edited, each as they left it. */
	diagrams?: EditedDiagram[];
}

/**
 * A diagram of a review or an update as it was left: the edits, made on its drawing or in its source,
 * as its whole Mermaid source. Where each box of a box-and-arrow diagram is, is in the source's front
 * matter, under `positions`.
 */
model EditedDiagram {
	/**
	 * The diagram's block, counting from 1, in the version the reply is on: a diagram block, or, with
	 * `fence`, the markdown block that fences it.
	 */
	block: BlockNumber;

	/**
	 * For a diagram fenced in a markdown block, such as a plan's: which of the block's Mermaid fences,
	 * counting from 1 in the order they are written (`mermaidFences`). `source` is then that fence's
	 * body, without its fence lines.
	 */
	@minValue(1) fence?: int32;

	@minLength(1) source: string;
}

/**
 * A note the person leaves on one part of what an ask shows: a review, an update or a question. The
 * server numbers notes `n1`, `n2`, … within the ask, in the order they arrive, and folds where each
 * stands from the thread.
 */
model NewNote {
	on: Anchor | TurnAnchor;
	@minLength(1) text: string;
}

/**
 * What a note is on, when it is on what the agent said in the ask's thread: the whole of one of its
 * messages, or a `quote` of it.
 */
model TurnAnchor {
	/** The agent's turn with the message: which entry of the thread it is, counting from 1. */
	@minValue(1) turn: int32;

	/** The words selected, exactly as shown. */
	@minLength(1) @maxLength(1000) quote?: string;
}

/**
 * The person on a note already made: words, resolved, or both. Words on a done note reopen it, but in
 * a reply that closes the ask with every note done: an approval, a read or an answer.
 */
model NoteReply {
	/** The note, such as `n2`. */
	@minLength(1) note: string;

	text?: string;

	/** Whether they are done with the note. */
	resolved?: boolean;
}

/** A block of what is shown, counting from 1. */
@minValue(1)
scalar BlockNumber extends int32;

/**
 * What a note is on: one block of the version the note is on, and the part of it pointed at, or one
 * field of what the ask shows beside its blocks. Text notes carry `quote`, line notes `lines`, and
 * image notes `point`, plus `region` when the spot falls in one. A note on the whole block carries
 * none of them.
 */
model Anchor {
	/**
	 * The block, counting from 1, in the version the note is on; or a field of the ask there, which a
	 * note is on whole or by a `quote` of it: a review's `title` or `summary`, an update's `title` or
	 * `body`, or a question's `context`.
	 */
	block: BlockNumber | "title" | "summary" | "body" | "context";

	/** The words selected, exactly as shown. */
	@minLength(1) @maxLength(1000) quote?: string;

	/**
	 * Lines of a code block, a diff or a diagram's source, as the block numbers them; a diagram's in the
	 * reply's edited source when the reply edits that diagram.
	 */
	lines?: LineRange;

	/** A region's id, or a diagram node's id, one the reply's edits add included. */
	@minLength(1) @maxLength(100) region?: string;

	/** A spot on an image or a frame of video. */
	point?: Spot;

	/** Seconds into a video. */
	@minValue(0) time?: float64;
}

/**
 * Lines of a code block, a diff or a diagram's source, as the block numbers them, from `start` to
 * `end`. In a diff of several files, each numbers its own lines, so a note names the file they are in.
 */
model LineRange {
	@minValue(1) start: int32;
	@minValue(1) end: int32;

	/** For a diff: the old file's lines or the new file's. The new, when left out. */
	side?: "old" | "new";

	/** For a diff of several files: the path of the file the lines are in, as the diff names it. */
	@minLength(1) @maxLength(1000) file?: string;
}

/** A spot on an image or a frame of video, as fractions of its width and height. */
model Spot {
	@minValue(0) @maxValue(1) x: float64;
	@minValue(0) @maxValue(1) y: float64;
}

/**
 * An action done, with a note if they have something to tell the agent. The agent owes no move: the
 * action is closed.
 */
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
model CantDo {
	outcome: "cant_do";

	/** The version of the action they can't do. One on an older version is refused with 409 `ask.changed`. */
	@minValue(1) version: int32;

	/** Why they can't. */
	@minLength(1) reason: string;
}

/**
 * An update read, with a comment, notes and replies on notes already made if they like. The agent
 * owes no move: the update is closed, with every note done, and only a task following it, as a client
 * with Tasks follows `send_update`, hears of it. A comment, notes or replies on an update no agent
 * follows are refused with 422 `reply.invalid`. It may be given on the agent's move too, as a
 * dismissal may: after a question back, it closes the update, and the answer the agent owed is refused
 * as on any update read.
 */
model Read {
	outcome: "read";

	/** The version of the update read. One on an older version is refused with 409 `ask.changed`. */
	@minValue(1) version: int32;

	/** What they have to say to it, heard as the read is. */
	comment?: string;

	notes?: NewNote[];
	replies?: NoteReply[];

	/** The update's diagrams they edited, each as they left it. */
	diagrams?: EditedDiagram[];
}

/**
 * A question asked back before deciding: words, new notes, replies on notes already made, or edited
 * diagrams, at least one of the four. Notes and replies are on a review, an update or a question, and
 * diagrams on a review or an update, as a request for changes or a read carries them, and name the
 * version they are on.
 * The ask stays open until the agent answers, and moves on every note with it.
 */
model FollowUp {
	outcome: "follow_up";

	/** What they ask, in words. Left out when their notes or replies say it. */
	@minLength(1) question?: string;

	/**
	 * The version of the ask the notes, replies and diagrams are on: a review's round. Required with
	 * them. One on an older version is refused with 409 `ask.changed`.
	 */
	@minValue(1) version?: int32;

	notes?: NewNote[];
	replies?: NoteReply[];

	/** The diagrams they edited, each as they left it. */
	diagrams?: EditedDiagram[];
}

/** Declined without an answer. */
model Dismissed {
	outcome: "dismissed";
}

/**
 * What a person replies. A `follow_up` hands the move to the agent, and so do a `changes_requested`
 * and a `cant_do`. Every other reply closes the ask.
 */
union Reply {
	answered: Answered,
	approved: Approved,
	changes_requested: ChangesRequested,
	done: Done,
	cant_do: CantDo,
	read: Read,
	follow_up: FollowUp,
	dismissed: Dismissed,
}

// --- asks -----------------------------------------------------------------------------------------

/** Questions as they are shown to the person, answered together. */
model QuestionPrompt {
	questions: Question[];
	context?: string;
}

/** A review as it is shown to the person. */
model ReviewPrompt {
	title: string;
	content: Block[];
	summary?: string;
}

/** An action as it is shown to the person: what to do, and how. */
model ActionPrompt {
	title: string;
	steps?: string;
}

/** An update as it is shown to the person: its line, and anything more it says or shows. */
model UpdatePrompt {
	title: string;
	body?: string;
	content?: Block[];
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
model RevisedQuestion {
	kind: "question";
	@minValue(1) version: int32;
	prompt: QuestionPrompt;
}

/** A review as it stood at one of its versions. */
model RevisedReview {
	kind: "review";
	@minValue(1) version: int32;
	prompt: ReviewPrompt;
}

/** An action as it stood at one of its versions. */
model RevisedAction {
	kind: "action";
	@minValue(1) version: int32;
	prompt: ActionPrompt;
}

/** An update as it stood at one of its versions. */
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
union Revised {
	question: RevisedQuestion,
	review: RevisedReview,
	action: RevisedAction,
	update: RevisedUpdate,
}

/**
 * A move the agent made: an answer to what the person asked back, a change to what the ask shows, a
 * move on its notes, or a close.
 */
model AgentEntry {
	author: "agent";

	/** What the agent said: its answer to what they asked, or what changed, as markdown. */
	message?: string;

	/** The agent's move on each note it moved on: done, or a reply. */
	notes?: NoteMove[];

	// When the move changed what the ask shows: the version this move replaced (see `Revised`).
	replaced?: Revised;

	/**
	 * Why the ask closed, when this move closed it: the agent's reason, or for a hook's ask closed
	 * with no one's decision, "Expired: nothing waited on it for an hour.", "Approved in the
	 * terminal." or "Closed when the agent's turn ended.". Who closed it is `origin`'s to say: an
	 * agent may word its reason as it likes.
	 */
	closed?: string;

	/** Who closed the ask, when this move closed it. */
	origin?: CloseOrigin;

	at: utcDateTime;
}

/** One turn in an ask's thread after it was opened. */
union Entry {
	human: HumanEntry,
	agent: AgentEntry,
}

/** Who an ask is shared with, beyond the person who asked. */
model Audience {
	/** Everyone in the workspace. */
	workspace: boolean;

	/** The ids of the groups it is shared with, each once, at most a hundred. */
	@maxItems(100) groups: string[];

	/**
	 * The ids of the people it is shared with, each once, at most a hundred. The owner is never one.
	 * Left out, it is shared with no one person.
	 */
	@maxItems(100) people?: PersonId[];

	/** Whether the people it is shared with may give a final answer, not only ask back. */
	canDecide: boolean;
}

/**
 * What the person reading an ask may do with it, as the server holds every move to it: its owner
 * anything; someone it is shared with see it and ask back, and give a final answer only when its
 * audience says `canDecide`, never dismiss or share it. An ask a hook opened, a permission prompt
 * or a plan's review, they may only see. No one, its owner included, may ask back on an update no
 * agent follows, as one telling of a call auto mode blocked. A front end offers each move by it.
 */
model Permissions {
	see: boolean;

	/** Ask a question before deciding. */
	askBack: boolean;

	/** Give a final answer. */
	decide: boolean;

	dismiss: boolean;

	/** Change who the ask is shared with. */
	share: boolean;
}

/** What a person is in a workspace. */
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
	@minValue(1) version: int32;

	/** What the agent can't carry on with until the person answers, when it said. */
	blocking?: string;

	/** Whether an agent is following this ask right now: waiting on its call, or polling it as a background task. */
	waiting: boolean;

	/**
	 * Until when `waiting` holds, when nothing will say it no longer does: an agent waiting with no
	 * connection open on the ask, as a store that restarted reads one, or as an older edge's poll
	 * leaves one. A front end shows no agent waiting from then on. Absent while the agent's connection
	 * is open, or none waits: a change says when that ends.
	 */
	waitingUntil?: utcDateTime;

	project?: string;

	/** The MCP client that asked, such as `claude-code 2.1.0`. */
	client?: string;

	/** Whose agent asked: the person its credential belongs to. */
	raisedBy: Actor;

	/** The person whose store holds the ask: the person whose agent raised it. */
	owner: string;

	/**
	 * Who the asker shares it with beyond themselves: no one, as an ask opens, is no workspace and no
	 * groups.
	 */
	audience: Audience;

	/**
	 * What the person reading the ask may do with it, by whose it is and its audience: each reader's
	 * own, as their marks are, so the owner and someone it is shared with read it differently.
	 */
	permissions: Permissions;

	/** Every turn after the ask was opened, oldest first. */
	thread: Entry[];

	createdAt: utcDateTime;
	updatedAt: utcDateTime;
	closedAt?: utcDateTime;

	/**
	 * Until when the person reading the ask snoozed it: the inbox hides it until then, and the agent
	 * still waits. Each person's own, so it shows only to them, and only while the ask is open.
	 */
	snoozedUntil?: utcDateTime;

	/**
	 * When the person reading the ask archived it: it is left out of their inbox's closed asks, the
	 * snapshot's and every page after, and can still be read. A search finds it among the person's
	 * own asks. Each person's own, so it shows only to them.
	 */
	archivedAt?: utcDateTime;
}

/**
 * The tool call a permission prompt is about, as the Loopback plugin's hook passed it on: drawn by
 * the inbox, worded by the server in the question.
 */
model PermissionRequest {
	tool: string;

	/** The tool's input as the harness passed it: compact JSON, whole. */
	input: string;

	cwd: string;

	/**
	 * The hook event that put it to the person. `PreToolUse`: before the harness's own check, so no
	 * prompt of its own shows in the terminal while it waits, and the person's answer here is
	 * the call's. `PermissionRequest`, or absent where the hook named none: as the harness's own
	 * prompt shows in the terminal, which may answer first.
	 */
	event?: PermissionEvent;
}

/** A question an agent asked. */
model QuestionAsk {
	kind: "question";
	prompt: QuestionPrompt;

	/** When the permission hook opened it. */
	permission?: PermissionRequest;

	...AskCommon;
}

/** Work an agent put up for review. */
model ReviewAsk {
	kind: "review";
	prompt: ReviewPrompt;

	/**
	 * Whether it is a plan the agent's plan mode put to the person, through the Loopback plugin's
	 * hook: its approval may choose the mode the agent works in next (`Approved.mode`).
	 */
	plan: boolean;

	...AskCommon;
}

/** Something an agent asked the person to do, outside the inbox. */
model ActionAsk {
	kind: "action";
	prompt: ActionPrompt;
	...AskCommon;
}

/** Something an agent told the person, which needs no answer but their reading it. */
model UpdateAsk {
	kind: "update";
	prompt: UpdatePrompt;

	/**
	 * Whether it tells the person of a tool call the harness's auto mode blocked, from the Loopback
	 * plugin's auto-mode hook. No agent follows it, and it opens while the person's asks are paused,
	 * so a deployment that counts the asks agents open leaves it out. Left out, it doesn't.
	 */
	blocked?: boolean;

	...AskCommon;
}

/** Something an agent needs from a person: a short thread that ends with a reply. */
union Ask {
	question: QuestionAsk,
	review: ReviewAsk,
	action: ActionAsk,
	update: UpdateAsk,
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
model AgentText {
	@header contentType: "text/plain";
	@body text: string;
}

/**
 * What a call that waits for the person answers: the reply and what it means, as JSON over HTTP, or
 * what it means alone, as text, to an MCP client.
 */
union AgentAnswer {
	reply: AgentReply,
	text: AgentText,
}

/** What `search_asks` answers over HTTP: the asks found, and the same in words. */
model AgentSearch {
	/** The asks found, the newest first, by when each last changed. */
	asks: Ask[];

	/** The asks found, one line each, as an MCP client is answered. */
	message: string;
}

/** What `search_asks` answers: the asks as JSON over HTTP, or one line each as text to an MCP client. */
union SearchAnswer {
	found: AgentSearch,
	text: AgentText,
}

/** What `read_ask` answers over HTTP: the ask, and the whole of it in words. */
model AgentRead {
	ask: Ask;

	/**
	 * The review's diagrams as people are editing them now, in the thread's room, before a reply
	 * carries them: each whose working source differs from the version's, or from what they last
	 * sent of it on this version. Left out when none does.
	 */
	working?: WorkingDiagram[];

	/** The ask in full, in plain text, as an MCP client is answered. */
	message: string;
}

/**
 * A diagram of a review as people are editing it now: its working source in the thread's room, at the
 * room's revision of it. Not a reply: it may change, or go, before one is sent.
 */
model WorkingDiagram {
	/** The diagram's block, counting from 1, in the version the ask is at. */
	block: BlockNumber;

	/** The room's revision of the source: how many edits it has ordered on this version. */
	@minValue(1) rev: int32;

	/** The whole working source, `positions` included. */
	@minLength(1) source: string;
}

/** What `read_ask` answers: the ask as JSON over HTTP, or in full as text to an MCP client. */
union ReadAnswer {
	read: AgentRead,
	text: AgentText,
}

/** An upload ticket as JSON over HTTP. */
model UploadTicketReply {
	@statusCode statusCode: 201;
	@body body: UploadTicket;
}

/** An upload ticket as text, for an MCP client: the upload id, the command to run, and the expiry. */
model UploadTicketText {
	@statusCode statusCode: 201;
	@header contentType: "text/plain";
	@body text: string;
}

/** What `create_upload` answers: the ticket as JSON over HTTP, or in a few lines of text to an MCP client. */
union UploadAnswer {
	ticket: UploadTicketReply,
	text: UploadTicketText,
}

// A refusal as an MCP client reads it: the problem's `message` alone, as text, which the tool's result
// marks an error. Over HTTP the same refusal is its `Problem`, as JSON. Undocumented, as the other
// refusals are, so each operation's own description says when it answers it.
@error
model RefusalText<Status> {
	@statusCode statusCode: Status;
	@header contentType: "text/plain";
	@body text: string;
}

// What an agent's call is refused with: the problem as JSON over HTTP, or AgentRefusal's JSON as text
// to an MCP client, as `AgentAnswer` answers `text`. Not doc comments: a union's doc would describe
// each of its responses.
union AgentNotFound {
	NotFound,
	RefusalText<404>,
}

union AgentConflict {
	Conflict,
	RefusalText<409>,
}

union AgentUnprocessable {
	Unprocessable,
	RefusalText<422>,
}

// What an agent's call is refused with when its credential doesn't let it in, at the edge, or when
// its person's own store can no longer be reached, as their removal from the workspace, or its
// erasure, is under way: the problem as JSON over HTTP, and AgentRefusal's JSON as text to an MCP
// client.
union AgentUnauthorized {
	Unauthorized,
	RefusalText<401>,
}

// What `submit_feedback` is refused with when the feedback service says there is too much feedback,
// from this caller or from everyone, and when it doesn't take the report or can't be reached: the
// problem as JSON over HTTP, and its message alone as text to an MCP client.
union AgentTooMany {
	TooManyRequests,
	RefusalText<429>,
}

union AgentBadGateway {
	BadGateway,
	RefusalText<502>,
}

/**
 * The address of the person's inbox: `InboxLink` as JSON over HTTP, or the URL alone as text to an
 * MCP client.
 */
union InboxAnswer {
	link: InboxLink,
	text: AgentText,
}

/** How long the person snoozes an ask for. */
model Snooze {
	/** When the inbox shows the ask again: a time in the future. */
	until: utcDateTime;
}

/**
 * The newest open asks and the most recently closed the caller hasn't archived, fifty of each, and
 * where each list carries on. Each ask carries the caller's own `snoozedUntil`, `archivedAt` and
 * `permissions`. A cursor reads `<at>_<id>`: `at` is when the ask was created (open) or closed (closed), in ms since
 * the epoch, then its id; `<at>_` alone means "before this moment".
 */
model Snapshot {
	open: Ask[];
	recent: Ask[];

	/** Pass as `before`, with `open=true`, for the open asks past these. Absent at the end. */
	nextOpen?: string;

	/** Pass as `before` for the closed asks past these. Absent at the end. */
	nextRecent?: string;
}

/**
 * A page of asks, newest first: of a search, by when each last changed, which for a closed ask is
 * when it closed.
 */
model AskPage {
	items: Ask[];

	/**
	 * Pass as `before` for the next page. Absent on the last page. A page that carries on may hold
	 * fewer asks than `limit`, or none: a search by words reads at most the newest 20,000 asks from
	 * where it starts, and stops there. It is a cursor, as a snapshot's.
	 */
	nextBefore?: string;
}

/**
 * A one-time pass onto the event socket, for a client that cannot send headers there, as a browser
 * cannot. Offer it as the subprotocol `loopback.ticket.<ticket>` alongside `loopback.v1`. It works
 * once, within a minute, and an upgrade the server refuses may have spent it: take a fresh one for
 * each upgrade. The ticket is an opaque string: hand it back as you got it. Only the server reads it.
 */
model EventTicket {
	ticket: string;
	expiresAt: utcDateTime;
}

/**
 * Which of an inbox's two feeds an event ticket opens: `own`, the asks the caller's agents raise,
 * or `workspace`, the asks the workspace's people share with them. An inbox follows both, and
 * merges them.
 */
enum Feed {
	own,
	workspace,
}

/** Who the caller is. */
model Whoami {
	space: string;
	actor: Actor;

	/** The caller's role in the workspace; absent, they are a member. */
	role?: Role;

	/**
	 * The kind of credential that made the call: `person`, the person's own, or `agent`, one of their
	 * agents'. An inbox's sign-in refuses an agent's.
	 */
	credential: "person" | "agent";
}

/** A stored upload. */
model UploadReceipt {
	uploadId: string;
	contentType: UploadType;
	size: int32;
}

// --- event socket frames --------------------------------------------------------------------------

/**
 * Someone's asks, paused until a time, as at a limit their host sets: until then nothing on one can be
 * moved on, by anyone, and each carries on where it was after.
 */
model Paused {
	/** The person whose store holds the asks. */
	owner: string;

	/** When the pause ends by itself. */
	until: utcDateTime;
}

/** The first frame on the event socket, and the state to start from. */
model SnapshotEvent {
	type: "snapshot";
	snapshot: Snapshot;

	/** Whose of the asks the socket follows are paused. Absent when no one's are. */
	paused?: Paused[];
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
model AskRemovedEvent {
	type: "ask.removed";
	askId: string;

	/** The person whose store holds it. */
	owner: string;
}

/**
 * Whether someone's asks are paused changed (`Paused`): the person's own, heard on their own feed, or
 * those of whoever shares asks with them, on the workspace's.
 */
model PausedEvent {
	type: "paused";

	/** The person whose store holds the asks. */
	owner: string;

	/** When the pause ends by itself. Absent when their asks carry on. */
	until?: utcDateTime;
}

/**
 * The code a deployment serves its inbox from: the revision of this contract it answers this client in,
 * and when the deploy of its edge was made, as every answer names them in `Loopback-Revision` and
 * `Loopback-Build`. A page from an older build offers a reload, and one whose revision is no longer
 * served reloads.
 */
model ServerVersion {
	/**
	 * The revision of this contract the server answers this client in: the one the request names, where
	 * the server serves it, and otherwise the latest it writes.
	 */
	revision: int32;

	/** When the deploy was made. Absent where the deployment names no build. */
	build?: utcDateTime;

	/**
	 * The version of `@loopbacktools/server` the deployment runs, as its release names it, so that a
	 * deployment can be told from outside to run the release it should.
	 */
	@added(Revisions.r6) server?: string;

	/** The commit the server was built from, in full, where its build named one. */
	@added(Revisions.r6) commit?: string;
}


/**
 * Which code serves the inbox (`ServerVersion`), as the socket hears it: sent after the snapshot, and
 * again whenever the store meets a later edge than any it has met, as after the edge is deployed,
 * which leaves the socket open. Its build is the latest edge's the store has met, or the store's own
 * while it has met none. An inbox reads the build as it reads an answer's headers, and never goes
 * back on what it heard: the same build again, or an earlier one, says nothing. Its revision is the
 * store's own, which a release moves before the edge, so an inbox never reloads for it: a later one
 * only has it ask the edge (`GET /api/v1/version`), whose answer says whether the page it serves is
 * later.
 */
model VersionEvent {
	type: "version";

	/** The latest revision of this contract the store writes, whichever the client is on. */
	revision: int32;

	/** When the deploy was made. Absent where the deployment names no build. */
	build?: utcDateTime;

	/** Left out of a store's frame: `GET /api/v1/version` says it. */
	@added(Revisions.r6) server?: string;

	/** Left out as `server` is. */
	@added(Revisions.r6) commit?: string;
}

/** A frame on the event socket. */
union ServerEvent {
	snapshot: SnapshotEvent,
	ask: AskEvent,
	removed: AskRemovedEvent,
	paused: PausedEvent,
	version: VersionEvent,
}

// --- changes to an ask ----------------------------------------------------------------------------

/**
 * What every change to an ask carries, whatever its type: what the core hands its host's ask-events
 * port, one change for each thing that happened to the ask, in the order they happened.
 */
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
	 * a hook, whose agent raised the ask, which is its owner; and its owner too, named as their agent
	 * raised it, for an unshare the core made because someone it was shared with by name left the
	 * workspace.
	 */
	actor: Actor;
}

/**
 * An ask opened: a question, a review, an action or an update an agent raised, or a hook's plan or
 * permission prompt. A call that rejoins an ask it, or a retry of it, opened is no change. `ask` is
 * the ask as it opened, as its owner reads it, with no one's marks and its thread empty: every turn
 * after travels as a change of its own.
 */
model OpenedChange {
	type: "opened";

	// Undocumented, as a documented reference to a schema holding a growable union generates a
	// codec that doesn't typecheck: the model's own doc says what it is.
	ask: Ask;

	...ChangeCommon;
}

/**
 * The agent's move made the ask's next version: the `answered` change before it holds the move, and
 * the version it replaced. `ask` is the ask as it now shows, at its new version, as its owner reads
 * it, with no one's marks and its thread empty: every turn travels as a change of its own.
 */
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
model RepliedChange {
	type: "replied";
	entry: HumanEntry;

	...ChangeCommon;
}

/**
 * The person asked a question back before deciding, as the ask's thread keeps it (`entry`): the move
 * is the agent's.
 */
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
model AnsweredChange {
	type: "answered";
	entry: AgentEntry;

	...ChangeCommon;
}

/**
 * Who the ask is shared with changed: the asker set it, or the core took someone it was shared with
 * by name out of it because they left the workspace, an `unshared` of their `u:<id>` alone, made as
 * its owner. `shared` names the principals it now reaches that it didn't, and `unshared` those it no
 * longer reaches. One change of the audience can be both, `shared` first. A change to `canDecide`
 * alone moves no principal, and is `shared` with none. `audience` is the truth from then on, and
 * `principals` only what moved.
 */
model AudienceChange {
	type: "shared" | "unshared";

	/**
	 * Who the ask is shared with now, whole: the workspace, the groups, the people and `canDecide`.
	 */
	audience: Audience;

	/**
	 * The principals it reached or stopped reaching: `w` for the whole workspace, `g:<id>` for a
	 * group, `u:<id>` for a person. None when only `canDecide` changed.
	 */
	principals: string[];

	...ChangeCommon;
}

/**
 * The ask closed: by the person's reply, the `replied` change before it; by the agent, with its
 * reason; by the hooks job, when nothing waited on a hook's ask for an hour; or, for a hook's ask,
 * when the harness's own prompt answered it first (`terminal_answered`).
 */
model ClosedChange {
	type: "closed";

	/** Why it closed (`AgentEntry.closed`); none when the person's reply closed it. */
	reason?: string;

	/** Who closed it (`AgentEntry.origin`); none when the person's reply closed it. */
	origin?: CloseOrigin;

	...ChangeCommon;
}

/** One change to an ask, as the core hands it to its host's ask-events port. */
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

/**
 * Every reason the server refuses a request with, as a `Problem` names it: `area.reason`, but for
 * `not_found` and `reload`. A client matches the ones it knows, and takes any other as a refusal it
 * can't name: a deployment's admission refuses with codes of its own, and a later release may add
 * to these.
 */
enum ProblemCode {
	// The request itself: one the contract doesn't take, a path or a thing that isn't there, or one
	// from other code than the server's.
	requestInvalid: "request.invalid",
	requestNotAcceptable: "request.not_acceptable",
	notFound: "not_found",
	reload: "reload",

	// Who is asking: a credential, or an event ticket, that doesn't let them in, a sign-in too old
	// for what deletes or moves authority, and an agent's credential on what only the person may do.
	authUnauthorized: "auth.unauthorized",

	/**
	 * The person must sign in again: the call deletes, or changes who holds authority, and the
	 * deployment asks for a recent sign-in for that, which their credential doesn't show. Answered
	 * with 403 by removing a group, setting who is in one, and setting an ask's audience in a way that
	 * changes who may give it a final answer, and only where the deployment asks for a recent sign-in.
	 * Their credential still lets them do everything else.
	 */
	authReauthenticate: "auth.reauthenticate",

	replyNotAPerson: "reply.not_a_person",

	// An ask, and a move on it.
	askClosed: "ask.closed",
	askOpen: "ask.open",
	askAgentTurn: "ask.agent_turn",
	askChanged: "ask.changed",
	askDenied: "ask.denied",

	/**
	 * The asks are paused by the deployment, the caller's own or the person's the ask is shared from:
	 * nothing moves on one until they carry on. Answered with 403 by a reply, a snooze, an archive,
	 * their undoing and setting an audience, in the deployment's words.
	 */
	askPaused: "ask.paused",

	asksCursorInvalid: "asks.cursor_invalid",
	replyInvalid: "reply.invalid",
	replyTooLarge: "reply.too_large",
	snoozeInvalid: "snooze.invalid",
	contentInvalid: "content.invalid",

	// Who an ask is shared with, and the workspace's groups.
	audienceTooManyGroups: "audience.too_many_groups",
	audienceUnknownGroup: "audience.unknown_group",
	audienceTooManyPeople: "audience.too_many_people",
	audienceUnknownPerson: "audience.unknown_person",
	audienceHookUndecidable: "audience.hook_undecidable",
	groupsNotAllowed: "groups.not_allowed",
	groupsTooMany: "groups.too_many",
	groupsWorkspaceFull: "groups.workspace_full",

	// An upload's bytes, sent to the address it was given.
	uploadNotFound: "upload.not_found",
	uploadLengthRequired: "upload.length_required",
	uploadTooLarge: "upload.too_large",
	uploadExpired: "upload.expired",
	uploadRejected: "upload.rejected",
	uploadIncomplete: "upload.incomplete",

	// A picture of the workspace's or a person's, which a deployment's host hands its core to store:
	// one larger than an image may be (413), of a type it doesn't take (415), one it can't read or
	// that ended before or ran past its length (422), and one too large a side or in pixels (422).
	pictureTooLarge: "picture.too_large",
	pictureType: "picture.type",
	pictureUnreadable: "picture.unreadable",
	pictureDimensions: "picture.dimensions",

	/**
	 * The deployment can't take pictures: its core has no Images binding. Answered with 501, and
	 * pictures already kept are still served and removed.
	 */
	pictureUnavailable: "picture.unavailable",

	/**
	 * The deployment's pictures are spent for now: its Images account has made as many transforms as
	 * it may this month. Answered with 503, storing nothing, and the picture kept before stays.
	 */
	pictureLimit: "picture.limit",

	/**
	 * The holder's picture changed after the host read it: a keep naming the picture the host read
	 * as the holder's found another newer, as one a person took while a copy of theirs was on its
	 * way. Answered with 409, deleting nothing, the one held included, naming the newest picture
	 * stored since the one held, apart from the one kept and those the host vouched for as its own,
	 * and the picture not kept stays beside the others until a later keep deletes it. A keep that
	 * goes ahead deletes those vouched for and the one held, unless it is the one kept, wherever
	 * they were stored. A keep naming the one kept or the one held among those vouched for is the
	 * host's bug, refused before anything is deleted, as neither is a stray of its own.
	 */
	pictureChanged: "picture.changed",

	/**
	 * A call of the Loopback plugin's names a version of its calls this server doesn't serve. The
	 * refusal's `supported` lists the ones it does.
	 */
	pluginVersionUnsupported: "plugin.version_unsupported",

	/**
	 * A call of a Loopback plugin's names a client the server has no profile for, so it can't serve
	 * that plugin's hooks. The refusal names the clients it serves.
	 */
	@added(Revisions.r6)
	pluginClientUnsupported: "plugin.client_unsupported",

	/**
	 * A report to `submit_feedback` whose `message` is a placeholder, such as "TODO" or "n/a", read
	 * without case or anything but letters and digits. Answered with 422, and nothing is sent.
	 */
	feedbackPlaceholder: "feedback.placeholder",

	/**
	 * The feedback service has had as much feedback from this caller as it takes in a minute.
	 * Answered with 429 by `submit_feedback`.
	 */
	feedbackTooMuch: "feedback.too_much",

	/**
	 * The feedback service is taking too much feedback from everyone. Answered with 429 by
	 * `submit_feedback`, with when to try again.
	 */
	feedbackBusy: "feedback.busy",

	/** The feedback service didn't take the report. Answered with 502 by `submit_feedback`. */
	feedbackNotAccepted: "feedback.not_accepted",

	/** The feedback service couldn't be reached. Answered with 502 by `submit_feedback`. */
	feedbackUnreachable: "feedback.unreachable",

	// The event socket.
	eventsUpgradeRequired: "events.upgrade_required",
	eventsFeedRequired: "events.feed_required",

	// The server: a core being made or updated, which is worth trying again soon, a setting it
	// lacks, and a fault, named by an incident.
	coreRetryLater: "core.retry_later",
	serverNotConfigured: "server.not_configured",
	serverDefect: "server.defect",
}

/** Why a request was refused. */
model Problem {
	/** A stable, machine-readable reason: one of `ProblemCode`, or a deployment's own. */
	code: ProblemCode | string;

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
// and admins do (`groups.not_allowed`); someone an ask is shared with, on a reply its audience
// doesn't let them give (`ask.denied`); or a person whose sign-in is older than the deployment
// allows for what deletes or moves authority (`auth.reauthenticate`), who must sign in again.
// Undocumented, as the other refusals are, so each operation's own description says when it
// answers it.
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

// A limit on how much is taken, saying when to try again in whole seconds.
@error
model TooManyRequests {
	@statusCode statusCode: 429;
	@header("Retry-After") retryAfter: int32;
	@body body: Problem;
}

// A service the server passes a request on to refused it, or couldn't be reached.
@error
model BadGateway {
	@statusCode statusCode: 502;
	@body body: Problem;
}

// What a reply answers: the ask it moved on, or why it was refused. Not a doc comment: a union's
// doc would describe each of its responses.
union ReplyAnswer {
	Ask,
	NotFound,
	Conflict,
	Unprocessable,
	Unauthorized,
	Forbidden,
}

// --- operations -----------------------------------------------------------------------------------

@route("/whoami")
@useAuth(BearerAuth)
interface Session {
	/** The space the credentials open. */
	@get whoami(): Whoami | Unauthorized;
}

@route("/version")
@useAuth(NoAuth)
interface Versions {
	/**
	 * Which code serves the API, from the edge alone, for anyone, with no credential: what a page asks
	 * when it comes back into view, as nothing else may have asked the server anything for a while.
	 * Never stored.
	 */
	@get read(): ServerVersion;
}

@route("/events/tickets")
@useAuth(BearerAuth)
interface EventTickets {
	/**
	 * A one-time pass onto the event socket, `/api/v1/events`, for one feed.
	 */
	@post issue(@query feed: Feed): {
		@statusCode statusCode: 201;
		@body body: EventTicket;
	} | Unauthorized;
}

@route("/asks/{id}/room")
@useAuth(BearerAuth)
interface RoomTickets {
	/**
	 * A one-time pass into a thread's room, where the people reading it see who else is there and
	 * edit its diagrams together. Offer it on the event socket, `/api/v1/events`, as any event ticket
	 * is offered, and the socket opens onto the room. Name the thread's `owner`, as `Asks.read`
	 * does. Only someone who may see the thread is issued one, and they may edit there only if they
	 * may give it a final answer. Refused with 404 for a thread the caller may not see, as for one
	 * there is none of; with 409 `ask.closed` for a closed thread, which has no room; and with 403
	 * `reply.not_a_person` for an agent's credential: only the person joins a thread's room.
	 */
	@post issue(@path id: string, @query owner: string): {
		@statusCode statusCode: 201;
		@body body: EventTicket;
	} | NotFound | Conflict | Unauthorized | Forbidden;
}

@route("/snapshot")
@useAuth(BearerAuth)
interface Snapshots {
	/**
	 * The fifty newest open asks and the fifty most recently closed the caller hasn't archived, and
	 * where each list carries on: what an inbox starts from.
	 */
	@get read(): Snapshot | Unauthorized;
}

@route("/asks")
@useAuth(BearerAuth)
interface Asks {
	/**
	 * With `query` or `project`, the caller's own asks found by words or by project, the newest first,
	 * by when each last changed: by words, those holding every one of them, reading at most the newest
	 * 20,000 asks from where it starts. The same search an agent makes with `search_asks`.
	 * Otherwise closed asks, the caller's and the workspace's, most recently closed first, for paging
	 * back through history; with `open=true`, open asks, newest created first. Each ask carries the
	 * caller's own `snoozedUntil`, `archivedAt` and `permissions`: the closed asks leave out those they
	 * archived, and a search of their own asks finds them. A page reads on past the asks it leaves out, but only so
	 * far: it may come back short, even empty, with `nextBefore`, and the list carries on from there.
	 * Refused with 422 and the code `asks.cursor_invalid` when `before` is not a cursor this API wrote.
	 */
	@get
	list(
		/**
		 * Words to look for, in what was asked and in every reply and note, each matched as a whole
		 * word, case and accents aside, and never read as query syntax: asks holding every one of them.
		 */
		@query @maxLength(500) query?: string,

		/** Only the asks of this project. */
		@query project?: string,

		/**
		 * Page through the open asks instead of the closed. A search finds only open asks (true), or
		 * only closed ones (false).
		 */
		@query open?: boolean,

		/**
		 * Only asks before this position: a cursor from a snapshot or a page. A search reads it as the
		 * moment it names: only asks that last changed before it.
		 */
		@query before?: string,

		@query @minValue(1) @maxValue(100) limit?: int32,
	): AskPage | Unprocessable | Unauthorized;

	/**
	 * One ask. Name its `owner`, the person whose store holds it, as the ask says.
	 */
	@get read(
		@path id: string,
		@query owner: string,
	): Ask | NotFound | Unauthorized;

	/**
	 * Reply to an ask. Refused with 409 when the ask is closed or it is the agent's turn, except
	 * that any ask may be dismissed, and an update read, whoever's turn it is, and with 409
	 * `ask.changed` when an answer, a verdict, a done, a can't or a read names a version of the ask
	 * other than its own. Refused with 422 when the reply does not fit: `answered` is for
	 * questions, and answers each of them once, by its header or number, with a choice or text, its
	 * choices among those that question offers and only one unless it allows several; `approved`
	 * and `changes_requested` are for reviews, and an approval's `mode` only for a plan; `done` and
	 * `cant_do` are for actions, and a `cant_do` says why; `read` is for updates, which take no other
	 * reply but a question back and `dismissed`. Each new note is on a part that version shows: of a
	 * block, a field the ask has (a review's title or summary, an update's title or body, a
	 * question's context), or a message of the agent's; and each reply is on a note the ask has,
	 * once, with words or resolved. Edited diagrams go with a review's verdict or a
	 * question back on it, each naming a diagram block of the version the reply names, and only from
	 * someone who may decide. An action and a permission prompt take no notes. Refused with
	 * 422 `reply.too_large` when the reply, its words, notes, answers and diagrams together,
	 * passes 256 KiB as JSON, as an ask may not. Refused with 403 `reply.not_a_person` for an
	 * agent's credential: only the person answers, so an agent can't answer its own ask. Refused
	 * with 403 `ask.denied` when the caller isn't the asker and the ask's audience doesn't let them
	 * give that reply: someone it is shared with may ask back, give a final answer only when
	 * `canDecide` lets them, and never dismiss it; on an ask a hook opened, a permission prompt or
	 * a plan's review, they may do none of these. Name the ask's `owner` as `read` does.
	 */
	@route("/{id}/reply")
	@post
	reply(
		@path id: string,
		@query owner: string,
		@body reply: Reply,
	): ReplyAnswer;

	/**
	 * Snooze an open ask until `until`, for the caller alone: their inbox hides it until then, and
	 * the agent still waits. Snoozing it again moves the time. Refused with 409 when the ask is
	 * closed, with 422 when `until` isn't in the future, and with 403 `reply.not_a_person` for an
	 * agent's credential, as a reply is. Name the ask's `owner` as `read` does.
	 */
	@route("/{id}/snooze")
	@post
	snooze(
		@path id: string,
		@query owner: string,
		@body snooze: Snooze,
	): Ask | NotFound | Conflict | Unprocessable | Unauthorized | Forbidden;

	/**
	 * Wake an ask the caller snoozed. One they haven't snoozed is answered as it is. Refused with 403
	 * `reply.not_a_person` for an agent's credential, as a reply is. Name the ask's `owner` as `read`
	 * does.
	 */
	@route("/{id}/snooze")
	@delete
	wake(@path id: string, @query owner: string): Ask | NotFound | Unauthorized | Forbidden;

	/**
	 * Archive a closed ask, for the caller alone: it is left out of their inbox's closed asks, and
	 * can still be read. Archiving it again keeps the first time. Refused with 409 when the ask is
	 * open, and with 403 `reply.not_a_person` for an agent's credential, as a reply is. Name the
	 * ask's `owner` as `read` does.
	 */
	@route("/{id}/archive")
	@post
	archive(
		@path id: string,
		@query owner: string,
	): Ask | NotFound | Conflict | Unauthorized | Forbidden;

	/**
	 * Unarchive an ask the caller archived. One they haven't archived is answered as it is. Refused
	 * with 403 `reply.not_a_person` for an agent's credential, as a reply is. Name the ask's `owner`
	 * as `read` does.
	 */
	@route("/{id}/archive")
	@delete
	unarchive(@path id: string, @query owner: string): Ask | NotFound | Unauthorized | Forbidden;

	/**
	 * Share one of the caller's own asks: who it is shared with beyond them, the whole workspace,
	 * some of its groups or some of its people, and whether those people may give a final answer as
	 * well as ask back. Name the ask's `owner`, as `read` does: only the caller's own can be shared.
	 * It replaces the audience the ask had, keeping each group and each person once, in order, and
	 * leaving the owner out of the people. The people it reaches find it in their inbox, read from
	 * the caller's, and those it no longer reaches lose it. Refused with 404 for an ask that isn't
	 * the caller's own, another `owner` among them; with 400 `request.invalid` for more than a
	 * hundred groups or a hundred people, or a person's id that is empty or longer than 256
	 * characters, as `Audience` allows none of them (a core called directly refuses too many with
	 * 422 `audience.too_many_groups` or `audience.too_many_people`); with 422
	 * `audience.unknown_group` for a group the workspace doesn't have, or 422
	 * `audience.unknown_person` for a person the deployment doesn't list in it, or whose removal
	 * from it has begun, which the message names; with 422 `audience.hook_undecidable` for
	 * `canDecide` on an ask a hook opened, a permission prompt or a plan's review, which only the
	 * person decides, though it may be shared for others to see; with 403 `reply.not_a_person` for
	 * an agent's credential: only the person shares, so an agent can't change who sees its ask; and,
	 * where the deployment asks for a recent sign-in for what moves authority, with 403
	 * `auth.reauthenticate` to a sign-in older than it allows, or unsaid, when the audience would
	 * change who may give a final answer: the groups or people it lets decide, or whether it lets
	 * them. One that changes only who sees it is not refused for it, nor is one that leaves it as it
	 * was. Nothing changes.
	 */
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
	 * An uploaded image or video. Name the `owner` of an ask that shows it, as `Asks.read` does.
	 */
	@get read(@path uploadId: string, @query owner: string): {
		@header contentType: UploadType;
		@body body: bytes;
	} | NotFound | Unauthorized;
}

/** A person's id, as the deployment's gate names them and `/people` lists them. */
@minLength(1)
@maxLength(256)
scalar PersonId extends string;

/** Some of a workspace's people, whom an ask can be shared with together. */
model Group {
	/** Ten characters of lowercase base32, unique in the workspace. */
	id: string;

	name: string;

	/** The ids of the people in it, in order of their ids. */
	members: PersonId[];
}

/** What a group is called. */
model GroupInput {
	@minLength(1) @maxLength(80) name: string;
}

/** Everyone in a group: who it holds from now on. */
model GroupMembers {
	@maxItems(1000) members: PersonId[];
}

/** The workspace's groups, by name. */
model GroupList {
	groups: Group[];
}

/**
 * Someone in the workspace, as `/people` lists them: who they are, and their email where the
 * deployment has one, so two people of one name can be told apart. Only here: an `Actor` named
 * elsewhere, as who wrote a turn, carries no email.
 */
model Person {
	...Actor;
	email?: string;
}

/** Everyone a group can hold or an ask can be shared with. */
model PeopleList {
	people: Person[];
}

/**
 * The workspace's groups, which an ask can be shared with. Anyone in the workspace lists them, as
 * either of a person's credentials. Only its owners and admins make, rename, fill and remove them,
 * and only with the person's own credential: a member is refused with 403 `groups.not_allowed`, and
 * an agent's credential with 403 `reply.not_a_person`, so an agent can't change who sees what.
 */
/**
 * A person's own settings for how Loopback reaches them, from revision 6. Each is on until they turn it
 * off.
 */
@added(Revisions.r6)
model PersonSettings {
	/**
	 * Whether each client's permission prompts come to the person's inbox as well as its own terminal,
	 * by the client's name (`"claude-code"`, `"codex"`), as the person set them: a client not named is
	 * on. Off, that client's permission hook is answered no decision at once, and nothing opens, so its
	 * harness asks, or reviews the call itself, as it would without Loopback.
	 */
	approvals: Record<boolean>;
}

/** A change to a person's settings: each named is set, and every other kept as it was. */
@added(Revisions.r6)
model SettingsChange {
	/**
	 * Clients' approvals to set (`PersonSettings.approvals`), by name; each client not named is kept as
	 * it was. A name the server has no profile for is refused with 422 `plugin.client_unsupported`, and
	 * nothing changes.
	 */
	approvals?: Record<boolean>;
}

@added(Revisions.r6)
@route("/settings")
@useAuth(BearerAuth)
interface Settings {
	/** The caller's own settings. */
	@get read(): PersonSettings | Unauthorized;

	/**
	 * Change the caller's own settings, each named here, and answer them as they now are. Only the
	 * person, with their own credential: an agent's is refused with 403 `reply.not_a_person`, as an
	 * agent can't turn off its own approvals.
	 */
	@patch update(@body change: SettingsChange): PersonSettings | Unauthorized | Forbidden | Unprocessable;
}

@route("/groups")
@useAuth(BearerAuth)
interface Groups {
	/** Every group in the workspace, by name, with the people in it. */
	@get list(): GroupList | Unauthorized;

	/**
	 * Make a group, with no one in it yet. A workspace holds at most a thousand groups: one more is
	 * refused with 422 `groups.workspace_full`, and none is made.
	 */
	@post create(@body group: GroupInput): {
		@statusCode statusCode: 201;
		@body body: Group;
	} | Forbidden | Unprocessable | Unauthorized;

	/** Rename a group. */
	@route("/{id}")
	@put
	rename(@path id: string, @body group: GroupInput): Group | NotFound | Forbidden | Unauthorized;

	/**
	 * Remove a group. Everyone in it leaves it, and an ask shared with it is no longer theirs to see.
	 * Where the deployment asks for a recent sign-in for what deletes, refused with 403
	 * `auth.reauthenticate` to a sign-in older than it allows, or unsaid, removing nothing.
	 */
	@route("/{id}")
	@delete
	remove(@path id: string): {
		@statusCode statusCode: 204;
	} | NotFound | Forbidden | Unauthorized;

	/**
	 * Set who is in a group: the people named, each once, and no one else. A person is in at most a
	 * hundred groups: refused with 422 `groups.too_many`, changing nothing, when it would put anyone
	 * in more, whom the message names. Where the deployment asks for a recent sign-in for what moves
	 * authority, refused with 403 `auth.reauthenticate` to a sign-in older than it allows, or unsaid,
	 * changing nothing.
	 */
	@route("/{id}/members")
	@put
	setMembers(
		@path id: string,
		@body members: GroupMembers,
	): Group | NotFound | Forbidden | Unprocessable | Unauthorized;
}

/** Who a workspace's groups can hold and its asks can be shared with. */
@route("/people")
@useAuth(BearerAuth)
interface People {
	/**
	 * Everyone in the workspace a group can hold or an ask can be shared with, each once, as the
	 * deployment knows them, each with their email where the deployment gives one.
	 */
	@get list(): PeopleList | Unauthorized;
}

@route("/uploads")
@useAuth(NoAuth)
interface Uploads {
	/**
	 * Store an image against an upload ticket, at `/uploads/<workspace>/<storeRef>/<token>`, where
	 * `storeRef` is the ref of the person's store that issued the ticket, not a name. The URL is the
	 * credential: it works once, for fifteen minutes, for the declared content type, up to the
	 * ticket's `maxBytes`.
	 */
	@put store(
		@path workspace: string,
		@path storeRef: string,
		@path token: string,
		@header contentType: string,

		/** The image's size in bytes. An image sent without it is refused with 422. */
		@header contentLength?: safeint,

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
 * word for word. A tool answers in text, and a refusal with JSON in that text (`AgentRefusal`), as a
 * tool error: its code, its message, when to call again, and what to do now.
 *
 * A call that waits answers with the reply once the person gives it. One that has waited as long as
 * it may answers with no reply yet, and calling it again with the same arguments rejoins the same ask.
 *
 * Five operations are for the Loopback plugin, not for agents: `review_plan` puts the plan
 * the agent would leave plan mode with to the person, and `ask_permission` a tool call it asks
 * permission for. Each waits for the person, as a blocking call, never a task, and answers with the
 * hook's decision as its JSON, as text on either surface, or `{}` for no decision, so the
 * harness's own prompt decides. `terminal_answered` closes their asks once the harness's own prompt
 * has answered first, as the plan goes ahead or the agent's turn ends, and answers nothing, at once.
 * `permission_denied` tells the person, in an update, of a tool call the harness's auto mode
 * blocked, and answers at once, as text on either surface, that it sent it: never a decision, nor
 * anything that asks the agent to try again. `session_project` names the project of a session's
 * hook asks, from where the session started, and answers nothing, at once.
 *
 * One reaches past the person, to the Loopback team: `submit_feedback` sends on a report of a
 * problem with Loopback that the person asked their agent for, to the deployment's feedback
 * service, as Cloudflare's tool of the same name sends one on, and answers at once with its
 * receipt as JSON, on either surface, so the receipt is the tool's structured content. A refusal
 * is its message alone, in Cloudflare's words, as the tool error. A deployment with no feedback
 * service has neither the tool nor its route.
 */
@tag("Agent")
@route("/agent")
@useAuth(BearerAuth)
interface Agent {
	#suppress "typespec-hono/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text, and so is a refusal: its Problem, or AgentRefusal's JSON as text. The emitters keep one schema per status, so the text is typed a string in each handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text, and so is a refusal: its Problem, or AgentRefusal's JSON as text. The emitters keep one schema per status, so the text is typed a string in each handler's result and answered as it is."
	@summary("Ask the person a question")
	@doc("Ask the person one or more questions and get their answers back together. Use it for a decision, a preference or something only they know. They can answer in their own words, ask you something back, or dismiss it.")
	@operationId("ask_question")
	@extension("x-mcp-annotations", #{ destructiveHint: false, openWorldHint: false })
	@route("/questions")
	@put
	askQuestion(@body question: QuestionInput): AgentAnswer | AgentUnprocessable | AgentUnauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text, and so is a refusal: its Problem, or AgentRefusal's JSON as text. The emitters keep one schema per status, so the text is typed a string in each handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text, and so is a refusal: its Problem, or AgentRefusal's JSON as text. The emitters keep one schema per status, so the text is typed a string in each handler's result and answered as it is."
	@summary("Show the person work for review")
	@doc("Show the person work to approve or mark up (a plan, a doc, copy, code, a diff, a screenshot, a design or a diagram). Use it when they ask to see your work (\"show me\") or to approve it before you go on (\"run it by me\"). They approve it, request changes, or ask you something, and can leave notes on any part of it: a passage, lines of code, a spot on an image, a node of a design. Each note comes back tied to what it's on.")
	@operationId("request_review")
	@extension("x-mcp-annotations", #{ destructiveHint: false, openWorldHint: false })
	@route("/reviews")
	@put
	requestReview(@body review: ReviewInput): AgentAnswer | AgentUnprocessable | AgentUnauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text, and so is a refusal: its Problem, or AgentRefusal's JSON as text. The emitters keep one schema per status, so the text is typed a string in each handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text, and so is a refusal: its Problem, or AgentRefusal's JSON as text. The emitters keep one schema per status, so the text is typed a string in each handler's result and answered as it is."
	@summary("Ask the person to do something")
	@doc("Ask the person to do something only they can, outside the inbox: grant access, sign in somewhere, add a key, approve a payment, run something on their machine. They mark it done, with a note if they have something to tell you, or say they can't and why.")
	@operationId("request_action")
	@extension("x-mcp-annotations", #{ destructiveHint: false, openWorldHint: false })
	@route("/actions")
	@put
	requestAction(@body action: ActionInput): AgentAnswer | AgentUnprocessable | AgentUnauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text, and so is a refusal: its Problem, or AgentRefusal's JSON as text. The emitters keep one schema per status, so the text is typed a string in each handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text, and so is a refusal: its Problem, or AgentRefusal's JSON as text. The emitters keep one schema per status, so the text is typed a string in each handler's result and answered as it is."
	@summary("Tell the person something")
	@doc("Tell the person something that needs no answer: progress on long work, that you have finished, something they would want to know while away. Nothing comes back unless they ask you something about it.")
	@operationId("send_update")
	@extension("x-mcp-annotations", #{ destructiveHint: false, openWorldHint: false })
	@route("/updates")
	@put
	sendUpdate(@body update: UpdateInput): AgentAnswer | AgentUnprocessable | AgentUnauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text, and so is a refusal: its Problem, or AgentRefusal's JSON as text. The emitters keep one schema per status, so the text is typed a string in each handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text, and so is a refusal: its Problem, or AgentRefusal's JSON as text. The emitters keep one schema per status, so the text is typed a string in each handler's result and answered as it is."
	@summary("Make your next move on an ask")
	@doc("Your next move on an ask you opened, and how you revise something you already sent. Use it to:\n- answer what the person asked back;\n- send the next round of a review, or new steps for an action, after they asked for changes or said they couldn't;\n- revise an update you sent, such as its progress line or body, or any ask still open, when what you know changes.\n\nTo change something you sent, revise it here: that changes what you sent in place, where sending it anew would start another thread and leave the one you sent as it was. When it's their move next, their reply reaches you the way the ask's first one did.")
	@operationId("update_ask")
	@extension("x-mcp-annotations", #{ destructiveHint: false, openWorldHint: false })
	@route("/moves")
	@put
	updateAsk(
		@body move: UpdateAskInput,
	): AgentAnswer | AgentNotFound | AgentConflict | AgentUnprocessable | AgentUnauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text, and so is a refusal: its Problem, or AgentRefusal's JSON as text. The emitters keep one schema per status, so the text is typed a string in each handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "An agent's answer is AgentReply as JSON, or its message alone as text, and so is a refusal: its Problem, or AgentRefusal's JSON as text. The emitters keep one schema per status, so the text is typed a string in each handler's result and answered as it is."
	@summary("Close an ask you opened")
	@doc("Close an ask you opened that no longer needs the person: you settled it another way, or it no longer applies.")
	@operationId("close_ask")
	@extension("x-mcp-annotations", #{ destructiveHint: true, openWorldHint: false })
	@route("/closes")
	@put
	closeAsk(@body close: CloseAskInput): AgentAnswer | AgentNotFound | AgentConflict | AgentUnauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "What search_asks answers is AgentSearch as JSON, or its message alone as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "What search_asks answers is AgentSearch as JSON, or its message alone as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and answered as it is."
	@summary("Search the person's asks")
	@doc("Look up what the person has already said: their decisions, approvals and notes, and the asks still open. Search by a few distinctive words, not a question: an ask is found only when it holds every word. One line per ask.")
	@operationId("search_asks")
	@extension("x-mcp-annotations", #{ openWorldHint: false })
	@route("/asks")
	@get
	searchAsks(
		/** A few distinctive words, each of which an ask must hold, in what was asked or in a reply or note. */
		@query @maxLength(500) query?: string,

		/** Only the asks of this project. */
		@query project?: string,

		/** Only open asks (true), or only closed ones (false). */
		@query open?: boolean,

		@query @minValue(1) @maxValue(50) limit?: int32 = 10,
	): SearchAnswer | AgentUnauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "What read_ask answers is AgentRead as JSON, or its message alone as text, and so is a refusal: its Problem, or AgentRefusal's JSON as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "What read_ask answers is AgentRead as JSON, or its message alone as text, and so is a refusal: its Problem, or AgentRefusal's JSON as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and answered as it is."
	@summary("Read one ask in full")
	@doc("Read one ask in full: what was asked, every turn since, its notes, and whose move it is.")
	@operationId("read_ask")
	@extension("x-mcp-annotations", #{ openWorldHint: false })
	@route("/asks/{askId}")
	@get
	readAsk(@path askId: string): ReadAnswer | AgentNotFound | AgentUnauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "What open_inbox answers is InboxLink as JSON, or its URL alone as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "What open_inbox answers is InboxLink as JSON, or its URL alone as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and answered as it is."
	@summary("Get the address of the person's inbox")
	@doc("Get the address of the person's Loopback inbox, or of one ask in it by its askId. Use it when they ask where their inbox is, or where to find an ask. It answers with the address.")
	@operationId("open_inbox")
	@extension("x-mcp-annotations", #{ openWorldHint: false })
	@route("/inbox")
	@get
	openInbox(
		/** An ask to open directly. Leave it out for the inbox itself. */
		@query askId?: string,
	): InboxAnswer | Unauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "An upload's ticket is UploadTicket as JSON, or its command and expiry as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "An upload's ticket is UploadTicket as JSON, or its command and expiry as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and answered as it is."
	@summary("Upload an image or a video for an ask")
	@doc("Get a one-time URL to upload an image or a video to show in an ask: a screenshot, a design export, a screen recording. It answers with the command that uploads the file, and the uploadId to put in an image or video block.")
	@operationId("create_upload")
	@extension("x-mcp-annotations", #{ destructiveHint: false, openWorldHint: false })
	@route("/uploads")
	@post
	createUpload(@body request: UploadRequest): UploadAnswer | AgentUnauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "A refusal of feedback is its Problem as JSON over HTTP, or its message alone as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "A refusal of feedback is its Problem as JSON over HTTP, or its message alone as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and answered as it is."
	@summary("Send Feedback to Loopback")
	@doc("Send the Loopback team a report of a problem with Loopback, this MCP server or its tools, when the person asks you to. Describe the broader goal in general terms, what was attempted, what was expected and what happened. Leave out secrets, API tokens, personal data, project or company details, workspace or ask IDs and full conversations. It answers with a submission ID: give it to the person.")
	@operationId("submit_feedback")
	@extension("x-mcp-annotations", #{ destructiveHint: false, openWorldHint: true })
	@route("/feedback")
	@post
	submitFeedback(
		@body feedback: FeedbackInput,
	): FeedbackReceipt | AgentNotFound | AgentUnprocessable | AgentTooMany | AgentBadGateway | AgentUnauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "A hook's refusal is its Problem as JSON over HTTP, or AgentRefusal's JSON as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "A hook's refusal is its Problem as JSON over HTTP, or AgentRefusal's JSON as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and answered as it is."
	@summary("Plan-mode hook")
	@doc("For the Loopback plugin's plan-mode hook.")
	@operationId("review_plan")
	@extension("x-mcp-annotations", #{ destructiveHint: false, openWorldHint: false })
	@route("/plans")
	@put
	reviewPlan(@body plan: PlanReviewInput): AgentText | AgentUnprocessable | AgentUnauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "A hook's refusal is its Problem as JSON over HTTP, or AgentRefusal's JSON as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "A hook's refusal is its Problem as JSON over HTTP, or AgentRefusal's JSON as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and answered as it is."
	@summary("Permission hook")
	@doc("For the Loopback plugin's permission hook.")
	@operationId("ask_permission")
	@extension("x-mcp-annotations", #{ destructiveHint: false, openWorldHint: false })
	@route("/permissions")
	@put
	askPermission(
		@body permission: PermissionInput,
	): AgentText | AgentUnprocessable | AgentUnauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "A hook's refusal is its Problem as JSON over HTTP, or AgentRefusal's JSON as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "A hook's refusal is its Problem as JSON over HTTP, or AgentRefusal's JSON as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and answered as it is."
	@summary("Auto-mode hook")
	@doc("For the Loopback plugin's auto-mode hook.")
	@operationId("permission_denied")
	@extension("x-mcp-annotations", #{ destructiveHint: false, openWorldHint: false })
	@route("/denials")
	@put
	permissionDenied(
		@body denied: PermissionDeniedInput,
	): AgentText | AgentUnprocessable | AgentUnauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "A hook's refusal is its Problem as JSON over HTTP, or AgentRefusal's JSON as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "A hook's refusal is its Problem as JSON over HTTP, or AgentRefusal's JSON as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and answered as it is."
	@summary("Terminal hook")
	@doc("For the Loopback plugin's hooks only: closes their asks once the harness's own prompt answered first.")
	@operationId("terminal_answered")
	@extension("x-mcp-annotations", #{ destructiveHint: true, openWorldHint: false })
	@route("/terminal")
	@put
	terminalAnswered(
		@body answered: TerminalAnsweredInput,
	): AgentText | AgentUnprocessable | AgentUnauthorized;

	#suppress "typespec-hono/unvalidated-response-media-type" "A hook's refusal is its Problem as JSON over HTTP, or AgentRefusal's JSON as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and served as it is."
	#suppress "typespec-http-mcp/unvalidated-response-media-type" "A hook's refusal is its Problem as JSON over HTTP, or AgentRefusal's JSON as text. The emitters keep one schema per status, so the text is typed a string in the handler's result and answered as it is."
	@summary("Project hook")
	@doc("For the Loopback plugin's hooks only: names the project of the session's hook asks, from where the session started.")
	@operationId("session_project")
	@extension("x-mcp-annotations", #{ destructiveHint: false, openWorldHint: false })
	@route("/projects")
	@put
	sessionProject(@body session: SessionProjectInput): AgentText | AgentUnprocessable | AgentUnauthorized;
}
