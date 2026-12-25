# Versioned messages between Loopback's parts

**Status:** built. Revision 4 is the contract's first revision: the three numbered before it were
never launched, and nothing reads them. Revision 5, released in 0.8.3, adds `terminal_answered`'s `prompt`
event and its `promptId`. Revision 6, released in 0.8.5, adds `ask_permission`'s `client`,
`terminal_answered`'s `reply`, a person's own settings (`/settings`), and the server's release and
commit in `GET /api/v1/version`'s answer. The rules below are how every later revision works.

For a while after every deploy, the parts of a Loopback deployment run different versions of the
code. Anything a deploy changes can then reach a part that doesn't understand it. This note is how
every part says which version of a message it wrote, and what the reader does about it.

## Why

Briefings hit this in production on 2026-10-31:

- 01:25 UTC: briefings were deployed.
- 01:28 UTC: an agent called `send_briefing`. The new Worker accepted it and passed it to the space.
- The space was still running the code from before briefings. That code treated any kind that wasn't
  a question as a review, so it stored the briefing as a review with no `content`, and broadcast it
  to the open inbox.
- The call then failed for the agent (`SchemaError` decoding the space's reply).
- The inbox crashed drawing the review, and crashed again on every reload, because the URL pointed
  at that ask.
- `/snapshot`, `/asks/:id` and history returned 500, because the stored record failed the contract's
  response check.

`b103cdc` (a space refuses a kind it doesn't know, and each ask renders in an error boundary) and
`7034b14` (migration `0005` repairs the bad records) contained it. They don't fix the cause.

**The cause is ours.** No message says which version of the contract it was written for, and the
side receiving it doesn't check what it got:

- the space runs whatever arguments a call passes, unchecked (`space/object.ts`, `call`);
- the SDK casts responses to the contract's types (`json<Ask>(…)`), and checks socket frames only
  for their `type`;
- stored asks are read back with `JSON.parse` and a `switch` on their kind.

So old code met a new message and guessed.

## Where old and new code meet

| Crossing                                              | How old and new meet                                                                                                                                               | Now                                                                                                                                                                                                              |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Worker → space** (`call(method, args)`)          | A new Worker calls a space still on old code. Cloudflare defers an active Durable Object's code update for up to 5 minutes by default.                             | Every call names its revision and build. A space on older code refuses it as `Outdated` and restarts onto the new. Arguments are decoded before anything runs.                                                   |
| **2. Space and server → inbox** (socket frames, REST) | A tab opened before a deploy keeps its old bundle. A hibernated inbox socket also survives the space moving to new code, so an old tab can be talking to new code. | Every response names the revision it answers in, the client's own where the server serves it, and the server's build, the ticket each socket opens with among them. The client decodes every frame and response. |
| **3. Inbox → server** (replies, uploads)              | An old tab sends what the old contract knew. After a rollback, a newer tab sends to older code.                                                                    | A request naming a revision still served is answered as one on the latest is. One naming any other is refused with `409` `reload` before anything runs. Strict validation stays.                                 |
| **4. Stored asks**                                    | New code reads rows old code wrote, always. Old code reads rows new code wrote: after a rollback, and inside the window above (the incident).                      | Every row names its revision. One newer than the code, or one that doesn't decode, is passed over, and the second is logged. Migrations only run forward.                                                        |
| **5. Agents over MCP**                                | An agent holds the tool list it fetched when its session started.                                                                                                  | MCP versions its own protocol per request. Tool inputs are validated strictly.                                                                                                                                   |
| **6. A Worker → a core** (RPC over a binding)         | An edge, a host's own Worker, or a core's own hook calls a core on another release: during a rollout, a rollback, or a split deploy of core and edge.              | Every call and answer names `rpc`, the revision of how an answer is carried; the callee answers the highest it has at or below the caller's (below).                                                             |

Frontends built on the SDK, including a host's own, meet crossings 2 and 3 through the SDK.

## The rules

1. **One source.** The TypeSpec contract declares every message and every revision of it. It already
   declares every message: the HTTP API, the shapes MCP tools take and return, and the socket frames.
2. **Every crossing names the revision it was written at.**
3. **Newer code reads every older revision,** upgrading a message one revision at a time.
4. **Older code that meets a newer message never guesses.** A space refuses it, and the caller tries
   again on fresh code. An inbox shows it as "This ask can't be shown", and reloads.
5. **Everything read is decoded, never cast.** Fields the reader doesn't know are ignored. What we
   write is checked strictly, as now.
6. **Every revision's messages are kept as frozen examples,** and current code must read all of them.

Revision 4 is the first, and revision 6 the oldest still served (`OLDEST_SERVED`). Every part writes a
revision and reads one by the contract's one rule, `writeRevision` and `readRevision`: its exact
decimal, and nothing else. A row and a call name one too, and code newer than either reads it. No
message of the inbox's contract has had to be upgraded yet, and between revisions still served none ever
is, as each only adds to the one before it ("Serving older revisions", below).

A revision being built is open: `OPEN_REVISION` (`packages/contract/scripts/open-revision.ts`) names
it, `pnpm freeze` skips it, and its examples grow until it is released, when it is frozen and the
constant set to `undefined`. Only the latest revision may be open. `pnpm pack:release` refuses to
pack while one is, as a published revision can't be taken back. `pnpm pack:unreleased` packs the
server line while one is, for vendoring it during development, never for publishing: every package
at a prerelease naming the revision and the commit, as `0.8.0-dev.0.r4.g34fd463`, and marked
`private`, so publishing refuses it. It refuses when none is open.

## Serving older revisions

A web page reloads onto the page its server serves. An app installed on someone's phone or Mac can't:
its update waits on a store's review, and then on each person installing it. So a server goes on
answering the revisions before its latest, from `OLDEST_SERVED` on, and an installed app works on as it
was. The inbox's contract serves revision 6 and later, and Messages' revision 2 and later. Connect's
contract is at its first.

### A revision only adds

Every revision still served has all its messages in the latest, unchanged in meaning. One answer then
suits every client, and nothing is converted on its way. What "adds" means depends on who reads the
message:

| A message            | A later revision may                                           | It may not                                                                                                                                                   |
| -------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| An answer or a frame | add a field; add a member to a union that has an `unknown` one | remove or rename a field; change its type, or how it is written; make a required one optional or nullable; add a value to an enum; change a limit either way |
| A request            | add an optional field; loosen a limit; take another value      | add a required field; remove one; tighten a limit; take fewer values                                                                                         |
| A route              | be added; gain a status it answers, or a header                | go, move, or change method                                                                                                                                   |

- **A limit** is a length, a count of items, a range, a pattern or a format. Readers enforce them, so an
  answer that outgrew one would show as "can't be shown". Tightening one is no safer: the edge checks each
  answer against the contract before it goes, and what is stored was written under the looser limit. So
  an answer's limits stay as they are, and what needs another goes in a new field.
- **A message both sent and read back,** as a reply is, may do only what both rows allow. Nor does a
  request's limit loosen past that of the answer's field that stores what it sent.
- **A new value is not a new member.** A reader that meets an ask, a block, a reply or a frame of a kind it
  doesn't know shows that one thing as "can't be shown", which is true. A value has no such reading: a
  client files an ask whose status it doesn't know as closed, so it would leave Your turn without a word.
  So no enum an answer uses gains a value, unless its field takes any text as well, as a problem's `code`
  does. What is new goes in a new field, and the old one keeps the nearest value its revision declares:

  | Enum                        | What a reader does with it                       | So, for something new                                                                                                   |
  | --------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
  | `AskStatus`                 | decides whose move it is, and what is listed     | a new field; the status stays the one of the three that puts the ask in the right list                                  |
  | `Role`, `Whoami.credential` | decides what the person is offered               | a new field; the old one stays the nearest that offers no more than they may do                                         |
  | `PermissionMode`            | is sent back as the mode the agent then works in | a new field; the old one stays the nearest that allows no more                                                          |
  | `CloseOrigin`               | words who closed the ask                         | a new field; `agent`, `expiry` or `terminal`, whichever is true, or it is left out                                      |
  | A line range's `side`       | places a comment on the old or new file's lines  | a new field of the anchor's, with the whole range (`lines`) left out: a range with no `side` means the new file's lines |
  | A diagram's `syntax`        | picks what draws it                              | a new member of `Block`, which an older reader shows as "can't be shown"                                                |

- **A request that replaces what is there** must not erase what its sender has never heard of. That is
  `PUT /asks/{id}/audience`, `PUT /groups/{id}` and `PUT /groups/{id}/members`. A field added to one means
  "leave it as it is" when left out, and has a value of its own for "none". Where that can't be said, the
  change is a new route.
- **A rename is an addition.** The new field goes in beside the old, and the server fills both until every
  revision that declares the old one is retired. A field whose meaning must change keeps its meaning, and
  the new meaning gets a new name.
- **A new header is an addition,** as `Loopback-Socket-Lasts` was. **A new close code** is one only where
  reconnecting is the right answer to it, as with 4002: that is what a client does on a code it doesn't
  know.
- **How a time is written doesn't change.** An answer's times are in UTC, to the millisecond. A build is
  the exception, passed on just as the platform wrote it, which on Cloudflare is to the microsecond. So a
  reader takes a time with any number of decimals.
- **The room a thread is edited in** speaks frames of its own, outside the contract's document
  (`packages/contract/src/room.ts`). They keep to the same table, as do the room's limits in bytes. Each
  revision's are frozen beside it (`revisions/<n>.room.json`).

What holds it: `breaksIn` (`tools/revisions`) compares every frozen revision still served with the latest,
in each contract's `revisions.test.ts`, and refuses a keyword it doesn't know.
`packages/contract/test/older-readers.test.ts` writes every message of the latest as full as it may be and
reads it with each served revision's own schemas, and the other way for what a client sends. No schema shows
that a field keeps its meaning: that is for review.

### The server answers a client in the revision it names

| The client names                                                | It is                 | Its answer says  |
| --------------------------------------------------------------- | --------------------- | ---------------- |
| none                                                            | served                | the latest       |
| a revision from `OLDEST_SERVED` to the latest                   | served                | the one it named |
| one later than the latest, as after a rollback                  | refused, 409 `reload` | the latest       |
| one before `OLDEST_SERVED`, or one written as no code writes it | refused, 409 `reload` | the latest       |

"Says" is the `Loopback-Revision` header of every answer, refusals, 404s and failures among them, and the
`revision` in the body of `GET /api/v1/version`. The edge decides both once for a request, before anything
else runs (`answeredRevision`), so they can't disagree. An installed app that hears a later number than its
own stops and asks to be updated, so one answer that got this wrong would stop it.
`packages/server/test/edge/older-revisions.test.ts` walks every route the contract declares, as a client on
6 against an edge whose latest is 7.

The body is the same for every client: what the latest revision declares. An older client passes over the
fields it doesn't know, and reads a kind it doesn't know as `unknown`.

A version frame goes on naming its store's revision, which a release moves before the edge. A client takes a
later one only as a reason to ask `GET /api/v1/version`, which answers in the client's own.

What names no revision is as it was: agents over MCP, the plugin's hooks, and the calls between Workers.

### An installed app names the oldest revision it can work with

An app may reach a server older than itself: one rolled back, or one its owner hasn't updated. Naming the
newest revision it knows would have that server refuse it. So an app:

- names the oldest revision it needs, and takes everything later as optional;
- **reads** a later field wherever one comes, and does without where none does;
- **sends** only the fields the revision it names declares, as a server refuses one it doesn't know with 400;
- reaches what is later only through a later route, which an older server answers 404;
- raises the number in an ordinary update, once every server it talks to has served the new revision for a
  whole release line.

A server someone hosts themselves may stay old for longer than that, and then refuses an app that has raised
its number. The refusal names the server's own revision. So an app that raises its number first learns to tell
the two apart: a refusal naming an earlier revision than its own means that the server needs updating, and
any other that the app does.

### A revision is retired only to remove something

Serving an older revision costs nothing while each only adds, so no date is set on one. Retiring one raises
`OLDEST_SERVED`, and needs all three:

1. something to remove that can't be left in place;
2. twelve months since an update was released that names a later revision, in each app that named it;
3. no request naming it for 90 days on the deployments we run, which count them from the request's header.
   A store that keeps those counts for longer than 90 days has to be there before the days begin, and is
   agreed on its own: a log that forgets sooner would show nobody where somebody was.

They hold back only a removal: an addition ships at once. A client that still names a retired revision is
refused with 409 `reload`, which an app shows as an update being required. The changelog says which revision
went and why.

## The RPC answer's revision

A core's RPC (crossing 6) carries every answer in an envelope, the `ServiceResult` treaty, so a call
the core refuses is a value its caller takes, never a throw: a thrown error leaves nothing open in
the callee, and a caller that takes it after the callee has gone idle has the callee's call cancelled
as hung (`@loopbacktools/server/log`). The envelope is versioned apart from the contract, by `rpc`:

- **Every call names it.** The adapter every caller reads a core through (`coreCalls`,
  `messagesCalls`) names `rpc` in the caller, or as a host's call's last argument, after every other
  at its full arity, so it never lands where an older core reads something else. An older core
  ignores it.
- **Every answer names it.** `{ rpc: 2, ok: true, data }` or `{ rpc: 2, ok: false, error }`, the
  error's code one of a closed list fixed for each revision. A later revision that adds a code maps
  it down to one of revision 2's before answering a caller at 2, so a reader never meets a code it
  doesn't know (rule 4). A code passed on from another Worker is held to the passer's list too.
- **The highest at or below the caller's.** The callee answers `min(the caller's rpc, its own)`,
  naming it, and refuses no newer caller by envelope.
- **Revision 2 is the oldest there is.** Revision 1 was the bare answer of 0.10.0 and before: the
  value bare, or the failure thrown. The 0.11 line answered and read both, and 0.12.0 reads and
  answers the envelope alone, which `RPC_FLOOR` says to a host. An answer naming no `rpc` is a
  defect, `CallDied`. So a deployment that deploys its core and its edge apart, and runs 0.10.0 or
  older, passes through the 0.11 line first, both halves of it.
- **Two calls answer bare by construction:** `revision()`, the version handshake, and `fetch`, which
  answers a `Response`. They are named (`RAW_CALLS`), never sniffed.

## Two markers

- **Revision**: the shape of the contract. A whole number, declared in TypeSpec with
  `@typespec/versioning`, as `@versioned(Revisions)` in `spec/main.tsp`. A released revision never
  changes shape: a change is a new revision. Each released one is frozen in `revisions/`, and a test
  fails when the contract no longer emits it unchanged. The open revision is being built, and
  changes until it is released.
- **Build**: which deploy is running. Ordered: the version's creation time, from Cloudflare's
  version metadata binding. Every deploy changes it.

Both are needed. The revision says whether two parts can read each other's messages. The build says
whether they run the same code. A space must run the same code as the Worker calling it, because
logic changes as well as shapes. A tab only has to read the messages.

## How each crossing works

### 1. Worker → space

- Every call carries `{ revision, build }`, and `edgeBuild`, the build of the edge the call came
  through, when it named one. Only `revision` and `build` decide what follows. `edgeBuild` is for the
  inbox's sockets (section 2).
- **A space whose build is older than its caller's refuses the call, then restarts itself.** It
  answers with a typed `Outdated` refusal before running anything, and only then calls
  `ctx.abort()`. Cloudflare doesn't document whether a call interrupted by `abort` is marked
  retryable, so the space answers first rather than leave the caller to read the platform's error.
  A call that reaches the space as it aborts is still rejected, with the space's `RESTART_REASON`
  as its message and, in local workerd, `durableObjectReset`, but not `retryable`. The Worker tries
  such a call again only where running it twice is safe, since it may have run.
- **The Worker retries any operation refused as `Outdated`,** a reply among them, as an `Outdated`
  refusal means nothing ran. It has a backoff of its own (`OUTDATED_RETRY`, `src/restart.ts`): six
  tries more, from 50 ms, doubling, with jitter, which outlast a space's restart. A call still
  refused once they are spent is `SpaceUnreachable`, as one the space never answered is.
- **A call the space never answered is tried again by us or by the platform, never by both.**
  Cloudflare sends a call that can't have run up to four times more by itself, within 10 seconds, so
  six tries of ours were up to 30, and half a minute, where a store couldn't be reached. An
  operation that is safe to run twice is ours: six tries more, from 100 ms, doubling, with jitter,
  about six seconds in all, on stubs made with `retry: { maxRetries: 0 }` (`storeCalls`). Every
  other is the platform's, which never runs one twice. A turn's end (`terminal`) is given five tries
  more, about three seconds, as one that runs late closes what the next turn has asked. An agent's
  wait is ours too, for about two minutes, its caller told before each try (`replyTo`), and so is one
  on a Messages board, for as long as its call is held (`holdWait`). We can't
  leave the first kind to it as well: a call whose connection broke while the space was at work on
  it isn't sent again, and the error is the one of a call that never arrived, `retryable` and
  nothing else.
- **One rule for every product's stores.** How a store meets newer code, and how every call to one
  is made, is one module, `@loopbacktools/server/restart` (`buildOf`, `restarter`, `Outdated`,
  `OUTDATED_RETRY`, `isRestart`, `storeCalls`), which the inbox's stores and Messages' boards and
  directories all import ([Messages](messages.md), "Versions").
- **A core answers an edge older than it in what that edge's contract declares.** A deployment may
  move its cores onto a release ahead of its edge, so for the whole rollout a new core answers the
  old edge, which serves each answer against its own contract, sealed (typespec-hono's
  `servedBody`): a key it doesn't declare is a 500 to its client. So a field a release adds to an
  answer is declared in one release and sent in the next (as `Ask.waitingUntil` was), and
  `test/edge/live-edge.test.ts` holds every REST answer through the edge to the schemas of the edge
  deployments run, pinned from its packed tarballs (`pnpm pin:edge`, `test/edges/live.ts`). Repin it
  as that edge moves. This is the inbox's rule. Messages answers at the revision its caller names
  instead: every call to its core names the revision of Messages' contract the caller reads, and the
  core answers in what that revision declares ([Messages](messages.md), "Versions").
- **A key only a request can make ships in the release that declares it,** so long as only a request
  the live edge's sealed input refuses as an unknown key (400) can make it, and the core never sets
  it itself: no answer through that edge can hold one. A reply's `diagrams`, a review's diagrams as
  the person edited them, is such a key. `test/edge/live-edge.test.ts` holds the pinned edge to
  refusing it on an approval, a request for changes and a question back while taking the same reply
  without it, and holds the core's answers, through every reply that edge passes, to holding none.
- **`diagrams` is rolled back by rolling forward.** Once an edge that takes it has passed one, an
  edge rolled back past it, while the cores keep serving the key, answers 500 to every read of that
  workspace holding such a thread, as its sealed contract refuses the key. So a release with
  `diagrams` is never rolled back by its edge alone: the fix goes out as a new release. A core
  rolled back past it drops the key as it decodes the stored reply (rule 5), and a newer tab's reply
  carrying it is refused by an older edge with 400, its edits left in the thread's room.
- **read_ask's `working` ships in the release that declares it too.** An older edge builds read_ask's
  HTTP body by name, `{ ask, message }` (read in the live edge's `src/edge/agent.ts` at
  0.8.0-dev.0.r4.gb975a74, lines 584 to 590), so it drops `working`, and an MCP client is answered
  the text alone; nor does any room exist until an edge with the room route does, so no core sets it
  before then. `test/edge/live-edge.test.ts` holds the core to answering `working` beside `ask`,
  never in it, so the body that edge builds is one its contract takes.
- A space whose build is newer than its caller's carries on: a Worker isolate still finishing on the
  old code. Once a later revision exists, it accepts every older one and upgrades the arguments.
- **A call writing a later revision than the space reads is refused as `Outdated` too,** and the
  space restarts, so a mismatch is caught even where no version metadata is bound. From 0.10.0,
  Messages' core answers a caller naming a later revision of Messages' contract `CoreBehind`, before
  anything runs, as a value, never a throw ([Messages](messages.md), "Versions").
- **A store serves an operation for one release after its last caller is gone,** in both products,
  as a table keeps a column for one release after its last reader (section 4): a store on newer code
  still meets calls from a core on the release before it, and a store that doesn't serve an operation
  fails the call.
- **Each operation decodes its arguments** with the generated schemas before running
  (`space/arguments.ts`). Arguments that don't decode, or that decode to an `unknown` member, are a
  fault in the caller: the call dies unread, and nothing is kept. From older code than the store's
  own (`isOlder`, `src/restart.ts`), arguments that don't decode are refused as `Outdated` instead,
  running nothing: they are what that code wrote and this code no longer reads, and the caller's
  newer code makes the call again. The compiler checks that every operation has a schema and that
  none refuses what its operation accepts.
- **A relayed head carries the number of its relay's read, and no head without one is read.** Here
  the inbox's stores go further than rule 3. A person's store on the release before numbers no
  head, and the workspace's store on this one refuses its batches as `Outdated`, so its relay keeps
  them, as it keeps any call refused so, and sends them again from its newer code, numbered. A head
  without a number can't be held behind a later one, so none is taken ([architecture](architecture.md),
  "The relay").

### 2. Space and server → inbox

- **Every REST response carries the revision it answers in and the server's build,** as the
  `Loopback-Revision` and `Loopback-Build` headers, refusals and 404s included. The revision is the one the
  client named, where the server serves it, and the latest otherwise.
- **A ticket's answer says how long its socket lasts,** as `Loopback-Socket-Lasts`, in whole seconds. It
  is a header and no member of the answer, as a revision's messages never change.
- **Every socket connection begins with one:** the SDK fetches a one-time ticket before each connect
  and reconnect, so it hears the server's version every time it connects.
- **Headers alone are not enough where the edge and the core are deployed apart.** Take a
  deployment that releases its cores first and its edge a minute or two later. A store moving onto
  new core code closes its sockets in that window, so the inbox reconnects through the old edge, and
  its ticket names the old build. The edge's deploy then leaves every hibernated socket open, and a store
  compares a socket only with its own build, never the edge's. An open inbox reads asks from its
  frames, not from requests, so it can go on for hours and hear nothing newer. Only where the edge
  and the core are one Worker does a reconnect's ticket always name the newest build.
- **So the socket says it too.** Right after the snapshot, every connection is sent a `version`
  frame, `{ revision, build }`, a frame type of its own, so the snapshot keeps its shape. Its build is
  the latest edge build the store has met, or the store's own while it has met none. The edge names
  its build on every call to the core (`Caller.edgeBuild`) and on every socket upgrade. That build is
  kept apart from the store's own, which still decides the restart and the `1012` below. Where the
  edge and the core are one Worker, the two are the same. A store that meets a later edge build than
  any it has met sends `version` to each of its sockets that heard an earlier one, and closes none.
  The same build again, or an earlier one, does nothing, so this costs one frame per socket per edge
  deploy. Each socket keeps the build it was last told in its attachment, so hibernation loses
  nothing.
- **A host that deploys its edge apart calls `CoreRpc.edgeBuild(space, build)`** once for each core
  after the edge's deploy, so a quiet workspace hears it too, with no call needed to carry it. Only
  the workspace's store is told: every inbox follows the workspace's feed, so no person's store is
  woken.
- **The offer can come early, never falsely.** While a release has moved the cores and not yet the
  edge, an edge from before this frame names no build, so a store reached only through it names its
  own build, and a page can offer the update a minute or two before the edge serves it. The edge
  follows in the same release, so what the page is offered is real, only early. The one exception is
  an edge rolled back from Cloudflare's dashboard or `wrangler rollback`: it names an earlier build,
  and a store never goes back on the later one it met, so pages loaded after the rollback are offered
  an update a reload doesn't bring, until the next deploy.
- **A frame's revision never reloads a page.** It is the store's own, and a release moves the stores
  before the edge: a page reloaded for it would load the edge's same page, hear the frame again and
  reload again until the edge was deployed. So the SDK takes a frame's build as an answer's, and a
  later revision in a frame only has it ask the edge (`recheck()`, below), whose answer says whether
  the page it serves is later.
- **A page can also ask.** `GET /api/v1/version` answers `{ revision, build }` from the edge alone, and from revision 6 the
  release of `@loopbacktools/server` it runs and the commit it was built from (`server`, `commit`). It
  takes no credential, is never stored, and wakes no store. The SDK's `recheck()` makes that one
  request and folds the answer in like any other, for a page that comes back into view or online
  after a sleep in which it may have missed a frame.
- **A socket accepted by other code is closed, not sent frames.** Each socket keeps the revision and
  build that accepted it as its attachment, through hibernation. A space woken on new code closes
  any inbox socket another build accepted with `1012` as soon as it finds it, which is the first
  time it uses its sockets after waking, instead of sending it frames its page may not read. The
  inbox reconnects and starts again from a snapshot and a `version` frame.
- **The SDK's `update`** is `none`, `available` once a later build answers in the page's own revision or
  a `version` frame names one, or `required` once the server refuses the page's revision, or an answer
  names a later one (never a frame), as only a server that doesn't serve the page's does. It never goes
  back, so a repeated or earlier `version` frame changes nothing. The build it measures against is the
  page's: the first build any client in the tab heard, since a host makes one client per workspace and
  one made after a deploy would otherwise treat the new build as the page's own. A page that loaded before an SDK knew this frame skips it, as it skips any frame
  type it doesn't know.
- **A tab from an older build offers a reload, without forcing one,** whether or not its revision is older
  too: a revision still served goes on working. At worst it draws a new kind of ask as "can't be shown",
  beside the offer. A deployment that names no build has nothing to offer it by, and an open page there goes
  on as it was until the person reloads it.
- **A tab whose revision isn't served reloads,** after a rollback to before it or once it is retired, at a
  moment that loses nothing: question and review notes are kept in `localStorage`.
- **The SDK decodes every frame and response** with schemas generated from the contract. Each union a
  release can grow (kinds of ask, reply outcomes, content blocks, event types, and from revision 4
  the changes to an ask a host's ask-events port is handed) gets an `unknown` member. The SDK's
  types include it, so a frontend's exhaustive `switch` has to handle it, and the compiler says so.
  Until the tab reloads, an unknown kind is drawn as "can't be shown".

### 3. Inbox → server

- Requests carry `Loopback-Revision`. A server takes one naming any revision it serves, and refuses any
  other with `409` and the code `reload`, on which the SDK reloads. A request from newer code meets that
  after a rollback. An older request body needs no upgrade, as the latest takes everything an older revision
  still served could send. Messages' HTTP routes do the same by their own header, and agents reach Messages
  over MCP, whose requests its board upgrades ([Messages](messages.md), "Versions").
- Strict validation stays, by the latest revision.

### 4. Stored asks

- **A row names a revision no newer than its writer's: the oldest whose reader reads it without
  misreading.** Asks and their entries carry a `revision` column. The inbox stamps its writer's own
  revision, the case the rule always allows, and an ask's is the newest any of it was written at, its
  thread included. Messages stamps each entry by its kind ([Messages](messages.md), "Versions").
- **A reason belongs to a revision.** Where a row records why something reached a reader, as
  Messages' rows record why an entry reached a name, a caller is answered only the reasons its
  revision knows. A later release ranks its new reasons below every earlier one, so a row a caller
  can't see is never one that would have carried a reason it knows.
- Reading decodes a row at its revision, and, once a later revision exists, upgrades an older one.
- **A row newer than the code reading it** (after a rollback) is left out of every list and found by
  no lookup, so no operation can rewrite it. It comes back when the code that wrote it does. An ask of
  that kind is never said not to exist to the person whose store holds it, nor to their agents: named by
  its id, it is refused with 404 `ask.unavailable`, which says that it can't be shown right now, and so is
  every move on it. An agent is told its next move with it, a task on it goes on working, and a search that
  passed one over says so. Anyone it is shared with is told there is none, as who it is shared with is
  written in the later release's words. Revision 6 was frozen without that code, so nothing generated from
  it names it; whoever reads a refusal takes a code they don't know as one they can't name.
- **A row that doesn't decode is passed over the same way, and logged,** never handed on. An ask
  whose thread holds an entry that doesn't decode is left out of lists, and an operation on it
  fails. A page reads on past a row it passes over, as past one its reader may not see, examining
  at most four pages' rows (`SCAN_PAGES`), and carries on from the last row it examined, so one bad
  row never ends a list.
- Migrations stay forward-only and are applied when a space starts. A change to the tables adds
  columns and never drops or repurposes one in the same release, so older code still runs against a
  migrated table after a rollback. Each is recorded with a digest of its source, a store's and each
  of Messages' (`pnpm freeze:migrations` in the package, through `tools/migrations`), in the commit
  that adds it, as the line's test holds (`scripts/server-line.test.ts`): from then on it counts as
  shipped, and a test fails when it changes, moves or goes. `pnpm pack:release` refuses while a
  migration of the line's isn't recorded, before anything is packed.

### 5. Agents over MCP

- MCP already versions its own protocol on every request.
- Tool inputs only grow: new optional arguments, new tools. Renaming or removing an argument means a
  new tool.
- Strict validation stays. It is how an agent learns it sent something wrong.

## Where the schemas come from

TypeSpec stays the source:

1. The contract declares its revisions with `@typespec/versioning` (`@versioned`, `@added`,
   `@removed`, `@renamedFrom`, `@typeChangedFrom`). The first is revision 4.
2. `@typespec/openapi3`, already in the build, emits one OpenAPI document per revision.
3. Effect's OpenAPI generator (`@effect/openapi-generator`) turns each into Effect schemas,
   generated into the contract package. Our generate step uses its library rather than its command,
   so that every schema in the contract is generated, the socket frames and MCP inputs included, not
   only those an HTTP route reaches. It also hands the generator objects marked
   `additionalProperties: false` in place of the sealed `unevaluatedProperties: false`, which Effect
   can't import.
4. The upgrade from one revision to the next is written by hand beside the spec, one function per
   message that changed, with `Schema.decodeTo`.
5. Each union a release can grow ends in an `unknown` member: a `Schema.decodeTo` from the fields
   every member has to `{ kind: "unknown", was }`, so a reader keeps what it can show and the kind it
   was told.

The server's HTTP layer keeps the Zod validators `typespec-hono` generates.

Effect has no versioning model of its own: its RPC and event log modules have no notion of a
version. TypeSpec's versioning library is the model, and Effect supplies the schemas.

**Considered and rejected:**

- **Effect schemas as the source**, generating the OpenAPI document from `HttpApi`. It means
  rewriting the server's HTTP layer and the published contract to end up where this lands anyway.
- **Hand-written Effect schemas beside the TypeSpec.** Two sources drift, which is the kind of bug
  this note is meant to remove.

## Deploy settings

Keep Cloudflare's default deferred code updates, which keep hibernated sockets attached. The self-
restart moves a space onto new code as soon as a newer Worker calls it. `immediate` mode would
disconnect every active socket on every deploy, and would still leave a few seconds of mismatch.
An edge's deploy closes no socket either: open inboxes hear of it from a `version` frame (section 2).

## What changes where

Everything is in the open-source packages, and nothing in it is specific to any host:

- **contract:** revisions in the contract, generated Effect schemas, the upgrades (none yet), the
  frozen examples, and the test that the contract can't change without a new revision;
- **client:** decoding, `unknown` members, revision headers, and the reload signal;
- **server:** the call envelope, the self-restart, decoding arguments, the row revision, and the
  headers;
- **inbox:** reloading, and drawing what it can't read as "can't be shown".

A host that builds on the packages updates them and binds version metadata. Its own pages
ship with its Worker, so the same reload signal covers them.

## What the checks found

Checked on 2026-10-31, against the contract as it stands:

- **Effect's OpenAPI generator works on our contract.** `@effect/openapi-generator` 4.1.1 generated
  all 53 of the contract's schemas once its input was adjusted as above. The output typechecks
  against `effect` 4.0.6 under our compiler settings. Decoding it: a known ask decodes; a field the
  reader doesn't know is ignored and dropped; an unknown kind fails on its own, and decodes to the
  `unknown` member once the union ends in one; something that isn't an ask still fails.
  `Schema.catchDecoding` did not recover a failed union, so the `unknown` members don't rely on it.
- **`typespec-hono` copes with `@versioned`.** With two revisions declared and a field added in the
  second, the compile succeeded: `typespec-hono` emitted the latest revision, `@typespec/openapi3`
  emitted `openapi.1.json` without the field and `openapi.2.json` with it, and
  `typespec-openapi-document` imported both and serves the latest.
- **Both deploy tools declare version metadata:** `bindings.versionMetadata()` in the `cf` config,
  `version_metadata` in Wrangler. Local development doesn't give real values, so whether a space
  sees the same creation time as its Worker is confirmed on the first deploy that carries the build,
  with a probe. If it doesn't, the build marker becomes a constant the bundler writes at build time.
- **`ctx.abort()`** resets the object at once, and application code can't catch it. Cloudflare
  doesn't say what an interrupted caller sees, which is why the space answers `Outdated` first.

How the self-restart meets what is under way, as built:

- **The timing.** A space restarts 100 ms after its first refusal (`RESTART_DELAY_MS`), once the
  refusal is on its way, and refuses everything until then. The caller's retries outlast it.
- **A waiting lap.** An agent's wait is a socket to the space, which the restart closes. The wait
  opens it again, onto the new code, after a backoff that grows while it keeps dropping, and a reply
  that landed meanwhile wakes it as it opens. An inbox's socket reconnects onto the new code too.
- **A background task.** A space's alarm is a row of its own storage, so it outlives the restart,
  and a restarted space runs every job that hasn't told it a time since it started
  (`space/alarm.ts`).

The `unknown` members changed the client's types before the first release, revision 4, so no client
user meets them as a breaking change.

## Order of work

1. The checks above. Done.
2. The contract's revisions, their messages frozen as examples, and the test that it can't change
   without a new revision. Done: revision 4 is the first.
3. Generated Effect schemas, SDK decoding with `unknown` members, and the inbox drawing them. Done.
4. Revision and build on every crossing, the self-restart, decoding arguments, and the row revision.
   Done.
5. The reload signal, and the refusals after a rollback. Done.
6. Release revision 4: freeze it, set `OPEN_REVISION` to `undefined`, and pack it with
   `pnpm pack:release`. Done, in 0.8.0.

Each step is tested by making the failure happen first. One test replays the incident itself: a call
from a newer build reaches a space on an older one, which must refuse it as `Outdated` and restart
rather than store anything.
