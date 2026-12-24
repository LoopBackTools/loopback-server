# @loopbacktools/client

Everything a frontend needs to read and answer what agents ask through Loopback: the REST calls,
the live event socket with reconnects, and the inbox state kept current from it.

It comes in two forms over one implementation: a promise client for any framework, and an Effect
service.

```sh
pnpm add @loopbacktools/client
```

It was `@loopbacktools/sdk` before 0.8.

The inbox, [`@loopbacktools/inbox`](https://www.npmjs.com/package/@loopbacktools/inbox), is built only on
this SDK, so it is a full example to work from, or a set of components to use as they are.

## Promise client

```ts
import { ApiError, createLoopbackClient } from "@loopbacktools/client";

const loopback = createLoopbackClient({
	baseUrl: "https://loopback.example.workers.dev",
	token: "…", // or a function returning a fresh one
});

const { open } = await loopback.snapshot();

try {
	await loopback.reply(open[0], {
		outcome: "approved",
		version: open[0].version,
		comment: "Ship it",
	});
} catch (error) {
	if (error instanceof ApiError) console.log(error.status, error.code, error.message);
}
```

A call that fails rejects with an `ApiError`: its `status`, 0 for a request that never reached
Loopback (no network, or no token to send), its `code` and `message`, and `retryAfter` when
Loopback asked to be tried again later, as it does with 503 `core.retry_later` while a workspace's
core is on its way. `retryAfter` is how long to wait, in milliseconds, read from the response's
`Retry-After`, as delta-seconds or an HTTP-date (0 for a date already past), and at most a minute.
It is absent when the response sent none, or one that doesn't parse. The client's own retries wait
for it: a feed whose event ticket is refused with it asks again no sooner, and otherwise backs off
from half a second to ten.

`token` is the person's own credential, as their inbox holds it: on a token-gated deployment, their
`inbox` token in `LOOPBACK_TOKENS`, never their `agents` one. Only the person may `reply`, `snooze`,
`wake`, `archive`, `unarchive` or `setAudience`: an agent's credential is refused each of them with
403 `reply.not_a_person`, an `ApiError`, so an agent can't answer its own ask. It may still read the
snapshot and the asks, and follow the inbox live.

Every call on one ask names it by an `AskRef`, its `owner` and `id`: pass the ask itself, which is
one, or the owner and id a link to it names (`/w/<space>/asks/<id>?owner=<owner>`). Ids are unique
only within their owner's store, so two people's asks can share one; `askKey(ref)` is one string
per ask, for keying a map of them, and `refOfKey(key)` the ask a key names, or `undefined` for a
string `askKey` could not have written. `inboxPath(space, ref?)` is where an inbox shows a space or
one of its asks, as every link an agent hands out opens it, `connectPath(space)` its page on
connecting an agent, and `INBOX_ROUTES` the three as a router declares them (`:space`, `:askId`).

Replies are one of:

| `outcome`           | Fields                                                                                   | For       |
| ------------------- | ---------------------------------------------------------------------------------------- | --------- |
| `answered`          | `version`, `answers: { question, selected, text? }[]`, `comment?`, `notes?`, `replies?`  | questions |
| `approved`          | `version`, `comment?`, `notes?`, `replies?`                                              | reviews   |
| `changes_requested` | `version`, `comment?`, `notes?`, `replies?`: at least one                                | reviews   |
| `done`              | `version`, `note?`                                                                       | actions   |
| `cant_do`           | `version`, `reason` — hands the action back to the agent                                 | actions   |
| `read`              | `version`, `comment?`, `notes?`, `replies?`                                              | updates   |
| `follow_up`         | `question?`, `version?`, `notes?`, `replies?`: at least one — hands the ask to the agent | any ask   |
| `dismissed`         |                                                                                          | any ask   |

A question ask holds one to six questions (`ask.prompt.questions`), answered together: one answer
for each, naming it by `questionKey(question, index)`, its header or its number from 1, with a
choice or some text. `answersProblem(questions, answers)` says why answers would be refused before
they are sent, or `null`. `version` is the ask's own; an answer to another version is refused with
409 `ask.changed`, and the ask should be read again. A question the Loopback plugin's permission
hook opened carries the tool call it asks about, `ask.permission`: the tool, its input as Claude
Code passed it (compact JSON, whole, though it may not be a JSON object at all) and the working
directory, to draw beside the question the server words from them. `toolCallParts(permission)` is
the call as the server words it: a Bash call's `command` and `description`, an Edit's or a Write's
`file` and its change or `content`, a WebFetch's `url`, every other field as `rest`, and input that
isn't a JSON object `whole`. `agentWords(description)` is a Bash call's `description` as the inbox
draws it beside the question, marked as the agent's, on one line with every character that draws
nothing taken out, or `undefined` when there is nothing to draw. Its choices are `ALLOW` and `DENY`, and `allowsCall(answer)` says
whether an answer allows the call, as the server reads it: Allow, picked alone.

A review goes round after round: each version is a round, and a verdict names the one it is on.
`notes` are new notes, `{ on, text }`, each on one part of a block that version shows: `on` names
the block, counting from 1, and a `quote` of its text as shown, `lines` of code or a diff (with
`file`, in a diff of several files, the path of the one they are in, as the diff names it), a
`region` of an image or a diagram's node, a `point` on an image or a video, or a `time` in a video.
`anchorProblem(block, on)` says why one wouldn't fit, and `plainText(markdown)` is the text a quote
is matched against. `diffFiles(diff, filename)` reads a diff block as the server does: each file
(`DiffFile`: its path, where it was for one renamed, whether it is binary, how many lines it adds
and removes), its hunks (`DiffHunk`: the range each side counts, none for changes given without
one, and how many unchanged lines lie hidden before it) and each line (`DiffLine`: its kind,
`context`, `added` or `removed`, its number on each side it is numbered on, its text, and
`noNewline`). A line has a number only while its hunk's range counts it, and those are exactly the
lines a note may be on, so draw and number lines from it. `replies` are `{ note, text?, resolved? }` on notes already made. Where every
note stands is folded from the thread by `foldNotes(ask.thread)`: with the agent, with the person,
or done, and `verdictProblem({ kind, prompt }, thread, reply)` says why a reply's notes would be
refused before it is sent. A review, an update and a question take notes alike, and an action none:
a note is on a block, on a field of what the ask shows beside its blocks, which `on.block` names
(`"title"` and `"summary"` on a review, `"title"` and `"body"` on an update, `"context"` on a
question; `headProblem({ kind, prompt }, field, on)` says why one wouldn't fit), or on a message of
the agent's (`on.turn`). An approval, a read or an answer may carry notes and replies, and settles
every note done; a question back on any of them hands the notes to the agent.
`contentAt(ask, version)` is what a review or an update showed at a version, an earlier round's among them, and `promptAt(ask, version)` the whole of it, its title and summary or body too, or a question's questions and context,
or `undefined` for one it never had, and `listNotes(ids)` names notes as the server does ("n1, n2
and n3"). A request for changes hands the move to the agent; an approval closes the review.

An action is something only the person can do, outside the inbox: `ask.prompt.title` says what, as
an instruction, and `ask.prompt.steps`, when given, how. `done` closes it, with a `note` if they
have something to tell the agent. `cant_do` says why they can't, and hands the move to the agent,
which gives another way as the action's next version, or closes it. Both name the version they are
on, as an answer does.

An update is something the agent told the person that needs no answer: `ask.prompt.title` in one
line, with a markdown `body` and `content` blocks when it has them. `read` closes it, and so does
`dismissed`, whoever's move it is. `follow_up` asks the agent something about it, and hands it to
the agent, whose answer hands it back to be read; it takes no other reply. Until it's read the agent
may change it in place, as its next version, so show the version the inbox holds.

Each person snoozes and archives asks in their own inbox, and no one else sees it: every ask
they read carries their own `snoozedUntil` and `archivedAt`. `snooze(ask, until)` hides an open ask
until `until`, an ISO 8601 time in the future, while the agent still waits, and `wake(ask)` brings
it back. `archive(ask)` takes a closed ask out of their closed asks, the snapshot's and every page
after, and a search of their own asks still finds it; `unarchive(ask)` puts it back. They mark an
ask someone else shares with them the same way. A snooze on a closed ask is refused with 409
`ask.closed`, a time that isn't in the future with 422 `snooze.invalid`, and an archive of an open
ask with 409 `ask.open`.

`list({ query, project, open, before, limit })` searches the person's own asks when given a
`query` or a `project`: `query` is words, at most 500 characters, each matched as a word, in what an
ask shows and every reply and note in its thread (an open ask's turns are found from its close on);
`project` and `open` narrow it. Asks matching any of the words are found, the best matches first,
in one page. With no words the newest come first, by when each last changed, and `nextBefore` is
where the next page starts. Without either it pages through the inbox's lists, the person's and the
workspace's merged: `list()` the closed asks, as the snapshot's `recent` carries on, and
`list({ open: true })` the open ones. Every ask carries the person's own marks; the closed list
leaves out archived asks, and a search finds them among the person's own asks.

`groups()` lists the workspace's groups, by name, each with the people in it, and `people()` the
workspace's people, each once, as the deployment knows them, with an email where it gives one: whom
a group can hold and an ask can be shared with, as an inbox's group picker and Share menu list them.
The workspace's owners and admins, with the person's own token, make a group with
`createGroup(name)`, rename it with `renameGroup(id, name)`, set who is in it with `setMembers(id,
members)` and remove it with `removeGroup(id)`; anyone else is refused with 403,
`groups.not_allowed` for a member and `reply.not_a_person` for an agent's token. A workspace holds
at most a thousand groups: one more `createGroup` is refused with 422 `groups.workspace_full`. A
person is in at most a hundred groups: a `setMembers` that would put anyone in more is refused with
422 `groups.too_many`, naming them, and changes nothing. A change to someone's groups closes their
workspace feed, which reconnects and starts afresh.

`settings()` reads the person's own settings: `approvals`, whether each client's permission prompts
come to Loopback, by the client's name (`claude-code`, `codex`), each on until they turn it off.
`changeSettings({ approvals: { codex: false } })` changes the clients it names and answers the
settings as they now are, with the person's own token only: an agent's is refused with 403
`reply.not_a_person`, as an agent can't turn off its own approvals, and a client the server has no
profile for with 422 `plugin.client_unsupported`, changing nothing.

`setAudience(ask, { workspace, groups, people, canDecide })` shares one of the person's own asks,
named as every call names one: with the whole workspace, some of its groups, some of its people, or
no one, and whether those it reaches may give a final answer as well as ask back. `people` is
optional: the ids of at most a hundred people (`LIMITS.audiencePeople`), each 1 to 256 characters,
left out when it names no one, and never the person themselves, whom the server leaves out. It
replaces the audience the ask had, keeping each group and each person once. The people it reaches
find it in their inbox; those it no longer reaches lose it. Another person's ask is refused with
404, a group the workspace doesn't have with 422 `audience.unknown_group`, someone the workspace
doesn't list, or whose removal from it has begun, with 422 `audience.unknown_person`, more than a
hundred people, or an id that is empty or longer than 256 characters, with 400 `request.invalid`, as
the contract allows none of them (a core called directly answers too many people with 422
`audience.too_many_people`), and `canDecide` on an ask a hook opened, a permission prompt or a
plan's review, with 422 `audience.hook_undecidable`: those may be shared only to be seen, never
asked back on or decided by anyone but the person. Every ask the client reads carries
`ask.permissions`, what the person reading it may do with it, as the server decides it: `see`,
`askBack`, `decide` (a final answer), `dismiss` and `share`. Offer each move by it; an ask whose
kind this page can't read carries it when the server said, and offers nothing it doesn't.
`permissionsOf(ask, me)` is the rule the server stamps it by. Its `ask` is a `Shareable`, not a wire
`Ask`: beside the owner and the audience it takes `hook`, whether a hook opened the ask, which only
the server knows, as a wire `Ask` has no `hook` and a permission prompt too large to carry its tool
call has no `permission`. So offer moves by `ask.permissions`, and don't call `permissionsOf` on an
ask the server sent.

`agentSignIn()` says how an agent signs in to the deployment's MCP endpoint, `"oauth"` or `"token"`
(`AgentSignIn`), as the server tells it, for a page that explains connecting one.
`connectCommands(loopback.baseUrl, signIn)` is what that page shows, as the deployment's `llms.txt`
tells an agent: the MCP server (`mcp`) and the `llms.txt` itself, and, by `signIn`, either the
command that installs the Claude Code plugin pointed at the deployment (`installPlugin`) and the
plugin's server the person signs in to in `/mcp` (`server`), where agents sign in with OAuth, or the
command that adds the MCP server to Claude Code with the agents token (`addServer`), where they send
a token, as the plugin's server signs in with OAuth only. For Codex (`codex`) it is the plugin either
way: the commands that install it (`installPlugin`), the table for `~/.codex/config.toml` that names the
deployment's MCP server in place of the plugin's (`config`, absent where they are the same), and the
command that signs the person in (`signIn`), where agents sign in with OAuth. `baseUrl` is where the
client says Loopback is, without a trailing slash, so a page served from another origin names the
deployment's, never its own. `EDGE_ROUTES` is where on it each part of the edge is: the API (`api`),
the event socket (`events`), the OpenAPI document (`openApi`), the MCP server (`mcp`), `llmsTxt`, and
the MCP server's protected resource metadata (`resourceMetadata`, `mcpResourceMetadata`).

`searchWords(ask)` is what search finds an ask by, exactly as the server indexes it: its `title`,
the rest of what it shows now (`shown`), and what each turn of its thread says (`turns`), each a
line as it reads, markdown a block a line (`plainLines(markdown)`). Show a search's hits in these,
and split a query as the index does with `splitWords(text)`.

`loopback.file(uploadId, ask)` fetches an image or a video an ask shows, as a `Blob`, from the store
of the ask that shows it.

### The live inbox

`loopback.inbox` is an external store. It connects when its first listener subscribes and
disconnects after its last one leaves. It follows two feeds, each on a socket of its own: the
person's own asks, and those the workspace's people share with them. It merges them into one inbox,
each ask once.

```tsx
import type { Ask } from "@loopbacktools/client";
import { useSyncExternalStore } from "react";

const titleOf = (ask: Ask) => {
	switch (ask.kind) {
		case "question":
			return ask.prompt.questions[0]?.header ?? ask.prompt.questions[0]?.question;
		case "review":
		case "action":
		case "update":
			return ask.prompt.title;
		case "unknown":
			return "Reload to see this ask";
	}
};

function Inbox() {
	const inbox = useSyncExternalStore(loopback.inbox.subscribe, loopback.inbox.getSnapshot);
	return (
		<ul>
			{inbox.open.map((ask) => (
				<li key={ask.id}>{titleOf(ask)}</li>
			))}
		</ul>
	);
}
```

`InboxState` holds `status` (`connecting`, `live` once both feeds are, `reconnecting` while either
is, or `stopped`, below), `open` (newest first), `recent` (most recently closed first, but for those the person
archived), `more`, where each list carries on, and `heard`, the asks past where each stops. A
snoozed ask stays in `open` with its `snoozedUntil`, for the page to hide until then. An ask
someone stops sharing with the person leaves it, from the pages `more` loaded too, as the server
says (`ask.removed`).
The inbox stays `live` as the credential its sockets were opened with runs out: the client asks
`token` for a fresh one and has the next sockets open before then, so give `token` as a function
that answers a renewed token once the one it gave has less than half a minute left.
It is `stopped` once a refusal no wait would change has ended its reconnects, `refusal` the
`ApiError`: a 403 for a person no longer in the workspace, say, or a 401 once six credentials in a row
were refused, as when a sign-in is over. It holds what it last heard, and hears nothing more until it
is followed again, so say so on the page, with a way to try again or to sign in.
`loopback.more("open")` or `loopback.more("recent")` loads the list's next page into the inbox, and
does nothing for a list with no more. A page the server stopped short, past many asks the person
archived, can hold few asks or none and still carry on, so `more` asks on until fifty have come or
the list ends, and a list short of a screen with `more` set is one to load.
`heard` holds, by `askKey`, the asks a feed heard of past where each list stops, each as it was
heard last: the lists leave them out until a page holds them, so open one from here to keep it
current. `needsMe(ask, now)` says whether an ask is the person's to answer now: their move, theirs
to decide (`permissions.decide`), not an update that only tells them something (`isNotice(ask)`),
and not one they snoozed (`isSnoozed(ask, now)`) until it wakes; `wakesAt(ask, now)` says when a
snoozed one of theirs starts to need them. They are the contract's, as the server holds them.

### Updates

`loopback.update` is an external store too, saying whether Loopback has been updated under the page,
as every response tells the client, the one each socket connection begins with included, and as
each feed's socket says after its snapshot and again whenever Loopback is deployed under it:

- `none`: the page's code is level with the server's.
- `available`: a later deploy of the same revision of the contract answers. Offer a reload.
- `required`: the server writes a later revision of the contract than this client reads, or refused
  the client as newer than itself, as it does after a rollback. Reload: asks may arrive that this
  page can't draw, and what it sends may be refused.

It never goes back. Reload when it's safe for the person, such as when the page is hidden, rather
than under someone typing. The page's build is the first any client made in it heard, so a client
made later, as for another workspace, still offers what the page hasn't got.

`loopback.recheck()` asks the server which code serves it, one request that needs no credential,
and folds the answer into `update`. Call it when the page comes back into view or online: a page
asleep may have missed what its sockets said.

### A thread's room

`loopback.room(ask, { revs })` joins the live room of a thread the person may see, named as `ask`
names it: who else is reading it, and their pointers, selections and edits, as the room relays them.
Only the person joins one, with their own credential. It connects at once, and once the room admits
it, it sends `hello` with what `revs()` says then: each document the page holds, at the revision it
holds it at, so the room catches each one up. It knows nothing of the documents: the page's own copy
of each rebases on the edits it hears.

```ts
// Blocks number from 1, as a thread's notes number them.
const at = { block: 1, version: 1, rev: 0 };
const room = loopback.room(ask, { revs: () => [{ at }] });
const stop = room.on("pointer", (pointer) => console.log(`${pointer.by} moved`));
// Sent once the room has admitted the connection: what is sent before is dropped.
room.on("admitted", () => room.send({ v: 1, t: "pointer", at, x: 120, y: 80 }));
```

`room.client()` is the id the room gave the connection's socket, a new one after each reconnect, and
each time the connection moves to its next socket before the one in use ends, with its credential.
Every id it has held is the page's own. As it moves, the room stays `open`, and the page hears
`admitted`, its `hello` sent again with what `revs()` says, as after a reconnect. `room.peers()` is
who is in the room, as the latest `admitted` or `peers` frame said. `room.state()` is `connecting`,
`open` while the room has it, or `ended`: `closed` by `room.close()`, `finished` once the thread has
closed, or `refused` with the `ApiError` a pass was refused with that no wait would change, as once
the thread is no longer shared with the person, or the sixth 401 in a row. `room.onState(fn)` hears each move. It reconnects as
the inbox's sockets do, with a fresh pass each time, and says `hello` again. A frame sent while it
is away is dropped, never kept: an edit the room never heard is the page's to send again.

What a function of yours throws, a watcher of `room.on` or `room.onState`, or `revs`, never stops the
connection or the other watchers: it is reported as the platform reports an uncaught error, through
`reportError` where there is one (a page, a Worker), and else thrown again from a microtask of its
own, which on Node ends the process, as an `EventTarget` listener's throw does. A `revs` that throws
has that `hello` name no document.

An `edited` can come twice around a connect: as the room relays it, and again in the replay its
`hello` asked for. Apply one only when its `at.rev` is one past the revision the page holds of that
document (`at.rev === mine + 1`), and pass over any other. One the replay brings carries `past: true`:
it happened while the page was away, so apply it, but don't announce it as something just done.

`admitted.hz` is how many pointer frames, and as many selection frames, the room relays from the
connection a second: 20 on Workers Paid and 10 on Free, unless the deployment says otherwise.
Throttle each to it. The room drops what comes faster, but for a pointer that has gone, and closes
the socket with 1008 once its pointers, selections and hellos in one second come to more than four
times it; the client reconnects from that as from any other close. Edits are never held to it.

## Effect

```ts
import { LoopbackClient } from "@loopbacktools/client";
import { Effect, Stream } from "effect";

const program = Effect.gen(function* () {
	const loopback = yield* LoopbackClient;
	yield* loopback.inbox.pipe(Stream.runForEach((state) => Effect.log(`${state.open.length} open`)));
});

program.pipe(
	Effect.provide(LoopbackClient.layer({ baseUrl: "https://…", token: "…" })),
	Effect.runFork,
);
```

`events` is the raw stream of both feeds' socket frames, each named with its `feed`. `applyEvent`
is the reducer `inbox` keeps each feed with, and `mergeInboxes(own, workspace, paged)` makes the one
inbox from them and the pages `more` loaded, for anyone keeping their own state. `update` is the
stream of `Update`s, starting with the current one.

## Types

Every type the API speaks (`Ask`, `Reply`, `Block`, `Snapshot`, …) is re-exported, generated from
the API's TypeSpec definition. The client decodes everything it receives against them rather than
trusting it, and refuses a body that isn't the contract as an `ApiError` with the code
`invalid_body`.

A deployment can run a newer revision of the contract than the code that reads it, so each union a
release can grow ends in an `unknown` member: an `Ask` of kind `unknown`, a `Block` of type
`unknown`, a `Reply` with the outcome `unknown`. Each keeps what can still be shown and what it was
(`was`). An exhaustive `switch` has to handle it, and the compiler says so. Socket frames of a type
the client doesn't know are skipped. What a reply sends is `ReplyBody`.

## Stability

Until 1.0, a minor release may change this package's API. Pin the minor version you build on.
