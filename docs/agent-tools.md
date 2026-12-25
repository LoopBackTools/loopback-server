# Agent tools, revision 4

**Status:** built, in revision 4 of the contract, its first. This is the reference for the agent's
tools and the plugin's hooks: what each is for, what it takes and what it answers, and why they are
shaped so. The tool list as reviewed is `packages/contract/test/tools.r6.json`, which the edge serves
exactly.

## Goals

- **One tool per intent, named for it.** An agent picks the right tool by matching what it is trying to
  do against tool names and descriptions, without being told.
- **Every reply says what to do next,** naming the tool and the ask.
- **Threads shrink.** Each round carries only what's still open.
- **Inline notes on anything the agent shows:** a passage, lines of code or a diff, a spot on an image,
  a node of a Paper artboard or a diagram. Each note comes back tied to what it's on.
- **Small, stable context.** Replies are short text with short ids. Nothing an agent sees early in a
  session changes later, so its prompt cache holds.
- **Plan mode and permission prompts in the inbox,** decided by the server, not by the agent's say-so.

## Non-goals

- **The inbox's UI.** It is designed and built separately (`loopback-ui`). This covers the server, the
  contract, the client and the plugin's hooks.
- **HTML prototypes in asks.** Later.
- **Presence** (two people's cursors on one ask). It belongs with the UI and the live socket.
- **Messages the person starts.** A person can't write to an agent that isn't waiting on an ask. That
  needs a way to find the agent's session, and is its own piece of work.
- **Setup guides for other agents** (Codex, Cursor, OpenCode). A docs task.

## Anti-goals

These would make the work a failure even if every test passed:

- **A tool an agent has to be told to use.** If agents only reach for a tool because the session hook
  names it, the name or description is wrong.
- **A reply that repeats what the agent already has**: the ask's body, the review's content, a note
  that was settled two rounds ago.
- **Anything that changes the tool list, a tool description or the server's instructions during a
  session.** That breaks the agent's prompt cache.
- **A gate the agent can open itself.** Plan approval and tool permission must come from the person,
  through the server.

## Constraints

- **The contract is the source.** Every message is declared in `packages/contract/spec/main.tsp`, and the
  routes and tools are generated from it. This is revision 4, the first, following
  `docs/versioned-messages.md`: nothing reads the three numbered before it.
- **The edge stores nothing.** The core keeps every ask, task and note.
- **A deployment may wrap the core**, as a meter or a router does. It builds its wrapper from
  `CORE_CALLS`, so every new RPC method reaches it, and passes each call's every argument on.
- **Claude Code facts this design relies on** (from code.claude.com/docs, checked 2026-11-18):
  - A running session keeps the tool list it fetched when it started. It re-fetches only on
    `notifications/tools/list_changed`, so after a deploy, a session started earlier calls the old
    shapes until it restarts. This revision accepts that.
  - Tool definitions sit in the cached prefix. A tool's result, or a background task's, is appended to
    the conversation.
  - SessionStart's `additionalContext` is inserted as a system reminder where the hook fired, and runs
    again on resume, clear, compact and fork. Its limit is 10,000 characters.
  - A hook can be an `mcp_tool` hook. It calls a tool on a connected MCP server through Claude Code's own
    connection, which needs no credentials. Its string inputs take `${path}` values from the hook's
    input, and Claude Code reads the tool's text answer exactly as it reads a command hook's output. The
    default timeout is 600 seconds, and the docs give no maximum.
  - ExitPlanMode's hook input carries the plan (`tool_input.plan`) and its file
    (`tool_input.planFilePath`). Allowing it takes `updatedInput` as well as `allow`.
  - A PermissionRequest hook answers `decision.behavior` allow or deny. A deny's `message` reaches the
    agent.

## Approaches

Three ways to shape the tools were weighed:

- **A. One tool per intent (chosen).** Ten agent tools plus two that only hooks call. Each name says when
  to use it, and each input is validated for its own kind.
  - Costs some schema in the prompt prefix.
  - `update_ask` has a broad input.
- **B. One message tool with a markup of its own.** A single `send_message` whose markdown carries
  question and action blocks in a syntax of ours, plus read and search tools.
  - Fewest tools.
  - Agents learn a private syntax, and only our parser catches their mistakes.
  - The inbox can't tell a question from a report until it parses the message.
- **C. Two generic tools,** `open_ask(kind, …)` and `move_ask(…)`.
  - Smallest schema.
  - The names say nothing about when to reach for them, so the choice moves into prose the agent has
    to remember.

A, because what an agent matches its intent against is a tool's name and description. B and C both push
that into documentation. A needs the break this revision makes.

## The tools

Eleven tools for agents:

| Tool              | The agent's intent                                                      | Comes back                       |
| ----------------- | ----------------------------------------------------------------------- | -------------------------------- |
| `ask_question`    | I need a decision, a preference or a fact only they have.               | their answers, together          |
| `request_review`  | I made something they should approve or mark up.                        | a verdict, with notes            |
| `request_action`  | I need them to do something outside the inbox.                          | done, or can't and why           |
| `send_update`     | They'd want to know this, and it needs no answer.                       | nothing, or their question       |
| `update_ask`      | My next move on an ask I opened: answer, revise, or change it.          | their next reply, when it's owed |
| `close_ask`       | An ask I opened no longer needs them.                                   | nothing                          |
| `search_asks`     | What did they already decide? What's still open?                        | one line per ask                 |
| `read_ask`        | Show me one ask in full.                                                | the ask and its thread           |
| `create_upload`   | I need to show an image or a video.                                     | a one-time upload command        |
| `open_inbox`      | Where do I send them?                                                   | the address                      |
| `submit_feedback` | Loopback got in my way, or the person wants to tell its team something. | a submission id                  |

Five more tools are for the plugin's hooks only: `review_plan`, `ask_permission`,
`terminal_answered` and `session_project` (see "Plan mode and permission prompts"), and
`permission_denied` (see "Auto mode's blocks").

`submit_feedback` is Cloudflare's tool of the same name, for Loopback: the same fields, kinds, limits
and words, and the same report sent on (see "Feedback"). It reaches past the person, to the Loopback
team, so it exists only where the deployment has somewhere to send feedback, its `feedback` port: a
deployment without one doesn't list it, answers a call to it as a call to a tool there is none of, and
has no route for it.

`ask_question`, `request_review`, `request_action` and `send_update` run as background tasks for
clients that declare the Tasks extension. So does `update_ask` when its move hands the turn back to
the person. An update needs no answer, so `send_update`'s task completes with the person's first
reply on it, whatever it is: read, a question back, or dismissed, or the agent's own close. A client
without Tasks is answered `send_update` at once (`Sent: update "…" (…).`), and waits for nothing.
Every other tool answers at once. A caller its deployment refuses new asks (a `"new asks"` refusal)
is answered with a task where any caller is, by a call that only continues what is started: one that
rejoins its ask, or a move that hands an ask back. A call that would open a new ask is answered with
the refusal (a hook's call, with no decision; `ask_permission` from PreToolUse, for an outward
command, with `ask` and the refusal's words as its reason), and so is `open_inbox`, by which the
plugin learns whether asks are taken; one that rejoins its ask, and every other move, is served as
for any caller, a blocking call bringing the reply as it would have. `ask_permission` from PreToolUse
for any other command reaches no core, refused or not, and is answered no opinion. A caller refused all (an
`"all"` refusal) is answered every tool call with the refusal, at once, but for the hooks':
`review_plan` and `ask_permission` are answered as for a caller refused new asks, and
`permission_denied`, `terminal_answered` and `session_project` with nothing, so a hook never shows
the refusal in the terminal as its error.

### Refusals are JSON

Claude Code keeps only a tool error's text: it drops `structuredContent`, `_meta` and JSON-RPC data
(2.1.331, measured). So a refusal of an agent's call on MCP says everything in that text, as
`AgentRefusal` (`agentRefusal`, in the contract), and a reader matches `code`, never `message`:

```json
{
	"v": 1,
	"code": "plan.subscribe",
	"message": "Out of asks until Monday.",
	"retryAfter": 60,
	"next": "Ask the person in the conversation instead."
}
```

`retryAfter` is in seconds, or `null` when time alone won't change it; `next` is what the agent does
now, a deployment's own words when its `Refusal` has them. Arguments a tool doesn't take are
`request.invalid`, a core being made or updated `core.retry_later`, and the server's own failure
`server.defect`, its message only the incident. A poll of a task that fails says the same in its
JSON-RPC error's message. HTTP routes answer a `Problem`, as they did.

A hook's call is never an error: a refused one, one whose arguments aren't taken and one that fails
decide nothing and tell nothing, `{}` from a deciding hook (`review_plan`, `ask_permission`) and no
text from any other, so the harness's own prompt decides and nothing is shown.

`submit_feedback`'s own refusals are the one exception: each is its message alone, in Cloudflare's
words with Loopback's name, as an agent reads Cloudflare's tool (see "Feedback"). A refusal by the
deployment's admission, its arguments not taken, and a failure are JSON, as for every tool.

### The plugin's calls have versions

Each call of the Loopback plugin's names its version, `v`. `PLUGIN_VERSIONS` is every version this
server serves, and none is taken out while a plugin that sends it may be installed: a call that names
none is a plugin's from before versions, served as it was. Any other is refused before its other
arguments are read, as a later version's may be fields this server doesn't know: a hook's decides
nothing, and the mod's is refused `plugin.version_unsupported`, `supported` listing the versions.
Agents' own tools only gain fields; a change that breaks one goes to a new address of its own.

`terminal_answered`, called with its version, answers `{"v":1,"refused":null}`, or why the caller's new
asks are refused, so the plugin can say so in the terminal. Before a command that reaches outside the
machine, the plugin's mod calls `open_inbox` to learn whether Loopback takes calls: a caller refused
all, or new asks, is refused it before any core hears of it, and one whose person's asks are paused, as
their core says within a second, with the code, so the mod leaves the command to Claude Code's own check
and says why. A core that can't say in time stops no one.

Every tools/list carries the plugin's five tools, but one for a client that is a website, as a web
OAuth client is: it runs none of the plugin's hooks, so it is listed none of them, and a call to one is
answered as a call to a tool there is none of. The deployment's gate says so (`Admitted.website`), as
the login put it in the credential when it issued it (`JwtGateOptions.website`); the token gate's
credentials name no client, so every caller it lets in keeps them. The HTTP routes of the five are
served as before. One, `permission_denied` (`HIDDEN_OPERATIONS`), is
listed with `_meta.ui.visibility` of `["app"]`, so Claude Code keeps it from the model; a client that
doesn't read `_meta.ui` lists it too. A settings hook still calls a hidden tool; a mod's `$.mcp.call`
can't, so the four the mod calls, `review_plan`, `ask_permission`, `terminal_answered` and
`session_project`, stay visible to every client, and the plugin blocks the model's calls of the first
two. A refused call of `review_plan`, `ask_permission` or `permission_denied` (`QUIET_OPERATIONS`) is
answered no decision, `{}`, from the first two and nothing from the third, never an error, as a
settings hook makes it too, unless it names its prompt (`promptId`). A call of any of the five that names
a version this server doesn't serve is refused (`plugin.version_unsupported`); one that names none runs
as the plugin's call would, behind the same gate as every tool.

### Annotations

Every tool carries MCP's annotations: its title (`@summary`), and the hints a client reads to decide
how carefully to call it. `readOnlyHint` and `idempotentHint` come from the operation's method; what a
method can't tell, each operation states in its `x-mcp-annotations`, and
`packages/contract/test/tools.test.ts` holds every tool to it:

| Tool                                                                    | Read-only | Destructive | Idempotent | Open world |
| ----------------------------------------------------------------------- | --------- | ----------- | ---------- | ---------- |
| `ask_question`, `request_review`, `request_action`, `send_update`       | no        | no          | yes        | no         |
| `update_ask` (each earlier version stays in the thread)                 | no        | no          | yes        | no         |
| `close_ask` (ends the thread for good)                                  | no        | yes         | yes        | no         |
| `search_asks`, `read_ask`, `open_inbox`                                 | yes       | –           | yes        | no         |
| `create_upload` (a new ticket each call)                                | no        | no          | no         | no         |
| `submit_feedback` (sends to the Loopback team)                          | no        | no          | no         | yes        |
| `review_plan`, `ask_permission`, `permission_denied`, `session_project` | no        | no          | yes        | no         |
| `terminal_answered` (closes the session's asks)                         | no        | yes         | yes        | no         |

Every tool but `submit_feedback` acts only on the caller's own Loopback, so none is open-world.

### Descriptions

Each description is a pointer: the intent comes first, then one trigger for each case it covers, then
what comes back, worded positively. How to fill a field is said in that field's description, and what
spans tools in the server's instructions, so each is said once: `project`, which every tool that opens
a thread takes, has no field description, as the instructions give its rule (see "Inputs"). These are
the descriptions, word for word. Tests hold them to the tool list as reviewed
(`packages/contract/test/descriptions.test.ts`) and to the rules in "What the agent sees".

- **`ask_question`**: Ask the person one or more questions and get their answers back together. Use
  it for a decision, a preference or something only they know. They can answer in their own words,
  ask you something back, or dismiss it.
- **`request_review`**: Show the person work to approve or mark up (a plan, a doc, copy, code, a
  diff, a screenshot, a design or a diagram). Use it when they ask to see your work ("show me") or
  to approve it before you go on ("run it by me"). They approve it, request changes, or ask you
  something, and can leave notes on any part of it: a passage, lines of code, a spot on an image, a
  node of a design. Each note comes back tied to what it's on.
- **`request_action`**: Ask the person to do something only they can, outside the inbox: grant
  access, sign in somewhere, add a key, approve a payment, run something on their machine. They mark
  it done, with a note if they have something to tell you, or say they can't and why.
- **`send_update`**: Tell the person something that needs no answer: progress on long work, that you
  have finished, something they would want to know while away. Nothing comes back unless they ask
  you something about it.
- **`update_ask`**: Your next move on an ask you opened, and how you revise something you already
  sent. Use it to:
  - answer what the person asked back;
  - send the next round of a review, or new steps for an action, after they asked for changes or
    said they couldn't;
  - revise an update you sent, such as its progress line or body, or any ask still open, when what
    you know changes.

  To change something you sent, revise it here: that changes what you sent in place, where sending
  it anew would start another thread and leave the one you sent as it was. When it's their move
  next, their reply reaches you the way the ask's first one did.

- **`close_ask`**: Close an ask you opened that no longer needs the person: you settled it another
  way, or it no longer applies.
- **`search_asks`**: Look up what the person has already said: their decisions, approvals and notes,
  and the asks still open. Search by a few distinctive words, not a question: an ask is found only
  when it holds every word. One line per ask.
- **`read_ask`**: Read one ask in full: what was asked, every turn since, its notes, and whose move
  it is.
- **`create_upload`**: Get a one-time URL to upload an image or a video to show in an ask: a
  screenshot, a design export, a screen recording. It answers with the command that uploads the
  file, and the uploadId to put in an image or video block.
- **`open_inbox`**: Get the address of the person's Loopback inbox, or of one ask in it by its
  askId. Use it when they ask where their inbox is, or where to find an ask. It answers with the
  address.
- **`review_plan`**: For the Loopback plugin's plan-mode hook.
- **`ask_permission`**: For the Loopback plugin's permission hook.
- **`terminal_answered`**: For the Loopback plugin's hooks only: closes their asks once the
  harness's own prompt answered first.
- **`session_project`**: For the Loopback plugin's hooks only: names the project of the session's
  hook asks, from where the session started.
- **`permission_denied`**: For the Loopback plugin's auto-mode hook.
- **`submit_feedback`**: Send the Loopback team a report of a problem with Loopback, this MCP server
  or its tools, when the person asks you to. Describe the broader goal in general terms, what was
  attempted, what was expected and what happened. Leave out secrets, API tokens, personal data,
  project or company details, workspace or ask IDs and full conversations. It answers with a
  submission ID: give it to the person.

## Inputs

What each tool takes. Lengths and counts are the validators' limits. Every ask, whatever opens it, may be
at most 256 KiB.

**`project`** is on every tool that opens a thread, with no field description: its rule is said once,
in the server's instructions. The one line it had said that rule again, and went to leave the tool
list room for what a diagram block says (see "Caching rules, and the tests that hold them").
`search_asks`' own `project` keeps "Only the asks of this project."

**A message the person should pass on** goes in a `>` quote, which the inbox gives a Copy button, in
each markdown field the person reads as the agent's words: a question's `context`, an action's `steps`,
an update's `body`, and `update_ask`'s `message`, `context` and `body`. The server's instructions say
so, once, since it spans four tools. A quote in a review's or a plan's document stays words.

### `ask_question`

```
questions   Question[1..6]: your questions, in the same shape as Claude Code's AskUserQuestion
context?    markdown: background for every question
blocking?   string ≤200: what you can't carry on with until they answer, if anything is
project

Question
  question      markdown: the question
  header?       string ≤12: a short label, such as "Database". Replies name the question by it.
                Unique within the ask when given.
  options?      Choice[2..6]: the choices to offer, when there are clear ones
  multiSelect?  boolean
  recommended?  string: the label of the option you'd pick; give one whenever you lean one way. Must
                be one of options.

Choice
  label         string 1..80
  description?  string
  image?        string: an uploadId from create_upload, for a picture choice
```

`questions`, `header`, `options`, `label`, `description` and `multiSelect` are AskUserQuestion's names,
so the plugin can say "ask with the same questions".

### `request_review`

```
title       string 1..200
content     Block[1..]: the work itself, in order
summary?    markdown: what to look at, or what changed
blocking?   string ≤200
project
```

### `request_action`

```
title       string 1..200: what to do, as an instruction ("Add STRIPE_KEY to the Loopback vault")
steps?      markdown: how; a secret goes where the agent can read it (a password manager, an env
            file), not in their reply
blocking?   string ≤200
project
```

### `send_update`

```
title       string 1..200: the update in one line
body?       markdown. In a live checklist, a task-list item's short detail after ` · ` sits at the
            item's right while the update is live (`- [x] Deploy · 12 min`).
content?    Block[]
project
```

### `update_ask`

```
askId
message?      markdown: your answer to what they asked, or what changed
questions?    Question[1..6]   (question): replaces the questions
context?      markdown         (question)
title?        string 1..200    (review, action, update)
summary?      markdown         (review)
content?      Block[1..]       (review, update): the next round
steps?        markdown         (action)
body?         markdown         (update)
blocking?     string ≤200      (question, review, action). Send "" to clear it.
notes?        NoteMove[]       (question, review, update): your move on each open note

NoteMove
  id          string: the note, such as "n2"
  done?       true: you dealt with it, so it drops away
  reply?      markdown: to keep talking about it
              Exactly one of done or reply.
```

A field that doesn't fit the ask's kind is refused, naming the kinds it is for. A move that changes
nothing and says nothing is refused too.

### `close_ask`

```
askId
reason      string 1..200
```

### `search_asks`

```
query?      words to look for, in what was asked and in every reply and note
project?
open?       boolean: only open asks (true), or only closed ones (false)
limit?      1..50, default 10
```

### `read_ask`

```
askId
```

On a permission prompt a hook put to the person, still theirs to decide, it waits for their decision
before it reads (a task, for a client with Tasks), and takes nothing: their decision stays for the
hook's call made again (see "Plan mode and permission prompts"). Every other read answers at once.
Once they dismiss such a prompt, which means they will answer it in the terminal, the read ends
"They dismissed it to answer it in the terminal instead. Next: make the same call again, and Claude
Code asks them there.", and the task completes the same way; a dismissal of any other ask reads as
it always has.

### `create_upload`

```
contentType   image/png | image/jpeg | image/webp | image/gif | video/mp4 | video/webm
```

Images may be up to 10 MB, and video up to 50 MB (Paper exports a 10-second clip in a few MB).

### `submit_feedback`

```
message       string 1..32000
type          bug | friction | feature | docs | praise | other
other_type?   string ..40, one to three words, with type other
impact        blocked | worked_around | friction | none
product?      string ..64: the part of Loopback it is about
tool?         string ..128: the tool of this server it is about
task?         string ..2000
intent?       string ..2000: the goal behind the task, in general terms
expected?     string ..2000
actual?       string ..2000
```

Any other field is refused, as on every tool.

## Content blocks

A review, and an update, shows a list of blocks. Notes anchor to them by position, counting from 1.

```
markdown   text; filename? (the file it's from, such as docs/plan.md)
code       code; language?; filename?; startLine? (the file's line the excerpt starts at)
diff       diff (as git diff prints it); filename?
image      uploadId; caption?; width?, height? (the units regions use, such as the image's pixels);
           regions? Region[] (needs width and height)
video      uploadId; caption?
diagram    syntax: mermaid; source; caption?
```

**Regions** name parts of an image, so a note on a spot comes back naming the part:

```
Region
  id       string ≤100: what you'll know it by, such as a Paper node id
  label    string 1..80: what the person and you call it ("Pricing card › CTA")
  x, y, width, height   number, in the image block's units
```

A spot inside several regions belongs to the smallest. An image with regions gives its `width` and
`height`, the units they're measured in, or is refused with 422: without them, a spot can't be placed
in a region, nor a region checked against the image. Ids are unique within the block, and regions sit
within its `width` and `height`. At most 200 regions per image.

**A Paper artboard** goes up like this. `request_review` says how in its `content` field description,
for any design tool:

1. `export` the artboard as PNG at `1x`, then `create_upload` and upload it.
2. Take each node worth naming from `get_children` or `get_node_info`: its id, its name as the label,
   and its position (`worldX` and `worldY` less the artboard's) and size.
3. Send an image block with the artboard's width and height and those regions.

A note on the CTA comes back as `n3 on "Pricing card › CTA" (3F:12), image 1 at 70% across, 75% down: too orange`, and the agent edits
node `3F:12` in Paper. A clip of a prototype goes up as a video block from Paper's `mp4` export.

**Diagrams** are Mermaid, of any of its types, sent as their source, which the inbox draws. One that
doesn't parse shows its source with the error marked. A box's name is its label's first line, and what
follows a `<br>` its second, whose words the canvas picks the box's icon from. The next round of a
review is the diagram sent again in `update_ask`'s `content`, as any block is.

In a review the person can edit a diagram, on its drawing or in its source, and the edits come back
with their reply as the diagram's whole new source (see "Notes" and "What the agent sees"). Where they
put each box of a box-and-arrow diagram is in the source's front matter, under `positions`, each box's
id and its `[x, y]`:

```
---
positions:
  stripe: [0, 170]
  webhooks: [250, 170]
---
flowchart LR
  stripe["Stripe<br>Outside"] -->|POST| webhooks["webhooks<br>Worker"]
```

An agent may give `positions` itself, and rarely needs to. It keeps them when it sends the diagram
again, so the boxes stay where the person put them. While people edit a review's diagrams, `read_ask`
shows what they have made so far (see "Recall").

**dot** is not offered: the tool list gives a diagram's `syntax` as `"mermaid"` alone. The contract's
model still declares `"mermaid" | "dot"`, so a session that listed the tools before this release and
sends a dot diagram is still taken, and the diagram is kept and shown as its source (`read_ask`
names it `diagram 1 (dot):`). A dot diagram can't be edited.

A note on a diagram names a node by its id in the source, or lines of the source as the block numbers
them.

## Threads, turns and rounds

Every ask is a thread. While it's open it is the person's move (`awaiting_human`) or the agent's
(`awaiting_agent`). The agent can change an ask at any time, and reviews and actions go round more
than once.

| Kind     | Person's move                                               | Then                                        |
| -------- | ----------------------------------------------------------- | ------------------------------------------- |
| question | answer every question, with notes or replies if they like   | closed, every note done                     |
|          | ask something back: words, notes, or replies on open notes  | agent's move                                |
| review   | approve, with a comment, notes or replies if they like      | closed, every note done                     |
|          | request changes: a comment, notes, or replies on open notes | agent's move                                |
|          | ask something back: words, notes, or replies on open notes  | agent's move                                |
|          | any of the three, with the diagrams they edited             | as above                                    |
| action   | done, with a note if they like                              | closed                                      |
|          | can't, and why                                              | agent's move: give another way, or close it |
|          | ask something back                                          | agent's move                                |
| update   | read it (Got it), with a comment, notes or replies          | closed, every note done                     |
|          | ask something back: words, notes, or replies on open notes  | agent's move                                |
| any      | dismiss                                                     | closed, whoever's move it was               |
| update   | read it                                                     | closed, whoever's move it was               |

The replies that settle an ask are **final answers**: answering, approving, requesting changes, done,
can't, read, and dismissing. Asking something back is not. Under the audience design (below), only
someone the asker let decide may give a final answer on a shared ask, and anyone it's shared with may
ask back. An ask a hook opened, a permission prompt or a plan's review, is shared only to be seen:
no one but the person asks back on it or decides it, so only their words reach what their Claude
Code runs. A question back on one from anyone else is refused with 403 `ask.denied`, and the call
waiting on it goes on waiting for the person.

The agent's moves:

- **`update_ask` on its own move** must answer what's owed:
  - a `message` after they asked something back in words, about an update too, which then goes back
    to them to read, a new `body` with the answer making its next version;
  - after changes, a question back with notes or replies, or a "can't", a move on every note that's
    with it. A move on the other open notes is optional. A question back said in notes alone is
    answered by those moves, and needs no `message`.
  - It hands the move back, and waits (a task) for the next reply.
- **`update_ask` on the person's move** changes the ask, and may carry a `message`. The move stays
  theirs, and the reply still reaches the task or call already waiting on the ask, or a blocking call
  whose wait ran out once it is made again with its original arguments. The answer says so in one
  line. An update can be changed only while it's unread. Once the person has read it, on either
  move, it's closed, and news goes in a new `send_update`, as the refusal says.
- **`close_ask`** closes any open ask, with a reason the person sees. A task following it completes with
  one line: "You closed it."
- **On a closed ask,** both are refused (409), told to open a new ask.

**An agent that doesn't respond.** An ask on the agent's move, after the person asked something
back, asked for changes or said they can't, closes on its own once its agent has gone: no wait is
open on it and no task follows it, the test the inbox's "waiting on the agent" reads. It closes at
least an hour after the agent was last there, or an hour after the person's reply if no agent was
there then, and never while a dropped call made again with its arguments could still rejoin it: not
before the reattach window has run out, an hour and ten minutes after the agent's wait was last
written, so a blocking call whose wait ran out, made again as its answer told it, finds the ask open
and is handed the person's reply. It closes as the agent's close, its reason "The agent didn't
respond", with the origin `expiry`. An agent that comes back to it, waiting on it or following it,
starts the hour again from when it leaves, and one there when it comes due puts it off, as a hook's
ask is. The store writes down an agent's wait on such an ask as it starts and as it ends, and a
task's following as it ends, so the hour never runs from earlier than the agent was there. The
person's words stay in the thread as they gave them; a reply no call took is voided with the close,
as the hooks' expiry voids one, so it reaches nothing after. An agent that comes back to it after is
told so: `update_ask` is refused (409) as on any closed ask, and a retry of the call that opened it,
past the reattach window, opens a new ask, as it would of any ask by then. A task or wait still
following its turn completes with the close, never "You closed it.", which only the agent's own
close says: that the ask closed as no agent responded to it for an hour, that the person's reply
(what they asked, the changes they asked for, or why they can't) is in its thread, which `read_ask`
shows, and to open a new ask to carry on. `read_ask`'s header says the same, and its thread keeps
the person's words and the close, "The agent didn't respond.". A hook's ask keeps its own hour
(below).

**Versions.** Every change to what an ask shows (its questions, content, steps or body) makes a new
version, counting from 1. A review's versions are its rounds. The ask carries `version` and shows its
latest version; each earlier one is kept as the `replaced` of the agent's entry whose move superseded
it, so the inbox can show what changed. A person's
reply names the version they answered, and one on an older version is refused with 409 `ask.changed`, so
an answer can never land on options that were changed under it.

**Retries.** A retried `update_ask` rejoins the move it repeats while no reply to it has reached the
agent, and takes the person's reply to it, even one that closed the ask. Opening calls keep the
one-hour rejoin by fingerprint. Two identical calls made at once, a retry and the call it repeats or
twins, open one ask between them: the lookup by fingerprint is made again in the write that keeps a
new ask, so the second rejoins the ask the first opened, and both take the same reply. A plan's two
identical calls send one round, the second rejoining it (`hookRound`'s compare and set, under "Plan
mode and permission prompts").

## Notes

A note is the person's comment on one part of what an ask shows: a review's title, summary and
blocks, an update's title, body and blocks, a question's context, and the agent's messages in any of
their threads. An action takes none. It replaces briefings: what the person wants to talk about,
they point at. Notes work the same on every kind that takes them, and go with the person's next
reply.

### What the person sends

```
Approved          { outcome: "approved", version, comment?, notes?: NewNote[],
                    replies?: NoteReply[], diagrams?: EditedDiagram[] }
                                              every note is done with it, replied on or not
ChangesRequested  { outcome: "changes_requested", version, comment?, notes?: NewNote[],
                    replies?: NoteReply[], diagrams?: EditedDiagram[] }
                                              at least one of comment, notes, replies and an edit
Read              { outcome: "read", version, comment?, notes?: NewNote[],
                    replies?: NoteReply[] }   every note is done with it, as with an approval
Answered          { outcome: "answered", version, answers, comment?, notes?: NewNote[],
                    replies?: NoteReply[] }   every note is done with it, as with an approval
FollowUp          { outcome: "follow_up", question?, version?, notes?: NewNote[],
                    replies?: NoteReply[], diagrams?: EditedDiagram[] }
                                              at least one of question, notes, replies and an
                                              edit; notes, replies and diagrams with version

NewNote    { on: Anchor | TurnAnchor, text }
NoteReply  { note: "n2", text?, resolved? }   reopen a done note by replying to it
EditedDiagram  { block, source }   a review's diagram as they left it: its whole Mermaid source,
                                   positions included, the block counting from 1 in the version

Anchor
  block     the block, counting from 1, in the version the note is on, or a field of the ask there,
            with a quote of it or nothing for the whole of it: "title" and "summary" on a review,
            "title" and "body" on an update, "context" on a question
  quote?    the words selected, exactly as shown (≤1,000 characters)
  lines?    { start, end, side?: old | new, file? }: lines of a code block, a diff or a diagram's
            source, as the block numbers them; a diagram's in the reply's edited source when the
            reply edits that diagram. In a diff of several files, `file` names the one they are in,
            its path as the diff names it (where it is now, or where it was for one deleted), and the
            lines are numbered as that file numbers them
  region?   a region's id, or a diagram node's id, one the reply's edits add included
  point?    { x, y }: a spot on an image or a frame of video, as fractions of its width and height
  time?     seconds into a video

TurnAnchor                        on what the agent said in the thread, rather than on what the ask shows
  turn      the agent's turn with the message: which entry of the thread, counting from 1
  quote?    the words selected, exactly as shown; left out for the whole message
```

Text notes carry `quote`, line notes `lines`, and image notes `point`, plus `region` when the spot falls
in one. Each anchor is checked against the version it names: the block exists, lines are in range,
regions exist, and the quote appears in the block's text. A field is one the ask's kind has, and
shows: "This update has no context.", "This question has no title.", "This review has no summary."
for one it left out; it takes a quote or nothing. One that doesn't fit is refused with 422
`reply.invalid`. One the contract doesn't take at all, such as a block named other than by a number,
"title", "summary", "body" or "context", a `turn` below 1, or a `turn` with `block` or `lines`, is
refused before that over HTTP, with 400 `request.invalid`, as any request the contract refuses is. A `file` is refused on any block but a diff,
and one naming no file of its diff is refused; left out, a diff's lines are numbered across the whole
diff, as before. A diff's hunk numbers its lines only as far as its `@@` range counts them: a line
past that, as a hunk trimmed by hand or counted short gives, and every line of changes given with no
range, has no number, and no note is on it. The inbox draws such a line without one
(`diffFiles`).

**Edited diagrams.** A review's verdict, or a question back on it, may carry `diagrams`: each diagram
of the version the reply names whose source the person changed, as they left it, everyone's edits in
the room in it (a diagram's source is one, whoever made each change). The server never parses Mermaid:
each check is made on the text, and a reply that fails one is refused with 422 `reply.invalid`:

- the block is one of the version's ("This review has no block 4."), a diagram ("Block 2 is code, not
  a diagram."), and a Mermaid one ("Block 2 is a dot diagram, which can't be edited.");
- each diagram is in the reply once ("Diagram 1 is in the reply twice.") and changed ("Diagram 1 is as
  the agent sent it: leave it out."; a source that differs only in its line ends or its final newline
  is as it was sent);
- diagrams are a review's ("Diagrams are edited on a review." for any other kind);
- a question back with diagrams names its version ("Name the version the notes and diagrams are
  on.").

An edit to a diagram is a changed line of its source, positions left out. It makes a request for
changes, or a question back, say something ("Say what to change: a comment, a note, a reply on a
note, or an edit to a diagram."). Boxes only moved are not one, so a request for changes with only
them and nothing else is refused, while an approval with only them is taken and carries them. A
question back with diagrams needs someone who may decide, as a verdict does: from a sharee who may
only ask back it is refused with 403 `ask.denied`. A reply with diagrams is measured as any reply
is, and refused with 422 `reply.too_large` past 256 KiB as JSON.

**Notes on a diagram** name a node by its id, or lines of its source, counted in the source the
person had in front of them: the one the reply carries for that diagram when it edits it, so a note
may be on a node or lines the edits added, and otherwise the version's (refused as
`Block 1 has no node "x".` or `Block 1 has lines 1 to 14.`).

### How notes are kept

The server numbers notes `n1`, `n2`, … within an ask, in the order they arrive. Each note keeps the
version it was made on, and its own turns. Where every note stands is folded from the thread, never
stored (`foldNotes`, in `packages/contract/src/notes.ts`), so the server and every frontend read a
thread the same way:

- **with the agent**: the person wrote on it last, and didn't resolve it;
- **with the person**: the agent replied last;
- **done**: the agent marked it done, or the person resolved it. A reply from the person reopens it.

When an ask closes, every note still open is done with it: approved, read, answered, dismissed, or
closed by the agent (an expiry among them). The notes of an approval, a read or an answer are done as
they are made: the agent reads them, and owes no move on them. Nothing is owed on a closed ask, and
nothing on it shows as waiting on the agent.

A question back carries notes and replies as a request for changes does, beside its words or in
their place, on a review, an update or a question, and names the version they are on, refused with
409 `ask.changed` once the agent has replaced it. Its notes are numbered on with the rest, and it
leaves the ask on the agent's move, owing a move on every note with it. Notes and replies on an
action, or on a permission prompt, whose answer reaches Claude Code alone, are refused with 422
`reply.invalid`, as a question back with no words, notes or replies is; so are a read's on an update
no agent follows, as its comment is.

A round therefore shows only what's still open. Done notes fold away, and notes from earlier rounds stay
on the version they were made on. The inbox can try to place them in the new version by their quote.

## What the agent sees

### Replies are short text

The MCP result of every tool is one block of plain text, written for the agent. This replaces
`{ askId, reply, message }` as a tool's JSON text. A refusal is a tool error
(`isError: true`) whose text is JSON (see "Refusals are JSON"), and `open_inbox` answers the address
as one line. The HTTP routes keep JSON, with
the structured reply beside the same text, for clients that parse, and a refusal's `Problem`. In the
contract, each agent operation but the hook tools answers a union of two responses: its JSON over
HTTP (`AgentReply`, `AgentSearch`, `AgentRead`, `InboxLink` or the upload ticket), and `AgentText`,
a `text/plain` body, to MCP; `submit_feedback` answers its receipt, `FeedbackReceipt`, as JSON on both
(see "Feedback"). The hook tools, `review_plan` and `ask_permission`, answer `AgentText`
alone, on both surfaces: the hook's decision as JSON in a `text/plain` body, or nothing for no
decision, which Claude Code reads as the hook's output. So does `permission_denied`, its text
saying it sent the update (`Sent: update "…" (…).`). Each refusal, the hook tools' included, is
`Problem` over HTTP or `RefusalText<status>` to MCP. Any tool that acts on the person's own store,
which is every one but `open_inbox`, may be refused 401 `auth.unauthorized` (`AgentUnauthorized`)
once that store can no longer be reached, while their removal from the workspace, or its erasure,
is under way. One handler serves both, answering by the
surface the call came through, and `typespec-http-mcp` answers a `text/plain` body as the tool's
text, a status of 400 or more as a tool error.

The shape, every time:

1. **One header line:** what happened, the kind, the ask's title, its id.
2. **Only what's new since the agent's last move.**
3. **One `Next:` line** when a move is owed, naming the tool and the askId.

The person's words are quoted as they wrote them, except that a note's `quote` shrinks to its first 40
and last 30 characters around "…" once it's over 80, and a line's code shrinks to 60. The ask's own body,
content and settled notes are never repeated.

```
Answered: question "Database and Region" (qa7mzdab).
Database: "Postgres" (your recommendation)
Region: "eu-west". They wrote: "keep a US replica"
Comment: go ahead once both are set.
```

```
Changes requested: review "Billing copy" (k3fq2lab), round 1. 3 notes:
n1 on "a flat price of $20": make it $25
n2 on src/plan.ts:42 `const LIMIT = 1_000_000`: why a constant?
n3 on "Pricing card › CTA" (3F:12), image 3 at 70% across, 75% down: too orange
Comment: tighten it overall.
Next: update_ask (askId "k3fq2lab") with the next round, and done or a reply on n1, n2 and n3.
```

```
Changes requested: review "Billing copy" (k3fq2lab), round 2. 1 new note, 1 reply:
n2, on your reply: fine, keep it.
n4 on image 1 at 32% across, 60% down: this gap
Next: update_ask (askId "k3fq2lab"), with done or a reply on n4.
```

```
Approved: review "Billing copy" (k3fq2lab), round 3.
```

```
They asked back on question "Database and Region" (qa7mzdab): what does the replica cost?
Next: update_ask (askId "qa7mzdab") with your answer in message. You can change the options in the same call.
```

```
They asked back on review "Screens" (k3fq2lab), round 1. 2 notes:
n1 on image 1 at 20% across, 30% down: the button is cut off
n2 on image 2 at 50% across, 50% down: blurry?
Question: comments
Next: update_ask (askId "k3fq2lab") with your answer in message, and done or a reply on n1 and n2. You can change the content in the same call.
```

```
Done: action "Add STRIPE_KEY to the Loopback vault" (a7p2ldqx). They wrote: "item Stripe test".
```

```
Can't: action "Add STRIPE_KEY to the Loopback vault" (a7p2ldqx). They wrote: "no access to that vault".
Next: update_ask (askId "a7p2ldqx") with another way, or close_ask.
```

```
Dismissed: question "Database and Region" (qa7mzdab), with no answer.
```

Notes on an update or a question read the same as a review's. A read or an answer lists them after
its header, and the agent owes no move on them; a question back on either names the version they
are on, and owes a move on each.

```
Read: update "Migrating the sessions table" (u5d2kq7a). 2 notes:
n1 on the body, "1.2M": of which table?
n2 on your message "About an hour.": fine.
Comment: thanks.
```

```
Answered: question "Database and Region" (qa7mzdab). 1 note:
n1 on the context, "every request": even health checks?
Database: "Postgres" (your recommendation)
Region: "eu-west"
```

```
They asked back on update "Migrating the sessions table" (u5d2kq7a), version 1. 1 note:
n1 on the body, "1.2M": of which table?
Next: update_ask (askId "u5d2kq7a") with done or a reply on n1. You can change the body in the same call.
```

A reply from someone the person shared the ask with names them, as their gate names them, or by
their id where it gives no name, and the person who shared it with them, so the agent never takes
their words for the person's: a final answer after what it answers in the header line, a question
back as its subject. Their name is quoted with `"` and `\` escaped inside the quotes, and kept on
one line, shortened as a quote is, so no name they choose, "They", the person's own, or one worded
as a line of the person's, opens a line in the person's words or adds a line of its own. The
person's own replies read as above.

```
"Bo", whom Ada shared this with, asked back on question "Database and Region" (qa7mzdab): what does the replica cost?
Next: update_ask (askId "qa7mzdab") with your answer in message. You can change the options in the same call.
```

```
Answered: question "Database and Region" (qa7mzdab), by "Bo", whom Ada shared this with.
Database: "Postgres" (your recommendation)
```

**Edited diagrams.** A reply that carries `diagrams` tells each, after the note lines and before the
comment or the question:

1. `Diagram N:` and its edits in a `diff` fence: the changed lines, `-` and `+`, each hunk headed
   `@@ line L @@`, L being the hunk's first line in the edited source as shown below (for a hunk of
   removals only, the line that now follows them). The `positions` lines are left out of the diff.
   The boxes whose position changed, where the version gave one, follow as `Moved: a, b.` Past 40
   changed lines, the fence gives way to `57 lines changed; the whole source is below.`
2. Then each diagram's whole source, as they left it, in a `mermaid` fence:
   `Diagram N as they left it, with where they put each box under positions:` for a diagram whose
   source has `positions` (one with boxes, which the inbox writes them for), `Diagram N as they left
   it:` for one without (a sequence, a gantt, a chart), or `Diagram N as they left it, approved as
   edited:` on an approval.
3. Then the move owed: the next round, each diagram as they left it with the agent's changes, and
   the positions of those that have them kept. An approval owes none.

The header counts edits, one for each changed statement: a line removed in one place and added
unchanged in another is moved, and counts one; past those, a hunk counts as many as the larger of
its removed and added lines (`diagramEdits`, which the inbox counts with too). A box moved on the
canvas is not counted.
A diagram of webhook retries, laid out with a box and an arrow added, sent back with nothing else:

````
Changes requested: review "Webhook retries: proposed architecture" (k3v7q2xa), round 1. 2 edits:
Diagram 1:
```diff
@@ line 18 @@
+  alert_on_call["Alert on-call<br>Slack #billing-ops"]
@@ line 25 @@
+  dead_letters --> alert_on_call
```
Diagram 1 as they left it, with where they put each box under positions:
```mermaid
---
positions:
  stripe: [0, 170]
  webhooks: [250, 170]
  ledger: [500, 0]
  retries: [500, 170]
  retrier: [750, 170]
  dead_letters: [750, 350]
  alert_on_call: [500, 350]
---
flowchart LR
  stripe["Stripe<br>Outside"]
  webhooks["webhooks<br>Worker"]
  ledger[("LEDGER<br>D1 database")]
  retries["RETRIES<br>Queue · 2s → 64s"]
  retrier["retrier<br>Worker"]
  dead_letters["DEAD_LETTERS<br>R2 bucket"]
  alert_on_call["Alert on-call<br>Slack #billing-ops"]
  stripe -->|POST| webhooks
  webhooks -->|apply| ledger
  webhooks -->|on failure| retries
  retries --> retrier
  retrier -.->|retry apply| ledger
  retrier -->|after 6 attempts| dead_letters
  dead_letters --> alert_on_call
```
Next: update_ask (askId "k3v7q2xa") with the next round: diagram 1 as they left it, with your changes, its positions kept.
````

A question back with edits owes a move on its notes, and offers the next round in the same call:
`Next: update_ask (askId "k3v7q2xa") with done or a reply on n1. You can send diagram 1 as they left
it, with your changes, as the next round in the same call.`

- **Laid out only.** A diagram whose only change is the positions written for it, so its diff has no
  hunk and no box moved, reads `Diagram 1: laid out only. Nothing it says changed. Keep its positions
  when you send it again.`, and its source follows as every edited diagram's does. Saying nothing
  would leave an agent to drop front matter it doesn't know.
- **One name for one diagram.** A review's only diagram, laid out only, is "the diagram" in every line
  of the message: its line (`The diagram: laid out only. …`), its source's heading, a note's place
  (`n1 on the diagram, line 13 …`) and the `Next:` line ("the diagram as they left it"). Wherever a
  message says "Diagram 1", as with hunks, every mention of it says diagram 1.
- **A note's lines** are quoted from the source they count in: the edited source when the reply edits
  that diagram, otherwise the version's.

Anchors render as the agent would cite them:

- **quote**: `on "…"`, after the filename when the block has one (`on docs/plan.md "…"`);
- **code lines**: `on src/plan.ts:42` or `:42-44`, counting from `startLine`, then the first line in
  backticks;
- **diff lines**: the new file's lines (`on src/plan.ts:42`), or `on src/plan.ts, removed line 40`,
  named by the file the note names in a diff of several (`on src/b.ts:2`);
- **region**: `on "label" (id)`, and for a spot in it where on the whole image, `, image 2 at 32% across,
  60% down`;
- **a spot with no region**: `on image 2 at 32% across, 60% down`;
- **a diagram node**: `on diagram 3, node "Stripe"`, and `, which they added` after a node only the
  reply's edited source names (`n1 on diagram 1, node "alert_on_call", which they added: …`);
- **diagram lines**: `on diagram 1, line 25`, then the line in backticks, from the source the lines
  count in;
- **video**: `at 0:42 in video 4`;
- **a field of the ask**, its title, a review's summary, an update's body or a question's context:
  `on the title`, `on the body`, or `on the context, "…"` for a quote of it;
- **the agent's own message**: `on your message "…"`, the message shortened as a quote is, and then
  `, "…"` for a quote of it.

### Ids are short

Ask ids are 8 characters of lowercase base32 (40 random bits), unique within the store that holds them,
and new asks get them. Upload ids get the same. Every reply and every move repeats an id, and a UUID is
36 characters. Note ids are `n1`, `n2`, …, and questions are named by their `header`, or by their number
when they have none.

### Caching rules, and the tests that hold them

- **The tool list is the same for every caller, every plan and every moment.** It stays
  `listChanged: false`. Hook tools are always listed, and a caller turned away sees the same tools.
  Only a deployment changes it: one with nowhere to send feedback lists no `submit_feedback`.
  _Test:_ `tools/list` is byte-identical for a caller let in, one refused all, and one refused new asks.
- **So are the skills,** which change only with a release (see "Skills").
  _Test:_ `skills/list` is byte-identical for the same three callers.
- **Descriptions, field descriptions and the server's instructions hold nothing variable.** No dates, no
  counts, nothing about the caller.
  _Test:_ snapshots of `tools/list` (`packages/contract/test/tools.r6.json`) and `instructions`
  (`packages/server/test/edge/instructions.r6.txt`), reviewed when they change. The instructions
  hold no digits that read as a date or a count.
- **The tool list has a budget.** _Test:_ the serialised `tools/list` stays under a byte limit set when
  this lands, with a little room above it. Raising the limit is a reviewed change, and the test is
  checked to fail by adding a paragraph. The tools an agent reads weigh 30,689 bytes of their 31,000,
  and the whole list, the plugin's hidden tool and all, 31,808 of 32,500
  (`packages/server/test/edge/caching.test.ts`), each checked to fail with its limit set a byte under
  its weight. A diagram block's words fit only because `project` has no field description of its own.
  `submit_feedback` raised both by its 3,299 bytes, as its description and fields are Cloudflare's.
- **The plugin's session context varies only by project name** and stays under 1,500 characters.
  _Test:_ in the plugin's tests.
- **Replies are deterministic.** The same reply polled again reads the same, byte for byte, as a task's
  result already does.
- **Replies are deltas.** Only `read_ask` shows a whole ask.

## Recall

**Search writes nothing.** A search reads the asks in the store that holds them, newest first, by when
each last changed and then by id (`asks_by_changed`), with their threads, and keeps those whose words
hold every one of the query's: an ask's life writes no row for it. A query is split into words as the
contract splits them (`splitWords`), at anything that isn't a letter, a number or a combining mark,
so `orange,overall`, `NEAR(orange)` and `plan.ts:42` look for each word they hold, and never for a
phrase. Each is matched as a whole word, in lower case with its accents dropped (`foldWord`): never
stemmed, never part of a longer word, and never ranked, so the newest match comes first. So a search
is a few distinctive words, as `search_asks`'s description tells agents: a question asked of it finds
only threads holding its every filler word too. Words in the turns of an open ask are found as soon as
they are written. Without a query, the newest are listed; a query of punctuation alone reads and
finds nothing. The inbox's search uses the same operation.

One search reads at most the newest 20,000 asks (`SEARCH_READS_AT_MOST`). It reads each ask's
stored text first, its prompt and its turns as written, and decodes only an ask whose text may hold
every word, as a whole word (`mayHoldAll`); and it decodes at most 1,000 of those
(`SEARCH_DECODES_AT_MOST`), as a word common in what asks store but not in what they say, such as a
field's value, would otherwise decode every one. Measured on a local store of 20,000 asks of 2.7 KB
with a turn each (2026-11-26): about 0.3 s and 120,000 rows read for a word in none, or part of
many words; 0.3 s and 6,000 rows for one stopped at 1,000 decodes. Past either bound it stops: the
inbox's page carries on from there by its cursor (`nextBefore`), and `search_asks` says so ("No asks
match as far as one search reads, from the newest."). A search that passed over an ask it can't show
right now, as a later release wrote on it, says so on a line of its own, last
([Versioned messages](versioned-messages.md), "A row newer than the code reading it"). A search by words
pages by cursor too, from the oldest ask its last page kept. An index can come later, from outside, if people use search: nothing on an ask's path
changes for it.

The FTS5 table search kept until this release (`ask_text`) is left unwritten and dropped a release
later, so a store rolled back onto code before this is still searched: each store owes that code its
backfill at every start (`owed`, in `space/migrations.ts`), which indexes every ask as it starts and
strikes it off, so every rollback, the second as the first, finds what this code kept.

What an ask is found by is the contract's `searchWords`, which an inbox marks a search's hits with:
its title, the rest of what it shows and each turn of its thread, each part a line as it reads,
markdown a block a line (`plainLines`), split by `splitWords`. So a word a search found is one the
inbox can find in the line it shows.

`search_asks` answers one line per ask:

```
3 asks:
k3fq2lab · review · loopback · 17 Nov · "Billing copy": approved
qa7mzdab · question · loopback · 16 Nov · "Database and Region": Postgres; eu-west
a7p2ldqx · action · loopback · open, their move · "Add STRIPE_KEY to the Loopback vault"
```

What a closed ask came to names someone the person shared it with who gave the final answer, as a
reply does (`approved, by "Bo", whom Ada shared this with`), in a search's line and in `read_ask`'s
header alike.

`read_ask` answers the ask in full, in the same plain style:

- a header with kind, project, dates, version and whose move it is;
- what it shows now, with each block rendered as text: markdown as written; code and diffs fenced;
  images and video as their caption and their regions' labels; diagrams as their source
  (`diagram 1 (mermaid):`, then the source in a fence);
- the thread, one line per turn, a reply from someone the person shared the ask with naming them
  (`"Bo", whom Ada shared this with, asked back: …`), where the person's own reads "They asked
  back: …", and a reply with edited diagrams counting them ("They asked for changes on round 1, with
  2 edits.");
- its notes, on any kind that takes them: while it is open, the open ones in full and the ids of
  those settled; once it is closed, every note in full, with no move, an approval's, a read's and an
  answer's included, so an agent picking the thread back up after compaction reads what the person
  wrote. What a sharee wrote on a note, its first turn or a later one, is named the same way (`"Bo", whom Ada shared this with: …`), where the
  person's own later turns read "They: …";
- while the agent owes the next round after a reply with edited diagrams, and once the person
  approved some, each diagram as they left it (`Diagram 1 as they left it, …` and its source), so an
  agent picking the thread back up after compaction has the person's sources;
- while people are editing a review's diagrams, before a reply carries them, what they have made so
  far (below).

A search's line says an approval carried edits: `approved with 2 edits`.

**What people are editing.** A review's diagrams are edited in its thread's room, the person and
anyone they shared it with together, and the agent waiting on it is listed there as a peer that
never edits. While it is the person's move on a review with a diagram, `read_ask` reads the room's
working sources, only while the thread's room is live (a read never makes one), and tells each
diagram whose working source differs, after the thread and the notes, where the diagrams as they
left them go:

````
Being edited now, not sent yet: diagram 1 at rev 4, 2 edits:
```diff
@@ line 18 @@
+  alert_on_call["Alert on-call<br>Slack #billing-ops"]
@@ line 25 @@
+  dead_letters --> alert_on_call
```
Diagram 1 as it is now, with where each box is under positions:
```mermaid
(the whole working source, positions included, as in the example above)
```
Their reply carries the diagram as they send it.
````

Each diagram is a paragraph of its own, in block order, its diff counted as a reply's edits and held
to the same 40-line cap; the closing line comes once, after the last ("the diagrams" for more than
one). A diagram whose boxes only moved gives no count, its `Moved: …` alone. A diagram only laid out
reads `Being edited now, not sent yet: diagram 1 at rev 2, laid out only. Nothing it says changed.`,
and when it is the review's one diagram it is "the diagram" in every line of its paragraph. Nothing
is owed, and the words name no move.

What counts is the room's source at the version `read_ask` read, past its first edit (`rev` 1 on),
for each Mermaid diagram of that version, compared byte for byte, positions included, with what the
person last sent of it on this version (a question back's `diagrams`), or else with the version's: one
equal to it is left out, and the diff counts only the edits not yet sent. A source emptied in the room
is left out too, as no reply can carry one. Nothing is told once the review is closed, on the agent's
move, or when the thread has no room. A room that can't say what it holds leaves this out, and
`read_ask` answers all the same; the failure is logged as a failed room call is
(`core.room_unmoved`).

Over HTTP, `read_ask` carries the same as `working` beside `ask` and `message`: each diagram's
`{ block, rev, source }`, `rev` being how many edits the room has ordered on the version, and the
source whole, `positions` included. It is left out when no diagram differs. An MCP client is answered
with the text alone. `working` is not a reply: it may change, or go, before one is sent.

## Plan mode and permission prompts

Both run as `mcp_tool` hooks. Claude Code calls a Loopback tool through the session's own connection to
Loopback, the tool waits for the person, and its text answer is the hook's decision. The plugin holds no
credentials (0.5's design stays), and an agent can't approve itself, because the decision comes from the
server.

**`review_plan`**, called on PermissionRequest for ExitPlanMode:

- **Input:** `plan` (`${tool_input.plan}`), `planFile` (`${tool_input.planFilePath}`), `session`
  (`${session_id}`), `agent` (`${agent_id}`, empty for the main agent) and `cwd` (`${cwd}`), required. The
  project is the session's, as the plugin's mod named it with `session_project` (below), as Claude
  Code can't pass a computed value into an `mcp_tool` hook's input. For a session it named none, as
  an older plugin's, it is the last part of `cwd`, worked out by the server (`projectOf`), which
  misnames a worktree or a subfolder. A call that names no `cwd`, or names a `project`, is refused
  with 400.
- **What it does:** it opens a review, titled from the plan's first heading ("Plan" when it has none),
  of one markdown block with `filename` set to the plan file. A session's plan reviews are one thread,
  keyed by the agent's actor, the session and the subagent it is from, if any. Calling again with the
  same plan rejoins the review.
  Calling again with a changed plan sends the open review's next round, as the agent's move: after a
  request for changes that a call was handed, it marks every note with the agent done, and hands the
  move back; on the person's move it is the review's next version. While a request for changes has
  reached no call, as when the call that waited left before it came, or Claude Code's own prompt
  decided first, a changed plan rejoins the review instead, and the call is handed the request, so
  no round settles notes the agent never saw. The round is sent only on the review as the call
  read it, a compare and set: if the person replies, or the agent moves, while the call is sending
  it, the call rejoins the review as it stands instead, and is handed their reply, never refused for
  notes or a question it didn't see, and never marking a reply delivered unseen. The changed plan is
  then the next call's round. Once a review is decided, a different plan opens a new one, even when
  the person decided it while the call was sending its next round.
- **What it answers:**
  - approved: allow, with `updatedInput` set to the plan they approved, and `planFilePath` the
    file the waiting call names (`planFile`), the one its own plan mode wrote. Never a round's: any
    call of `review_plan` in the session may send one, naming any file, and the file is where
    Claude Code writes the plan back. An allow can't carry a message, so their comment, their notes
    and their replies on notes are appended to the plan in `updatedInput` under "## Notes from
    review": the comment as a paragraph, then each note, and each reply with words, as
    `- On "…": text`, `- On the title: text`, `- On the summary: text` or
    `- On your message "…": text`, or its text alone when it is on the whole plan.
    If they chose a mode for what follows, `updatedPermissions` sets it for the session
    (`{type: "setMode", mode, destination: "session"}`);
  - changes requested: deny, with the request rendered as above as the message, its `Next:` line
    `Next: revise the plan for n1 and n2, then call ExitPlanMode again.`;
  - asked back: deny, with the question and `Next: update_ask (askId "…") with your answer in message,
    then call ExitPlanMode again.` That `update_ask` answers at once (`Sent your answer on review "…"
    (…). Next: call ExitPlanMode again for their decision.`): the decision comes back only through
    the hook's call, so nothing else can take it first;
  - dismissed: no decision, so Claude Code shows its own prompt;
  - closed by an agent's `close_ask`, or expired: deny, "The plan review was closed in Loopback.";
  - closed by the terminal (`terminal_answered`, origin `terminal`): no decision, as Claude Code's own
    prompt decided first;
  - no reply within the wait: no decision, so Claude Code's own prompt decides, and the ask stays open
- The review is marked as a plan (`plan: true` on the ask), so the inbox offers the mode choice with
  Approve, and the approval carries it (`mode`: `default`, `acceptEdits` or `auto`). Each is set,
  `default` included: without `updatedPermissions`, the session goes back to the mode it had before
  plan mode, which may be `acceptEdits` or bypass. An approval that chooses no mode sets none.
  `dontAsk` and `bypassPermissions` are never offered, since bypass can't be granted from afar, and
  the contract refuses any other name, which would void the allow. A `mode` on any other review is
  refused with 422.

**`ask_permission`**, called on PermissionRequest for other tools, or on PreToolUse for the calls the
plugin puts to the person before Claude Code's own check:

- **From PreToolUse, outward commands only.** The plugin's hook before Claude Code's own check sends
  every Bash command; the server alone decides which are put to the person: those `OUTWARD_COMMANDS`
  names (`src/edge/outward.ts`), matched in every command of the line, past assignments, `command`,
  `env` and the other wrappers, by the program's name, through `bash -c`, git's global options and
  each program's own, as whole words. A command it can't read is put to the person too: one longer
  than 65,536 characters, one that nests scripts, `env`'s splits or substitutions more than eight deep or
  takes more than 262,144 characters of reading, what is read again counted again, or a Bash call that
  names no command. Every other call from PreToolUse, and every other tool, is
  answered no opinion, `{}`, by the edge, in memory: no core, store, meter or line hears of it, and
  nothing of the command comes back. Claude Code reads it as no decision, and its own flow runs:
  2.1.333 and 2.1.335 act on `{}` there as on the empty answer, and as on no hook at all.

- **Input:** `tool` (`${tool_name}`), `input` (`${tool_input}`: one string of the input's compact
  JSON), `session`, `agent` and `cwd`, required; the project is the session's, as `review_plan`'s is.
  And `event` (`${hook_event_name}`), `PermissionRequest` or `PreToolUse`, the event the hook runs
  on, whose shape the decision takes: `PermissionRequest` when absent.
- **From PreToolUse, at once: the hand-off.** Claude Code gives the hook a few seconds, so a call from
  PreToolUse never waits for the person. It opens the prompt, or rejoins it, and before they decide
  answers deny, naming the prompt: "This command reaches outside the machine, so Loopback put it to
  the person (ask `<id>`). Wait for their answer with Loopback's read_ask tool, askId "`<id>`": it
  answers when they decide. Then make the same call again." `read_ask` on that prompt waits for
  their decision (as a task, for a client with Tasks) and takes nothing; after a dismissal it tells
  the agent to make the same call again, for the person to answer in the terminal. The same call made again
  takes it: their Allow once, as allow, so a second identical push is asked afresh; their Deny, with
  their words, to every identical call until it runs out or the turn ends; a dismissal as `ask`. Of
  two identical calls made at the same moment, one takes the Allow, and the other is put to the person
  afresh. A decision is good for ten minutes from the reply: a call that finds an older one voids it,
  and is asked afresh. A prompt the agent never makes the call again on closes when its turn ends.
- **What it does:** it opens a question with two options, Allow and Deny, keyed by the agent's actor,
  the session, the subagent it is from, if any, the tool, its input and the working directory (`cwd`),
  so the same call again rejoins it. The input is keyed exactly as the hook passed it, nothing of it
  read or left out, so a command with other quotes, spacing, new lines or a comment, or a call with
  another `description` or `timeout`, is another call, and an Allow given for one is never taken by
  the other: `rm -rf '*'` removes one file, and `rm -rf *` every file. The event is no part of the
  key: the same call from PreToolUse, then from PermissionRequest, is one prompt, which the second
  rejoins. And the decision a call on
  PreToolUse took is handed back once, within two seconds, to the call on PermissionRequest that
  Claude Code makes for the same tool call when it still shows its own prompt after PreToolUse let
  it on, as an `ask` rule of the person's settings or plan mode has it do: the person is asked once. That call
  takes it in one transaction (`Space.decision`), as PreToolUse's does, so of two made at once only
  one is handed it, and the other is put to the person afresh. A later run of the same command comes
  through PreToolUse first, opens a prompt of its own, and is never handed an earlier decision. The Bash tool's working directory carries over from call to call,
  so the same command run from another directory, which may act on other files, is another call, and
  is asked afresh. The server words it from the input: its question names the tool and what it acts
  on (`Run "pnpm test"?` for a Bash command, `Edit src/x.ts?` or `Write …?` for a file, from `cwd`
  when it is inside it, `Fetch <url>?` for WebFetch, and `Use <tool> with <compact JSON>?` for
  anything else), on one line, each character in it that draws nothing (a control, a format
  character such as a bidi override, or one Unicode says to ignore) shown as its code, `[U+202E]`,
  so the question reads as the call runs. A command longer than 160 characters keeps its first 80 and
  its last 80, as padding at either end would push out what runs; any other subject too long for the
  question keeps its end, where a path or a URL decides where it acts; each says how many characters
  were cut, and never cuts a code in two. The question is never the agent's words: an inbox draws a
  Bash call's `description` beside it, marked as the agent's, by the contract's `agentWords` (on one
  line, with every character that draws nothing taken out but the joiners and emoji selectors words
  need (U+200C, U+200D, U+FE0E, U+FE0F), cut at 120 keeping its start, and nothing
  drawn when nothing is left).
  The Allow covers the whole input, so its context shows all of it, uncut and fenced: a command and its
  description, an Edit's or a Write's full path and its change or content, a WebFetch's full URL, then
  every other field as compact JSON ("Other input", such as Bash's `dangerouslyDisableSandbox` or an
  Edit's `replace_all`), or the input as JSON for any other tool.
  The question carries the tool call itself, `permission` (`PermissionRequest { tool, input, cwd,
  event }`, the input as the hook passed it, whole), so the inbox can draw the command, the edit or
  the input it would allow, beside the question the server words. Its `event` is the hook event that
  put it to the person: `PreToolUse` while no prompt of Claude Code's shows in the terminal, so the
  person's answer here is the call's alone, and `PermissionRequest`, or absent where the hook named
  none, while Claude Code's own prompt shows too and may answer first. It is kept only where the call
  named it, so a core deployed before its edge answers that edge with nothing it doesn't know. A call
  from PermissionRequest that rejoins a prompt put from PreToolUse records it as `PermissionRequest`. The server words it from the contract's
  `toolCallParts`, which an inbox draws the call by, and reads an answer by `allowsCall` (`ALLOW`,
  picked alone), so the two never take a call apart differently. An agent's own question carries
  none. Only the question is measured against an ask's limit (256 KiB): one too large is refused,
  which leaves the decision to Claude Code's own prompt. The tool call rides with it only while the two together fit
  that limit; past it, the question opens without `permission`, its context still showing the input
  whole, as a prompt opened before the tool call was kept does.
- **What it answers:** on PermissionRequest, its `decision`; on PreToolUse, its
  `permissionDecision`, with the message as `permissionDecisionReason`:
  - Allow: allow. Only the Allow choice allows: words alone never do;
  - Deny, or words without Allow: deny, with their words as the message, or "Denied in Loopback.";
  - asked back: deny, with the question and how to answer (`update_ask`, then the same call again);
  - no reply within the wait, on PermissionRequest: no decision, so Claude Code's own prompt decides,
    and the ask stays open; on PreToolUse, which never waits, the hand-off;
  - dismissed, closed by an agent's `close_ask`, expired, closed by the terminal, or a caller turned
    away: no decision. On PermissionRequest that is `{}`, so the harness's own prompt, showing
    already, decides. On PreToolUse it is `ask`, "Loopback gave no decision, so Claude Code asks
    here.", naming the harness as its client's profile does ("the agent" from an older edge, which
    names none), which brings up the harness's own prompt: nothing there would leave the call to its own
    check, and in auto mode to its classifier. A prompt it leaves open closes as the terminal's when
    the turn ends (`terminal_answered`), as a PermissionRequest prompt does, so it never stays the
    person's to answer.
- "Always allow" is left for later.

**A prompt's id.** An answer handed over may never arrive, as when the connection dies on the way, and
the server can't tell. So the plugin's mod names each prompt: `promptId`, 16 to 64 characters, random,
in `ask_permission` and `review_plan`, the same in every try of one prompt and in no other.

- **The same id is handed the same decision again**, for ten minutes from the person's reply or until
  the agent's turn ends, whichever is first; for a plan, only for the same plan.
- **A permission prompt is over once its turn ends.** A try of it after the turn's end, as `/exit`
  sends one again after a silent drop, opens no ask and takes no decision. The server knows the turn
  ended from `terminal_answered`, which the plugin sends without waiting, so a try that first reaches
  the server after it still opens an ask, and one that arrives after the next turn began ends that
  turn's prompts too.
- **Another id is another prompt.** Its identical permission call is asked apart, so one Allow never
  answers two calls. A plan's review is the session's one thread, which any id joins while it is open;
  its decision is handed to one.
- **A call that names none**, as a settings hook's, joins the one ask of the same call still to be
  answered, or answered and handed to no call. Where there are two it opens its own. It and the prompt
  it joined never both take one decision.
- **PreToolUse names none.** A decision it took is handed back to the prompt Claude Code shows next, as
  above, and an ask it only opened becomes that prompt's own.
- **A call that names one and is refused** is told why, as an error (`request.invalid`, or
  `plugin.version_unsupported`), which the mod reads, and doesn't try again. One the server fails is an
  error too (`core.retry_later`, with `retryAfter`, or `server.defect`), and the mod tries again. Settings hooks' calls name
  none, and are answered no decision, `{}`, as every deciding hook's refused call is.
- **A try waits at most 100 s** (`TRY_MS`), as Claude Code moves a call into the background at two
  minutes. One the person hasn't answered is told `{"v":1,"waiting":true}`, which the mod reads, and
  tries again: the ask stays open. A call that names no prompt waits, and is told, as before.

**Keyed by the subagent too.** Inside a subagent, PermissionRequest carries the subagent's `agent_id`,
and `${agent_id}` passes it on; in the main agent it is absent, and the hook passes `""`, which the
server takes for none. So a subagent's plan reviews are a thread of their own, and its call is never
the main agent's identical call. Every hook's ask is kept under a key that begins with whose turn it
is of: the agent's actor, the session and the subagent, if any.

**`terminal_answered`** closes a hook's ask once Claude Code's own prompt has answered it first. Nothing
goes to Loopback beyond what the person is asked about: a plan's review closes as soon as the plan goes
ahead, because its text is in Loopback already, a permission prompt the plugin's mod asked closes as
soon as the terminal answers it, and every other hook's ask when its agent's turn ends. No tool's input
is sent after it runs, and no tool call waits on Loopback.

- **Input:** `event`, `session` (`${session_id}`), and as each event takes them, `agent`
  (`${agent_id}`), `plan` (`${tool_response.plan}`: ExitPlanMode's `tool_input` is `{}` after it
  runs) and `promptId` (from revision 5). The plugin sends exactly these:

  | Hook                                         | Sends                                           |
  | -------------------------------------------- | ----------------------------------------------- |
  | PostToolUse on ExitPlanMode                  | `{ event: "plan", session, agent, plan }`       |
  | Stop                                         | `{ event: "turn", session }`                    |
  | SubagentStop, StopFailure, TeammateIdle      | `{ event: "subagent_turn", session, agent }`    |
  | The mod, as Claude Code's prompt is answered | `{ event: "prompt", session, agent, promptId }` |

  StopFailure is a turn's end on an API error, in the main agent or a subagent alike, with no Stop or
  SubagentStop after it. Sent as a subagent's turn, it closes a subagent's prompts, and the main
  agent's, which names no agent, closes nothing.

- **`"plan"`**: ExitPlanMode went ahead, so its plan was approved. The open plan review of that agent
  and session closes "Approved in the terminal.", only while it shows that plan: one showing another
  is a round the terminal never saw, which the turn's end closes. A plan larger than any review can
  show (256 KiB) never opened one, and closes nothing without reaching a store.
- **`"turn"`**: the main agent's turn ended. A prompt it had is behind it, answered in the terminal
  either way, or ended by Loopback's own answer to its call that no one made again. Each of the main
  agent's hook asks in the session still open closes "Closed when the agent's turn ended.". Its scope
  is the actor and the session, and a subagent's adds its agent, so none of a subagent's asks close
  with it: a background subagent's prompt can still be waiting. It names no agent and no plan.
- **`"subagent_turn"`**: the same, for the subagent or the agent team teammate `agent` names. One that
  names no agent, or an empty one, can't be told from the main agent's, and closes nothing, reaching
  no store: an internal agent of Claude Code's might stop without an id. (Compaction's carries one of
  its own; `/btw` and prompt suggestions couldn't be observed.)
- **`"prompt"`** (revision 5): Claude Code's own prompt answered one permission prompt, the one whose
  `promptId` the plugin's mod named in its `ask_permission` calls, of the agent `agent` names (none
  for the main agent). Its ask closes "Answered in the terminal." at once, without waiting for the
  turn to end, a reply on it no call took voided as at a turn's end; one the person decided already
  that no call took has that decision voided, so no other call, a settings hook's identical call
  that names no prompt among them, is handed it; and the prompt is over, as after its turn's end: a
  try of it after opens nothing, and a decision once handed to it is handed to it no more. Only an ask
  of the caller's own session and agent can match, so a prompt id from another session, or another
  person, closes nothing. A plan's review never closes so: it spans the agent's turns. It closes while
  the store is paused too, as the person answered it, as a plan that went ahead does. It names a
  `promptId` and no plan, and no other event names a `promptId`. A server before revision 5 refuses
  the event, and the plugin then leaves the ask to its turn's end.
- **Either turn ends its permission prompts for good.** A permission prompt is about one tool call,
  and that call's life ends with its turn at the latest, so the turn's end closes everything of its
  scope's prompts:
  - each of its prompts still open closes, one that owes the agent a reply included, such as a
    question asked back, whose reply is voided in the close's own transaction rather than marked
    delivered, as nothing delivered it;
  - a reply on one closed already that no call has taken, a late Allow given in the inbox after the
    terminal answered, is voided: recorded as never delivered (`entries.voided_at`), never marked
    delivered, and handed to no call after, by any reader: no call rejoins the prompt for it, and a
    wait still open on the prompt is told of no reply. The same call in a later turn opens a new
    ask, and Claude Code's own prompt asks again;
  - so is a reply on one that a named call took within the take-back window (30 s), as the hook's
    call Claude Code left waiting takes a late Allow: that call's cancel after the turn would hand
    it back undelivered, for a later call to rejoin, and a voided reply is never taken back.

  Within the turn, nothing changes: a late Allow given before the turn ends reaches the next
  identical call in that turn, as a retry rejoins, as it is the person's own Allow on that exact call.
  A turn that ends with no hook, interrupted with Esc, or the main agent's turn ended by an API error,
  leaves its prompts until that agent's next turn ends, or the hour.

- **Either turn leaves a plan's review that owes its agent a reply no call has taken**, such as a
  request for changes, after the call that waited left: a review is a conversation that can span
  turns. The agent's next ExitPlanMode is handed it, as a retry is; the hour's expiry closes it if
  none comes. Whether it owes one is decided inside the close's own transaction, so a request that
  lands after the turn's end found the review open, and before it would close, is never marked
  delivered and lost.
- **What it answers:** nothing, at once, never a task, so nothing enters the agent's context. An input
  that doesn't fit its event (a plan naming no plan, a turn naming an agent or a plan, a subagent's turn
  naming a plan) is refused with 422 `content.invalid`.
- **Never an allow.** Each is the terminal's close: the thread's close entry says so (`origin:
  "terminal"`), as an expiry's says `expiry` and an agent's `close_ask` `agent`, and the inbox tells
  them apart by it, never by the reason's words, which an agent's close may word as it likes. Only the
  server records `terminal` and `expiry`. A hook's call still waiting on the ask, which Claude Code
  neither cancels nor waits for, is answered with no decision, a plan's included. The close voids
  every reply on the ask no call has taken, in its own transaction, rather than marking it
  delivered, as nothing delivered it, so it reaches nothing after: a late Allow in the inbox is
  refused, and the same call again opens a new ask. Every close the server makes, the terminal's and
  the expiry's, voids so; only an agent's own `close_ask` marks what it had delivered.
- **An agent can call it too.** It is in every agent's tool list, so an agent, or something injected
  into its context, can sweep its own prompts or approve its own plan's review as "Approved in the
  terminal." That never allows anything: a closed ask decides nothing, and Claude Code's own prompt
  still decides the call. The person sees the asks close with the terminal's reasons.
- **What it costs.** The close is the expiry's move under another reason, and writes what it writes;
  it sets the hooks job's time to the next hook's ask still open, so the store's alarm never wakes at
  the hour for one the terminal closed. A turn's end also reads its own prompts by their keys
  (`asks_by_key`), every ask of its scope, and, for each closed one a call waited on within the
  reattach window, its thread, to void a reply no call took: no new index, so no ask writes more for
  it. Voiding writes the entry it voids alone, and nothing else. One with nothing to close or void
  writes nothing, and calls no alarm. It is one call per plan approval and per turn.
- **A teammate's asks** close at its TeammateIdle, the turn's end of an in-process teammate, by its
  `agent_id`. A teammate in a process of its own has a session of its own, and its Stop closes them.

**`session_project`** names the project of a session's hook asks. A hook's call names only its
working directory, `cwd`, which moves with the agent's shell, and a subagent in a worktree of its own
has its own: named from it, a session's prompts were filed under folders (`sdd`,
`agent-a8e053758da3bb7cc`, a worktree's name) rather than its project. The plugin's mod works the
project out once, from where the session started, by the rule every ask's project follows, and calls
this; an `mcp_tool` hook's input can't carry a computed value, so no hook could.

- **Input:** `v`, `session` (`${session_id}`) and `project`, the last two required and not empty. An
  empty one is refused as any argument the contract doesn't take: `request.invalid`, 400 over HTTP.
- **What it does:** it keeps the project as the session's, for the caller's actor, in place of any
  named before: the latest wins. Every plan review, permission prompt and auto-mode block's update of
  the session opened after it, the main agent's and every subagent's, is in that project, wherever
  the shell has gone. A session never named is in the project the last part of `cwd` names, as
  before. Only the project changes: `cwd` still shows a call's paths, and still keys a prompt, so the
  same call from the same directory rejoins the ask it opened, which stays in the project it opened
  in. One actor's project never names another's asks, even for the same session id.
- **How long it is kept:** each project named drops those, of any session, named more than 30 days
  before it, so no alarm runs for them.
- **What it answers:** nothing, at once, never a task. A pause doesn't stop it, nor does a refusal
  of new asks, as it opens nothing; a caller refused all is answered nothing, and no core hears of
  it. A call that names a version this server doesn't serve is refused `plugin.version_unsupported`;
  one that names none is answered nothing, refused or not, as a hook's call is.

**What a hook's ask shows is the hook's.** An agent's `update_ask` on one takes only `message`, and on
a plan's review `notes`; anything that would change what it shows, or what blocks the agent, is refused
with 422, so the person decides on the plan or the call Claude Code will act on. A plan's next round
comes through ExitPlanMode, and is never read as a retry of an earlier round, even one with the same
text. The person's decision reaches the agent only through the hook's call, so an `update_ask` on
their move answers "Still their move: call ExitPlanMode again for their decision." for a plan, and
"…make the same tool call again…" for a permission, not "make it again with its original arguments".

**How long they wait.** Both are blocking tools, and never answer with a task. A wait ends at the first
of these:

- the caller's budget runs out (10 minutes on Free);
- the caller's credential expires (a login may issue agent tokens that live minutes);
- the hook's timeout, which the plugin sets to 3,600 seconds.

So behind a login whose agent tokens live 5 minutes, each call waits up to 5 minutes, and then the
agent calls again and rejoins. That costs a short turn every few minutes while the person is away.
Letting a wait outlive its credential would break the rule that the gate trusts only the token.

A hook's call carries no `progressToken`, so the edge sends it no progress while it waits; the spike's
20-minute wait held without any.

An ask from a hook that `terminal_answered` didn't close, and no one has waited on for an hour,
closes as expired. Until then, a late "Allow" on a permission prompt reaches the next identical call
(the same tool and input, from the same session, agent and directory) in the same turn, as a retry
would, and nothing after the turn's end; one on a plan's review reaches the next call with the same
plan. The space's alarm closes it with the origin `expiry`, its reason "Expired: nothing waited on
it for an hour.", which is never an allow, and it reaches nothing after: a reply on it no call took
is voided with the close. A call waiting on it now keeps it open.

Each tool answers with the hook's JSON as its text. Its description says it is for the Loopback plugin's
hooks, and that agents use `request_review` and `ask_question`.

**Only a person can answer.** An agent that could reply to its own plan review, or to its own
permission ask, could open the gate itself: an agent can reach a token its person keeps on the same
machine through its shell. So every reply needs a person's credential:

- The edge's access says whether the caller is a person or an agent (`as`).
- The reply route refuses agents with 403 `reply.not_a_person`.
- The token gate gives each person two tokens, their inbox's and their agents' (`LOOPBACK_TOKENS`).
- A JWT gate reads which a token is from its claims (`as`), as its login says, and the person's role
  from the same token.

**What the spike found.** These were checked against Claude Code 2.1.327 before building, in print mode
with a permission host: interactive sessions were rate-limited, so checks 5 and 6 hold for print mode,
and the terminal's own dialog is for the plugin's real session to confirm.

1. **An `mcp_tool` hook on PermissionRequest decides.** Claude Code reads the tool's text as the hook's
   JSON, with `hookSpecificOutput.hookEventName` `"PermissionRequest"`, and applies allow, deny,
   `updatedInput` and `updatedPermissions`, for ExitPlanMode and for other tools alike. Text that holds
   no decision (the spike tried a sentence and `{}`) leaves it to Claude Code's own prompt. The tools
   answered nothing for no decision until 0.8.5, and `{}` since, which every harness's hook reads as
   none. PreToolUse isn't needed as a fallback.
2. **No Tasks, no progress.** A hook's call never declares the Tasks extension, and carries no
   `progressToken`, yet a silent 20-minute wait on it held: the hook's `timeout` is its limit, not
   the idle abort an agent's own calls meet. The edge answers both tools inline whatever a client
   declares, all the same.
3. **`${tool_input.plan}` arrives intact:** a 31.9 KB plan of many lines, quotes, non-ASCII and literal
   `${…}` included, as one string.
4. **`${tool_input}` is one string**, exactly `JSON.stringify(tool_input)`: compact, keys in Claude
   Code's order, nested objects kept. `ask_permission` parses it.
5. **Both prompts race.** Claude Code raises its own prompt as the hook starts, and the first answer
   wins. When its own answers first, the hook's call is not cancelled, and a late hook answer is
   ignored. A second spike (Claude Code 2.1.327) found what follows: an allow fires PostToolUse for
   the call, with the same `session_id`, `tool_name` and byte-equal `tool_input`; a deny fires
   nothing, until the turn's Stop. Checked again on 2.1.329: inside a subagent PermissionRequest
   carries `agent_id`, as PostToolUse and SubagentStop do; `async` on an `mcp_tool` hook is accepted
   but ignored, so a hook after every call would hold each call for its answer; and prompts within
   one agent aren't always one at a time (read-only calls run, and prompt, in parallel), so "the next
   prompt closes the last" can't stand in for an answer either. So `terminal_answered` closes a plan's
   review when the plan goes ahead, and every other hook's ask when its agent's turn ends.
6. **An allow with `updatedInput` leaves plan mode** without the prompt's answer. Without
   `updatedPermissions` the session returns to the mode it had before plan mode.
7. **A deny's `message` reaches the agent** word for word, as ExitPlanMode's error.
8. **The agent sees `updatedInput.plan` as its approved plan**, notes included, and Claude Code
   rewrites the plan file with it.
9. **`setMode` sets the mode after plan mode.** Claude Code takes `acceptEdits`, `auto`, `dontAsk`,
   and `bypassPermissions` only in a session launched with bypass available, and `default`, `manual`
   and `plan`, which all mean the default. Any other name voids the whole decision, the allow with it.

## Auto mode's blocks

In auto mode, Claude Code's classifier decides a tool call in place of a prompt, and a call it
blocks reaches no one: the agent is told, and the person hears nothing. **`permission_denied`**,
for an `mcp_tool` hook on PermissionDenied, tells them. The plugin calls it from its next release;
today's 0.6.1 sends each block with `send_update` instead, from the same hook.

- **Input:** `tool` (`${tool_name}`), `input` (`${tool_input}`), `reason` (`${reason}`), `session`,
  `agent` and `cwd`: `ask_permission`'s input and the reason, each required but `agent`. Claude Code
  2.1.331 passes a category alone as the reason, such as `[Destructive or Unwanted Actions]`, and
  an empty one is taken. The project is the session's (`session_project`), and for a session given
  none the last part of `cwd`, as every hook's is. A call missing a field, or naming a `project`, is
  refused with 400.
- **What it does:** it opens an update, titled `Auto mode blocked: <tool>`. Its body draws the call
  as a permission prompt's context does (`toolCallParts`), each part fenced: a Bash command and what
  it is for, an Edit's or a Write's file and its change or content, a WebFetch's URL, and any other
  tool's input as its JSON. A file's path shows from `cwd` when it is inside it, as the prompt's
  question shows it, since no Allow rides on the whole path. Then `Reason:` and the reason, fenced,
  when Claude Code gave one.
- **A call too large to show whole** in an ask, 256 KiB, shows the most of it that fits: each part
  longer than that is cut, never inside a character, and followed by `(cut at 256 KiB)`, and the
  title and the reason stay whole. Nothing is decided on the update, so unlike a permission prompt
  it need not show all of the call. A call larger than an MCP request may be, 4 MiB, is refused with
  413 before it reaches the server, so the person is never told of it: the hook passes the input as
  it is, and can't cut it.
- **It is keyed** as a permission prompt is, by the agent's actor, the session, the subagent it is
  from, if any, the tool, its input, whole, and `cwd`, and by the reason, so the same block again
  while the update is unread rejoins it, and the person is told once; once they have read it, the
  same block is news.
- **It is no hook's ask** (`hook` is null): nothing of the person's reaches Claude Code through it,
  so it is an update, which they read or dismiss. Neither the turn's end (`terminal_answered`) nor
  the hooks' hour closes it.
- **No agent follows it,** so no one may ask back on it, its owner included: its
  `permissions.askBack` is false for every reader, so an inbox offers no question back on it, and
  one is refused with 422 `reply.invalid`, "No agent hears replies on this update.", as is a read
  with a comment. The
  update keeps the call it tells of (`hook_request`, its input cut to fit an ask), which marks it as
  one no agent follows (`unheard`), and which nothing shows. Nothing is noted as waiting on it, so a
  rejoin puts off no close, and the same block rejoins it only while it is unread, within the hour
  and ten minutes after it opened. The update says so to every reader as `blocked: true`, in a read,
  a feed's frame and the change that opens it, so a deployment that counts the asks agents open can
  leave it out.
- **A pause doesn't stop it.** While the person's asks are paused, as at a host's limit, the update
  still opens, or rejoins the unread one, so they hear of every block. Everything else stays paused:
  they see it in their inbox, and mark it read or dismiss it once the pause ends.
- **What it answers:** at once, never a task, as text on either surface:
  `Sent: update "Auto mode blocked: Bash" (…).` Claude Code reads a hook's text that isn't JSON as
  plain output, so the hook ends with exit 0, the model sees none of it, and nothing asks the agent
  to try again. A caller refused new asks is answered nothing, and the block is not told, unless the
  same block's update is open to rejoin. Only a reason too large for an ask, which Claude Code never
  passes, is refused, with 422, as any update is.

### Each client's permission prompt (from revision 6)

A plugin's permission hook names its client (`client`): `"codex"` from the Codex plugin's, while
Claude Code's plugin names none, or `"claude-code"`. The server serves a client by its profile
(`src/edge/clients/`, see docs/architecture.md, "Each agent's harness"), which says what only testing
tells of its harness. A name it has no profile for is refused, as an error the plugin's maker sees,
422 `plugin.client_unsupported`, naming the clients it serves, and opens nothing. Every call's `input`
is trimmed first, as Codex's hook sends it with a space before it (`" ${tool_input}"`), so the same
call is one prompt and shows as it is. An ask from a client whose requests name it in their
`User-Agent` names its client as `<client> <version>`, `codex 0.173.0` among them, as a call of the 2025
era carries no `clientInfo` of its own.

No decision is exactly `{}` for every client, wherever a deciding hook (`review_plan`,
`ask_permission`) is answered it: Codex's hooks read only that as none, and Claude Code's read it as
the empty answer they were sent until 0.8.5 (measured on 2.1.333 and 2.1.335, on PermissionRequest
and PreToolUse).

- **A client whose hook makes one call.** Codex's hook calls once and is never told to call again:
  Claude Code's plugin calls again on "Waiting for permission in Loopback", and Codex's would take it
  as the person's deny. So its profile holds the call for the person: as long as the plan allows and
  the token lasts, up to 3490 s, inside Codex's own limit of 3600 s on a hook and on a tool call, with
  progress every lap. When it runs out, the box is taken away and the call is denied, "Nobody answered
  in Loopback in time, so this wasn't run. Make the same call again if it's still needed.", as a call
  that is made again is denied when its wait runs out; the ask closes "Not answered in time, so it
  wasn't run.", as an expiry closes one, so nothing said after decides it: the inbox's answer is
  refused as on any closed ask, and an answer in an old box is no answer. It is never handed back to
  Codex's own prompt: Codex keeps Loopback's box on screen until the call is answered, ignoring its
  withdrawal, and its own prompt takes the box's place at once, so a key meant for the box lands there
  (a "2" 83 ms after a hand-back ran the command and saved an always-allow rule, measured in 0.8.5,
  which handed back after 5 s). A person's answer that lands as the wait runs out still decides it.
- **A box in its terminal.** Where the call's client can answer one, the edge puts a box beside the
  held call (an MCP elicitation, an empty form): for a client whose profile names the version whose box
  is tested, as its requests say it, Codex's from 0.173.0 (its MCP client says
  `codex-mcp-client/<version>` in its `User-Agent`, or its turn's metadata on an agent's call); and for
  a client on the per-request protocol that declares `elicitation.form`. Both are the client's word:
  they choose what it is shown, and protect nothing. The box says the tool, and a shell call's command
  and reason, cut to 600 characters, and is written down in the person's store before the call waits
  (`elicitations`). Its answer comes as a request of its own, a JSON-RPC response to the box's id,
  which the edge takes before the MCP SDK and hands to the store, wherever the call is held: Allow
  allows, Deny denies "Denied in the terminal.", and Cancel or Esc denies "Cancelled in the terminal.",
  so nothing runs by accident (the harness's own prompt, which would come next, offers to run it
  first). It decides that call alone, for the person whose call it was, once: the ask closes "Answered
  in the terminal.", origin `terminal`, as the harness's own prompt's answer closes one, never as the
  person's reply. The person's answer in the inbox first takes the box away (`notifications/cancelled`)
  before the call is answered.
- **A turn's end, and who reads its answer.** `terminal_answered` says who reads its answer (`reply`).
  `"none"`, a hook reading it as its own output, is answered exactly `{}`, whatever came of the call:
  closed, nothing open, refused, failed, or refused before it was read; what refused it, or failed, is
  logged. Codex's Stop hook sends it, with `event: "turn"` and only the session it fills in
  (`${session_id}`): it names no agent, as Codex's hooks have none to give, so its turn is the session's
  main agent's, and every hook ask of the session still open closes "Closed when the agent's turn
  ended.", as Claude Code's do; a held call on one is answered `{}`. Codex reads any other answer of a
  Stop hook as a hook that failed, at the end of every turn. `"status"`, the plugin's own code, is told
  whether new asks are taken, `{"v":1,"refused":null}` or the refusal, as a call naming `v` is, whether
  it names one or not. With no `reply` the call is answered as before. Codex's plan isn't in what its
  Stop is given, so there is no plan review from Codex.
- **Its listing.** A client whose hooks can call a tool hidden from its model, as its profile says,
  Codex's, is listed every one of the plugin's hook tools with `_meta.ui.visibility` of `app` alone, so
  its model never sees one, while its hooks still call them. It hides, and protects nothing: the client
  says who it is, in its user-agent. Claude Code's mod can't call a hidden tool, so any other client's
  listing is as it was, `permission_denied` alone hidden.
- **The person's switch, for each client.** `PersonSettings.approvals` says, by the client's name,
  whether its permission prompts come to Loopback, each on until the person turns it off, in their
  store. It is read before a client's prompt opens: off, the call is answered `{}` at once and nothing
  opens, not even an update, so the harness asks, or reviews the call itself, as it would without
  Loopback. The edge names the client to the core, `claude-code` for a call naming none, so the released
  Claude Code plugin's prompts follow Claude Code's; a call from an older edge names none, and is taken.
  `GET /api/v1/settings` reads them; `PATCH /api/v1/settings` changes the clients it names, with the
  person's own credential only: an agent's is refused 403 `reply.not_a_person`, as an agent can't turn
  off its own approvals, and a client the server has no profile for 422 `plugin.client_unsupported`,
  changing nothing.

## The plugin's other hooks

- **SessionStart** says only what it alone can: the person answers from their Loopback inbox, not
  this terminal; Loopback's tools are how to reach them, with `project: "<name>"`; and how to tell
  when Loopback isn't connected. When to use each tool lives in its description, once, and
  explanations belong in the reply.
- **PreToolUse on AskUserQuestion** turns the prompt away with: "Ask through Loopback's `ask_question`,
  with the same `questions` (it takes the same shape) and `project`."
- **Stop** recognises the waiting tools (`ask_question`, `request_review`, `request_action`,
  `update_ask`) among background tasks: the ones `@loopbacktools/server/edge` publishes as
  `ASKING_OPERATIONS`, every tool that answers with a task (`TASK_OPERATIONS`) but `send_update`,
  whose update asks the person nothing. Its message names `ask_question`, `request_review` and
  `request_action`.
- The two `mcp_tool` hooks above, with server `loopback`. That is the name the README tells people
  to add Loopback under. A missing server is a silent error, so a different name means the hooks
  quietly do nothing.
- `terminal_answered` on PostToolUse for ExitPlanMode alone, passing the plan that went ahead; on
  Stop, beside the Stop hook above; and on SubagentStop, StopFailure and TeammateIdle, naming the
  agent.
- From its next release, its mod calls `session_project` before the first call that is put to the
  person, holding that call up to three seconds for it, naming the project its hook asks are filed
  under (see "Plan mode and permission prompts").
- From its next release, `permission_denied` on PermissionDenied, passing the call auto mode
  blocked, the reason and `cwd` (see "Auto mode's blocks"). Today's 0.6.1 calls `send_update` from
  that hook, with the full `cwd` as the project.
- 0.6.0 was the plugin's first release with these hooks and revision 4's tools.

## Feedback

`submit_feedback` sends an agent's report of a problem with Loopback on to the Loopback team, as
Cloudflare's `submit_feedback` sends one on to theirs (`cloudflare/mcp`, `src/tools/submit-feedback.ts`).
An agent sends one only when the person asks it to, on every client, and gives them the submission id,
as the tool's description and its answer say. Its description asks for nothing more: no keeping track
of problems as it works, and no report the person didn't ask for.

**Where it goes** is the deployment's `feedback` port, a `FeedbackSink`. It is handed each report
once, as the shared feedback schema Cloudflare's tool and its `cf feedback` send:

```
{ schema_version: 1, submission_id, source: "mcp", message, type, impact, product?, task?,
  expected?, actual?, fields: { mcp_tool?, other_type?, intent? } }
```

The report names no one: no token, actor, space or workspace. The sink is told who sent it only as
the reporter, the HMAC-SHA256 of the caller's actor id keyed by the sink's own `reporterKey`, in hex,
the same for every report of theirs, for its limit of five reports a minute from each, as Cloudflare's.
`submission_id` is made by the edge for each report; the agent is told the sink's own id instead when
it names one.

**What comes back** is the receipt, `FeedbackReceipt`, as JSON on either surface: on MCP the tool's
structured content, which its output schema describes, beside the same JSON as its text. Its
`message` is Cloudflare's: "Feedback sent. Submission ID: <id>. After a successful submission, if you
are an agent, tell the user at the next natural break, such as the end of the current turn, that you
sent feedback to Loopback. Include the submission ID." It answers at once, never as a task.

**Refusals**, each a tool error whose text is its message alone, and over HTTP a `Problem`:

| Why                                      | Status | Code                    | Message                                                                                                                         |
| ---------------------------------------- | ------ | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| The message is a placeholder             | 422    | `feedback.placeholder`  | "`message` is a placeholder. Describe what was attempted and what went wrong, or skip this tool if there is nothing to report." |
| Five from this caller in the last minute | 429    | `feedback.too_much`     | "Too much feedback from this user in the last minute. Try again in a minute."                                                   |
| Too much from everyone                   | 429    | `feedback.busy`         | "Loopback is receiving too much feedback right now. Try again in N seconds."                                                    |
| The feedback service refused it          | 502    | `feedback.not_accepted` | "Loopback did not accept the feedback (HTTP n)."                                                                                |
| The feedback service couldn't be reached | 502    | `feedback.unreachable`  | "Could not reach the Loopback feedback service."                                                                                |

A placeholder is a message that, lowercased and with everything but letters, digits and symbols
taken out, in every script, is empty or one of `na`, `none`, `noop`, `null`, `placeholder`, `tbd`,
`test`, `todo` and `undefined`, so a report in Cyrillic, Chinese or emoji alone is read, and `…` is
not. A placeholder never reaches the sink. A 429 says when to try again in `Retry-After` too. A
caller the deployment refused all is refused it, as every tool; one refused new asks is served, as
it opens nothing.

## The server's instructions

`INSTRUCTIONS` (sent as the MCP server's instructions and repeated by `/llms.txt`) keeps only what spans
tools:

- what Loopback is;
- that replies arrive when the person gives them, as background tasks where the client runs them;
- that every move after their reply is `update_ask`;
- that a message to pass on goes in a `>` quote, which the inbox gives a Copy button, wherever the
  person reads the agent's words: a question's context, an action's steps, an update's body and an
  `update_ask` message;
- the full rule for `project`.

When to use each tool lives in that tool's description, once.

## Skills

The MCP server serves two skills through the Skills extension (`io.modelcontextprotocol/skills`,
SEP-2640): `handoff`, which hands a session off to a fresh context of itself across `/clear`, and
`release`, which puts a release to production to the person and deploys only on their go. Neither
adds a tool, a kind of ask, a field or a row: each is instructions for the tools above.

- **Where they live.** Each skill is a folder under `packages/server/skills/` holding its SKILL.md,
  reviewed as markdown. `pnpm generate` (`tools/generate/skills.ts`, which Messages' generate runs
  for its own skill too) writes every file there into `src/edge/generated/skills.gen.ts`, since a
  Worker has no file system. The edge loads the catalog
  once per isolate with the SDK's `SkillsExtension` over `memorySkillFiles`, strict, so a skill the
  SDK would refuse fails the edge's tests before any release. Each request's server attaches it after
  the tasks extension. The catalog also answers `resources/directory/read` for a skill's folder
  (`skill://<name>`), so the extension is declared with `directoryRead: true`, though each skill's
  manifest already lists its every file. Every deployment imports the edge from `@loopbacktools/server/edge`, so each
  serves the skills with no change of its own.
- **The same for every caller, beside a mount's.** As with the tool list, every caller, every plan
  and every moment lists the inbox's skills, a caller turned away from all or from new asks
  included. A deployment's mount brings skill files of its own (`Mount.skills`), each skill in a
  folder no other holds, the inbox's included, which `createEdge` refuses otherwise. A caller the
  mount serves is listed its skills beside the inbox's, all in name order, as the SDK catalogs
  skills by their URIs; any other, the inbox's alone. Each set of mounts a caller is served has its
  own catalog, loaded the first time a request needs it and kept for the isolate's life, so two
  callers served different sets are each listed their own in one isolate. With no mount, the answers
  say they may be shared (`cacheScope: "public"`); on an edge with a mount, what a caller is listed
  turns on who they are, so every answer says it is theirs (`cacheScope: "private"`), one listing
  the inbox's alone included. Neither has time to be kept (`ttlMs: 0`).
- **Versioned by digest, with releases.** A skill changes only with a server release. `skills/list`
  gives each file's sha256 digest and size, the bytes `resources/read` serves. A client checks a file
  against its digest as it reads it, and asks again for a skill whose file has changed, so a session
  that listed the skills before a deploy heals itself. The frontmatter holds `name` and `description`
  only, and no version. Resources are declared `listChanged: false`, as the tools are: Loopback
  publishes no change between releases, so a `subscriptions/listen` is acknowledged and closed at
  once.
- **Their names.** Claude Code names a plugin's server's skills `plugin_<plugin>_<server>:<skill>`,
  so the plugin's are `/plugin_loopback_loopback:handoff` and `/plugin_loopback_loopback:release`.
  Agents load a skill by its description, and the name matters only when someone types it. Claude
  Code asks for a server's skills only on a connection that negotiated 2026-07-28 and declares both
  the extension and resources, and only where its MCP skills are on: not in `claude -p`, nor with a
  custom `ANTHROPIC_BASE_URL`.
- **What they weigh.** Every session lists each skill's name and description, so a description is
  one sentence of 250 characters at most.

**`handoff`** writes the hand-off to a file where the project keeps its working notes (or
`HANDOFF.md`), listing every thread the session still has open by id, since their replies reach the
fresh context. It then opens a `request_action` titled `Clear me, then I read <path> and carry on`,
within 80 characters so the reply quotes it whole, and ends its turn. The person runs `/clear`, then
marks the action done. The task's reply survives the clear and wakes the fresh context, which reads
the file and carries on. Marked done before the clear, the reply wakes the old context instead, so
the skill opens a new one.

**`release`** works out what goes out from what's live, runs the project's deploy in its planning
mode, and checks the plan against what it should show, asking with `ask_question` about anything
created, replaced or deleted that the changes don't account for, any migration, and any change to
secrets or settings. The go is the person's approval of a `request_review` showing what goes out,
the check line by line, the exact command and how it will be seen live. That approval covers that
command on that plan; anything that changes after it needs a new round. A deploy the client's
permission check refuses is never retried on the strength of the go, nor worked around. The skill
reports with `send_update`, and asks before rolling back.

_Tests:_ `test/edge/skills.test.ts`, through the test Worker's real `/mcp`, checks the skills as
Claude Code checks them before it lists or loads one: `server/discover` declares the extension,
exactly `{ directoryRead: true }`, and resources that never change, beside the tools as they were; a
skill's folder reads as its one file, the SKILL.md its manifest lists; `skills/list` holds exactly `handoff` and
`release`, each with every file, never `"dynamic"`, as a public answer; each file is served as the
bytes its digest and size name, as written in `skills/`; the listed frontmatter is what SKILL.md's own
block gives back, in plain YAML scalars; each passes Claude Code's checks (its name's pattern, the
URI's last segment, 1 MB, the description's length); `skills/get` answers each and refuses one it
doesn't serve with -32602; the list is byte-identical for a caller let in, one refused all and one
refused new asks; and a listen for resource changes is acknowledged and closed. With the fixture
mount and a skill of its own: a caller it serves is listed the inbox's skills and its, and reads its
file; one it doesn't is listed the inbox's alone, and reads none of the mount's, in the same isolate,
before and after the other; the listing is private on an edge with a mount, public on one without;
and `createEdge` refuses a mount's skill in a folder the inbox's or another mount's skills hold.

## The inbox API

These operations are for people, not agents. The UI session builds on them.

- **Replies:**
  - `Answered` is `{ outcome, version, answers: QuestionAnswer[], comment? }`, where
    `QuestionAnswer` is `{ question, selected, text? }` and `question` is the question's header or
    number. Every question needs a choice or text.
  - `Approved` and `ChangesRequested` are as in "Notes".
  - `Done { outcome: "done", version, note? }`, `CantDo { outcome: "cant_do", version, reason }` and
    `Read { outcome: "read", version, comment? }`. A read naming an older version is refused with 409
    `ask.changed`, as every final answer that names a version is.
  - `FollowUp` and `Dismissed`. A `FollowUp` fits every kind of ask, an update included: it needs no
    answer, but the person may still ask the agent about it.
- **Snooze:** `POST /asks/{id}/snooze { until }`, and `DELETE` to wake it. The inbox hides the ask until
  then, and the agent still waits.
- **Archive:** `POST /asks/{id}/archive`, and `DELETE` to unarchive. Only a closed ask can be archived.
  It drops out of the inbox's closed list, the snapshot's recent and every page after, and stays in
  search when it is one of the person's own asks.
- **Snooze and archive belong to the person, not the ask.** On a shared ask, one person snoozing it
  mustn't hide it from another. They live in a table keyed by person and ask, and the ask is read with
  the reader's own `snoozedUntil` and `archivedAt`. A person's marks on their own asks are kept in
  their store, in `marks`. Their marks on an ask someone else shares with them are kept in the
  workspace's store, in `shared_marks`, by the ask's owner and id, beside the pointers their shared
  list is scanned from, so the list leaves out what they archived without asking the owner.
- **Asks are named by owner and id.** Every call on one ask names its `owner` (`?owner=`), as the
  ask says, and the client names an ask by an `AskRef`, its owner and id: ids are unique only within
  the store that holds them.
- **Search:** `GET /asks` takes `query`, `project` and `open`, beside `before` and `limit`. With a
  `query` or a `project` it is the same operation as `search_asks`, of the caller's own store; without
  either it pages through the inbox's lists.
- **Priority** isn't stored. The inbox sorts by `blocking` and age. Every ask carries `blocking` when
  the agent gave it.
- The client (`packages/client`) has all of these, and decodes every kind, reply and block.

## Revisions 4, 5 and 6, and what's stored

Revision 4 is the contract's first revision. Revision 5 adds only `terminal_answered`'s `prompt` and
its `promptId`, and revision 6 only `ask_permission`'s `client`, inputs no stored row holds, so a row
written at any of them reads alike: there is nothing to upgrade. A box beside a held permission call is
kept in a table of its own, `elicitations` (`0032_elicitations`): its id, its ask, whose call it was,
and, once settled, what became of it.
A person's settings are kept in `settings` (`0033_settings`), one row a setting, 1 on and 0 off; a
setting with no row is on.

The columns `version`, `blocking` and `hook` on asks (`plan` for plan mode's review,
`permission` for a permission prompt; a review reads `plan: true` from it), `hook_request` (a
permission prompt's tool call, as JSON, which its question carries as `permission`; and the call an
auto-mode block's update tells of, which marks it as one no agent follows), a table of each
person's snooze and archive, the FTS5 table, left unwritten (see "Recall"), and `left_at`, since
when no agent has been seen waiting on an ask (`0026_left_at`). Migrations only add.

## Fitting the audience design

Another design, "audience", gives each person their own store for their agents' asks, and shares asks
with groups through pointers in the workspace's store. It also lands in revision 4. This design was built
first, on the store before audience's, and now sits on audience's stores:

- **Search** stays in each person's store, beside the asks it finds. An agent searches its own
  person's asks, and the inbox's search the caller's own store. The workspace's store keeps no index
  of the asks shared with you: searching across a workspace is later work.
- **Snooze and archive** belong to the person (above). Of their own asks, they are kept in their
  store; of an ask someone else shares with them, in the workspace's store (`shared_marks`), beside
  the pointers their shared list is scanned from, so leaving out what they archived stays inside a
  page's bound (RV-3). Reading an update is a final answer, so it closes the update for everyone, as
  answering a question does.
- **Final answers** are listed in "Threads, turns and rounds", for audience's `permissionsOf`.
- **Ids** are unique within the store that holds the ask, so two people's asks can share one.
  Outside its store an ask is named by its owner and id (`AskRef`, `askKey`): a pointer, the merge
  of two stores' pages, a sharee's marks and the client's calls all use the pair (RV-1). An agent
  reaches only its person's store, so it keeps bare ids.
- **Both share revision 4,** and one revision ships them.

## Left to the inbox's UI

Drawing every new kind, block and note; how a person selects and pins; a running thread opening at its
latest turn; quick replies ("Accept recommended", "Looks good"); search, snooze and archive in the inbox;
and Paper artboards end to end.
