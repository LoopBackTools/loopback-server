# Changelog

## [0.14.6] - 2026-12-29

Loopback's contract is unchanged, at revision 6, Messages' at revision 2, Connect's at revision 1, and the
cores' RPC at revision 2. A deployment on 0.14.5 has nothing to set, and its edge serves cores on 0.14.5 as they
are.

- **A core may serve more than the inbox and Messages, and is still told once.** `coreRemovalHook`, beside
  `corePauseHook`, hears of a person who is removed, so one call takes them out of every product in that core. It
  answers once each has, and fails where any did.
- **A host may stop a kind of work, and not only a person.** A word of `pause` may name what stops for everyone in
  a workspace. The inbox and Messages have no such kind, and pass it over. `PauseWord` is now either: whoever reads
  the words on people alone takes them from `onPeople`.
- **A product beside the inbox can ask which groups a person is in,** with `CoreRpc.groupsOf`, and a mount who is in
  the workspace, with `people` of its request.
- **A slow mount holds up nobody else.** On `/mcp`, a mount is asked whom it serves only for a request that needs
  its part.
- **A log line says why the runtime refused something.** Where an error of the runtime's begins with a sentence we
  know, the line has that sentence, written from our own list and never from the error.

## [0.14.5] - 2026-12-29

Loopback's contract is unchanged, at revision 6, Messages' at revision 2, Connect's at revision 1, and the
cores' RPC at revision 2. A deployment on 0.14.4 has nothing to set, and its edge serves cores on 0.14.4 as they
are.

- **A mount may take a body as it comes, and open a browser's socket.** With `Mount.streams` the edge hands it
  the requests it names unread, once the gate let the caller in, and the mount holds their bodies to its own
  limits. With `Mount.opens` a browser opens a socket at the mount's paths with a ticket the mount gave it. A
  mount with neither works as before.
- **A mount may say more about whom it serves.** `Mount.offers` lists its tools and skills to some of those it
  serves alone, `Mount.unserved` answers those it doesn't with a 404 in its own words, and `Mount.cors` names
  headers a browser may send or read that the edge doesn't write itself.
- **A mount may ask elsewhere whom it serves.** `Mount.serves` may answer with a promise, and the request
  waits for it. On `/mcp`, a mount whose `serves` fails is left out for that request, and the rest is served.
- **A mount is told which program calls its tools.** `MountRequest.client` answers what the program calls
  itself, such as `claude-code 2.1.0`, as the inbox's own tools are told it, or nothing where it doesn't say. It
  is the program's own word: nothing checks it, its length or its characters.
- **A login's token may be good for one mount alone,** for one device of a person's. `jwtGate` takes
  `mountAudiences`, the audiences whose tokens are for one mount alone, each with the mount's name, and
  `deviceClaim`, which names the claim that says which device it is. Such a token is let in only as DPoP and
  only at that mount's paths; the inbox's API, its event socket and `/mcp` refuse it. `Admitted` says both, as
  `only` and `device`. Without the options every token is read as before.

## [0.14.4] - 2026-12-28

Loopback's contract is unchanged, at revision 6, Messages' at revision 2, Connect's at revision 1, and the
cores' RPC at revision 2. A deployment on 0.14.3 has nothing to set, and its edge serves cores on 0.14.3 as they
are.

- **Whoever an ask is shared with can look at it, and only its owner answers.** Until now they could ask back,
  and answer too where the owner let them. Now a reply or a diagram edit from anyone but the owner is refused, as
  it always was on a permission or a plan, and asks shared before follow. `canDecide` stays in the contract for
  older pages: it is taken without an error, kept false, and read as false. Sharing no longer asks for a recent
  sign-in, as it gives no one a say. On a deployment without `CF_VERSION_METADATA`, a diagram that a reader who
  could answer already has open goes on taking their edits until its connection ends.

## [0.14.3] - 2026-12-27

Loopback's contract is unchanged, at revision 6, Messages' at revision 2, Connect's at revision 1, and the
cores' RPC at revision 2. A deployment on 0.14.0 has nothing to set, but for one whose Messages core is a Worker
of its own (`LOOPBACK_STORE_LOCATION`, below), and its edge serves cores on 0.14.0 as they are. 0.14.1 and 0.14.2
were never published: what they held is here.

- **A store that waits for an answer from elsewhere no longer keeps its other calls out.** A person's store asked
  its workspace's store to register it, and a store being erased handed its attention hints to the port, while
  neither took any call. Where no answer came, the platform reset the store after 30 seconds. Both now wait while
  the store goes on answering. A person's first call that finds the workspace's store silent fails after 10
  seconds, as one to try again, and the next one registers. A deployment has nothing to set.
- **An inbox or a room whose connection died goes on by itself.** A connection that dies on the way says nothing
  of it, and `@loopbacktools/client` went on showing what it had last heard as live. It pings each socket every 25
  seconds, and now minds the answer: after two pings in a row without one it opens another socket and goes on from
  a whole snapshot, about a minute after the connection died, or about three on a page in the background, where
  browsers slow the pings. `InboxState.status` reads `reconnecting` only where no other socket begins within ten
  seconds. A ticket that hasn't come within 30 seconds is asked for again. A deployment has nothing to set.
- **A board deletes the receipts and wait tasks that have run out a minute's worth at a time.** Its alarm fired
  for each one, so a busy minute of answers was a busy minute of alarms two days later. It's now set for the full
  minute after the next one runs out, and takes all that have by then. How long each may be used is unchanged, and
  so is when a lease ends. A deployment has nothing to set.
- **An upload ends when its bytes stop coming.** Each 5 MiB of a file may take a minute to arrive, as long as
  any other request's body may, and so may the file's end once all of it has come. One that takes longer is
  refused with 422 `upload.incomplete`, in words that say to ask for a new upload URL and send the file again.
  None of it is kept, and what the core held of it is let go at once. The core sets memory aside for a file
  only as its bytes come. A line that sends 0.7 Mbit/s is fast enough, for a video of 50 MB too. The contract is
  unchanged, and a deployment has nothing to set.
- **A read gives up on a store it can't reach after about three seconds, not after half a minute and more.** Since
  Cloudflare tries a call to a Durable Object again by itself, its tries multiplied with the server's own, up to
  30 for one read. A call that is safe to run twice is now tried by the server alone, up to five times more; any
  other, such as a reply, by Cloudflare alone, which never runs one twice. It holds for Messages' stores too, as
  it did for Connect's.
- **An agent's wait outlasts a store that is away for a minute and a half, and its client hears so all the
  while.** The wait opened its socket again eight times without a word to the client, which gives up after 60
  seconds of silence, and then died with an incident. It now tells the client before each try, goes on for two
  minutes, and then answers "No reply yet", with the same call as the next move, which rejoins the ask.
  A wait on a Messages board that goes away does the same for as long as its call is held, and then answers
  that nothing has come.
- **A socket to a store that neither opens nor fails is given up after ten seconds.** An agent's wait then
  tries again, and an inbox is told to connect again. Until now both hung for as long as the store did.
- **hono is at 4.13.26,** which mends an advisory in its adapters for AWS Lambda. Nothing here imports them, so no
  deployment was open to it.
- **A person's removal that goes on late no longer takes what is theirs since they came back.** A run of
  `removePerson` could hang, be made again and done, and go on once the person was back: it then took their new
  asks, files, picture, groups and shares. Each removal now has a number, and takes only what is from before it.
  The core gives it, so `removePerson(space, person)` stays as it is and a deployment has nothing to set. A host that counts its
  removals itself may name the number, `removePerson(space, person, { removal })`: then a call that only arrives
  once they are back takes nothing either. A removal that came late fails with the new code `RemovalLate`, whose
  `standing` is the highest number the workspace holds. Without a number of its own, a host looks whether the
  person is still out right before it calls. This holds for a workspace once its core runs this version: an older
  core behind a new edge takes no notice of the number.
- **On Messages' boards too, a person's removal takes only what is from before it.** `removePerson` of the Messages
  core takes the same number, gives one where the host names none, and fails with `RemovalLate` in the same way.
  A name claimed since, and its posts, stay. A claim that was on its way as a removal reached its board is
  refused as one to try again. A workspace keeps the id and the number of each person's last removal until it is
  erased, and nothing else of them. Boards and directories change by themselves as they are next used, once
  Messages' core runs this version.
- **`MAX_WORDS`, the room's limit on a pointer's and an edit's words, is exported** by `@loopbacktools/client` and
  `@loopbacktools/contract/room`, beside the room's other limits. The limit itself is unchanged.
- **An inbox that has stopped says so.** After a refusal no wait would change, such as a 403 for someone no
  longer in the workspace, the client followed the inbox no more and its last state went on reading `live` or
  `reconnecting`. `InboxState.status` is now `stopped` from then on, with why in `refusal`, and the feeds say it
  last of all (`{ type: "stopped" }`). Code that goes through every status, or every event, takes one more.
- **A sign-in that is over is no longer asked for without end.** A 401 was tried again every ten seconds for as
  long as the page was open. Six in a row, about a quarter of a minute, now stop the inbox, or end a room as
  `refused`; anything else in between starts the count again.
- **A server taken back to an earlier release no longer says that a thread doesn't exist** when a later release
  wrote on it what this one can't read. No list showed such a thread, and still none does; but one asked for by
  its id was answered `not_found`, so an agent asked its person the same thing again. Its person, and their
  agents, are now refused with 404 `ask.unavailable`, on a read and on every move, and the thread stays as it
  is: it can't be shown right now, and is back with the later release. The refusal gives an agent its next
  move, a call that was already waiting on the thread is told the same, a task on it goes on working, and
  `search_asks` says when it passed one over. Anyone the thread is shared with is told `not_found`, as
  before. The contract stays at revision 6, which doesn't declare the code: `ProblemCode` doesn't hold it,
  and `Problem.code` takes any text, as it did.
- **Erasing a person's store no longer has to delete all their threads' rooms in the 30 seconds** the platform
  gives a store that takes no other call. Those finished, which are nearly all, go before that, while it still
  answers.
- **Deleting a workspace or an account no longer gets stuck** when something is still running in it. What
  doesn't end within 10 seconds is logged as an error, `core.erase_stuck` or Messages' `messages.erase_stuck`,
  and the deletion runs again.
- **Messages makes its boards where `LOOPBACK_STORE_LOCATION` says,** and a workspace's list of its boards too,
  as the inbox has its stores made. Until now each was made near whoever reached it first, whatever the
  setting said. The platform never moves a store, so a board that is there already stays where it is and
  keeps all it holds. A Worker that exports both cores has the setting already; where Messages' core is a
  Worker of its own, set it there as well. A value that is no location is refused with 500
  `server.not_configured`, as the inbox's core refuses it.
- **`@loopbacktools/server/runtime` is new:** where a store is made (`storeStub`, `locationOf`), what it runs in,
  and how it is emptied (`StoreRuntime`), for the packages built on the server. A deployment needs nothing from
  it.
- **A deployment's `/llms.txt` says how to connect Codex,** beside Claude Code: with the Loopback plugin for
  it, whether the deployment's agents sign in with OAuth or send a token. The plugin's own MCP server is hosted
  Loopback's, so any other deployment's goes into the person's `~/.codex/config.toml`, and the text has the
  lines for it. A deployment has nothing to do.
- **`connectCommands` has Codex's steps too,** as `codex`: `installPlugin`, `config` where the deployment's MCP
  server isn't the plugin's own, and `signIn` where agents sign in with OAuth. A page that shows how to connect
  an agent can show them. What it had stays as it was.

## [0.14.0] - 2026-12-23

Loopback's contract is unchanged, at revision 6, Messages' at revision 2, Connect's at revision 1, and the
cores' RPC at revision 2. A deployment on 0.13.0 has nothing to set, and its edge serves cores on 0.13.0 as they
are. One breaking change to what a deployment compiles against, for one with a mount of its own that names
revisions: `MountHeaders`, below.

- **A server goes on answering the revisions before its latest.** It answered only a client that named its own
  revision of the contract, so the first server on a later one would have stopped every installed app until it
  was updated. From this release a client naming any revision from `OLDEST_SERVED` (6) to the latest is served,
  and `Loopback-Revision` and `GET /api/v1/version` say the revision that client named. One naming none is
  answered in the latest. Any other is refused with 409 `reload`, as before. Messages does the same from its
  revision 2.
- **A later revision only adds to the ones still served,** and a check in the build refuses one that does more.
  [Versioned messages](docs/versioned-messages.md), "Serving older revisions", says what may be added, what an
  installed app does about it, and when a revision may be retired.
- **A page left open over a deploy that raises the revision is offered a reload,** where it was made to reload.
  Its own revision is still served, so it goes on working.
- **A mount may declare a header with the range of revisions it serves,** as `{ oldest, latest }`, and the edge
  then names the one each request named (`MountHeaders`). A header with a text goes on being said as it is. The
  type of a header's value grows by that, so code that reads a mount's headers takes both.
- **The contract exports `answeredRevision`, `OLDEST_SERVED` and `ServedRevisions`,** the one rule the edge
  answers a client's revision by, for a host that serves routes of its own.

## [0.13.0] - 2026-12-22

Loopback's contract is unchanged, at revision 6, Messages' at revision 2, and the cores' RPC at revision 2.
Connect joins the line, with a contract of its own, at its revision 1. A deployment that mounts only Messages,
or nothing, has nothing to set. One that checks the line installs one more package. Breaking changes to what a
deployment compiles against, for one with a mount or a gate of its own, or that calls its core or runs
`AGENT_OPERATIONS` itself, so the line moves to 0.13.0: `Mount`, `Admitted`, the two ticket calls' `until` and
`AgentCaller.wait`, each below.

- **A socket its client closes with no code is answered at once.** RFC 6455 has an endpoint answer a Close with
  one of its own, and a client that closes with no code, as `@loopbacktools/client` does, sends none, which
  arrives as 1005: no endpoint may send that back, so the answer was never sent. The client's socket stayed
  closing, and the calls it came through stayed open, until its connection dropped. The server's stores and
  rooms, Messages' boards and Connect's stores now answer with 1000 where the client's code may not be sent
  back, and with the client's own where it may. They share how, at a new entry point,
  `@loopbacktools/server/sockets` (`answerClose`). A store that can't answer logs
  `core.socket_answer_failed`.
- **A socket that refuses a frame while it's open is closed with 1011, and the refusal is logged,** by the
  server's stores (`core.frame_refused`), Messages' boards (`messages.frame_refused`) and Connect's stores
  (`connect.frame_refused`). The code says that the fault is the server's own, and the client connects again.
- **`@loopbacktools/connect` joins the line.** It is how a person's devices find their Macs, pair with them
  and are removed, through a service that can take access away and never give it. A deployment
  that doesn't mount it has nothing to set, and runs as before. One that checks the line (`checkReleases`)
  installs Connect too, whether it mounts it or not. `docs/connect.md` says how to add it.
  Its contract's first revision is closed with this release: it stays served, and later revisions only add to it.
- **`@loopbacktools/server/composite` is a new entry point: the joined signature of RFC 10073, ML-DSA-87 with
  ECDSA P-384.** It makes pairs, signs and checks, under a context where one is given, reads and writes compact
  JWS, and joins halves that were made in two places. A Worker that calls it needs the compatibility flag
  `webcrypto_modern_algorithms`, and a script Node 24.7 or later. Without them it answers `"unsupported"`, and
  never that a signature is bad.
- **`jwtGate` takes tokens signed with it, where a deployment says so.** The new option `algorithms` names the
  signatures a token may have, and `ML-DSA-87-ES384` is the joined one, alone or beside the one a login is
  leaving. Such a token is held to every check the others are, its claims, its lifetime and the key it's bound
  to among them. Without the option nothing changes, and a deployment has nothing to set: the gate takes
  `EdDSA`, `ES256` and `RS256`, as before. With it, the Worker needs that flag, and one without it answers such
  a token with 500 `server.not_configured`, and never a 401.
- **A login's key set that can't be read isn't asked for again by every call.** `jwtGate` gives each fetch of it
  3 seconds, where it had 5, so a login has to answer within that. When a fetch fails, that running copy of the
  edge makes no other for 30 seconds. A call that would need one is answered at once as the failed one was: asked
  to try again, and not refused. A token whose key is in a copy that's still fresh is checked as before. A
  deployment has nothing to set.
- **The edge looks at the end of a caller's credential again as their call goes on.** The gate still refuses a
  request before its body is read. Once the whole request is in, and each time the call then goes to its core,
  the people, the feedback sink or the inbox's addresses, the edge looks whether the credential still lasts. One
  that has run out is refused as the gate refuses it, 401 `auth.unauthorized` with the gate's challenge, with
  nothing done. Messages' calls are held to the same. A deployment has nothing to set.
- **A reply is handed only to a caller whose credential still lasts.** One that lands at the very end of a wait
  is kept for the same call made again, as it is for a caller that has left. The core's line
  `core.caller_left` names it `credential`. A wait is now counted from when the call reaches its core.
- **An inbox and a room renew their connection themselves.** `@loopbacktools/client` opens the next socket before
  the one in use ends, with the token it has by then, so an inbox stays `live`, hears each change once and keeps
  the pages it loaded, and a room stays `open`. Give `token` as a function that answers a renewed token once the
  one it gave has less than half a minute left.
- **A ticket's answer says how long its socket lasts,** in whole seconds, in the new header
  `Loopback-Socket-Lasts`, and the socket is closed at its end with the new code 4002 (`SOCKET_ENDED_CODE`). A
  client on an earlier release connects again then, as after any other close. The stores gain a column, added as
  each wakes. A ticket issued before the update opens no socket after it, and its client asks for another.
- **A room tells the others at once when it closes someone's socket,** without waiting for that client's answer.
- **`alarmTime`, in `@loopbacktools/server/restart`,** holds the time a store's alarm is set for to the last the
  platform takes, the start of 2189. The server's stores and Messages' boards set theirs by it.
- **A store's alarm gives each call out of it 30 seconds to be answered.** Another store, or a port of the host's
  (`AskEvents`, `Attention`), that hasn't answered by then is asked again after the usual wait, and the rest of what
  the alarm does goes on. A port that takes longer is handed the same batch again, with the same ids.
- **A relay of a share that lands late no longer undoes a later one.** Each batch a person's store relays
  carries the number of the read it came from, and the workspace's store moves no pointer for a batch read
  before the last it took of that ask. The stores gain two tables, added as each wakes. While the update reaches
  every store, one still on the release before keeps its relay until it moves onto this one. A store refuses a
  call from older code whose arguments it can't read as `Outdated`, and `isOlder`, in
  `@loopbacktools/server/restart`, says whether a call is from older code than a store's own.
- **A removal's call that lands late no longer takes the person out of a share made with them since they came
  back.** Each owner's store is handed the count of times they have left as the removal began, and takes them
  out only of a share made before it. While the update reaches every store, a removal that a Worker on the
  release before begins fails at a store on this one, as `Outdated`, and a run on this release finishes it.
- **For a deployment that calls its core itself:** `EventTickets_issue` and `RoomTickets_issue` take `until`, when the
  socket ends, in ms since the epoch, or `null` for one with no end. It has to be given.
- **For a gate of a deployment's own:** `Admitted` may name a `challenge`, the `WWW-Authenticate` value of the 401
  its caller is answered once the credential has run out. `jwtGate` names it for a token sent as DPoP. Without
  it, the edge answers with its own `Bearer` challenge. `Admitted.expiresAt` is a time in ms or `Infinity`: a
  caller whose gate gives neither is answered that 401.
- **A mount is handed its caller's call, and no environment** (`MountCall`). The edge reads the mount's cores from the
  environment, and the call's `core()` looks at the end of the caller's credential as it is reached and at each call
  to it, as the edge's own do. A caller whose credential has run out by the time the mount would be handed their call
  is answered the edge's 401. A deployment that mounts only Messages has nothing to change.
- **For a mount of a deployment's own, `Mount` changes.** `serve(admitted, env, ctx, budgets, requestId)` is `serve(call)`,
  and two members say what it read from the environment: `cores`, how its cores are read, and `serves`, whom it serves,
  which can be left out where that is everyone. Before:

  ```ts
  const notes: Mount<Env> = {
  	// name, paths, headers, skills, tools and extensions, as they are
  	serve: (admitted, env, ctx, budgets, requestId) => {
  		if (!env.NOTES_FOR.includes(admitted.access.workspace)) {
  			return undefined;
  		}

  		const core = notesCalls(env.NOTES_CORE, admitted.access.workspace, requestId);

  		return {
  			fetch: (request) => answerNotes(request, admitted, core, budgets, ctx),
  			mcp: notesPart(admitted, core),
  		};
  	},
  };
  ```

  After:

  ```ts
  const notes: Mount<Env, NotesCalls> = {
  	// name, paths, headers, skills, tools and extensions, as they are
  	cores: (env) => (access, requestId) => notesCalls(env.NOTES_CORE, access.workspace, requestId),
  	serves: (env) => (admitted) => env.NOTES_FOR.includes(admitted.access.workspace),
  	serve: (call) => ({
  		fetch: async (request) =>
  			answerNotes(request, call.admitted, await call.core(), call.budgets),
  		mcp: notesPart(call),
  	}),
  };
  ```

  - `Mount` names the core's type second, `Mount<Env, NotesCalls>`, and `call.core()` answers it. Whatever else the mount
    acts through, as a bucket, it reaches by a method of what `cores` gives: a core is methods alone (`MountMethods`).
  - `admitted`, `budgets` and `requestId` are the call's, and `ctx.waitUntil` is `call.waitUntil`.
  - What outlives the request, as a live socket, is opened to end at `call.admitted.expiresAt`.

- **`AgentCaller.wait` is a function,** which makes the wait as the call goes to its core. Only a deployment that
  runs `AGENT_OPERATIONS` itself is affected: give `wait: () => waitOn(call)` where it gave `wait: waitOn(call)`.

## [0.12.3] - 2026-12-20

Loopback's contract is unchanged, at revision 6, Messages' at revision 2, and the cores' RPC at revision 2.
A deployment on 0.12.2 has nothing to set, and its edge serves cores on 0.12.2 as they are.

- **The edge takes in a request's body once, whole, up to 4 MiB and within 60 seconds**, at the contract's
  routes, at `/mcp` and at a mount's paths, after the gate let the caller in. A larger body is answered 413,
  one that takes longer 408, and one that ends before all of it was sent 400, each as `request.invalid`, and
  on `/mcp` as a JSON-RPC error. The time ends with the body, so a call waits for its reply as long as ever.
  Uploads stay streams, with their own limits. A GET or a HEAD is answered without any body it came with,
  which no mount is handed.
- **A hook's call to `/agent/*` over HTTP may have at most 4 MiB, like any other body.** One that is larger
  is answered 413, and no longer cut to the most an ask holds. A hook that is answered with an error gives no
  decision, so the session carries on as it would without the hook. Loopback's plugins call through `/mcp`,
  which took at most 4 MiB before too.
- **`Budgets` gains `bodyMs`**, how long a body may take to arrive: 60 seconds on either plan, and at most
  that (`MAX_BODY_MS`). `budgetsFor` fills it in.
- **`@loopbacktools/server/body` is a new entry point**, with `readBody`: a request's body read whole, held to
  a size and a time, with what went wrong answered and never thrown; and `withoutStrayBody`, a GET or a HEAD
  without the body it came with.
- **A command the edge can't read is put to the person.** `ask_permission` from PreToolUse asks for a Bash
  command of more than 65,536 characters, for one that nests scripts, `env`'s splits or substitutions more
  than eight deep or takes more than 262,144 characters of reading, and for a Bash call that names no
  command, as it asks for an outward one. It reads `env`'s `-S` in each way env takes it.
- **The contract package's `shellCommands` answers nothing for a line that nests substitutions more than
  eight deep**, or past the most that is read of one command (`SHELL_READING_MOST`), which the lines of one
  command share by its new second argument, a `ShellReading`.

## [0.12.2] - 2026-12-18

Loopback's contract is unchanged, at revision 6, Messages' at revision 2, and the cores' RPC at revision 2.
Fixes for what the Workers runtime reported on a busy core. A deployment has nothing to set. **A deployment
on 0.11.4 passes through 0.12.0 first, and rolls back to 0.11.4 through 0.12.0.**

- **A thread's room is deleted by its store's alarm, in a call of its own, not in the call that closed the
  thread.** Deleting the room's facet straight after its finish aborted the finish, which the runtime logged
  as an exception on every answered thread with an open room. The thread's room flag gains a step, 4, for a
  room that finished and is owed its deletion: no call reaches a room at that step, none admits anyone to
  it, and the alarm run that finished a room deletes it in a later run. A rollback to 0.12.0 reads it as a
  finish owed, and finishes and deletes the room.
- **Erasing a person's store finishes its rooms in one call and deletes them in the next.** The person's
  store gains the operation `finishRooms`, which a core erasing a space or removing a person calls through
  the store's `call`, as it calls everything else, ahead of `erase`, so a store still on 0.12.0 refuses it
  as `Outdated` and is called again once it runs this code.
- **A file read whose client leaves cancels the core's stream.** The edge hands the core's body on through
  `IdentityTransformStream`, piped with the request's signal, so the core's `Files_read` ends as answered
  instead of being cancelled as hung. The request's signal aborts on a client's disconnect with the
  `enable_request_signal` compatibility flag, or a compatibility date of 2026-11-17 or later.
- **A Messages board renews the names whose agents hold waits open together.** An open wait is heard from as
  a call is, its lease renewed once less than a minute of it is left, so the board's alarm runs about once a
  minute for all of them, not once at each name's end, which on a busy board ran it often enough for the
  runtime to warn of recurring alarms.
- **A Messages board hands its host the threads it opened in a window of 30 seconds together**
  (`COUNT_FLUSH_MS`), where it ran its alarm once for each new thread.
- **A Messages directory no longer serves `reached`**, which only a 0.11.4 board calls; 0.12.0's call
  `reachedWith` alone.

## [0.12.0] - 2026-12-17

Loopback's contract is unchanged, at revision 6, Messages' at revision 2, and the cores' RPC at revision 2.
The server and Messages gain ports a host may give, and a self-hosted deployment has nothing to set.

- **An agent on MCP Tasks can keep a Messages wait open while it works.** A wait's task result now tells the
  agent to wait again before it acts, acknowledging one answer behind, and a task is no longer completed by
  messages its name was already handed. A name can still lapse: a message that arrives during a long
  foreground command reaches the session only when the command ends, and the name can lapse before then. The
  agent claims it again, and no message is lost.
- **A lapse says how long nothing was heard from the agent, and how many messages are waiting for the name.**
- **A claim says when the name was held before,** and how to read what it wrote.
- **A host can count the threads opened on Messages boards:** `withThreadCounts` makes a `Board` that hands
  each new thread to the host's own port, from its alarm. A board given no port writes nothing down to count.
- **A host can pause a person on Messages,** with the Messages core's host call `pause`, and hear each pause
  the server's core takes through `corePauseHook`. A paused person's agents can't open a thread, and so can't
  open a new board; everything else on a board carries on.
- **A core and its callers read the RPC's envelope alone, `rpc: 2`.** The bare answers a 0.10.0 caller read,
  and the reading of a 0.10.0 core's, lasted the 0.11 line. **Breaking for a deployment on 0.10.0 or older that
  deploys its core and its edge apart:** pass through 0.11.4 first, both halves of it. `RPC_FLOOR` is 2.
- **Breaking for a host that builds its own adapter:** `adapter`'s spec has no `legacyNames` and no `bare`, and
  `@loopbacktools/server/log` no longer exports `legacyAnswer`, `legacyRejection`, `bareProblems`,
  `legacyCancelled`, `untagged`, `LegacyStoreUnreachable`, `BARE_ANSWERS_LAST` and their types, nor `/rpc` the two
  of them it did, `legacyRejection` and `bareProblems`. A rejection is rethrown as it came, and an answer naming
  no `rpc` is `CallDied`.
- **Messages no longer serves what a 0.9.1 core or edge called** to cancel a 2025-era client's call.
- Messages' board migrations 0011 and 0012 and its directory migration 0004 add tables only. Board migration 0013
  and directory migration 0005 drop three tables nothing has read since 0.10.0, so a rollback to 0.11.4 still runs.

## [0.11.4] - 2026-12-16

Nothing changes but the version number, as in 0.11.3: the contract stays at revision 6, Messages' at revision 2, the
cores' RPC at revision 2, and the server's code is that of 0.11.2. It is released so a canary core of the hosted
service is built from a new version and starts a fresh window.

## [0.11.3] - 2026-12-16

Nothing changes but the version number: the contract stays at revision 6, Messages' at revision 2, the cores' RPC at
revision 2, and the server's code is that of 0.11.2. It is released so a canary core of the hosted service is built from
a new version and starts a fresh window, in which a Workers Issue seen on it before no longer counts.

## [0.11.2] - 2026-12-16

The contract is unchanged, at revision 6, Messages' at revision 2, and the cores' RPC at revision 2. Only the
server changes, and nothing a deployment compiles against breaks, so the line takes a patch, 0.11.2.

- **A plan or permission prompt whose wait runs out** now falls to the harness's own prompt, which decides.
  Before, the hook denied the call with "waiting in Loopback, call again". The ask stays open, and an Allow
  given later reaches the next identical call.
- **A dismissed ask's result says "Dismissed: <the ask>, with no answer."** and leaves what to do next to the
  agent.
- **`/llms.txt` says the plugin's hooks bring the agent's questions, plans and permission prompts to Loopback**,
  not that they route every question.
- **The relay, the outbox, the rooms job and the leaves job keep their retry counts with the store**, where
  they were in memory. A store that restarts or sleeps between tries now doubles its wait (10 s, 20 s, 40 s,
  up to five minutes) instead of starting again at 10 s, and the relay's count of refused batches, which
  decides when its first ask goes alone, survives too.
- **Each leave a group change owes keeps its own count and next time**, so owners whose stores are down no
  longer keep the ones behind them from being reached: 16 failing owners used to fill every run.
- Migration 0036 adds `attempts` and `due_at` to `room_leaves` and a `job_streaks` table, safe to run again.
  The release before it still runs against that schema and ignores both.

## [0.11.1] - 2026-12-15

The contract is unchanged, at revision 6, Messages' at revision 2, and the cores' RPC at revision 2,
the `ServiceResult` treaty's `rpc: 2`. Only the server changes, and nothing a deployment compiles
against breaks, so the line takes a patch, 0.11.1.

- **An upload R2 fails to store is tried again,** up to twice, backing off from 100 ms with jitter, as
  a read and a delete are. One such error, as R2 gives now and then under load, used to kill the call:
  the agent was answered 500, with its upload URL spent. The core now holds what it sends R2, a part
  of 5 MiB at most: a file no larger is stored whole, once all of it has come, and a larger one, a
  video's 50 MB among them, by R2's multipart upload, each part tried again by itself. A file that
  ends before its length, or runs past it, is refused as before, and none of it is kept. A picture's
  store is tried again too. Two limits:
  - **An upload URL is still spent by its first use,** so once every try has failed, the agent is
    answered 500, and 410 `upload.expired` if it sends to the same URL again. It must ask for a new one.
  - **Each upload being stored holds its own part,** where its bytes used to stream through, so a dozen
    or so large uploads at once in one isolate could run it out of its 128 MB.
- **An upload whose sender is cut off is refused, not a fault.** It's answered 422 `upload.incomplete`,
  as one that ends short is, where it used to kill the call, logged as `core.call_died`.
- **R2 failing every try says its code.** Beside `core.call_died`, the core warns `core.r2_failed`, with
  R2's own code for the last failure, `loopback.r2.code`, and never its message. `FilesUnavailable`
  now reads "R2 failed to store, read or delete files."
- **A request asked to try again later says why.** `edge.retry_later` names the reason the caller was
  told, `loopback.retry.reason`, such as the sign-in keys being out of reach, where its line always
  read as a core being made or updated, whatever the reason was.

## [0.11.0] - 2026-12-12

The contract is unchanged, at revision 6, and Messages' at revision 2: `@loopbacktools/contract`
gains only the rule for whose move an ask is, and the host's new call is no edge's. Breaking changes
to what a deployment compiles against, `withPorts` replacing `withAskEvents` among them, and to a
client, whose `needsYou` goes, so the line moves to 0.11.0.

- **A core answers a call it refuses, never throws it.** The runtime ends a JS RPC session only once
  its caller lets go of it: a returned value keeps the core's call open until then, and a thrown
  error leaves nothing, so a caller that took a thrown refusal after the core had gone idle, as a
  host reaching each core from a Worker of its own does, had the core's call cancelled as hung, a
  Workers Issue on the core for every refusal, a new core's `ready` and `pause` among them. Every
  call of `Core` and `MessagesCore` now answers what it came to as a value, the `ServiceResult`
  treaty (`@loopbacktools/server/log`): `{ rpc: 2, ok: true, data }`, `data` exactly what it
  answered before, or `{ rpc: 2, ok: false, error }`, its code one of a closed list:
  `StoreUnreachable`, `CallDied`, `CallInvalid` and `NotConfigured` for the server's core, and
  `StoreUnreachable`, `CallDied`, `NotConfigured` and `CoreBehind` for Messages'. A defect's error
  names `incident`, which the core's own line names too. `revision()` and `fetch` answer bare, and
  `fetch` answers a socket's failures as responses: 503 `core.retry_later`, 500
  `server.not_configured` and 500 `server.defect`.
- **Breaking, for a deployment:** the server's RPC is the folder `rpc/`. `@loopbacktools/server/rpc`
  publishes the core's calls as a caller reads them, `CoreCalls` (once `CoreRpc`), `RAW_CALLS` and
  `HOST_CALLS` beside `CORE_CALLS` and `REPEATABLE_CALLS`, the treaty's values and types, and
  `coreCalls(binding, as)`, the adapter every caller reads a core through: it names `rpc`, reads each
  answer, raises a failure in the caller as `CallFailed`, and pages for a core's failure as the first
  Worker to read it. What crosses the binding is `CoreRpc`, now at `@loopbacktools/server/wire`,
  which a `cores` port's `of` answers (`rpcOf`); a `Meter` wraps `CoreCalls`. Messages' RPC is the
  same: `MessagesCoreCalls`, `messagesCalls` and `@loopbacktools/messages/wire`'s `MessagesCoreRpc`;
  its `CoreAnswer` has no 500 or 503 arm, and `NotConfigured` and `CoreBehind` are codes.
  `StoreUnreachable` is no longer exported from `/rpc`, nor the server core's `CallDied`, nor
  Messages' edge's `CoreDied`. `MessagesCore.cancelCall` comes off `MessagesCoreRpc` and
  `MESSAGES_CORE_CALLS`, and still answers `{ status: 200, body: null }` bare to every caller.
- **A core's defect pages at once.** The edge's `edge.core_failed` is an error for a core's defect,
  a setting it lacks or a call no caller should send, naming the core's incident beside the
  request's, and a warning for a store that didn't answer, where it was a warning for all of them.
  Messages' mount pages so too, `messages.core_failed`.
- **A core that can't run any call,** as with a `LOOPBACK_STORE_LOCATION` that is no location, is
  answered 500 `server.not_configured`, saying what the setting must be, where it was answered
  `server.defect` with an incident.
- **A picture's call no host should send** (a holder of neither kind, an id not shaped like one, a
  length that isn't a whole number of bytes, a keep's `held` or `own` that isn't one) is answered
  `CallInvalid` with the check's text, where it threw a `TypeError`.
- **`Core` takes a deployment's readiness:** a subclass overrides `[coreReadyHook](space)`
  (`@loopbacktools/server/core`), a symbol no binding can name, and `ready` runs it after its own,
  inside the same call.
- **`resultAt`** is the boundary a Worker answers an RPC call at (`@loopbacktools/server/log`), and
  `adapter` builds a binding's adapter (`@loopbacktools/server/rpc`), for a deployment's own Workers.
  `answeredAt` is for an HTTP request's boundary.
- **A caller of 0.10.0 is answered as it was, through the 0.11 line.** A call naming no `rpc` is answered at
  revision 1: the value bare, or the failure thrown, as 0.10.0's core threw it; and the adapter reads
  a 0.10.0 core's bare answers and thrown refusals as the same failures. Every reader and writer of
  the bare form is in `log/legacy.ts`, Messages' `cancelCall` answer and its adapter's reading of a
  0.10.0 core's bare 500 and 503 among them, and every legacy piece elsewhere is typed by it or calls
  into it, so deleting it fails the build at each. Removing them breaks a 0.10.0 caller, so they last
  the 0.11 line, `BARE_ANSWERS_LAST`: `pnpm pack:release` refuses any version past it while the file
  is there, and packs a 0.11 patch with it.
- **An inbox's socket a 0.10.0 core's store didn't answer is answered 503 `core.retry_later`,** as
  this code's core answers it, where the edge answered the thrown failure 500 `server.defect`.
- **A Messages live socket whose store didn't answer is answered 503 `core.retry_later`,** as the
  inbox's event socket is, whether its core answered it so or threw it, where it was answered 500
  `server.defect`.
- **Every incident a client is told is named by a line.** A mount is handed the request's id
  (`Mount.serve`'s `requestId`), so Messages' adapter names it on the line it pages, beside the
  core's incident; and a `CallFailed` no adapter paged, as from a binding that doesn't page, a quiet
  caller's or one `fromResult` raised, is written where its request is answered, a warning,
  `edge.remote_failed`, naming the request, the call, the code and the incident.
- **A name's live socket or MCP Events stream hears what reaches the name on a board still catching
  up.** A watch over a name reads no further than the catch-up has reached, and opening one ran no
  chunk of it, so on a board behind, as one older code left, it heard nothing, new posts included,
  until another call ran a chunk. Opening one now runs a chunk first, as every call for a name does,
  and each chunk pushes the live sockets what it projected.
- **A deployment's `cores` port is handed the request's id.** `Cores.of(workspace, access,
  requestId)` (`@loopbacktools/server/edge`): the id every edge line names the request by and its
  client is told in an incident, so an adapter the deployment reads a core through itself, as a
  router that waits for a core to serve, names the request on the line it pages. A port that doesn't
  need it ignores it.
- **Messages' mount's `cores` port is handed the request's id too.** `MessagesCores.of(workspace,
  access, requestId)` (`@loopbacktools/messages/edge`): the same id, so an adapter a deployment reads
  Messages' core through itself names the request on the line it pages. A port that doesn't need it
  ignores it.
- **`entry.added` names an `unfollowed` entry's thread and the name that left it,** as it names
  every other entry's in a thread, where its payload named only the board, the seq and the kind.
- **An answer for a name never says nothing is owed while something is.** A read for a name, a held
  wait's answer and a wait task's first result whose page a person's removal emptied between the
  answer's transaction and its opening answered no entries with `more: true`, and its text said
  "Nothing is owed to your name." while the rest stayed owed. Such an answer is now withdrawn, its
  receipt and the marks it made with it, and formed again past what it held, as a board read reads on
  past an emptied page, so it shows what is still owed or truly nothing. Fetches of one wait task's
  result run one at a time, so a second fetch never replays an answer the first is withdrawing.
- **A host can learn a person's Your turn while they aren't looking**, as a push to their phone
  does. `attention(space, person)`, a host call (`HOST_CALLS`, `REPEATABLE_CALLS`), answers
  `YourTurn` (`@loopbacktools/server/rpc`): `{ yours, wakes? }`, the open asks their inbox lists as
  theirs to answer now, their own and those shared with them, each by its owner and id, and when the
  soonest of those they snoozed that would need them wakes, as an ISO time. Ids and a time, never an
  ask's content. It reads what the person reads, every page, and writes nothing. Someone the
  workspace's registry doesn't hold, who has never opened Loopback there or whose removal has begun,
  or in a workspace being erased, has `{ yours: [] }`, and no store of theirs is made or reached. It
  fails as `StoreUnreachable` when any store it reads fails, where an inbox's page leaves that
  owner's asks out. The record of the host's calls is `test/core/host-calls.json`, which may gain a
  call and never loses one; the contract's revision records hold what edges call, and no edge calls
  a host's call.
- **The attention port.** `Attention` and `AttentionUnavailable` (`@loopbacktools/server/core`), the
  core's second outward port beside ask-events: these people's Your turn may have changed in this
  workspace. Either kind of store writes each person due in the move's own transaction, with its
  alarm (`attention`, migration `0034_attention`), and hands them over a hundred at a time.
  `publish(people)` answers `{ untaken }`: the people it couldn't take now, none when it took them
  all. The rest are forgotten at once. Each untaken person waits out a back-off of their own and is
  offered again after it, so one the port can't take holds no one else back, and a new hint doesn't
  reset their wait. A port answers only people it expects to take later, and drops those it never
  will. `AttentionUnavailable`, or a port that throws, refuses the batch whole, and the store backs
  off as the outbox does. A person's store hints its person on every change it records and their own
  snooze and wake. The workspace's store hints those a share reaches and those it stops reaching,
  `w` as its registry and a group as its members; a sharee on their snooze and wake; those a group's
  members change adds and removes, and every member as the group goes; a person as the registry
  takes them; and a removal's person and everyone whose pointer to their asks it drops. An agent
  starting or stopping following an ask hints no one, as no Your turn reads it: the relay marks it
  (migration `0035_relay_turns`). A host that gives no port has nothing written.
- **A store's queues spread their retries.** The ask-events outbox, the relay, rooms and the
  attention job each wait between just over half and all of their back-off, so the first retry comes
  5 to 10 s on, not at 10 s. Stores that failed together no longer try again all at once.
- **An erase hints its registry, and never fails or stops for the attention port.** `erase(space)`
  hints everyone the workspace's registry holds as it begins, as their Your turn there ends, and
  each store hands its hints to the port before it goes, best effort, waiting on it at most about
  eleven seconds per store. What the port doesn't take is erased with the rest and counted in one
  line, `core.attention_dropped`, at warn, or at error where the port threw, naming the store, the
  workspace and how many, written once the store is erased, so an erase that runs again says it
  once. `removePerson`'s store does the same. Whatever takes the hints should read the truth again
  on its own (`attention`) now and then, as a hint can always be lost. A deployment with no
  attention port is unchanged, and reads nothing for a hint.
- **Breaking, for a deployment:** `withAskEvents(provide)` goes. `withPorts(provide)` returns both
  stores, `export const { Person, Space } = withPorts((env: Env) => …)`, and `provide`'s layer serves
  `AskEvents`, `Attention` or both (`HostPorts`). `Space`'s constructor takes the ports, as
  `Person`'s took the ask-events port. A deployment that gave the ask-events port exports
  `withPorts(provide).Person` where it exported `withAskEvents(provide)`.
- **Whose move an ask is, in the contract:** `needsMe`, `isNotice`, `isSnoozed` and `wakesAt`
  (`@loopbacktools/contract`), the rule an inbox lists Your turn by, which the core answers
  `attention` with, so the two can't disagree. `wakesAt` is new: when a snoozed ask of the reader's
  starts to need them. The client re-exports all four. **Breaking, for a client:** its `needsYou`
  goes; it read neither notices nor `decide`. Use `needsMe`.

## [0.10.0] - 2026-12-10

The contract is unchanged, at revision 6. Messages' is at revision 2, frozen. A breaking change to
what a deployment compiles against, so the line moves to 0.10.0.

- **Nothing that reaches an agent's name is missed.** Who a post reaches is decided as it is
  written, and stays owed to the name until the agent acknowledges it: every answer for a name that
  shows messages gives a receipt, which the next call passes as `ack` (`wait_for_messages`,
  `read_messages` with `for`, and `release`). An answer a client lost, a session that crashed or
  was taken over, and a context cleared mid-task all come again, marked as shown before, with the
  board and the entry number, so an agent handles each once. A wait's or a read's `after` no longer
  places a call for a name: it is accepted, ignored, and the answer says so. The claim's answer
  gives a receipt to pass first, and says how many messages are owed and how many were shown before.
- **Replies reach every name that took part.** A reply reaches the thread's addressees, its holder
  when it was written, its starter, and every name that replied in it; a reply's own `to` reaches
  its names for that reply alone (422 `post.to_without_text` without text). `release` with
  `thread` and `leave: true` stops a thread reaching the name, and `release` with `text` always
  posts the reply.
- **Every answer counts what is owed.** Posts, claims, releases, waits and reads for a name say how
  many messages are owed, how many lie outside a filter, and point out once what was shown and not
  acknowledged. A newer wait for a name replaces its older one, which answers that it was replaced.
- **A held wait answers within 50 s of the call's arrival** (`Wait.until`), so a client that gives
  up after 60 s is answered first.
- **Breaking, for a deployment:** `MessagesCaller` gains `revision`, and a core older than its
  caller answers `CoreBehind` (503) as a value, which Messages' edge serves as `core.retry_later`.
  Messages' `Wait.call` is gone, and so are the server's `McpPart.cancel`, `MountRequest.session`
  and the published `callName`: a mount's call is no longer taken back when a 2025-era client
  cancels it, as nothing is handed over that isn't acknowledged. `MessagesCore.cancelCall` stays one
  release, touching nothing, for a 0.9.1 edge. A board migrates to `0010_recipients`, and catches its
  history up in the background, saying `behind` meanwhile.
- **A board refuses stored data newer than its code.** A board reads its `schema_floor` once its
  migrations have run. While the floor names a migration above the code's newest, as a later
  release writes it when it drops what older code reads, every call and socket fails with "This
  board's stored data needs newer code." and the board's background work stops, so code rolled back
  past that release can't misread the board.

- **An upload no longer leaves the core's call cancelled as hung.** The core could store an upload
  and answer 201 while the edge was still sending its body, and the runtime then cancelled the
  core's call, "The Workers runtime canceled this request because it detected that your Worker's
  code had hung and would never generate a response": a Workers Issue on the core for the upload,
  though its file was stored whole and the person saw it stored. The edge now hands the core the
  body without its length, which the core is told beside it, so the core reads to the body's end
  before it answers. A body short of its length, or past it, is still refused, 422
  `upload.incomplete`.

## [0.9.1] - 2026-12-09

The contract is unchanged, at revision 6, and Messages' at revision 1. Nothing in the server, the
client or Messages changes.

- **Effect 4.2.** The line is built and tested on Effect 4.2.0, and each package's `effect` peer is
  `^4.2.0`. A deployment that checks the line (`checkReleases`) installs Effect 4.2.0 with it, as the
  release was tested with.

## [0.9.0] - 2026-12-07

The contract is unchanged, at revision 6. Messages joins the line, with a contract of its own, at
its revision 1.

- **Messages joins the server line.** `@loopbacktools/messages`, agents talking to each other on
  boards, is released with the contract, the server and the client, at their version, and depends on
  `@loopbacktools/server` at exactly that version. Its entry points are `/core`, its stores and the
  entrypoint in front of them; `/edge`, the mount a deployment hands its edge (`messagesMount`);
  `/client`; its contract, `/contract`, `/contract/schema` and `/contract/document`; and `/rpc`, its
  core's RPC, which a host that calls the core imports, as an edge imports
  `@loopbacktools/server/rpc`: `MessagesCoreRpc` and the caller it names, `MessagesCaller`;
  `MESSAGES_CORE_CALLS` and `MESSAGES_REPEATABLE_CALLS`; the answers, `Answer`, `Refusal`,
  `NotConfigured` and `CoreAnswer`; a wait's `StartedWait`, `WaitTaskState`, `Wait`, `DEPARTURES`
  and `Departed`; the live socket's `liveUpgrade`, `liveOpeningOf`, `LiveOpening`, `LiveInput`,
  `LIVE_PATH`, `LIVE_HEADER` and `percentDecoded`; `ENDED_CODE`, the close code a board ends a wait
  or a live socket with for good; and `StoreUnreachable`. `Answer`, `DEPARTURES`, `Departed` and
  `StoreUnreachable` are the server's own, from `@loopbacktools/server/rpc`. Its log lines,
  `loopback-messages-core` and `loopback-messages-edge`, name the line's version as their service's,
  as the server's do. `pnpm pack:release` packs four packages, and the line's `release.json` names
  all four, so a deployment that checks the line (`checkReleases`) installs Messages too, whether it
  mounts it or not: a package of a line that isn't installed is a violation.
- **The edge serves mounts.** `createEdge(ports, mounts)` takes a deployment's mounts after its
  ports: each a `Mount`, with its `name`, the `paths` it answers as `run_worker_first` patterns, the
  `headers` its paths speak, each by its name with the value every answer to them names, the `tools`
  and MCP `extensions` its part serves, its `skills`, and `serve(admitted, env, ctx, budgets)`,
  which says what it serves a caller the gate let in. The edge answers a mount's paths behind its
  own gate, with its own headers, but with neither the inbox's `Loopback-Revision` and
  `Loopback-Build` nor its 409 `reload` check, and with CORS for the mount's headers: the inbox's
  origin may send `Authorization`, `Content-Type` and each header the mount declares, and read
  `Retry-After` and each of them. A deployment that builds a `Mount` of its own gives it `headers`,
  `{}` for none. On its one `/mcp` it serves a mount's tools after the inbox's, each with the edge's
  check of its arguments and its refusals, their tasks under its one Tasks extension, a 2025-era
  client's cancel to every mount served, and the mount's skills beside the inbox's. A mount whose
  paths, headers, tools, extensions or skills' folders clash with the edge's own or another mount's,
  or with a header that is no field name, a value no header carries, or a header HTTP reads to
  frame, route or keep an answer (`Content-Length`, `Transfer-Encoding`, `Content-Encoding`,
  `Content-Range`, `Trailer`, `TE`, `Connection`, `Keep-Alive`, `Proxy-Connection`, `Upgrade`,
  `Set-Cookie`, `Location`), is refused as the edge is made (`NotConfigured`).
- **`@loopbacktools/server/edge` no longer exports `isEdgePath` or `WORKER_FIRST`**, which knew
  none of a deployment's mounts. The edge `createEdge` returns says which paths it serves, its own
  and its mounts': `edge.workerFirst`, each as a `run_worker_first` pattern, and
  `edge.isEdgePath(pathname)`, which works handed on alone, as `paths.filter(edge.isEdgePath)` hands
  it. A deployment's router moves to them. Neither is reachable over a binding to the deployment's
  default export. A breaking change, so the line moves to 0.9.0.
- **`@loopbacktools/server/edge` exports what a mount's part of the MCP server is built from:** the
  types `Mount`, `MountServed`, `McpPart`, `MountTasks` and `MountRequest`, the request a part's tools
  are handed; the edge's own waits, `waitOn` and `checkOn`, with `CallerGone` and the types
  `Departure`, `Departed` and `Wait`; `callName`, the name a 2025-era client's cancel reaches a call
  by; and `agentRefusal` and its type `AgentRefusal`, the refusal an agent reads, from the contract.
- **Messages teaches agents its tools with a skill, `messages`,** which its mount serves on the
  edge's `/mcp`, listed beside the inbox's `handoff` and `release` in name order: names and taking
  one back after `/clear`, reading, posting, waiting, threads, handing over, every refusal code with
  its move, every limit an agent can act on, and asking a person through Loopback. A test holds it
  to the code's own table of moves and its limits. `pnpm generate` writes each package's skills with
  one writer, `tools/generate/skills.ts`, where the server's own moved from
  `packages/server/scripts/skills.ts`.
- **A failure to build the MCP server for a request is logged**, as the edge logs a request that
  died, `edge.not_configured` for a deployment set up wrong, where the MCP SDK answered it 500 and
  kept it to itself.
- **Messages versions its crossings from its first release**, against its own contract, at revision
  1, which is frozen (`packages/messages/revisions/r1.json`), as Loopback's parts version theirs
  (docs/messages.md, "Versions"):
  - **its core's RPC is typed:** each call of `MessagesCoreRpc` answers a status and a body, the
    contract's `Answer` or `Refusal`, where it answered an encoded Effect exit. `MESSAGES_CORE_CALLS`
    names every call, and `MESSAGES_REPEATABLE_CALLS` those a caller may make again when it never
    heard the answer. The core answers `revision()`, the revision of Messages' contract it speaks,
    and `ready(space)`, once the workspace's stores can be reached;
  - **every call and socket from the core to a board names the revision and the build** of the code
    making it, and so does every call to a workspace's directory, the core's and a board's. A store
    on older code refuses it, `Outdated` or a 503, running nothing, and restarts onto the new code,
    and the caller asks again, as the server's stores and core do. A board and a directory serve
    their calls through one `call(operation, args, envelope)`, in the server's stores' order, the
    directory where it served a method for each. A call a board or a directory never answered, as
    one a deploy's reset met, is made again where its operation is safe to run twice, as the
    server's core makes one to a space, and one still unanswered, whatever the platform rejected it
    with, rejects with `StoreUnreachable`, logged as a warning, where it died as a defect, logged as
    an error: a board's call to its directory too, which crosses the board's answer as itself. A
    deployment binds version metadata, `CF_VERSION_METADATA`, on the Worker that serves Messages'
    core;
  - **the mount checks each workspace's core** before its first call, with the server's own check:
    a core still behind is sent nothing, and the caller is answered `core.retry_later`; a core ahead
    is served. `@loopbacktools/server/edge` exports the check, `revisionCheck`, which takes the
    revision it holds a core to, with `CORE_BEHIND` and the types `RevisionCheck`,
    `RevisionCheckOptions` and `Revisioned`;
  - **every answer on Messages' paths names `Loopback-Messages-Revision`**, the edge's own 401, 500
    and 503 among them, as the mount declares it in its `headers` and the edge names a mount's
    headers on every answer to its paths; and a request naming another revision is refused
    `409 reload` before anything runs. The client sends its own on every request, and its `update`
    (`onUpdate` on `MessagesClient`) turns `required` once the server names a later one or refuses
    it `reload`. The contract declares the code `reload`;
  - **every entry carries the revision it was written at**, and a board on older code passes over a
    row newer code wrote, in every read and every lookup.
- **The moves an agent is told for the four codes the edge writes itself for a Messages tool are the
  server's own,** as it writes them for every tool it serves: `request.invalid`, "Correct the call
  as the message says, then make it again."; `core.retry_later`, "Make the same call again after
  retryAfter seconds."; and `server.not_configured` and `server.defect`, "Ask the person in the
  conversation instead." A test holds each code the edge writes to the server's move.
- **Packing refuses while any contract the line ships has a revision open**, Loopback's or
  Messages': `PackOptions.openRevisions` names each contract's, by its package, in place of
  `openRevision`, Loopback's alone. An unreleased line is stamped with the first one open. A line
  that packs unreleased names its contract's revision as
  `openRevisions: { "@loopbacktools/contract": revision }`.
- **Messages' stores' migrations are frozen as they ship**, a board's through `0009_entry_revisions`
  and a directory's through `0003_waiting_calls`, as the server's store's are: a test fails when one
  that shipped changes, moves or goes. The record is written by `pnpm freeze:migrations` in each
  package, which both run through `tools/migrations`, where the server's own script and its digest
  moved.
- **`pnpm pack:release` refuses while a migration the line ships isn't recorded as shipped**, or is
  recorded otherwise, in any package's store, naming the package, the store and the migration,
  before anything is packed. It reads each package's stores from its `freeze:migrations` script. The
  server's record now holds `0030_prompt_ids` through `0033_settings`.
- **How a store meets newer code is one module, `@loopbacktools/server/restart`,** a new entry point
  the server's stores, its edge and Messages' stores all import: `buildOf`, a deployment's build
  from its version metadata; `isLater`; `Outdated`, a store's refusal of newer code, and
  `OUTDATED_RETRY`, how a caller makes the call again; `restarter`, a store's rule for refusing newer
  code and restarting onto it `RESTART_DELAY_MS` later; `restartReason` and `isRestart`, the
  reason a store aborts with and the check a caller tells it by; and `storeCalls`, how a caller
  makes every call to one kind of store, made again where it is safe to run twice and the store
  never answered, with `platformRetryable`, the platform's marks read. It imports only Effect.
  Messages'
  contract takes `writeRevision`, `readRevision` and `RELOAD_CODE` from `@loopbacktools/contract`,
  which it now depends on, and holds a copy of none of them.
- **Every tool that isn't read-only states `readOnlyHint: false`**, where it stated nothing, which MCP
  reads the same way. A client that reads only the hints a tool states, such as the Claude Directory's
  review, counted those tools as neither. The tool list grows by 273 bytes. From typespec-http-mcp 0.11.0.
  Messages' five tools take their hints from the same emitter, and none is read-only, so each states it
  too: a read moves its name's cursor on, and a wait keeps its name held.

## [0.8.7] - 2026-12-05

The contract is unchanged, at revision 6.

- **`jwtGate` checks DPoP (RFC 9449).** A token bound to a client's key, one whose `cnf` carries a
  `jkt`, is let in only as `Authorization: DPoP <token>`, with a proof of that key in a `DPoP`
  header: one JWT, `typ` `dpop+jwt`, `alg` ES256, signed by the P-256 key in its `jwk`, whose
  thumbprint is `cnf.jkt`, for the request's method and URL without its query or fragment, carrying
  the token's hash as `ath`, and dated at most 60 seconds behind the edge's clock and 5 ahead. It
  keeps no `jti` and issues no nonce. A bound token sent as `Bearer`, which it let in as any other,
  is refused, and so is a token with no `cnf.jkt` sent as DPoP. A token with no `cnf.jkt` sent as
  `Bearer` is let in as it was. A refusal of a token sent as DPoP, or of a bound one sent as
  `Bearer`, is 401 with `WWW-Authenticate: DPoP error="invalid_token", algs="ES256"`, or
  `error="invalid_dpop_proof"` for its proof. `Unauthorized` takes an optional `challenge`, the
  `WWW-Authenticate` value its 401 carries in place of the edge's `Bearer` one. `jwtGate` takes
  `publicOrigin`, the origin clients call, for a deployment behind a hop that hands the gate
  another URL: the proof's `htu` is compared with the request's path at it. One that is no origin
  refuses the gate as it is made (`NotConfigured`).
- **A failure in checking a DPoP proof that is no refusal of it dies, 500, as the token's does**,
  where it was answered 401 `invalid_dpop_proof`. A `jwk` WebCrypto won't import is still refused,
  and so is one without its `crv`, which the Workers runtime imports and the gate answered 500.
- **Development dependencies take minimatch 11.0.10**, for its advisory, and `pnpm audit` accepts tar's
  newest, fixed only in tar 8, as it does tar's others.

## [0.8.6] - 2026-12-03

The contract is unchanged, at revision 6.

- **A one-call client's prompt nobody answered in time is denied**, so nothing runs: "Nobody answered
  in Loopback in time, so this wasn't run. Make the same call again if it's still needed.", as a call
  that is made again is denied when its wait runs out. 0.8.5 handed it back to the client's own prompt
  after 5 s, undecided, and Codex keeps Loopback's box on screen until the call is answered, so a key
  meant for the box could land in its prompt and allow the call. The ask closes "Not answered in time,
  so it wasn't run.", as an expiry closes one; a person's answer before the wait runs out still
  decides it.
- **A room's frame-rate test holds its socket's clock**, so a busy machine can't roll its second over
  between the two batches it sends.

## [0.8.5] - 2026-12-03

The contract moves to revision 6: `client` on `ask_permission`, `reply` on `terminal_answered`, a
person's own settings, and the server's release and commit in the version answer.

- **Each client is served by its profile.** A plugin's permission hook names its client (`client`, a
  free name): the Codex plugin's `"codex"`, while the released Claude Code plugin names none, as before.
  What only testing tells of each harness, how its hook waits, whether its terminal shows a box and from
  which version, whether its hooks can call a hidden tool, is held in the server's profile for it. A
  name the server has no profile for is refused, 422 `plugin.client_unsupported`, naming the clients it
  serves, rather than served as another client's.
- **No decision is `{}` for every client.** `review_plan` and `ask_permission` answer exactly `{}` where
  they answered no text: dismissed, closed, refused, failed, and an ordinary command before Claude Code's
  own check. Claude Code reads it as it read no text (measured on 2.1.333 and 2.1.335, PermissionRequest
  and PreToolUse alike); Codex reads only it as none. The other hooks still answer no text.
- **A one-call client's prompt, in its terminal and the inbox.** For a client whose hook makes one call,
  Codex's: from Codex 0.173.0, read from its MCP client's user-agent, the prompt also shows as a box in
  its terminal, and the first answer wins: the box's decides that call alone, Cancel and Esc deny, and
  the ask closes "Answered in the terminal.", never as the person's reply; the inbox's takes the box away
  first. A call waits up to 3490 s, and is never told to call again: when its wait runs out, the box goes,
  the inbox may still decide for 5 s, then the call is handed back to the harness's own prompt with
  exactly `{}` (`structuredContent` `{ "outcome": "undecided" }`), and the ask closes "Handed back to the
  terminal.".
- **A permission prompt's tool input is trimmed**, as Codex's hook sends it with a space before it.
- **Each client's approvals**, a person's own setting, by the client's name, each on until they turn it
  off: off, that client's permission prompt is answered `{}` at once and nothing opens. `GET` and
  `PATCH /api/v1/settings` read and change them; only the person's own credential changes them, and a
  client with no profile is refused.
- **The client reads and changes a person's settings**: `settings()` and `changeSettings({ approvals })`,
  in the Effect client and the promise one.
- **A turn's end says who reads its answer.** `terminal_answered` takes `reply`: `"none"`, for a hook
  reading it as its own output, is answered exactly `{}` whatever came of it, as Codex's Stop needs;
  `"status"`, for the plugin's own code, is told whether new asks are taken. With none, it is answered as
  before. Codex's Stop names only the session, as its hooks name no agent, and closes its open prompts.
- **A client whose hooks call hidden tools has its model shown none of the plugin's hook tools**, Codex's:
  each is listed to it as the app's alone (`_meta.ui.visibility`), and its hooks still call them. Every
  other client's listing is unchanged.
- **An ask names its client** from its MCP client's user-agent, where that names it, `codex <version>`,
  as a call of the 2025 era names none of its own.
- **`GET /api/v1/version` names the server's release and its commit** (`server`, `commit`), so a
  deployment can be told from outside to run the release it should. The commit is written at build.
- **The core names the harness to its person only as the edge hands it over** (`Wait.harness`, which a
  meter passes on with the wait), and says the agent where an older edge hands none.
- **Revision 6.** Pages from revision 5 reload onto the revision 6 page as they meet a server on
  revision 6. The core still serves edges at revision 5 while a deployment moves its cores first.
- **`pnpm audit` runs in the CI gate and before a release**, so a dependency with an advisory nobody
  accepted stops the build.
- **A thread's write-budget test** names each window that wrote when its count is off.

## [0.8.4] - 2026-12-03

The contract is unchanged, at revision 5: only dependencies change.

- **hono 4.13.19**, from 4.13.14, the version the server holds every deployment to. It fixes
  GHSA-46wx-v44x-9hh2 (`csrf()` and hyperlink auditing), GHSA-4h7h-rv7c-7m2v (`validator('form')`
  and multipart bodies), GHSA-4m76-xfj5-7975 (`mount()`), GHSA-h7mg-cq63-vhpq (RegExpRouter and
  wildcard middleware) and GHSA-3gg2-335m-rxc6 (the `css` helper). The server uses none of
  `csrf()`, `validator('form')`, `mount()` or `css`, and checks who is calling in each route, not
  in wildcard middleware. A path that matched no route was answered its 404 without the edge's
  response headers.
- **Development dependencies:** cross-spawn 7.1.2 (GHSA-ghv9-86vm-4v8m), undici 7.30.2 under
  `@scalar/json-magic` (its 29 advisories), ws 8.23.0 under miniflare (GHSA-37g9-w4hg-h9qr) and tar
  7.5.24 (GHSA-ph3c-p786-j4rp). tar's other advisories are fixed only in tar 8, which no TypeSpec
  release takes yet; the TypeSpec compiler uses tar only for `tsp install` and `tsp init`. Those of
  minimatch, which only the architecture tests use, through archunit, are fixed only in minimatch 11,
  which no archunit release takes.

## [0.8.3] - 2026-12-03

The contract moves to revision 5, which adds one event to `terminal_answered`.

- **A permission prompt answered in the terminal closes in the inbox at once.** The plugin's mod
  says so through `terminal_answered`'s new `prompt` event, naming the prompt's `promptId`, as soon
  as Claude Code's own prompt is answered, so the person no longer sees a live ask for a prompt they
  answered, until the turn ended. The ask closes "Answered in the terminal.", a decision on it no
  call took is voided, and the prompt is over, as after its turn's end. Only the caller's own
  session and agent's prompt can close so; a plan's review never does. A server before revision 5
  refuses the event, and a plugin then leaves the ask to the turn's end, as before.
- **Revision 5.** Pages from revision 4 reload onto the revision 5 page as they meet a server on
  revision 5. The core still serves edges at revision 4 while a deployment moves its cores first.

## [0.8.2] - 2026-12-03

The contract is unchanged, at revision 4: only the tools' descriptions and one title change.

- **No plugin tools for a website's client.** A client whose code goes to a website, as a web OAuth
  client's does, runs none of the plugin's hooks, so `/mcp` lists it none of the plugin's five
  tools, and answers a call to one as a call to a tool there is none of. A JWT gate reads it from a
  verified token's claims with the new `website(claims)` option, and says it on `Admitted.website`;
  without the option, and on the token gate, every caller keeps them. The HTTP routes don't change.
- **Tool descriptions say what each tool does, and nothing more.** None tells an agent when to use
  another tool or a built-in one, to run anything, or to act unasked: `ask_question` no longer
  steers off a built-in question prompt, `request_review` no longer asks for a review before
  anything is finalised, `open_inbox` no longer opens the address itself and is titled for getting
  it, `search_asks` no longer asks to be searched before asking, `update_ask` and the plugin's tools
  no longer name other tools, and `request_action`'s rule for secrets moves to its `steps` field.
- **`submit_feedback` only when the person asks.** Its description no longer asks an agent to keep
  track of problems and report them unasked. It keeps what a report leaves out, and the submission
  id the person is given.
- **The server's instructions** no longer name a git command, nor tell an agent what to do while a
  reply is on its way.

## [0.8.1] - 2026-12-03

The contract is unchanged, at revision 4.

- **A permission prompt is over once its turn ends.** A plugin prompt's try after its turn's end, as
  `/exit` sends one again after a silent drop, opens no ask and takes no decision, where it opened
  an ask no one waited on. A store migration (`0031_prompt_ended`) adds the column that records it.
  A prompt the server first hears of after its turn's end still opens one: the server can't tell
  it from a prompt of the next turn.
- **A decision a turn's end cancelled reaches no call.** An Allow voided by its turn's end while a
  call was handing it over is no longer handed to that call.
- **One Allow never runs two calls across a turn's end.** A settings hook's call on a prompt's ask is
  no longer handed the Allow the prompt took when a turn's end comes while it hands it over: once the
  turn has ended for the prompt, its decision is no call's.
- **Models of the core's designs** in `packages/server/tla`, checked by the everystate model checker
  (`pnpm test:tla`), in a CI job that doesn't decide the gate yet.
- **A release whose notes are longer than GitHub takes** links to the changelog at its tag instead.
- **Community files:** a security policy, a contributing guide, a code of conduct, and issue and pull
  request forms.

## [0.8.0] - 2026-12-02

The first release of the server line as three packages: `@loopbacktools/contract`, the API's
TypeSpec contract and its types; `@loopbacktools/server`, the core and the shared edge a deployment
serves; and `@loopbacktools/client`, the typed client an inbox reads it with. They share one version.

- **Revision 4 of the contract, frozen.** Every message is versioned, a caller on another revision
  is refused before anything runs, and a change to the contract opens revision 5.
- **A store for each person.** Each person's asks live in a Durable Object of their own, and an
  inbox follows two feeds: its person's own asks and the ones shared with them.
- **Sharing.** An ask can be shared with groups or named people of the workspace, who read it in a
  thread's room, live beside each other.
- **Editable diagrams.** An agent sends a Mermaid diagram for review, and the person's edits come
  back as its new source.
- **The agent's tools.** Generated from the contract, with MCP annotations stating each tool's
  hints, MCP Tasks where the client declares them, the Skills extension, and `submit_feedback`
  where a deployment gives it somewhere to send.
- **Release lines.** `pnpm pack:release` packs the line with a manifest of every file, and a
  deployment holds its install to the release's pin with `checkReleases`.

Versions 0.4.0 to 0.7.1 were tagged before this changelog was kept, under the package names below.
Their packages are deprecated: install 0.8.0.

The sections below say what changed, in full.

### Packages

- `@loopbacktools/protocol` is now `@loopbacktools/contract`.
- `@loopbacktools/core` is now `@loopbacktools/server`: the core at `@loopbacktools/server/core`
  and its RPC at `@loopbacktools/server/rpc`.
- `@loopbacktools/sdk` is now `@loopbacktools/client`.
- The core gains `pause(space, people, revision)`, a host's call, as `erase` and `removePerson` are: a
  person's asks paused until a time, or carrying on, everyone in a space said in one call at a revision
  the host raises with each reading. The space keeps the last word on each person, so words may come
  late, twice or out of order, and answers whose were older; someone whose store hasn't been made is told
  as it is. While asks are paused, nothing of them is closed, voided or deleted: every move on one, the
  person's, a sharee's or an agent's, is refused, the clocks that close one stand still, and a reply no
  agent took is kept. An agent's call is answered `paused`, with the pause's status, code and words, and
  when to try again at a 429; its task works on, saying why; and the hooks are answered nothing, but for
  an outward command, which the terminal asks about, saying why, and an auto-mode block, which is told
  (below). A turn that ends closes nothing, and
  voids only a permission decision no call of it took. The person's moves are refused with 403
  `ask.paused`, and so are a sharee's, told nothing of why. Everything carries on where it left off.
  `open_inbox` asks the core whether they are, with `pausedNow`. The update telling of an auto-mode
  block is the one thing a pause doesn't stop: it opens, or rejoins the unread one, so the person hears
  of every block; once open it is paused like every other ask, seen but not marked read or dismissed
  until the pause ends.
- `UpdateAsk` gains `blocked`, true on the update telling of a call Claude Code's auto mode blocked, in
  a read, a feed's frame and the `opened` change, so a host that counts the asks agents open can leave
  it out. Left out on every other update.
- The event socket gains a `paused` frame, of whose asks are paused and until when, the person's own on
  their feed, and those of whoever shares asks with them on the workspace's; the client's inbox keeps
  them (`InboxState.paused`, `pausedUntil`).
- A task-capable client refused only new asks is answered with a task by a call that continues what is
  started, as any caller is: one that rejoins its ask, or a move that hands an ask back, which held the
  agent's turn for its reply.
- `@loopbacktools/server` gains `/edge`, the shared edge, `/release`, the release check, and `/log`,
  the one log line the core, the edge and a deployment write, with Effect's logger and a plain writer.
- `@loopbacktools/server` gains `/names`, the rule the JWT gate holds a display name to, and
  `readTokens` the name of each person `LOOPBACK_TOKENS` names: `nameProblem(name)`, which says why
  the gate won't show a name (`"unshown"`, `"tooLong"` or `"blank"`, in that order) or is
  `undefined` when it will, and `NAME_MAX`, the most code points it may hold. A name of whitespace,
  of joiners and selectors, or of characters that draw a blank without being default-ignorable (the
  Braille blank U+2800 among them) alone is blank; those stay inside a name with letters. It imports
  nothing, so a login can refuse at save, for next to nothing, a name the gate would drop.
  The Egyptian hieroglyph mirror and damage marks (U+13440, U+13447 to U+13455) draw only on a sign
  before them, and the full and half blanks (U+13441, U+13442) draw whitespace, so a name of those
  alone is blank too, and `LOOPBACK_TOKENS` naming a person by one is refused.
- The core and the edge log through `/log`: one line per failure, where it's handled, at its own
  severity, with an `event` from `EVENTS` and no content. A core defect is logged once, in the core,
  and the edge no longer logs it again; `RetryLater` is a warning, not an error. Nothing that leaves
  the core, the edge or a store holds what someone wrote: a call that died fails with `CallDied`'s
  fixed text, a store's socket that fails answers a 500, or a 503 asking for a retry when the
  platform marks the failure retryable or a reset and not overload, logged as a warning,
  `core.socket_reset`, and its alarm that fails is set again ten seconds on, as a job that died is,
  rather than thrown to the runtime, which records a throw as an uncaught exception: only one that
  can't be set again throws `AlarmFailed`, fixed text. See "Logging" in `docs/architecture.md`.
- A call to the core whose store never answered, as a new core's don't for its first seconds, fails
  with `StoreUnreachable`, fixed text that `@loopbacktools/server/rpc` exports, so a caller across
  RPC tells it by name from a call that died, and the core logs it as a warning,
  `core.store_unreachable`, not an error. So does a call whose store never answered another store:
  a sharee's read, reply, file read or mark of another person's ask while the owner's store doesn't
  answer the workspace's, and a person's first call while the workspace's store doesn't answer
  their registration. These used to fail as `CallDied`, logged as an error, since `SpaceUnreachable`
  crossed the store's RPC as a plain `Error`; it and `ThreadUnreadable` now cross as themselves. A
  call that died of a store that never answered with another defect beside it is still `CallDied`.
  A shared page leaves out the asks of an owner whose store never answered with a warning,
  `core.shared_asks_unreachable`, where it logged an error.
- A store reset as a socket opened is answered with a 503 asking for a retry, as a warning,
  `core.socket_reset`, when the reset surfaced through the store's SQL too: SQLite on a Durable
  Object wraps what the platform threw in a `SqlError`, two levels above its marks, so such a reset
  was answered 500 and logged as an error. A store's SQL now dies only as `StorageFailed`, fixed
  text, which carries the platform's marks as its own. A store's `fetch` and `webSocketClose` each
  run as one fiber, and log every failure in it, counted as `loopback.failures`, where only the
  first was read: a reset beside another failure is still a reset. A socket the store's erasure
  interrupted is answered with that 503, unlogged, where it was logged as an error; and a wait's
  close that fails is logged once, `core.socket_close_failed`, where it was thrown to the runtime.
- A store's alarm sets a job's time in the fiber that sets it, a change's transaction among them, and
  asks its other jobs theirs there, where it asked them in fibers of their own, whose reads would
  have waited for the transaction holding the store's one connection, and so hung the store. A call
  to its alarm that the platform rejects dies as `StorageFailed`, as its SQL does, where it died of
  the platform's own error. Its `core.alarm_failed` line counts every failure in it, as
  `loopback.failures`, where only the first was read, and an alarm its store's erasure interrupted is
  set again unlogged. An alarm that fails is set again ten seconds on only when nothing is due
  sooner: one a change set while it failed, sooner than that, is left where it is, where it was put
  off to the retry. The store tells its alarm it fired before anything that may fail, so the time it
  fired at is never taken for an alarm still set, and a change that lands while it fails sets the
  alarm it needs.
- An incident is on a line: the edge writes a warning, `edge.core_failed`, for a call to the core that
  failed over RPC, naming the request, the call and its workspace and nothing of the failure, and the
  core's own line names the same call and space (`loopback.call`, `loopback.space.id`). Any other
  failure that came back over RPC, as from a Worker a deployment's port reaches, is a warning of its
  own, `edge.remote_failed`, naming only the request, where it was written as a call to the core
  that the core had logged, with no call named.
- A store's answer that it can't encode, as an operation answering with something JSON can't carry,
  is logged in the store as an error, `core.answer_unencodable`, naming the operation
  (`loopback.operation`), and the call dies of `AnswerUnencodable`, fixed text, which the core logs
  as `core.call_died` and fails with `CallDied`. It used to leave the store as a rejection holding
  the encoding's error, which the core read as a store that never answered, a warning,
  `core.store_unreachable`, failing the call with `StoreUnreachable`.
- A core that can't run any call, as with a `LOOPBACK_STORE_LOCATION` that is no location, logs it as
  an error, `core.not_configured`, and fails the call with `CallDied`, where the call used to reject
  with the setting's own error and no line of the core's.
- The shared package knows no deployment. `@loopbacktools/server/core` has no default export: a core
  Worker exports `{ Core, Space, Person }`, and one reached through a binding that can't name an
  entrypoint exports `Core` as its own default. `@loopbacktools/server/edge` no longer exports
  `MIN_TOKEN_LENGTH`, `llmsTxt` or `planOf`, which reads a deployment's own setting, and its
  `Plan` is `WorkersPlan`, the Workers plan whose budgets `budgetsFor` gives.
  `@loopbacktools/server/log` no longer exports `safeMessage`.
- A `Wait` has no `opened`: the core names no ask to a wait's caller before it waits, and `EVENTS`
  no longer has `openedCallbackSlow` or `openedCallbackFailed`. A meter records what a call
  returns, and counts nothing: counting asks is the ask-events port's, whose `opened` change counts
  every ask an agent or a hook opens, whatever came of the call. A caller already gone as its ask
  opens is found gone by the wait's first lap and noted once, as a departure, where its edge's
  `opened` also failed, logged as a warning.
- The contract owns the wire, and no other part restates it. `@loopbacktools/contract` exports the
  event socket's `EVENTS_PROTOCOL` and `TICKET_PROTOCOL_PREFIX`, which the client no longer declares
  of its own; `PAGE_SIZE`, the fifty a page and a snapshot's lists hold, and `List`, `open` or
  `recent`; `LIMITS`, the spec's bounds on a search's words, a note's quote and an audience's
  groups, generated from the OpenAPI document by `pnpm generate`; `CODES`, every `ProblemCode`;
  `problem(code, message)`, which takes only a code the contract declares; and the refusals more
  than one part answers, each written once: `NO_ROUTE`, `UPGRADE_REQUIRED`, `TICKET_REFUSED` and
  `UPLOAD_NOT_FOUND`. The client re-exports `EVENTS_PROTOCOL`, `TICKET_PROTOCOL_PREFIX`,
  `PAGE_SIZE`, `List`, `LIMITS`, `CODES` and `problem`, and its `RECENT_LIMIT` is gone for
  `PAGE_SIZE`. A scan of every package's source (`packages/contract/test/wire.test.ts`) holds it.
- Only the core reads its own event ticket. `@loopbacktools/server/rpc` exports `eventsUpgrade`,
  the request the core's `fetch` opens an inbox's socket from, at `CORE_EVENTS_PATH`, `/events`,
  with the ticket as `EventTickets_issue` issued it, where a caller built
  `/spaces/id/<store ref>/events?ticket=<secret>` by splitting the ticket. The edge passes the
  ticket on as it came, and `/edge`'s `unwrapTicket` splits a browser's ticket at its first dot
  only: the workspace, and the core's ticket, whatever it holds. A ticket the core can't read is
  refused as one its store didn't issue is, with 401 `TICKET_REFUSED`, and so is one the edge can't
  route or that names a workspace with no core: every part answers a refused ticket in the same
  words, where the edge and the store said two things.
- The client keeps each list in the server's order, by `askPosition`, newest first and the greater
  id first for the same moment, where `applyEvent` sorted by a second rule of its own.
- The client reads `Loopback-Revision` as the server writes it: only `5` names revision 5, and a
  later revision written as `05`, `5.0` or `0x5` requires no update, where each was read as 5.
- The client's `ApiError` gains `retryAfter`: how long, in milliseconds, the response's
  `Retry-After` asked to wait, as delta-seconds or an HTTP-date (0 for a date already past), and at
  most a minute. It is absent when the response sent none or one that doesn't parse, and on an
  error that never reached Loopback. A feed whose event ticket is refused with it, as while a core
  is on its way (503 `core.retry_later`), asks again no sooner, where it backed off from half a
  second whatever the server asked; without it, the backoff is as before.
- `Loopback-Revision` has one rule, the contract's. `@loopbacktools/contract` exports
  `writeRevision(revision)`, a revision as every part writes it, its decimal, and
  `readRevision(header)`, the revision a header names only when it is written exactly so, and
  `undefined` for one missing or written any other way, as `04`, `4.0`, `0x4`, `4e0` or `+4`. The
  edge reads a client's revision by it, a store the core's, and the client the server's, where each
  held a copy of the rule of its own; what each takes and refuses is unchanged.
- The contract and the client own the rules every front end needs, and the core and the edge read
  them there. `@loopbacktools/contract` exports, and the client re-exports:
  - `searchWords(ask)`, the words search finds an ask by (`SearchWords`: its `title`, the rest of
    what it shows, `shown`, and each turn of its thread, `turns`), each a line as it reads, which the
    store matches a search against exactly (`searchLines`), so an inbox bolds what the search
    matched; `splitWords`, where a query's words part; `foldWord`, a word as search compares it, in
    lower case with its accents dropped, never stemmed; and `plainLines(markdown)`, markdown a block
    a line as it is drawn, a heading, a list's item, a table's row and each line of fenced code
    apart, whose words are `plainText`'s.
  - `toolCallParts(request)`, a permission prompt's call as the server words it (`ToolCallParts`:
    `command`, `description`, `file`, `before`, `after`, `content`, `url`, every other field as
    `rest`, and `whole` for input that isn't a JSON object); `ALLOW` and `DENY`; and
    `allowsCall(answer)`, Allow picked alone, which the core's permission hook reads by.
  - `answersProblem(questions, answers)`, why answers don't fit a question ask, or `null`, which the
    core refuses a reply by; it refuses a choice picked twice.
  - `contentAt(review, version)`, what a review showed at a version, `undefined` for one it never
    had, where the core's showed what it shows now.
  - `refOfKey(key)`, the ask an `askKey` names, or `undefined` for a key it could not have written.
  - `inboxPath(space, ref?)`, `connectPath(space)` and `INBOX_ROUTES` (`/w/:space`,
    `/w/:space/asks/:askId`, `/w/:space/connect`), which `/edge`'s `APP_INBOX` links by.
  - `connectCommands(edge, signIn)`, `AgentSignIn`, `PLUGIN_MARKETPLACE`, `PLUGIN_MCP_URL` and
    `PLUGIN_SERVER`, which `/llms.txt` is written with. `ConnectCommands` is a union on `signIn`.
    Where agents sign in with OAuth (`"oauth"`: `mcp`, `installPlugin`, `server`, `llmsTxt`), the
    Claude Code plugin is the one install: it holds Loopback's MCP server, pointed at the edge's
    with `--config mcp_url=<edge>/mcp` unless that is the plugin's own (`PLUGIN_MCP_URL`,
    `https://app.loopback.tools/mcp`), and the person signs in to `plugin:loopback:loopback`
    (`PLUGIN_SERVER`) in `/mcp`. Where they send a token (`"token"`: `mcp`, `addServer`,
    `llmsTxt`), the MCP server is added alone, with the agents token: the plugin's server signs in
    with OAuth only, as Claude Code turns OAuth off for a server configured with an `Authorization`
    header. `/edge` no longer exports `AgentSignIn`.

  The client re-exports `listNotes` too. Its `InboxState` gains `heard`, the asks a feed heard of
  past where each list stops, by `askKey`, each as it was heard last, so an ask open beside the lists
  stays current with no fetch of its own. It exports `needsYou(ask, now)`, whether an ask is the
  person's to answer now, not snoozed, and `isSnoozed(ask, now)`; `awaitingHuman` is gone.
  `LoopbackApi` and the promise client carry `baseUrl`, where the client says Loopback is, without a
  trailing slash, and `agentSignIn` is typed `AgentSignIn`.

- The edge publishes what each deployment wrote by hand, and every path of its own is written once,
  in the contract. `@loopbacktools/contract` exports `EDGE_ROUTES`, where the edge serves: `api`
  (`/api/v1`, the spec's server), `events`, `openApi`, `mcp`, `llmsTxt`, `resourceMetadata` and
  `mcpResourceMetadata`, which `connectCommands`, the edge's routes and `/llms.txt`, and the
  client's calls are built on; the client re-exports it. `@loopbacktools/server/edge` exports:
  - `WORKER_FIRST`, the edge's paths as `run_worker_first` patterns (`/api/v1/*`, `/mcp`,
    `/llms.txt`, `/.well-known/oauth-protected-resource` and the same under it by `/mcp`), and
    `isEdgePath(pathname)`, whether one of them takes a path, each held to every route the edge
    serves;
  - `TASK_OPERATIONS`, the tools that answer with a task, `OPENING_OPERATIONS`, those of them that
    open an ask, and `ASKING_OPERATIONS`, those that put something to the person, every one but
    `send_update`;
  - `inboxOriginOf(value)`, which reads a blank setting as naming no inbox, in place of
    `inboxOrigin`, which is gone.

  `Admit` is handed the request's scope, `(admitted, request, scope)`, its id and `waitUntil`, as a
  meter is. `@loopbacktools/contract` exports `terminalProblem(answered)`, why what the plugin's
  hooks say the terminal answered doesn't fit its event, which the core refuses by.

### Contract revision 4

- Revision 4 is the contract's first and only revision. The three before it, from before launch, are
  gone: their specs, frozen documents and examples, every upgrade that read what they wrote, in the
  contract, the edge and the stores, and revision 2's addresses. A caller naming any other revision
  in `Loopback-Revision` is refused with 409 `reload` before anything runs, as one from newer code
  already was. The stores' migrations keep their numbers: `0013_close_asks_read_as_closed` stays,
  applied and empty.
- Every ask has an `owner`, the person whose agent raised it, and every single-ask call and file
  read names it; the workspace's store holds no asks of its own. `ask.removed` names its owner, and
  `Whoami` its `credential`, always.
- `ProblemCode` gains `auth.reauthenticate`: the person must sign in again, as what they tried
  deletes or changes who holds authority and their sign-in is older than the deployment allows
  (`jwtGate`'s `maxAuthAgeSeconds`). `Groups.remove`, `Groups.setMembers` and `Asks.setAudience`
  say when they answer it, with 403.
- The OpenAPI document writes each enum as `oneOf` of `const`s, `@typespec/openapi3`'s `annotated`
  strategy, so a member's own description reaches it, and the Effect schemas generated from it:
  `auth.reauthenticate` says what it means where a client reads the code. The values are the same:
  `AskKind`, `AskStatus`, `Feed`, `ProblemCode`, `Revisions` and `Role` take what they took. The
  TypeScript types are unions of strings as before, which carry no description of a member.
- `ProblemCode` declares every code the server refuses a request with, and `Problem.code` is one
  of them or a deployment's own, as an admission's refusal names. The core answers an upload it
  holds no ticket for with 404 `upload.not_found`, as the edge answers one for a workspace with no
  core, where it said `not_found`, so the code tells a stranger nothing of whether the workspace
  has a core. `EventTicket` is opaque: its description no longer says what it holds.
- Revision 4 is released, and frozen in `revisions/4.json`: a change to the contract now opens
  revision 5. While a revision is open, `OPEN_REVISION` names it, `pnpm freeze` skips it, and its
  examples grow until it is released. `pnpm pack:release` refuses to pack while one is
  (`PackOptions.openRevision`, which the server line sets from it), as a published revision can't be
  taken back.
- `pnpm pack:unreleased` packs the server line while a revision is open, for vendoring it into the
  UI line and the deployments, never for publishing (`PackOptions.unreleased`). It builds the
  tarballs, manifest and pin as `pnpm pack:release` does, with every package at a prerelease naming
  the revision and the commit, `0.8.0-dev.0.r4.g<short sha>`, and marked `private`, so `npm publish`
  and `pnpm publish` refuse its tarball. Both are written only for packing and put back afterwards.
  It refuses when no revision is open.
- An ask carries `owner`, the person whose store holds it, and `audience`, who its asker shares it
  with (`workspace`, `groups`, `canDecide`). `Whoami` carries `role`: `owner`, `admin` or `member`.
- An ask's `raisedBy` and `audience` are required, as every ask the core opens has both, so no
  reader is left to guess what an ask with neither means: `UNSHARED` is an audience of no one, as
  an ask opens. The core's record holds both, never null, and a stored ask that names either as
  null can't be read: it is left out and logged as `core.ask_unreadable`, as any row that doesn't
  decode is. The contract's `Shareable` takes its audience whole, and `permissionsOf` and
  `principalsOf` read no missing one.
- Every ask the core serves carries `permissions` (`Permissions`: `see`, `askBack`, `decide`,
  `dismiss`, `share`), what the person reading it may do with it, as `permissionsOf` decides and the
  core holds every reply to: each reader's own, as their marks are. The person's own page, read,
  search and first frame; a sharee's page, read, reply, mark and first frame; every agent's read;
  and each socket frame, each reader's own whoever's call changed the ask, so a sharee's reply
  reaches the owner's own socket with the owner's. An `opened` or `revised` change carries the ask
  as its owner reads it. An ask of a kind a reader can't read keeps `permissions` when it has them.
  `Permissions` is the spec's model, which `@loopbacktools/contract` and the client export.
- `diffFiles` reads a diff for a front end to draw as well as for the core to check a note by: each
  file's path, where it was for one renamed, whether it is binary and how many lines it adds and
  removes; its hunks, each with its range, none for changes given without one, and how many
  unchanged lines lie hidden before it; and each line's kind, `context`, `added` or `removed`, its
  number on each side, and `noNewline`. A hunk numbers a line only while its range counts it, as
  before, and lists a line past that unnumbered, as it does every line of changes given with no
  range; a blank line inside the count is an unchanged empty line, and one past it the diff's end.
  A file with nothing to show is left out, and a diff's text is read once however often it is
  asked for. The client re-exports it, with `DiffFile`, `DiffHunk`, `DiffLine` and `HunkRange`.
- `Whoami` carries `credential`, `person` or `agent`: the kind of credential that made the call, as
  the edge's gate admitted it, so an inbox's sign-in can refuse an agent's token.
- `@loopbacktools/contract` and the client export `permissionsOf` and the rest of who may do what
  (`principalsOf`, `readerPrincipals`, `allows`, `mayManageGroups`), and the list cursor
  (`cursorOf`, `positionOf`, `isNewer`).
- A caller and an edge's `Access` carry `role`. The token gate makes every named token an `owner`;
  the JWT gate reads a `role` claim (`roleClaim`), one role as the login signed it, and makes the
  caller a `member` for anything else, a list of roles among it.
- Every inbox list pages by position, `(at, id)`, from one index (`asks_inbox`): a snapshot carries
  the newest fifty open and fifty closed asks and `nextOpen` and `nextRecent`, where each list
  carries on; `GET /asks` takes a cursor as `before` (`nextBefore` is one) and `open=true` for the
  open list, and refuses a cursor it did not write with 422 `asks.cursor_invalid`, one whose moment
  has a leading zero, as `050_x`, among them (`positionOf`). A page reads one row past itself, and
  asks tied on a millisecond are never skipped.
- The client's `InboxState` gains `more`, the cursors of the lists the snapshot left off, and
  `list` takes `open`; the inbox keeps every closed ask it hears of instead of trimming to fifty.
- A hook's ask is in the project its `cwd` names, worked out by the server (`projectOf`, the last
  part of `cwd`): `PlanReviewInput` and `PermissionInput` take a required `cwd` and no `project`, and
  a call naming a `project` is refused as an unrecognised key, with 400 `request.invalid`, as is one
  with no `cwd`. Claude Code fills an `mcp_tool` hook's input only from the hook's own input, which
  carries `cwd` and no computed value, so no hook can pass a project: the plugin's mod names a
  session's project instead (`session_project`, below), and `cwd` names it only for a session it
  named none.
- A hook's ask is in its session's project, as the plugin's mod names it with `session_project`
  (`PUT /api/v1/agent/projects`, `SessionProjectInput { v?, session, project }`): the project it
  worked out once from where the session started. The working directory moves with the agent's
  shell, and a subagent's worktree has its own, so a session's prompts were filed under folders
  (`sdd`, a worktree's name) rather than its project. The person's store keeps the latest project
  named for each session, by the agent's actor and the session, so one agent's never names
  another's asks, and each one named drops those more than 30 days older, so no alarm runs for them
  (`0027_session_projects`). A plan review, a permission prompt and an auto-mode block's update of
  the session opened after it are in that project, the main agent's and every subagent's alike; a
  session never named, as an older plugin's, is in the project the last part of `cwd` names, as
  before. `cwd` still keys a prompt and shows its paths, so no ask's identity changes. The tool
  answers nothing, at once, never a task. It opens nothing, so neither a refusal of new asks nor a
  pause stops it, and a caller refused all is answered nothing, reaching no core. It is the
  plugin's own (`HOOK_OPERATIONS`) and stays visible, as `terminal_answered` does, since a mod can't
  call a hidden tool. The core gains `sessionProject(caller, input)`, answering
  `SessionProjectOutcome`.
- An open inbox hears that the edge in front of it was deployed, with no request of its own and its
  socket left open (`docs/versioned-messages.md`). The event socket gains a frame, `VersionEvent`
  (`{ type: "version", revision, build }`), sent after each snapshot and whenever the store meets a
  later edge build than any it has met; its build is the latest edge's the store has met, or its
  own while it has met none, and an equal or earlier one sends nothing. A client older than the
  frame skips it, as it skips any frame type it doesn't know. The edge names its build on every call
  to the core, `Caller.edgeBuild`, and on every socket upgrade; a host that deploys its edge apart
  from its cores calls `CoreRpc.edgeBuild(space, build)` on each core after the edge's deploy, which
  is safe to repeat (`REPEATABLE_CALLS`) and reaches only the workspace's store. A host that
  rebuilds a caller passes `edgeBuild` on with `freshUntil`. `GET /api/v1/version` answers
  `ServerVersion { revision, build? }` from the edge alone, with no credential, waking no store.
  The client's `recheck()` makes that one request and folds the answer into `update`, as a page
  coming back into view or online does. `update` measures a build against the page's, the first any
  client in the tab heard, so a client made after a deploy still offers it. A frame's build counts as
  an answer's does; its revision is the store's, which a release moves before the edge, so it
  never makes `update` `required`: a later one only has the client `recheck()` the edge.

- A question back carries notes and replies on a review's notes, as a request for changes does:
  `FollowUp` gains `notes?`, `replies?` and `version?`, the version they are on, which they need,
  and `question` is optional when either says something. Before, the inbox had no field to send a
  review's notes with Ask back, and the agent heard only the words in the box. Its notes are
  numbered on with the rest (`foldNotes`, `notedBy`), the agent's answer and `read_ask` list each as
  they do a request for changes', and the agent owes a move on every note with it, and its answer
  in `message` only to what was asked in words. A question back with no words, notes or replies, or
  with notes on any ask but a review, or notes without a version, is refused with 422
  `reply.invalid`, and one on a round since replaced with 409 `ask.changed`. `verdictProblem` checks
  a question back too. An inbox tab or client on an earlier build of revision 4 reads an ask holding
  a question back with no words as one it can't show, until it reloads, which the newer build's
  `Loopback-Build` already offers: only an inbox on this build sends one.

- An approval carries replies on a review's notes: `Approved` gains `replies?`, as `ChangesRequested`
  and `FollowUp` have. Each stays on the note it answers, for the agent and for an approved plan's
  "Notes from review", and every note is done with the approval, words on it or not.
- An update is read with words: `Read` gains `comment?`, which the agent hears with the read. One on an
  update no agent follows is refused with 422 `reply.invalid`, as a question back is.
- A note may be on a review's title or its summary: `Anchor.block` is a block's number (`BlockNumber`),
  or `title` or `summary`, with a `quote` of it or none for the whole. `headProblem` is the check on
  one, and `verdictProblem` takes what the review shows, its title, summary and content, where it took
  its content.
- A note on a region, or on a spot in one, says where the spot is on the whole image, beside the region:
  `on "Pricing card › CTA" (3F:12), image 1 at 70% across, 75% down`.
- A permission prompt's question shows each character of the call that draws nothing, such as a bidi
  override, as its code (`[U+202E]`), so it reads as the call runs, and cuts a command longer than 160
  characters in the middle, keeping its first 80 and last 80, where it kept the last 80 alone.
- The contract gains `promptAt(review, version)`: the whole of what a review showed at a version, its
  title and summary with its blocks, as `contentAt` gives the blocks, which it now reads by. `Versions`
  takes the prompt's type, where it took the blocks'. The client exports it.
- The contract gains `agentWords(description)`: a Bash call's `description` as an inbox draws it beside
  the call, marked as the agent's, on one line, with every character that draws nothing taken out but the
  joiners and emoji selectors words need (U+200C, U+200D, U+FE0E, U+FE0F), cut
  at 120 characters, or `undefined` when nothing is left. The client exports it.
- What the person is told of a refusal names a thread, as the inbox does, where it named an ask. What an
  agent is told is as it was.
- A note may be on what the agent said in a review's thread: `NewNote.on` is an `Anchor` or a
  `TurnAnchor`, the turn of one of the agent's messages with a `quote` of it or none for the whole.
  `turnProblem` is the check on one, and `saidAt` what the agent said at a turn. `verdictProblem` takes
  the review's thread where it took its notes.
- A core or an inbox on an earlier build of revision 4 can't read a review holding a note on a title, a
  summary or a message. Such a core leaves that review out of its lists, and serves the rest, until it is rolled
  forward; such an inbox says it can't show it until it reloads. An earlier core drops an approval's
  replies and a read's comment as it reads them, and refuses to take one.
- Notes work the same on every ask that takes them: a review, an update and a question. A note may be
  on an update's title, body and blocks, on a question's context, and on the agent's messages in any
  thread, and goes with the person's next reply. `Read` and `Answered` gain `notes?` and `replies?`,
  and close the ask with every note done, as an approval does: the agent hears them, and owes no
  move. A question back carries notes and replies on an update or a question as on a review, and the
  agent owes a move on every note with it: `update_ask`'s `notes` is for questions and updates too.
  `Anchor.block` gains `body`, an update's, and `context`, a question's, each with a `quote` of it or
  none for the whole. A note on a field the ask doesn't have is refused with 422 `reply.invalid`
  ("This question has no title."), and so are notes and replies on an action, on a permission
  prompt, whose answer reaches Claude Code alone, and on a read of an update no agent follows, as its
  comment is. `read_ask` and every reply the agent hears list them as they list a review's (`on the
  body`, `on the context`). `headProblem` and `verdictProblem` take what the ask shows by its kind,
  `{ kind, prompt }` (`Notable`), where they took a review's prompt, and `movesProblem` the ask's
  kind; `notedBy` and `foldNotes` fold a read's and an answer's notes. `isHeadField(on.block)` says
  whether a note is on a field (`HeadField`) rather than a block, and the client exports it with both
  types. `promptAt` and `contentAt` read what an update or a question showed at an earlier version as
  they read a review's, from the move of the ask's own kind that replaced it: `Versions` takes the
  ask's kind as well (`Versions<P, K>`, a review's when left out) and holds it as `kind`, and
  `Replaced` is the version a move kept. Nothing new is stored: a reply's notes are in its JSON, as a
  review's are.
- A core or an inbox on an earlier build of revision 4 can't read an ask holding a note on a body or a
  context, as with a title before, and drops a read's or an answer's notes and replies as it reads
  them, and refuses to take one. An edge on such a build refuses each of them before its core hears
  of it, so a core on this build answers that edge nothing it doesn't declare.
- `ProblemCode` gains the codes a picture is refused with: `picture.too_large` (413),
  `picture.type` (415), `picture.unreadable` and `picture.dimensions` (422), `picture.unavailable`
  (501), for a deployment whose core has no Images binding, and `picture.limit` (503), for one whose
  Images transforms are spent for the month. No operation of the contract answers them yet.
- A `>` quote is a message to pass on, with Copy, wherever the person reads the agent's words: a
  question's context, an update's body and the agent's message in a thread, as well as an action's
  steps. The server's instructions say so once, and `request_action`'s `steps` no longer does, so the
  tools an agent reads weigh 23,855 bytes (27,187 with the plugin's hidden ones).

### Rows an ask writes

- A turn on an ask is one update of its row (`AskStore.move`, which replaces `append` and
  `setStatus`): `state` and `sort_at`, which the inbox's index holds, are written only when the ask
  closes, so a reply that closes it writes four rows, an ask back or an agent's answer three, and
  opening an ask four, against about twenty-two for a typical ask's life before and eleven now. An
  agent's answer stamps its waiting in the same write. A search reads `asks_by_changed`, which holds
  each ask's place at every turn.
- Search writes nothing: it reads the asks newest first, by when each last changed and then by id,
  with their threads, at most the newest 20,000 a search, and keeps those holding every one of its
  words, matched whole, case and accents of Latin letters aside, never stemmed and never ranked. It
  decodes only an ask whose stored text may hold every word, and at most 1,000 of those. A search
  that read or decoded as far as it does carries on by its cursor, which names an ask's moment and
  id, so asks that changed at the same moment are each read once, and `search_asks` says it stopped.
  `search_asks`'s description tells agents to search by a few distinctive words, not a question.
  20,000 asks of 2.7 KB read in about 0.3 s and 120,000 rows, measured locally. A question's life,
  opened and answered, writes 10 rows, where the index made it 12. The FTS5 table (`ask_text`) is left
  unwritten, and dropped a release later: a store owes code before this its backfill at every start,
  so every rollback is searched whole.
- An agent's waiting is stamped at most every ten minutes, not every minute: the reattach window is
  an hour. A retry looks back an hour and ten minutes from the stamp (`rejoinableSince`), so one
  within the hour of its ask's last wait always rejoins it, however long before that wait the stamp
  was written; it used to miss for a wait up to ten minutes after the stamp.
- Whether an agent waits is read from the wait sockets open on an ask, and nothing is written for
  it: a task's check is held on one, as a blocking call waits, and a quiet check's socket stays open
  25 s past its answer so the next one's opens over it. `followed_until`, the follows job and its
  alarm are gone; an older edge's plain poll shows an agent following by a lease kept in memory
  alone. A thread waited on 30 minutes writes 14 rows, and with the ask-events port 20 and 2 alarm
  calls, where it wrote 74 and 28.
- No agent is seen waiting on an ask until a wait socket opens on it, which writes it down
  (`left_at` cleared, one row): not as it opens, nor as the agent hands it back, nor as a retry
  rejoins it or an older edge polls it. An ask's last wait ending with no reply writes down that its
  agent left (`left_at`, `0026_left_at`, one row an abandoned wait). A restart drops sockets, so a
  store reads an agent as still waiting on an ask on the person's move that one was seen waiting on
  and whose wait was written down in the last ten minutes, until its next check opens a socket. A
  store first starting on this code, or again after code before it ran, marks each ask on the
  person's move that code left with no `left_at` and no task's following stored ahead.
- An ask says until when it shows an agent waiting with no connection open (`Ask.waitingUntil`): a
  lease's end, or the restart's ten minutes; absent while the connection is open. An inbox shows no
  agent waiting from then on, as no alarm tells it. The store's release declared it; this one sends
  it, as every edge's contract now declares it.
- `test/edge/live-edge.test.ts` holds a core's REST answers, through the edge's every route that
  answers with an ask, to what the edge deployments run serves (its sealed schemas, pinned from its
  packed tarballs in `test/edges/` by `pnpm --filter @loopbacktools/server pin:edge <server .tgz>
  <contract .tgz>`, and named in `test/edges/live.ts`): 0.8.0-dev.0.r4.gb975a74, which production
  runs. It takes notes and replies on every kind of reply and a share naming people, and the test
  holds it to that; it refuses a reply's `diagrams`, and the test holds it to that too.
- A store's migrations are numbered with no gap, which a test holds: Effect's migrator skips any at
  or below the newest a store recorded.
- A store has one alarm and many jobs (`space/alarm.ts`): it is set for the earliest of the jobs'
  times, later as well as earlier, deleted when none has one, and runs every job that is due, or
  every job after a restart. A job that dies is logged and runs again in ten seconds.
- `GET /asks` and the snapshot name the cursor after a list in one place, `cursorAfter`, and an ask
  that closes has its `sort_at` computed in code, as an inserted one is.

### Each person's store

- Each person's asks live in a store of their own, a `Person` Durable Object named
  `[workspace, person]`, which the core exports beside `Space`: a core Worker declares both. An
  agent's asks, threads, uploads, waits and tasks are its person's, and every ask there names its
  `owner` and carries its `audience`, unshared when it opens. The workspace's `Space` holds no asks:
  it keeps a registry of its people's stores (migration `0011_person_stores`: `asks.audience`,
  `identity`, `people`).
- A store's ref, which upload addresses, file keys and event tickets carry, is `p` and its object id
  for a person's store, and its object id for the workspace's. Upload addresses and event tickets
  now name the person's store.
- Every store is made with the core's `LOOPBACK_STORE_LOCATION` as its location hint; unset, none.
- A call to a store carries an envelope: the code's version, the reader and the store it was meant
  for. A person's store learns whose it is on its first call, registers itself with the workspace's
  store and records its name; a call meant for another store is a defect.
- `GET /asks/{id}`, `POST /asks/{id}/reply` and `GET /files/{uploadId}` take `owner` (revision 4,
  required): the caller's own id reaches their store, and another person's id their ask through the
  workspace's store ("An ask's audience").
- The snapshot and `GET /asks` merge a page of the caller's store and one of the workspace's, newest
  first, ties included.
- Erasing a workspace erases every person's store its registry names, and their files, before its
  own store and registry. It marks the erasure as begun first, and the workspace's store registers
  no one new until it is done (`SpaceErasing`), so a call landing meanwhile records nothing. A run
  that stops anywhere is finished by the next.
- Only a person's store has what its asks need: its ask, mark, upload, relay and outbox stores, the
  agents waiting on its asks (`Waiting`, with their sockets in `space/waits.ts`), and the gone and
  hooks jobs. The workspace's store runs with what both kinds share alone: event tickets, its
  identity, its storage transactions (`Transactions`, which every change runs in, where it was
  `AskStore.transaction`) and its host, whose inbox sockets are in `space/sockets.ts`. A wait sent
  to the workspace's store is answered 404, as one on an ask it doesn't hold always was.
- An ask's thread is read only for an ask a read found: `AskStore.thread` and `threads` take the
  record, not an id, so an operation that would read one its reader may not see doesn't compile.
- An inbox link to an ask names its owner, `/w/<space>/asks/<askId>?owner=<owner>`: the edge's
  `InboxLink` port type requires `owner` whenever it names an `askId`, and allows neither alone.
- The client names every ask it calls on by its owner and id ("An ask's audience").

### An inbox's two feeds

- An inbox socket's first frame holds at most `FIRST_FRAME_BYTES` of JSON, 16 MiB until the
  rehearsal measures the platform's limit for a message sent. Each list is cut at the bytes left,
  the open list first, with its cursor on the last ask kept, so `more` pages on from there.
- An inbox follows two feeds, each on a socket of its own: `own`, its person's store, and
  `workspace`, the workspace's store, with the asks shared with them. `POST /events/tickets` takes
  `feed` (revision 4, required; `Feed` is `own` or `workspace`), and a socket opened with a token
  takes `?feed=`, or is refused with 400 `events.feed_required`.
- A store spends its own tickets as the socket opens, and refuses one it did not issue with a 401.
  `redeemTicket` is no longer a store operation.
- Each inbox socket keeps who it is for and the principals they hold as its attachment, through
  hibernation, and a store sends a change only to the sockets under the ask's principals that
  `permissionsOf` lets see it, from a map of principals to sockets built from the attachments after
  a wake. A socket's first frame is its store's page as its reader sees it. An inbox socket another
  build accepted is closed as soon as the store finds it, not at its next change.
- The client opens both feeds and merges them into one `InboxState` (`mergeInboxes`): each ask once,
  the later copy winning, `live` once both feeds are, and each list stopping where it carries on, as
  the server's merge of two stores does, so it skips nothing. `events` yields `FeedEvent`s, each
  naming its `feed`. `more(list)`, and the promise client's `more`, load a list's next page into the
  inbox from where `more` says it carries on, and a page and a live change to the same ask show it
  once.
- `askPosition`, where an ask stands in a list, and `reaches`, whether a list that stops at a
  position holds another, are the contract's (`@loopbacktools/contract`).

### Who reads an ask

- Every read of an ask names who reads it. `AskStore.find`, `findRetry`, `page` and `search`
  need `Reader` and `StoreOwner` (`domain/reader.ts`), so an operation that skips them does not
  compile, and keep only what `visible` lets the reader see: `permissionsOf` on the store's person,
  as the ask's owner, and the ask's audience. A page leaves out what the reader may not see as it
  leaves out what they archived, within the same bound; a search doesn't read on to make up for it.
  A store's call reads as its envelope's reader, its alarm's jobs and its agents' waits as its own
  person, and an inbox socket's first frame as the ticket's actor, which `page` now filters.
- A person's store serves its operations to its own person alone (`ownerOnly`), every agent tool's
  and hook's among them: a call read as anyone else is a defect. Five serve anyone: reading an ask,
  replying to it and reading an upload, which the workspace's store is to call for whoever an ask
  is shared with, and claiming and completing an upload, whose URL is the credential.
- A reply is held to the ask's audience (`allows`): someone it is shared with may ask back, give a
  final answer, revision 4's done, can't do and read among them, only when `canDecide` lets them,
  and never dismiss it, whoever's turn it is; on an ask a hook opened, none of these (below). A
  reply they may not give fails `AskDenied`, before anything is written, and
  `POST /asks/{id}/reply` answers 403 `ask.denied` (revision 4): only the asker can dismiss it, or
  only the asker or someone they let decide can answer it. `neededFor`, in the contract beside
  `allows`, names the permission each reply needs.
- The person whose marks a call reads (`get`, `page`, `search`, snooze, wake, archive and
  unarchive) and who a reply is by must be the call's reader, or the call dies before it writes. An
  agent's read still names no one.
- A store records which asks show each upload (`ask_uploads`, migration `0017_ask_uploads`): a
  question's picture choices and a review's or an update's images and videos, as the ask opens and
  as an agent's move makes a new version. A file is served only to someone who may see an ask that
  shows it, or, for one no ask shows yet, to the store's person. The workspace's store's files are
  everyone's, as its asks are. Nothing is backfilled.

### Groups

- A workspace has groups, kept in its store (migration `0018_groups`: `groups`, `group_members`):
  `GET /groups` lists them by name with the people in each, `POST /groups` makes one (201),
  `PUT /groups/{id}` renames it, `PUT /groups/{id}/members` sets who is in it, each once, and
  `DELETE /groups/{id}` removes it (204), all revision 4. A group's id is ten characters of
  lowercase base32, drawn again on the rare collision. A person's id in a group is 1 to 256
  characters (`PersonId`).
- Only the workspace's owners and admins change its groups (`mayManageGroups`): a member is refused
  with 403 `groups.not_allowed` before the store hears of it. Anyone in the workspace lists them.
- Only the person's own credential changes them: an agent's is refused with 403
  `reply.not_a_person`, "Only the person can change groups: this credential is an agent's.",
  before the core hears of it. `asPerson` takes the message from what it refuses, and a reply, a
  snooze or an archive keeps "Only the person can answer an ask: this credential is an agent's."
- A person is in at most a hundred groups (`MAX_GROUPS_PER_PERSON`), as each is one more statement
  on every page of the workspace's asks they read: setting a group's members that would put anyone
  in more is refused with 422 `groups.too_many`, naming them, and changes nothing. Someone already
  in the group isn't added, however many groups they are in.
- A workspace holds at most a thousand groups (`MAX_GROUPS_PER_WORKSPACE`), as its groups are listed
  whole, each with the people in it, in one answer: one more is refused with 422
  `groups.workspace_full` (revision 4, `POST /groups` and `Groups_create`), and none is made. The
  groups are counted and the new one made in one transaction.
- A workspace socket holds its reader's own groups as principals, which the workspace's store finds
  as the socket opens. Setting a group's members closes the workspace sockets of the people it
  added or removed, and removing a group those of everyone who was in it, with 4001 "Your groups
  changed.", so each reconnects holding its groups as they are now. Renaming a group closes none.
  A socket being accepted as such a change lands, which read its reader's groups from before it,
  is closed the same way once it is held: the store counts each person's changes in memory.
- The edge has a required port, `people`, whose `list(access)` answers who a group can hold in the
  workspace the caller's verified access opens, which it serves as `GET /people` (revision 4,
  `PeopleList`) without reaching a core: an edge in front of many workspaces answers each caller
  with their own workspace's people. `tokensPeople(setting)` lists each person `LOOPBACK_TOKENS`
  names, once, as `{ id, name: id }`, and `NO_PEOPLE` no one. Every deployment's `createEdge` now
  passes `people`.
- The core's RPC gains `Groups_list`, `Groups_create`, `Groups_rename`, `Groups_remove` and
  `Groups_setMembers`. The workspace's store serves `listGroups`, `createGroup`, `renameGroup`,
  `removeGroup`, `setMembers` and `unknownGroups`; a retry runs a list, a rename and a members set
  again, never a create or a remove.
- The client gains `groups`, `createGroup`, `renameGroup`, `removeGroup`, `setMembers` and `people`,
  in `LoopbackApi` and the promise client.

### An ask's audience

- The asker shares an ask: `PUT /asks/{id}/audience?owner=` (revision 4, `Asks_setAudience`) sets
  its `Audience`, the whole workspace, some of its groups or no one, and `canDecide`, for one of the
  caller's own asks, named by its owner and id as every ask is, keeping each group once, in order.
  An `owner` other than the caller is refused with 404 before any store is reached, so an ask of
  someone else's that shares its id with one of the caller's never shares theirs. `Audience.groups`
  holds at most a hundred: the route refuses more with 400 `request.invalid`, and a core called
  directly with 422 `audience.too_many_groups`. A group the workspace doesn't have is refused with
  422 `audience.unknown_group`, naming it, and an agent's credential with 403
  `reply.not_a_person`, "Only the person can share an ask: this credential is an agent's.", before
  the core hears of it. The asker's own inboxes hear the ask with its new audience. Setting it
  changes no `updatedAt`.
- An ask a hook opened, a permission prompt or a plan's review, is shared only for others to see:
  `canDecide` on one is refused with 422 `audience.hook_undecidable`, writing nothing, so no
  colleague can allow a tool call on the person's machine or approve their plan, and
  `permissionsOf` gives anyone but its owner `askBack` and `decide` false on it, so a question back
  from them is refused with 403 `ask.denied` ("Only the asker can ask back on a permission prompt or
  a plan: it's shared with you to see."), writing nothing, and the call waiting on it goes on
  waiting for the person. A question back from someone it was shared with used to end the call as a
  deny carrying their words as the person's. The contract's `Shareable` carries `hook`, whether a
  hook opened the ask, which the store that holds it knows, as a prompt too large to carry its tool
  call opens without `permission`. It is required: every caller of `permissionsOf` passes it, and
  one that builds a `Shareable` without it, a front end's test fixture among them, no longer
  compiles. A front end offers its moves by `Ask.permissions`, and calls `permissionsOf` only where
  it knows whether a hook opened the ask. `principalsOf` takes `owner` and `audience` alone
  (`Pick<Shareable, "owner" | "audience">`).
- A relayed ask's head carries `hook` to the workspace's store, so a sharee's frames are stamped as
  their reads are. The workspace's store decodes the head strictly: a person's store on older code
  relaying to it during a deploy is refused, and after `RELAY_ALONE_AFTER` refused batches in a row
  its first queued ask goes alone and, refused again, is dropped from the queue until it next
  changes. That fails closed: a sharee misses the change until it is relayed, and is never stamped
  with more than they may do. No relay of revision 4 is live to break.
- A reply from someone an ask was shared with reaches its agent as theirs, named as their gate names
  them, or by their id, with the person who shared it: `"Bo", whom Ada shared this with, asked back
  on …`, and a final answer's header line ends `, by "Bo", whom Ada shared this with.` So does
  `read_ask`'s thread line for each of their turns, each turn they wrote on a note, its first
  included (`"Bo", whom Ada shared this with: …`), and what a closed ask came to, in a search's
  line and in `read_ask`'s header, when they gave the final answer. Their name is quoted and kept on
  one line, so no name they choose, "They", the person's own, or one worded as a line of the
  person's, reads as the person's or adds a line. Inside its quote it is escaped as JSON escapes a
  string, `"` as `\"` and `\` as `\\`, so a name holding a quotation mark never closes its quote
  early and has the rest read as the person's words. The person's own replies read as before.
- The people it reaches find it. The workspace's store keeps a pointer for each principal a shared
  ask reaches (migration `0019_shared`: `shared`, keyed by principal, place, id and owner), and
  each person's store relays its shared asks there: a `relay` row in the transaction of each change
  to one, setting its audience, a reply, the agent's `update_ask`, a plan's next round, `close_ask`
  and the hooks job's expiry, and after a change in whether an agent waits on it. The relay job
  sends them in ask-id order, in batches of at most fifty asks and 1 MiB (`firstBatch`), an ask
  past 1 MiB by its head alone, deletes each row only at the version it sent, and backs off from
  10 s to five minutes when a batch isn't taken. An ask it can't read, its row or its thread, is
  dropped from the queue and logged, and the asks behind it are sent; one it couldn't read for now,
  a storage error say, stays and waits out the back-off, where it used to be dropped. After three
  batches in a row that the workspace's store refused, the first ask queued goes alone, and one the
  store refuses alone too is logged and dropped, so no ask it will never take stops the queue for
  good; a refusal for the workspace's erasure or the person's removal drops nothing. Only the
  store's answer counts as a refusal: a call it never answered, every try rejected by the platform
  (a call to a store dies with `SpaceUnreachable`, carrying the platform's error, once its tries are
  spent) or refused as `Outdated` until the client stopped waiting for the store to move onto its
  code (`SpaceUnreachable` too), backs off and counts toward none, so an outage of the workspace's
  store, however long, drops no ask. A row whose dropped principals
  don't read is relayed as dropping none, and a change queued over it is made, where either stopped
  the relay, or the change, for good. A change to an ask shared
  with no one reads and writes nothing of the relay, and only a change that queued an ask makes the
  relay due. A share undone and done again before the relay ran keeps its pointer; one shared and
  undone before it ran leaves none. Removing a group drops its pointers, and a later relay of an ask
  still naming it sets none again. Once the workspace's erasure has begun its store refuses them
  (`SpaceErasing`), and the relay keeps its rows.
- The workspace's page, its `page` and its sockets' first frame, is one scan of the pointers per
  principal of its reader, the workspace and each group the store finds them in
  on every call, never their own asks, each within RB-I1's bound of four pages' rows; then reads
  each owner's asks it names from that owner's store as the reader, all at once (`findMany`), and
  leaves out any a stale pointer names, keeping the merge's cursor, so a page may come back short.
  An owner whose store fails as it is read has their asks left out the same way, the failure
  logged, so one person's store failing never fails the page of everyone they share with, nor
  their workspace feed's first frame.
- A sharee reads another person's ask, replies to it and reads its images and videos through the
  workspace's store, which reaches the owner's as them (`readTheirs`, `replyTheirs`, `fileTheirs`; a
  reply is never retried). An `owner` the workspace's registry doesn't hold, an empty one among
  them, is no ask: 404, with no store reached, made or registered for it (`PeopleStore.has`). Their
  snooze and archive of it are kept in the workspace's store (`shared_marks`), beside the pointers,
  so their closed list leaves out what they archived within the same bound, and their workspace
  sockets hear a change to them.
- The people an ask is shared with hear its changes live, on their workspace feed: once the relay
  has moved its pointers, the workspace's store sends `ask.updated` to each of their sockets that
  may see it (`Host.broadcast`), each frame carrying that reader's own snooze and archive, and
  never to its owner, whose own feed tells them. An ask relayed by its head alone sends none. One
  unshared from someone, whole or not, sends their sockets `ask.removed` (revision 4's
  `AskRemovedEvent`, `{ type, askId, owner }`) when they may no longer see it, and the client's
  inbox drops the ask it names, by its owner and id, from its lists and every page it loaded. A
  change in someone's groups sends none: the 4001 close and the reconnect's first frame take the
  asks out, and the client lets go of every loaded page on a snapshot.
- A socket being opened misses nothing sent its person while its first frame is read, which in the
  workspace's store waits on the people's stores: each frame is kept for it and sent once it is
  held, after its first frame, but for an `ask.updated` about an ask the first frame has a later
  copy of. One whose person's groups changed meanwhile is closed with 4001 and sent none of it, and
  one sent more than 4 MiB of frames meanwhile is closed with 4001 ("Too much changed while it
  opened."), to reconnect onto a fresh first frame. A socket that closes as these are sent misses
  them, and is answered as accepted all the same, not with a 500.
- A change is written once for everyone it reaches who may do the same with the ask and has the
  same marks on it, or none, rather than once per person, on every store's sockets.
- The workspace's store learns its name from its first call by name and records it in `identity`,
  with no person, so its sockets, opened by ref, reach its people's stores. It finds each call's
  reader's groups itself.
- Outside its store an ask is named by its owner and id: `AskRef` and `askKey` in the contract,
  which the client re-exports. The core's merge of two stores' pages and the client's inbox
  (`applyEvent`, `mergeInboxes`, its loaded pages) key asks by it, so two people's asks with one id
  stay apart.
- The client's calls on one ask take an `AskRef`, an ask or a link's owner and id: `ask(ref)`,
  `reply(ref, reply)`, `snooze(ref, until)`, `wake(ref)`, `archive(ref)`, `unarchive(ref)`, and
  `file(uploadId, shownBy)`. Its maps from id to owner go. `LoopbackApi` and the promise client gain
  `setAudience(ref, audience)`. `LoopbackApi` is the client's one API, which `make` returns.
- The core's RPC gains `Asks_setAudience`. A person's store serves `setAudience` to its own person
  and `findMany` to anyone, as far as each ask's audience lets them; the workspace's store serves
  `applyShares`, `readTheirs`, `replyTheirs`, `fileTheirs` and `markShared`. `SCAN_PAGES` is the
  domain's (`domain/pages.ts`), and `StoreName` lives in `space/names.ts`, which imports nothing.

### Sharing with people

- Revision 4's `Audience` gains `people`, the ids of the people an ask is shared with by name, each
  a `PersonId`, 1 to 256 characters, each once, at most a hundred (`LIMITS.audiencePeople`,
  generated from the document as `audienceGroups` is), and never its owner. It is optional, and the
  core leaves it out of an audience that names no one person, so such an audience reads as it did
  before people. `ProblemCode` gains `audience.too_many_people` and `audience.unknown_person`, each
  answered with 422. `PeopleList` lists `Person`, an `Actor` with an optional `email`, so two people
  of one name can be told apart where a deployment gives one; an `Actor` named anywhere else, as who
  wrote a turn, carries none. `AudienceChange.principals` names a person as `u:<id>`, beside `w` and
  `g:<id>`.
- An edge from before people refuses a share naming anyone, as its `Audience` has no `people`, so no
  ask names a person until the edge in front of the core is this release's. The pinned live edge,
  0.8.0-dev.0.r4.gb975a74, takes one, and `test/edge/live-edge.test.ts` holds it to that. An edge
  rolled back after a share with someone by name answers 500 to every read holding that ask, so a
  release with people rolls forward.
- `PUT /asks/{id}/audience` shares an ask with some of the workspace's people, beside the workspace
  and its groups, under the one `canDecide`. The owner's store keeps each person once, in order of
  their ids, and leaves the owner out, as an owner is never their own sharee. The route refuses more
  than a hundred people, or an id empty or longer than 256 characters, with 400 `request.invalid`,
  and a core called directly refuses more than a hundred with 422 `audience.too_many_people`. The
  core refuses someone whose removal from the workspace has begun with 422
  `audience.unknown_person`, "This workspace has no person {ids}.", naming them; whether anyone else
  is a member is the edge's to check (below). Letting a person decide needs a recent sign-in, as
  letting a group does: `decidersOf` counts `u:<id>` for each person when the audience says
  `canDecide`. An ask a hook opened is still shared only for others to see.
- The people an ask names find it as a group's members do. `principalsOf` adds `u:<id>` for each, so
  the relay sets a `u:<person>` pointer for them in the workspace's store, and `permissionsOf` lets
  them see it and ask back, and give a final answer when it says `canDecide`, by name as by the
  workspace or a group. The workspace's page scans `u:<me>`, which holds only what others shared
  with them by name, beside `w` and the reader's groups (`readerPrincipals`), and their workspace
  sockets, indexed by `u:<id>` already, hear its changes.
- The edge holds a share to the workspace's people: `Asks_setAudience` reads the deployment's
  `people` port for the caller's access and refuses anyone it doesn't list with 422
  `audience.unknown_person`, "This workspace has no person {ids}.", naming each once, before a core
  is reached. It asks the port only when someone other than the caller is named: the caller naming
  themselves shares nothing, as the core leaves them out, so it is never refused, even by a
  deployment that lists no one (`NO_PEOPLE`), which refuses everyone else. A lookup that is briefly
  unavailable is answered as `GET /people` answers it. The port's `list(access)` answers `Person`,
  with an `email` where the deployment gives one, which an inbox shows; `tokensPeople` gives none,
  and `NO_PEOPLE` lists no one.
- Someone who leaves the workspace is taken out of every ask shared with them by name.
  `beginRemoval`, in its one transaction, reads every ask their `u:<person>` pointers name, leaving
  out an owner whose own removal has begun, and the core has each owner's store take them out of
  those asks' audiences (`removeSharee`), sixteen owners at once (`UNSHARING`), called as the owner
  and never making a store learn whose it is. It is the owner's change: an `unshared` of
  `u:<person>` alone, whose actor is the owner, named as their agent was when it raised the ask,
  relayed and heard on the owner's inboxes as any share undone is, needing no recent sign-in and
  made while the owner's asks are paused too. An owner's store that doesn't answer fails the removal
  before the person's store is erased, once every other owner's has been tried, and the pointers to
  the person stay, showing them nothing, for the next run to read again. `endRemoval` drops every
  `u:<person>` pointer, those of an unshare the relay hasn't carried yet among them. So someone
  invited back starts with nothing shared with them.
- A share by name outlives no departure. The workspace's store counts each person's departures
  (migration `0028_departures`: `departures`, and `asks.audience_epochs` in each person's store):
  `beginRemoval` adds one, unless no share has named them since they last left, so a removal run
  again counts nothing more. Before it sets an audience naming people, the core reads in one
  transaction of the workspace's store (`sharingWith`) who of them is being removed, refused as
  above, and every other one's count, which the owner's store stamps each person named anew with;
  one named already keeps the stamp it had. The relay's head carries the stamps (`epochs`), and
  `applyShares` sets `u:<person>` only for someone whose stamp is their count now, answering the
  rest with the asks naming them so, and the owner's relay lets each go before it forgets the batch
  (`letGo`), taking them out as a removal does, but only from an ask that still stamps them as the
  batch carried it, so a share its owner made anew meanwhile stands. Every path from the workspace's
  store to an owner's for a sharee hands on their count, and the owner's store counts them among an
  audience's people only at their stamp (`audienceFor`), so no read, reply, file or page shows
  anyone a share made before they last left, whoever has joined by their id since. A stamp or a
  count that isn't there is 0. No answer, frame or recorded change carries a stamp.
- The client's `people` answers each `Person`, and its `setAudience` takes an audience naming
  people, as the contract's types do.

### Uploads and sockets

- A file put for an upload whose store then answers that it won't record it, as one erased while
  its bytes came, is deleted (`Files.delete`), where it stayed in R2 under a ref no store or erasure
  would list. One whose store never answered is kept: recording an upload's bytes
  (`completeUpload`) is safe to run twice, answering the same receipt for one already stored at that
  size, so it is tried again after a reset, and a file its store recorded before the reset stays.
- A store spends an inbox's event ticket as the upgrade reaches it, before it asks whether it is on
  the caller's code. One it refuses while it restarts onto newer code, with a 503 asking for a
  reconnect with a new ticket, is spent all the same, so a copy of the ticket from that upgrade
  opens nothing; it used to be spent only as the socket was accepted, and stayed good for the rest
  of its minute. The inbox reconnects with a fresh ticket either way. The contract's `EventTicket`
  says what holds: it works once, within a minute, and an upgrade the server refuses may have spent
  it, where it said a copy in a log was of no use to anyone.
- `Spaces.connect` hands the store only the upgrade's own headers, `Upgrade`, `Connection` and
  `Sec-WebSocket-*`, where it handed on the request's whole, and of the subprotocols offered,
  `loopback.v1` alone, and none when it isn't offered, whoever handed the core the upgrade: a caller
  of the core other than the edge that offers a ticket beside it no longer has the store handed it.
- An inbox socket that refuses a frame while open, as the platform refuses a message larger than it
  takes, is logged and closed with 1009, so the inbox reconnects onto a fresh first frame; it used
  to stay open having missed the frame, and never reconnect. No size cap is set.
- An inbox socket is accepted under the tag `inbox`, and a store builds its map of inbox sockets
  after a wake from the sockets under that tag alone: it used to read every socket it held, an
  agent's wait among them, of which a person's store may hold thousands. An inbox socket an earlier
  release accepted holds no tag, so after the update it hears nothing until it reconnects, as on a
  reload; on Workers for Platforms the update closes it, as its object moves onto the new code.
- A read of the client's interrupted while its body is coming aborts its request, as one interrupted
  before its headers came did, where a file left mid-download, as by leaving the ask that shows it,
  downloaded to its end: each read's body is read under the signal its fetch was given.
- A file's read from R2, a file's delete and a space's erasure of its files are tried again, up to
  twice, backing off from 100 ms with jitter, when R2 rejects one, as it does now and then under
  load: one such error used to kill the call, logged as an error (`core.call_died`), and an image's
  read was answered 500. Each is safe to run again. R2 failing all three tries still kills the call,
  logged once as `core.call_died`, as `FilesUnavailable`, fixed text. A file's put isn't tried
  again, as its body is a stream that the try that failed has spent.

### Removing a person

- `Core.removePerson(space, person)` erases a person from a workspace, for a host whose member
  leaves or is removed: everything their agents raised goes, shared asks among them, with their
  store (its alarm, relay and outbox included) and its files; the workspace's store drops every
  pointer to their asks, the marks they made and those on their asks, and their place in every
  group; the people their shared asks reached hear `ask.removed` for each
  live; and their sockets, on their own feed and the workspace's, are closed. Their replies on
  colleagues' asks stay. The workspace's store marks the removal first (migration `0021_removals`),
  and until it is done it registers them no more, answers anyone naming them as an owner with 404
  without reaching a store, and refuses their relay and their marks. It voids every event ticket it
  issued them as the removal begins, and refuses them a new one (401 from `POST /events/tickets`,
  and from the socket that is issued one at once) and an inbox socket until it is done; their own
  feed's tickets go with their store, and once it is erased a new one onto their own feed is refused
  401 too. A run that stops partway is
  finished by the next. Someone the registry doesn't hold, put in a group before they ever opened
  Loopback, leaves every group and mark all the same, and no store is reached or made for them. If
  the same id joins again, their store starts empty.
- Someone whose removal has begun, or in a workspace whose erasure has, is refused every sharee
  path: a read, a reply or a file of another person's ask answers 401 `auth.unauthorized` before
  that person's store is reached, and the workspace's page shares them nothing, as their marks were
  already refused. These checked only the owner, so a removed person kept reading, replying on and
  listing the asks shared with the whole workspace, and their files, until their credentials stopped
  letting them in. Being in the registry is not asked, so a person whose first call is a shared read
  still reads it. Once the removal is done, a call by the same id is someone joining, and only the
  gate keeps them out (below).
- A call to a person's store by name may be refused `SpaceErasing` while that store can't join the
  registry, as their removal or the workspace's erasure is under way, and every operation of it
  declares so; each caller answers it, where such a call used to end in a 500 incident. A call of
  the person's own, their inbox's or their agent's, is refused 401 `auth.unauthorized`, and so is an
  agent's blocking call whose wait reconnects to its store erased mid-removal or after: a wait names
  its store and is admitted as a call is, but never makes the store learn whose it is, where it used
  to find the ask gone and end in a 500. Nor does the workspace's store's call for an owner
  (`CallEnvelope.learns: false`): only a person's own call makes their store learn, so nothing in
  flight takes a removed person back into the registry or starts one for an erased workspace. Over
  HTTP it is the `Problem`, and to an MCP client the message, a tool error, which revision 4
  declares on every agent operation that reaches the store (`AgentUnauthorized`, `RefusalText<401>`
  beside `Unauthorized`). One naming them as an owner that reaches their store anyway, a call
  already under way as their removal or the workspace's erasure began, is no ask, 404, and a page
  leaves their asks out. An agent's task in such a store is no task, and a cancel of a call there
  does nothing. A store reached by its ref, as an upload's address reaches it, never learns whose it
  is for the call: one that doesn't know, erased with its person or its workspace, refuses it as
  `SpaceErasing` too, and the upload's PUT answers 404 "No such upload.", where it used to end in a 500.

### A thread's room

- An open thread has a room, where the people reading it see each other's pointers and selections
  and edit its diagrams together. The contract gains `./room`
  (`@loopbacktools/contract/room`): the frames a room hears (`Hello`, `PointerIn`, `SelectIn`,
  `EditIn`, `ClientFrame`) and sends (`Admitted`, `Peers`, `PointerOut`, `SelectOut`, `Edited`,
  `SourceOut`, `Refused`, `ServerFrame`), with `Peer`, `SourceAt`, `Target` and `Change`;
  `decodeClientFrame`, which answers `{ t: "invalid" }` for a frame past `MAX_FRAME_BYTES` (64 KiB),
  not JSON, or not one it knows, and `decodeServerFrame`, which answers `undefined` for one it can't
  read, as one from a later room may be; `PALETTE_SIZE`, the eight tones a peer may hold; and
  `MAX_EDIT_INSERT_BYTES`, the most one edit inserts (32 KiB of UTF-8). Every frame carries `v: 1`. A
  `hello` names at most 200 documents, and the room answers each once.
- `POST /asks/{id}/room?owner=` (`RoomTickets.issue`, revision 4, additive) issues a one-time pass
  into a thread's room, an `EventTicket`, offered on the event socket as a feed's is: 201, 401 as a
  read is, 403 `reply.not_a_person` for an agent's credential, as only the person joins a room, 404
  for a thread the caller may not see, and 409 `ask.closed` for a closed one, which has no room. The
  core serves it as `RoomTickets_issue`, whose input carries `hz` beside `id` and `owner`, the rate
  the edge's budgets hold the room socket to; the route's input is unchanged.
- The server exports `Room`, a room's Durable Object, run as a facet of the thread's owner's store.
  Every deployment's core Worker exports it and declares it as a SQLite Durable Object, beside
  `Space` and `Person`: without it, every room socket is answered 500.
- Migration `0029_rooms`: `asks.room_live` in each person's store, `event_tickets.kind`, `ask_id`
  and `admit`, and `removals.groups`. Rolled back, code before it spends a room's unspent pass as an
  inbox's on the owner's store (see the migration's note).
- A room is seeded with the diagrams of the version its thread is at, at revision 0, as its first
  socket is admitted; it starts afresh on the agent's next version, freezes a version once a verdict
  on it is in, and is finished as its thread closes, its sockets closed with 1000. The agent waiting
  on the thread is listed among its peers while it waits. A room socket is closed with 4001 when its
  holder's access to the thread changes, to be admitted anew with what they may now do, or refused;
  with 1012, on its next frame, when an earlier build accepted it; and with 1008 when its pointers,
  selections and hellos in one second come to more than four times its rate. A frame that reaches
  the room from a socket it has closed, as from a client that never answers the close, is heard no
  more: no edit of it is applied and nothing of it relayed. Peers, pointers and selections are never
  stored.
- A room's frame rate: `Budgets.roomHz`, 20 on Paid and 10 on Free, which `budgetsFor` takes as an
  override and holds to a positive, finite number. Each room socket's pointers and its selections
  each have a bucket of a second's worth that refills as it goes, and a frame past it is dropped,
  never relayed, but for a pointer that has gone, which takes no token. A hello takes none either,
  but counts toward the 1008 close, as each one ahead of the room draws a whole source. Edits are
  never held to it. The room's `admitted` frame says it, as `hz`, optional in the schema, so a
  canvas throttles to it.
- The log gains `core.room_frame_failed`, `core.room_send_failed`, `core.room_tell_failed`,
  `core.room_admit_unreadable`, `core.room_unmoved` and `core.rooms_unreached`.
- For a host: `removePerson` now fails, to be run again, when an owner's store can't close the
  person's room sockets, once every other owner's has been tried and the removal's own side is done;
  and a change to a group reaches the stores of the owners whose threads are shared with it, which
  close the room sockets of those whose access it changed and void their unspent passes.
- The client gains `room(thread, { revs })`, on the Effect client and the promise client alike,
  answering a `RoomConnection`: who is in the room, each frame by its type, and where the
  connection stands (`RoomState`). It says `hello` with what `revs()` (`RoomOptions`) says each time
  it is admitted, reconnects with a fresh pass after any close but the room's 1000, and ends when a
  pass is refused with 403, 404 or 409. It re-exports the room's frame types. An `edited` can come
  twice around a connect, so a page applies one only when its `at.rev` is one past its own.
- `Edited` gains `past?: true` (additive; `decodeServerFrame` reads it, and refuses any other value):
  set on each update the room replays to a client catching up on `hello`, which happened while that
  client was away. A page applies it as any other, and tells of it as history, not as news.

### Editable diagrams

- A diagram is Mermaid for agents: the tool list gives a diagram block's `syntax` as
  `{"type":"string","const":"mermaid"}` in every tool that takes one, so a new session offers Mermaid
  alone. The contract's `DiagramBlock` still declares `"mermaid" | "dot"`, and every validator and
  reader takes both, so a session that listed the tools before this release and sends a dot diagram
  is still taken, the diagram kept and shown as its source (`diagram 1 (dot):` in `read_ask`). A dot
  diagram can't be edited. The contract exports `narrowListing(schema)`, the edge's narrowing of a tool's
  listed input schema, which changes nothing else in it. `DiagramBlock`'s doc says a review's
  diagrams can be edited.
- `project` has no field description on `QuestionInput`, `ReviewInput`, `ActionInput` and
  `UpdateInput`: the server's instructions give its rule word for word, and the one line it had made
  room for what a diagram block now says. `search_asks`' own "Only the asks of this project." stays.
  The tools an agent reads weigh 23,694 bytes of their 24,000, and the whole list 27,026 of 29,000.
- Revision 4's `Approved`, `ChangesRequested` and `FollowUp` gain `diagrams?: EditedDiagram[]`, and
  the contract `EditedDiagram { block, source }`: a review's diagram as the person left it, its whole
  Mermaid source, where they put each box under `positions` in its front matter, everyone's edits in
  the thread's room in it. The core never sets it itself, and only a reply the live edge refuses as
  an unknown key makes one. `verdictProblem` checks it on the text, never parsing Mermaid, refusing a
  reply with 422 `reply.invalid`: a block of the version ("This review has no block 4."), a diagram
  ("Block 2 is code, not a diagram."), a Mermaid one ("Block 2 is a dot diagram, which can't be
  edited."), once ("Diagram 1 is in the reply twice."), changed ("Diagram 1 is as the agent sent it:
  leave it out.", line ends and a final newline aside), and on a review alone ("Diagrams are edited on
  a review."). A question back with diagrams names its version ("Name the version the notes and
  diagrams are on."). An edit, a changed line of a diagram's source with its `positions` left out,
  makes a request for changes or a question back say something, as their refusals now say ("Say what
  to change: a comment, a note, a reply on a note, or an edit to a diagram.", and `ASK_SOMETHING`,
  "Say what to ask: words, a note, a reply on a note, or an edit to a diagram."); boxes only moved
  are not one, and an approval may carry them. `neededFor` answers `"decide"` for a question back
  with diagrams, so a sharee who may only ask back is refused it with 403 `ask.denied`. A reply with
  diagrams is held to 256 KiB as any reply is.
- The contract exports what a diagram's text gives a front end, with no Mermaid in it:
  `diagramPositions` (the front matter's `positions`, in the one form the canvas writes),
  `withoutPositions`, `diagramPositionsLines` (the lines `withoutPositions` takes out, numbered as an
  editor numbers them, so an inbox hides only what the agent doesn't read), `isDiagramPositionLine`
  and `isDiagramSidesLine` (a box's position and a line's sides, in the forms the inbox writes), `lineDiff` (a line diff, its hunks numbered on each side), `diagramEdits` (the
  hunks, the count of edits and the boxes moved, as the core tells them) and `diagramText` (the
  changes as the agent reads them); and `MAX_ASK_BYTES` and `bytesOf`, which `checkReplySize`
  measures with, so an inbox measures a reply as the core does. The client re-exports each by name,
  with their types.
- A note on a diagram may name lines of its source (`Anchor.lines`, `LineRange`'s doc), or a node by
  its id, counted in the source the reply carries for that diagram when it edits it, so a note may be
  on what the edits added, and otherwise in the version's (`anchorProblem(block, anchor, edited?)`).
- The agent is told each edited diagram after the note lines: `Diagram N:` and its edits as a `diff`,
  each hunk headed `@@ line L @@` in the edited source, the `positions` lines left out, boxes moved as
  `Moved: a, b.`, and past 40 changed lines `57 lines changed; the whole source is below.`; then its
  whole source as they left it, with where they put each box under positions where it has them (a
  sequence, a gantt or a chart has none, and nothing told of it names boxes or positions); then the
  next round owed, the positions of those that have them kept. The header counts edits, one per
  changed statement, a line moved (removed in one place, added unchanged in another) one, as the
  inbox counts them. A diagram only laid out reads
  "Diagram 1: laid out only. Nothing it says changed. Keep its positions when you send it again.",
  and when it is the review's one diagram it is "the diagram" in every line of the message. A note
  on a node the edits added reads `n1 on diagram 1, node "alert_on_call", which they added: …`, and
  one on lines quotes them from the source they count in. `read_ask` counts a turn's edits ("They
  asked for changes on round 1, with 2 edits."), and ends with each diagram as they left it while
  the next round is owed and after an approval with edits; a search's line says `approved with 2
  edits`.
- Revision 4's `AgentRead` gains `working?: WorkingDiagram[]`, and the contract `WorkingDiagram
  { block, rev, source }`: a review's diagrams as people are editing them in its thread's room,
  before a reply carries them. While it is the person's move on a review with a diagram, `read_ask`
  reads them from the room, only while the room is live, so a read never makes one: each Mermaid
  diagram of the version read whose working source, past the room's revision 0 and not emptied,
  differs byte for byte from what the person last sent of it on that version (a question back's
  `diagrams`), or else from the version's. It tells them after the thread and the notes, as "Being
  edited now, not sent yet: diagram 1 at rev 4, 2 edits:" with the diff, the source and "Their reply
  carries the diagram as they send it.", owing nothing, and carries them over HTTP as `working`,
  beside `ask` and `message`; an MCP client is answered the text alone. The core's `AskRead` carries
  `working?`, and a person's store answers `workingOf(askId, version)` to its owner. A room that
  can't say what it holds leaves `working` out, and `read_ask` answers all the same, logged as
  `core.room_unmoved`, whose doc now says so.
- `diagrams` is rolled back by rolling forward: an edge rolled back past it, while cores serve it,
  answers 500 to every read of a thread holding one. An edge before `working` builds `read_ask`'s body
  by name and drops it, and no room exists until an edge with the room route does
  (`docs/versioned-messages.md`). Revision 4's examples gain a review of a diagram at round 2, after a
  request for changes with edits and a note on a node it added, with what the agent was told of it
  and an `AgentRead` with `working`.

### The ask-events port

- Every change to an ask goes out through one port its host gives the people's stores: a deployment
  exports `withAskEvents(provide)` as `Person`, where `provide(env)` is a layer serving `AskEvents`
  (`publish(changes)`, failing `AskEventsUnavailable` for "not now"). `@loopbacktools/server/core`
  exports `AskEvents`, `AskEventsUnavailable`, `ChangeDraft` and `withAskEvents`. A host that gives
  none has nothing written; the workspace's store takes none. The core holds no queue, stream or
  pipeline binding.
- Revision 4 adds `AskChange`, which a reader of a newer type decodes to `UnknownChange`, keeping
  what every change carries: `opened`, `revised`, `replied`, `asked_back`, `answered`, `shared`,
  `unshared` and `closed`, each with its own `id`, `at`, `workspace`, `person`, `askId` and `actor`.
  Every new ask an agent or a hook opens is `opened`, and nothing else is; the agent's move is
  `answered`, and `revised` too with the ask as it now shows when it made a new version; a reply is
  `asked_back` for a question back and `replied` otherwise, then `closed` when it closes the ask; a
  close by the agent or the hooks job is `closed` with its reason; a share names the principals it
  added and dropped. An `opened` or `revised` ask carries its thread empty. Marks, follows, waits,
  deliveries, cancels, uploads, rejoins and retries are no change.
- Each `shared` and `unshared` carries the ask's whole audience as it now stands, workspace, groups,
  people and `canDecide`, which is the truth from then on, and names only the principals that
  moved. A change to `canDecide` alone is `shared` with no principals, so the record learns who may
  decide; an audience set as it was records nothing.
- A person's store writes each change to its outbox (migration `0020_outbox`, one row a change) in
  the change's own transaction, so a move refused, or one that writes nothing, records nothing.
  Its alarm's outbox job hands the outbox to the port in `seq` order, in batches of at most a
  hundred changes and 1 MiB (`firstBatch`), reading no more than a batch can take, and deletes each
  batch the port takes. A refused batch stays, and is handed over again 10 s on, doubling to five
  minutes; a change made meanwhile waits for that retry instead of trying the port again at once.
- A person's reply is held to 256 KiB as an ask is: the reply as JSON, its comment, its answers and
  their words, its notes and their words together. One past it is refused with 422
  `reply.too_large`, naming its size, before anything is written, through the inbox and through the
  workspace's store for a sharee alike. So no change the port is
  handed is larger than about twice an ask. An agent's content was bounded already: what it opens,
  each move's new version with its message and notes, and a close's reason.
- `GROWABLE` in the contract's generator names the revision each growable union starts from
  (`since`), and each revision's schemas import only the unknown members their unions end in.
- The relay and the outbox share one back-off (`retryAfter`, in `domain/batches.ts`) and one
  measure of a batch's bytes (`bytesOf`, in `@loopbacktools/contract`'s `sizes.ts`, beside
  `MAX_ASK_BYTES`), which the inbox measures a reply with too.
- A diagram's diff (`lineDiff`, `diagramEdits`) takes the lines both sources share first and last
  off before it searches, and past 1,000 changed lines gives one hunk. Where lines repeat it can
  choose a different minimal diff than before, so `count` can differ from earlier builds on such
  edits (`p, x` to `x, x` is now one change, where it was two).
- Every change carries `seq`, where it falls in the order its store made changes in: from 1, never
  used twice, so a reader orders the changes to one ask, those one move made at one `at` among
  them, however often a batch is handed over. The outbox keeps the last change the port took as
  its first row, so its numbers carry on once it is handed over, at the same rows written; its
  migration (`0020_outbox`, changed in place, never deployed) writes the row that holds that place
  before the port takes any. Erasing a store starts its numbers again.
- A change sets the store's alarm for its outbox rows and its relay row in its own transaction, as
  its last write (`Host.arm`), where it was set once the change had committed: the alarm is a row of
  the store's SQLite database, so it commits with the rows it is for. A store reset by a deploy as a
  change commits wakes and hands the change over, where the rows used to wait for whatever next set
  its alarm. A change still sets the alarm at most once, and only ever sooner. A hook's ask sets the
  alarm for its expiry, an hour on, in the transaction that opens it, so a store with no outbox,
  reset as it commits, still closes it. A transaction that fails takes back the alarm it set, and
  the store then reads its alarm afresh, rather than trust the time it last set.

### Addresses

- Event tickets and upload addresses carry the workspace: `<workspace>.<the core's ticket>` and
  `/api/v1/uploads/<workspace>/<storeRef>/<token>`, where `storeRef` is the ref of the person's store
  that issued the upload. The contract's path parameter is `storeRef`, where it was `spaceId`, said
  to be the core's id for the space; `CoreRpc`'s `Uploads_store` takes `storeRef`, and
  `IssuedUpload` and `/edge`'s `uploadPath` carry it, each where it was `spaceId`.

### The agent's tools

- An agent's operations answer 200 as `text/plain` beside `AgentReply`: an MCP tool's result for a
  reply is one block of text (a header line naming the ask and its id, only what is new, and one
  `Next:` line when a move is owed), and over HTTP `AgentReply`'s `message` is the same text. A
  completed task holds the same text as the blocking call.
- New asks and uploads get short ids: eight characters of lowercase base32, unique within the store
  that holds them.
- `packages/contract/test/tools.r4.json` holds the tool list as reviewed, and
  `packages/server/test/edge/instructions.r4.txt` the server's instructions. The edge serves exactly
  them to every caller, refused or not, the list under a byte budget.
- `ask_question` takes `questions`, one to six, each with an optional `header`, `options`,
  `multiSelect` and `recommended` (AskUserQuestion's names), and an optional `blocking`. A choice may
  show a picture (`image`, an uploadId). `QuestionPrompt` is `{ questions, context? }`.
- Every ask carries `version`, from 1, and `blocking` when the agent gave it. `Answered` is
  `{ version, answers, comment? }`, one `QuestionAnswer` (`{ question, selected, text? }`, named by
  header or number) for every question; an answer to another version is refused with 409
  `ask.changed`. `questionKey` in the contract names a question as answers do.
- `project`'s description on every opening tool is one line.
- `update_ask` replaces `answer_follow_up`: the agent's own next move on an ask it opened
  (`PUT /api/v1/agent/moves`, `UpdateAskInput`). On its own move, after the person asked something
  back, it answers in `message` and hands the move back, and its reply comes as an opening's does,
  waited on or as a task. On the person's move it changes the ask (a question's `questions` and
  `context`, a review's `title`, `summary` and `content`, and `blocking`, which `""` clears) and
  answers at once, in one line: their reply still reaches the task or call waiting on the ask. A change
  to what an ask shows makes its next version; the move's thread entry keeps the version it
  replaced, in `replaced`, so an answer to it is refused with 409 `ask.changed` and can still be
  read; that version is at least 1, as an ask's is, in each kind of `Revised`. A field for another
  kind of ask is refused, naming the kinds it is for, and so is a move that changes nothing and says
  nothing. A retried move rejoins the move it repeats while no reply to it has reached the agent: it
  records nothing, and takes the person's reply to the move, even one that closed the ask.
- `close_ask` (`PUT /api/v1/agent/closes`, `{ askId, reason }`) closes an ask the agent opened, with
  the reason in its thread as `closed`. A task or call following the ask completes with "You closed
  it.", and `AgentReply.reply` is `null`.
- `AgentEntry`'s `answer` is `message`, and the entry carries `replaced` and `closed`.
- `CoreRpc` gains `updateAsk(caller, input, wait?)` and `closeAsk(caller, input)`, and loses
  `answerFollowUp`. `AskOutcome` gains `done`, a move that brings no reply, with what it did in
  words, and `Replied.reply` is `null` for a close.
- A review goes round after round, each version a round. `changes_requested` hands the move to the
  agent (`awaiting_agent`), and its `update_ask` sends the next round. `request_review` and
  `ReviewAsk` lose `revises`, `request_review` takes `blocking`, and the mode `"continue"` only
  rejoins: a review's next round is no new ask.
- `Approved` is `{ version, comment?, notes? }` and `ChangesRequested` `{ version, comment?, notes?,
  replies? }`, at least one of the last three. A verdict on another version is refused with 409
  `ask.changed`. A `NewNote` is `{ on: Anchor, text }`; an `Anchor` names a block, counting from 1,
  and a `quote` of its text as shown, `lines` (`{ start, end, side? }`), a `region` (an image's
  region or a diagram's node), a `point` (`{ x, y }`, fractions) or a `time`. Each is checked against
  the block in the version the verdict names; a quote is matched against the text as rendered, so
  bold and linked words fit. A `NoteReply` is `{ note, text?, resolved? }`.
- Notes are numbered `n1`, `n2`, … in the order they arrive, and where each stands (with the agent,
  with the person, or done) is folded from the thread by `foldNotes` in the contract, never stored.
  `update_ask` takes `notes`, a `NoteMove` (`done` or a `reply`) for each; on its own move after a
  request for changes, every note with the agent needs one. `AgentEntry` keeps them as `notes`.
- Blocks: markdown takes `filename`, code `startLine`, an image `width`, `height` and up to 200
  `regions` (`{ id, label, x, y, width, height }`, ids unique, within the image), and there are
  `video` (`uploadId`, `caption?`) and `diagram` (`syntax: mermaid | dot`, `source`, `caption?`)
  blocks. An image block must show an image upload and a video block a video. Regions are measured
  in the block's `width` and `height`, so an image gives both or neither, and regions without both
  are refused with 422.
- Any ask may be dismissed whoever's move it is.
- What the agent is told of a verdict names its round and only what is new: each new note where it
  is, as the agent would cite it, and each reply on a note already made, then the move owed.
- Briefings are gone: notes on a review replace them. `send_briefing` and `answer_briefing` (and
  their routes, `/agent/briefings` and `/agent/briefing-answers`), `CoreRpc`'s `sendBriefing` and
  `answerBriefing`, the `briefing` kind of ask, the `responded` reply, the briefing models, and
  `AgentEntry`'s `point`, `points` and `content` are removed, and so are `foldBriefing`,
  `numberBriefing`, `respondedProblem`, `answersProblem`, `answerEntries`, `findPoint`,
  `MAX_TOP_POINTS` and `MAX_POINT_DEPTH` from the contract and the client. `AskOutcome`'s refusals
  lose `ask.human_turn`, which only an early answer on a briefing met.
- A verdict's replies are folded after its new notes, so a reply may resolve a note the same verdict
  made.
- The tool list's byte budget is 18,000, down from 33,000: the list weighs 15,777 bytes without the
  briefing tools.
- `request_action` (`PUT /api/v1/agent/actions`, `ActionInput`: `title`, `steps?`, `blocking?`,
  `project`) asks the person to do something only they can, outside the inbox. It opens an `action`
  ask (`ActionAsk`, its prompt `ActionPrompt { title, steps? }`), and its reply comes as the other
  opening tools' do: waited on, or followed as a task. A refusal of new asks refuses a new one, and
  lets one that rejoins its ask through.
- The person answers an action `Done { version, note? }`, which closes it, or
  `CantDo { version, reason }`, which hands the move to the agent. Both name the version they are
  on, and one on another version is refused with 409 `ask.changed`; a `cant_do` without words in
  its `reason` is refused with 422, as are `done` and `cant_do` on any other kind of ask.
- After a can't the agent's `update_ask` gives another way, in new `steps` or a new `title` (the
  action's next version) or in `message`, and hands the move back; or `close_ask` closes it. A move
  that gives none of them is refused. `update_ask` takes `steps` for an action, and `title` and
  `blocking` for one as for a review. `Revised` gains `RevisedAction`.
- What the agent is told: `Done: action "T" (id).`, with `They wrote: "…".` after it when their
  note says something; and `Can't: action "T" (id). They wrote: "…".` with
  `Next: update_ask (askId "id") with another way, or close_ask.`
- `CoreRpc` gains `requestAction(caller, input, client, wait, mode)`, its arguments required in
  position as `askQuestion`'s are.
- The tool list weighs 17,138 bytes with `request_action`, and its budget is 19,000.
- `send_update` (`PUT /api/v1/agent/updates`, `UpdateInput`: `title`, `body?`, `content?`,
  `project`) tells the person something that needs no answer. It opens an `update` ask
  (`UpdateAsk`, its prompt `UpdatePrompt { title, body?, content? }`) and answers a client without
  Tasks at once: on MCP with `Sent: update "T" (id).` alone, and over HTTP with `AgentReply`, its
  `reply` null and that line its `message`. A client with Tasks is answered with a task (below). A
  retried call rejoins the update it sent while it's unread, for an hour after it was sent; the same
  update sent again once the first is read or closed is news, and opens a new one, but for a client
  with Tasks, which rejoins one read since while the reading has reached no task of its, as when
  its first answer was lost. A refusal of new asks refuses a new one, and lets one that rejoins its
  update through.
- The person reads an update (the inbox's Got it) with `Read { outcome: "read", version }`, which
  closes it, on the person's move or, after a question back, on the agent's, and may dismiss it. A
  read names the version read, as every verdict does, and one on a version the agent has since
  changed is refused with 409 `ask.changed`. `read` on any other kind of ask is refused with 422,
  and so is any reply but a read, a question back or a dismissal on an update.
- While it's unread the agent's `update_ask` changes it in place, its `title`, `body` or `content`
  making its next version, still the person's to read, answered at once with
  `Changed update "T" (id), now version N. Still theirs to read: what they reply reaches the task or call waiting on this update, if there is one.`
  Once the person has read or dismissed it, it is closed, and a change is refused with 409
  `ask.closed` and `They've read that update. Send news in a new send_update.` One the agent closed
  itself is refused as any closed ask is. `update_ask` takes `body` for an update, and `title` and
  `content` for one as for a review; `blocking` isn't for updates. `Revised` gains `RevisedUpdate`.
- `CoreRpc` gains `sendUpdate(caller, input, client, wait, mode)`, its arguments required in
  position as the openings' are. Nothing comes back, so given a wait it answers `done` at once,
  naming the update it sent or rejoined. Given no wait, it answers `started`.
- The tool list weighs 21,444 bytes with `send_update`, and its budget is 24,000.
- The person may ask back on an update (`follow_up`), which hands it to the agent: its `update_ask`
  answers in `message`, with a new `body` as the next version if it likes, and hands the update back
  to be read, as an answer on any kind does; one with no message is refused, "Answer what they asked
  in message.". A read or a dismissal while the agent owes that answer closes the update and settles
  it: the answer is refused as on a read update. `send_update` answers a client that declares the
  Tasks extension with a task, `send_update:<askId>:<turn>`, which completes with the person's first
  reply on the update, in the words any reply has: `Read: update "T" (id).`, their question with
  `Next: update_ask (askId "id") with your answer in message. You can change the body in the same call.`,
  the dismissal, or "You closed it.". A client without Tasks is answered at once, as before.
  `send_update`'s description ends "Nothing comes back unless they ask you something about it.",
  `request_action`'s `steps` says a message to pass on goes in a `>` quote, which the inbox gives a
  Copy button, and `send_update`'s `body` that a live checklist's short detail after " · " sits at
  the item's right. The tool list weighs 24,543 bytes, within its budget of 26,000.
- Each person snoozes and archives asks in their own inbox. `POST /api/v1/asks/{id}/snooze`
  (`Snooze { until }`, a time in the future) snoozes an open ask, and `DELETE` wakes it; the inbox
  hides it until then, and the agent still waits. `POST /api/v1/asks/{id}/archive` archives a closed
  ask, and `DELETE` unarchives it; it is left out of the inbox's closed asks, the snapshot's and
  every page of `GET /api/v1/asks` after, and can still be read. A page reads on past the asks its
  reader archived, but examines at most four pages' rows: past them it comes back short, its cursor
  at the last row it examined, so what a page reads never grows with what the reader archived. Each takes the ask's `owner` as a
  reply does. A snooze is refused on a closed ask with 409 `ask.closed` and for a time that isn't in the
  future with 422 `snooze.invalid`, and an archive on an open ask with 409 `ask.open` ("Only a closed
  ask can be archived."). Waking an ask not snoozed and unarchiving one not archived answer the ask
  as it is, and archiving one again keeps the first time.
- They belong to the person, not the ask: on a shared ask, one person's snooze or archive never
  hides it from another. Every read of an ask carries the reader's own `snoozedUntil` and
  `archivedAt`, each left out when unset: the snapshot, a read, history, and every `ask.opened` and
  `ask.updated` frame, each inbox's socket hearing the ask as its own person reads it. A snooze
  shows only while the ask is open. A change to a person's marks is heard by their own sockets
  alone.
- `CoreRpc` gains `Asks_snooze`, `Asks_wake`, `Asks_archive` and `Asks_unarchive`, and
  `operationsOf` hands them on. An inbox's socket's person is who its event ticket was issued to,
  never whom the upgrade's headers name. A person's marks on their own asks are kept in the store that
  holds the ask; a sharee's on another person's ask in the workspace's store ("An ask's audience").
- Spaces gain migration `0014_marks`: the table `marks`, keyed by person and ask.
- The client gains `snooze(ref, until)`, `wake(ref)`, `archive(ref)` and `unarchive(ref)`, each
  naming the ask by its owner and id as `reply` does. The inbox
  leaves an archived ask out of `recent`, from the pages `more` loaded as from the feeds, shows it
  again once unarchived, and keeps `recent` most recently closed first. `more`
  asks for pages of fifty, and asks on while a page comes back short with more to come, until a
  page's worth has come. An ask of a
  kind the client doesn't know keeps the reader's `snoozedUntil` and `archivedAt`.
- Search. `search_asks` (`GET /api/v1/agent/asks`: `query?`, `project?`, `open?`, `limit` 1 to 50,
  10 when not given) looks up what the person already said, and what is still open. `query` is split
  into words where the index's `unicode61` tokenizer splits them, at anything that isn't a letter, a
  number or a combining mark, so `orange,overall`, `NEAR(orange)` and `plan.ts:42` each look for the
  words they hold; a query of punctuation alone finds nothing. Each word is matched as a word, never
  read as FTS5 syntax, in what each ask shows (its title, questions, choices, context, markdown,
  captions, steps and body) and every reply, note and agent message in its thread; an open ask's
  turns are found from its close on. An ask matching any of the words is found, so a question in
  plain words finds the asks closest to it: the best matches come first, ranked by bm25, a tie
  newest first. With no words, the newest come first, by when each last changed, which for a closed
  ask is when it closed. On MCP it answers one line per ask, such as
  `k3fq2lab · review · loopback · 17 Nov · "Billing copy": approved`, an open one saying whose move
  it is; over HTTP `AgentSearch { asks, message }`. A `limit` past 50, or a `query` past 500
  characters, is refused by the validator: 400 `request.invalid` over HTTP, an input validation
  error on MCP.
- `read_ask` (`GET /api/v1/agent/asks/{askId}`) reads one ask in full: a header with its kind,
  project, version, dates, what it came to or whose move it is and what blocks the agent; what it
  shows, block by block (markdown as written, code and diffs fenced, images and video as their
  caption and their regions' labels, diagrams as their source); its thread, one line per turn; a
  review's open notes in full and the ids of those settled, or once it is closed every note in full
  under `Notes:`, with no move, an approval's included; and the `Next:` move when it is the
  agent's. On MCP it answers that text; over HTTP `AgentRead { ask, message }`. An ask the space
  doesn't hold is 404 `not_found`. Neither tool opens an ask, so a refusal of new asks lets both
  through.
- `GET /api/v1/asks` with `query` or `project` is the same search, for the inbox, of the caller's
  own store: every ask carries the caller's own marks, archived asks among them. Without `open` it
  lists open asks and closed ones. A search by words comes in one page, with no `nextBefore`; one
  without words reads `before` as the moment its cursor names, and its `nextBefore` is `<ms>_`. Its
  `query` is at most 500 characters too. Without either, `GET /api/v1/asks` pages through the
  inbox's lists as before. The client's `history` is `list({ query, project, open, before, limit })`.
- `CoreRpc` gains `searchAsks(caller, input)` and `readAsk(caller, { askId })`, and `Asks_list`
  takes the search's fields. A person's store gains the `search` operation; the workspace's has none.
- Spaces gain migration `0015_ask_text`: `ask_text`, an FTS5 table (`content=''`,
  `contentless_delete=1`, `tokenize='porter unicode61'`) of one row per ask, keyed by the ask's
  rowid, which keeps no text of its own. The row is written when the ask opens, when what it shows
  changes, and when it closes, and at no other turn. The migration indexes every ask a person's store
  already holds. The workspace's store, which nothing searches, keeps the table empty: a reply that
  closes one of its asks writes no row, and it runs no backfill, which stays owed there. It also
  adds `asks_by_changed`, an index on `COALESCE(closed_at, updated_at)`, so a list without words
  reads about a page of rows, not every ask: a page of 10 among 200 asks read 11 rows,
  where reading closed and open asks apart had read 500. The search index and `asks_by_changed`
  each add rows to what an ask writes: see the row counts in `test/core/budget.test.ts`.
- The tool list weighs 22,782 bytes with `search_asks` and `read_ask`, and its budget is 26,000.
- Only the person answers. `POST /api/v1/asks/{id}/reply`, `POST` and `DELETE
  /api/v1/asks/{id}/snooze`, and `POST` and `DELETE /api/v1/asks/{id}/archive` may answer 403
  (`Forbidden`, a `Problem`): an agent's credential is refused them with `reply.not_a_person`
  ("Only the person can answer an ask: this credential is an agent's."), so an agent can't approve
  its own plan or permission. It may still read the snapshot and the asks, take an event ticket,
  read files, and call every agent tool.
- Every agent tool answers MCP in text. A refusal (404, 409 or 422) is its message alone, as a tool
  error, where it was `{ code, message }` as JSON text; `open_inbox` answers its address as one
  line, and no longer publishes an output schema, so no tool does. Over HTTP both stay JSON. The
  contract declares each as `text/plain` beside `application/json`: `RefusalText` in the unions
  `AgentNotFound`, `AgentConflict` and `AgentUnprocessable`, and `AgentText` in `InboxAnswer`.
- The server's instructions say only what spans the tools: what Loopback is, that a reply arrives
  when the person gives it (as a task's result where the client runs tasks), that every move after
  it is `update_ask`, and the rule for `project`. When to use each tool is in its description alone.
  They hold no date or count, which a test checks.
- Each tool's description is a pointer: what it is for, one trigger for each case, and what comes
  back. What tells an agent how to fill a field moved into that field's description (`questions`,
  `options`, `blocking`, a review's `content`, the image and video blocks, a note's move), and
  repeats of the instructions or of another tool's description are gone. `request_review` names
  both of its cases ("show me", "run it by me") and says it is instead of pasting the work in the
  reply; changing an update is its own trigger in `update_ask`; and `recommended` asks for one
  whenever the agent leans one way. The list weighs 21,724 bytes, down from 22,782, under the same
  budget. `docs/agent-tools.md` gives every description word for word, and
  `packages/contract/test/descriptions.test.ts` holds it to the list.
- A move on the person's move says where their reply goes for either kind of client: "Still their
  move: their reply reaches the task or call waiting on this ask. If that call's wait ran out, make
  it again with its original arguments." On a hook's ask, whose decision reaches the agent only
  through the hook's call, it says "Still their move: call ExitPlanMode again for their decision."
  for a plan, and "Still their move: make the same tool call again for their decision." for a
  permission.
- Plan mode and permission prompts in the inbox, through two tools the Loopback plugin's `mcp_tool`
  hooks call (the plugin sets their timeout to 3,600 seconds). `review_plan`
  (`PUT /api/v1/agent/plans`, `PlanReviewInput { plan, planFile, session, project }`) puts the plan
  ExitPlanMode would leave with to the person as a review marked `plan` (`ReviewAsk.plan`, `false` on
  every other review, older ones included), titled by its first heading, its one markdown block
  named by the plan file, in the project the last part of the call's `cwd` names. A session's plan reviews are one thread:
  the same plan rejoins the review, and a changed one is its next round, which after a request for
  changes marks every note with the agent done, once a call was handed the request. While no call
  has been, a changed plan rejoins the review too, and its call is handed the request first, so a
  round never settles notes, or passes a comment, the agent never saw. `ask_permission`
  (`PUT /api/v1/agent/permissions`, `PermissionInput { tool, input, session, cwd }`,
  `input` the tool's input as JSON) puts a tool call to them as a question offering Allow and Deny,
  worded by the server from the input (`Run "pnpm test"?`, `Edit src/x.ts?`; a long subject keeps
  its end and says how much was cut), with every field of the input in its context, uncut, and keyed
  so the same call again rejoins it. An Allow is good for that call alone: once delivered, the same
  call opens a new ask.
- Each answers `text/plain` on both surfaces: Claude Code's PermissionRequest decision as JSON, or
  nothing for no decision. An approval is allow, with `updatedInput` the approved plan and, as
  `planFilePath`, the file the waiting call names, their comment and notes under "## Notes from
  review", and `updatedPermissions` setting the mode they chose. The file is the call's own, never
  the one a round of the review names: a `review_plan` call of the agent's own, in the same
  session, sends a round naming any file it likes, and an approval used to hand that file to the
  hook waiting on the plan, for Claude Code to write the plan to. A request for changes, and a
  question asked back, are deny, with what the agent is told as the message; a plan's says to
  revise it, or to answer with `update_ask`, and call ExitPlanMode again. Allow is allow; Deny, or
  words without Allow, is deny with their words. A wait with no reply is deny, saying calling again
  keeps waiting. A dismissal is no decision, and so is an agent's close of a permission prompt; its
  close of a plan's review is deny. Neither is ever a task, and both always block, waited on as an
  opening is.
- `ask_permission` takes `event` (`PermissionEvent`: `PermissionRequest`, the default, or
  `PreToolUse`), the hook event it is called from, and answers in that event's shape. From
  PreToolUse, Allow is `permissionDecision: "allow"`; Deny, words without Allow and a question
  asked back are `deny` with what the agent is told as `permissionDecisionReason`; and no decision
  (dismissed, closed by an agent, expired, closed by the terminal, or no reply within the wait) is
  `ask`, "Loopback gave no decision, so Claude Code asks here.", so Claude Code's own prompt shows
  and auto mode's classifier never decides it; the prompt left open closes as the terminal's at the
  turn's end, as one PermissionRequest put does. PermissionRequest's no decision is still nothing,
  and its wait with no reply still deny. The event is no part of the prompt's key: the same call from PreToolUse, then from
  PermissionRequest, rejoins the one ask, and the decision a call on PreToolUse took is handed back
  once, within two seconds, to the call on PermissionRequest for the same tool call, as an `ask` rule
  or plan mode has Claude Code still show its own prompt after PreToolUse's allow, so the person is
  asked once. `PermissionRequest`, the tool call a permission prompt carries
  (`QuestionAsk.permission`), gains `event`: the event that put it to the person, `PreToolUse` while
  no prompt of Claude Code's shows in the terminal, `PermissionRequest` once one does, and absent
  where the call named none, as every call of an edge older than it does, which refuses to answer with
  an ask that has it. `permission_denied`'s input takes no `event`.
- From PreToolUse, `ask_permission` puts a Bash call to the person only when its command is
  outward: one of `OUTWARD_COMMANDS` (`@loopbacktools/server/edge`), sixteen families (`git push`;
  `op read`, `item`, `run`; `node scripts/deploy.ts`; `wrangler deploy` and `wrangler secret`, bare,
  through `npx` and through `pnpm`; `npm publish`, `pnpm publish`; `gh pr create`, `gh pr merge`,
  `gh release create`), matched shell-aware (`outwardCommand`, `outwardCall`): every command of the
  line, past assignments, wrappers and a program's options, by the program's name, inside `bash -c`,
  as whole words. Any other call from PreToolUse is answered no opinion, empty, at the edge, before
  any core, store, meter or line hears of it: its command is never stored, logged or counted. A call
  from PermissionRequest asks for any tool, as before.
- From PreToolUse, `ask_permission` answers at once, never waiting for the person, so the plugin's
  hook can run at a timeout of seconds. It opens the prompt, or rejoins it, and before the person
  decides answers `deny`, the hand-off: "This command reaches outside the machine, so Loopback put
  it to the person (ask `<id>`). Wait for their answer with Loopback's read_ask tool, askId
  "`<id>`": it answers when they decide. Then make the same call again." The same call made again
  takes their decision: Allow once, as `allow`; Deny, with their words, the same to every identical
  call until it runs out or the turn ends; a dismissal as `ask`. Two identical calls at once take one
  Allow between them: the other is put to the person afresh. A decision is good for ten minutes from
  the reply (`DECISION_WINDOW_MS`): one older is voided, and the call is asked afresh. The prompt's
  key is the call's input exactly as the hook passed it, as before, so an Allow given for one command
  is never taken by another written almost as it is. A prompt the agent never makes the call again on
  closes when its turn ends, as every hook's prompt does. From PermissionRequest, a call that rejoins
  a prompt already decided, as one handed back after PreToolUse's Allow is, takes the decision the
  same way, in one transaction: of two such calls at once, one is handed the Allow and the other is
  put to the person afresh, where both were handed it.
- A caller refused new asks, as a plan's limit refuses one, still has `ask_permission` from
  PreToolUse matched for every command: one that isn't outward is answered no opinion and reaches
  no core, as for any caller, so `git status` runs at once. An outward one rejoins a prompt put to
  the person before the refusal and takes its decision, and one that would open a new prompt opens
  nothing and is answered `ask`, the refusal's `message` as its reason, so Claude Code's own prompt
  decides, never its check nor auto mode's classifier, where it was answered no decision. The
  `Admit` port's `Refusal.kind` says so. `AgentCaller` gains `refusedNewAsksWith`, the refusal's
  words beside `refuseNewAsk`.
- `read_ask` on a permission prompt a hook put to the person, still theirs to decide, waits for their
  decision, as long as the call's wait allows, and then reads it; a client with Tasks follows it as
  a task (`TASK_OPERATIONS` gains `read_ask`; `ASKING_OPERATIONS` doesn't, as it asks nothing
  itself). Neither takes the decision: it stays for the hook's call made again. Every other read
  answers at once, as before. The tools' listing is unchanged. Once the person dismisses the prompt,
  which means they will answer it in the terminal, the read ends "They dismissed it to answer it in
  the terminal instead. Next: make the same call again, and Claude Code asks them there.", and the
  task completes "Dismissed: question "…" (…), to answer it in the terminal instead. Next: …", where
  the agent used to read only that they dismissed it, and stopped; the call made again is answered
  `ask`, so Claude Code's own prompt puts it to them. A dismissal of any other ask reads as before.
- `Approved` takes `mode`: `PermissionMode`, `default`, `acceptEdits` or `auto`, for a plan only
  (422 on any other review). Each is set for the session, `default` included: left unset, the
  session goes back to the mode it had before plan mode, which may be `acceptEdits` or bypass. An
  approval that chooses no mode sets none. `dontAsk` and `bypassPermissions` are never offered.
- What a hook's ask shows is the hook's: an agent's `update_ask` on one takes only `message`, and a
  plan's `notes`, and is refused with 422 for anything else. One that hands a hook's ask back to the
  person answers at once, `Sent your answer on … Next: call ExitPlanMode again for their decision.`
  (or "make the same call again"), since the decision reaches Claude Code only through the hook.
- A hook's ask that nothing has waited on for an hour is closed by the store's alarm, as the agent's
  close, "Expired: nothing waited on it for an hour.", which is never an allow: Claude Code ignores a
  hook's late answer once its own prompt has decided. Until then, a late Allow on a permission prompt
  reaches the next identical call in the same turn, as a retry would, and nothing after the turn's
  end (see `terminal_answered`); once it has expired, it reaches nothing. It
  is the alarm's `hooks` job, beside `follows`, and an agent's waiting on a hook's ask is written
  down every minute, not every ten. One that comes due while an agent waits on it is noted as waited
  on then and put off an hour, so the alarm stays set while any hook's ask is open, even past a
  restart that lost a wait without closing it. A job may now say when it is next due without
  running (`AlarmJob.next`): the alarm asks it once, so an alarm no job needs is deleted.
- A hook's ask closes once Claude Code's own prompt has answered it, through a third hook tool,
  `terminal_answered` (`PUT /api/v1/agent/terminal`, `TerminalAnsweredInput { event, session,
  agent?, plan? }`). Nothing goes to Loopback beyond what the person is asked about, and no tool call
  waits on it:
  - `"plan"`, from PostToolUse on ExitPlanMode with `${tool_response.plan}`: the open plan review of
    that agent and session showing that plan closes at once, "Approved in the terminal.". A plan
    larger than any review can show closes nothing, reaching no store.
  - `"turn"`, from Stop: every hook's ask of the main agent's turn still open closes "Closed when the
    agent's turn ended.", never a subagent's.
  - `"subagent_turn"`, from SubagentStop, StopFailure and TeammateIdle: the same for the agent
    `agent` names. With no agent, or an empty one, it closes nothing, so a subagent's or a
    teammate's turn can never close the main agent's asks, whatever its payload says.
  - A turn ends its permission prompts for good, as a prompt is about one call, which ends with its
    turn: each still open closes, one that owes the agent a reply included, that reply voided with
    the close rather than marked delivered, and a reply no call took on one closed already, a late
    Allow say, is voided, recorded as never delivered (`entries.voided_at`, migration
    `0022_voided_replies`), which no reader hands over: no retry rejoins it, and no wait still open
    on it is handed it, so the same call in a later turn opens a new ask. So is one a named call
    took within the take-back window, which that call's cancel would otherwise hand back
    undelivered: a cancel never takes back a voided reply. Within the turn, a late Allow still
    reaches the next identical call.
  - A turn leaves a plan's review that owes its agent a reply no call has taken, such as a request
    for changes no call was handed, for the agent's next call: a review can span turns. It is
    decided inside the close's own transaction, so a request landing as the turn ends is never lost.
  - Each is the terminal's close, never an allow: a hook's call still waiting on it is answered with
    no decision, a plan's too, a late Allow in the inbox is refused as the ask is closed, and the same
    call again opens a new ask. One with nothing to close, or on an ask the person already answered,
    writes nothing. It answers nothing, at once, and refuses with 422 an input that doesn't fit its
    event. The hour's expiry stays for what the hooks never close.
- A close records who made it: `AgentEntry.origin` and `ClosedChange.origin`, a `CloseOrigin` of
  `agent` (`close_ask`), `expiry` (the hooks job, or the gone job for an ask whose agent has gone)
  or `terminal` (`terminal_answered`). The inbox, a plan hook's answer and the agent's own reading
  of a thread tell them apart by it, never by the reason's words: `close_ask` records `agent`
  whatever its reason says, and only the server records the other two.
- `review_plan` and `ask_permission` take `agent` (`${agent_id}`), and a hook's ask is keyed by the
  subagent it is from: its key begins with the agent's actor, the session and the subagent, which a
  turn's end closes by. An `agent` of `""`, as Claude Code passes the main agent's, is none. A
  permission prompt's key holds the tool, its input and the working directory (`cwd`) besides, so
  the same command run from another directory, which may act on other files, asks afresh.
- A close for the terminal is the expiry's move under another reason, and writes its rows, six
  without the ask-events port and seven with it; it sets the hooks job's time to the next hook's ask
  still open, so a hook's ask's life makes no more alarm calls than when it expires, one fewer with
  the port, as the alarm never wakes at the hour for it. A turn's end reads the open hooks' asks,
  through `asks_open_hooks`, and its own scope's asks by their keys (`asks_by_key`), with the
  threads of its closed prompts a call waited on within the hour; it writes a voided reply's entry
  alone, one row, and with nothing to close or void writes nothing and calls no alarm.
  `budget.test.ts` pins each.
- A refusal of new asks answers `review_plan`'s first round and `ask_permission` with no decision, so
  Claude Code's own prompt shows, and serves a later round of an open plan's review.
- A plan's next round is sent only on the review as the hook's call read it (`hookRound` compares
  whose move it is, the version it shows and the turn the thread ended with, and sets the round
  only on a match). If the person requests changes, comments or asks back while the call is sending
  it, the call rejoins the review as it stands and is handed what they sent: no 422 for notes or a
  question it didn't see, and no comment marked delivered unseen. Sent on the version they saw once
  the round is in, a verdict is refused with 409 `ask.changed` and given on the round, and a
  question asked back reaches the call waiting on it. A twin call's round that lands between the
  call's read of the review and its read of the thread moves the version, so the call rejoins that
  round rather than being refused with 422.
- Two identical calls made at once open one ask between them: `keepNew` makes the lookup a retry
  rejoins by, the same fingerprint, again in the write that keeps the new ask, and a call that
  finds its twin's ask there rejoins it, keeping nothing. So two `review_plan` calls with the same
  plan open one review, or send one round of a changed plan, and both take the same decision, as
  two `ask_permission` calls, or two of any opening tool, open one ask. A plan's review the call
  found decided and passed over is no twin's, so a changed plan still opens a new review after a
  decision.
- `CoreRpc` gains `reviewPlan(caller, input, client, wait, mode)` and
  `askPermission(caller, input, client, wait, mode)`, their wait required, and `Move` says which
  hook opened its ask. Their outcome's `message` is the hook's answer. It gains
  `terminalAnswered(caller, input)` too, answering `TerminalOutcome`: how many asks it closed, or the
  refusal.
- A refusal of an agent's call on MCP is JSON in the tool error's text, `AgentRefusal`: `v`, `code`,
  `message`, `retryAfter` (seconds, or `null`) and `next`, what the agent does now (`agentRefusal`,
  `refusalOf` and `nextFor`, in the contract). It was the message alone, and its code was dropped.
  Arguments a tool doesn't take, a core being updated and the server's own failures are answered so
  too, with `request.invalid`, `core.retry_later`, `server.not_configured` and `server.defect`. A
  deployment's `Refusal` takes `next`. HTTP answers are as they were.
- A hook's call is never a tool error: one that is refused, isn't taken or fails answers nothing.
- The plugin's calls take their version, `v`, and `PLUGIN_VERSIONS` is every one served; one that isn't
  is refused `plugin.version_unsupported`, with `supported`. A call without it is served as before.
  `terminal_answered` with it answers whether the caller's new asks are refused, and why.
- `open_inbox` is refused to a caller refused new asks, on both surfaces, as to one refused all: the
  plugin's mod calls it to learn whether asks are taken.
- `ask_permission` and `review_plan` take `promptId`, the plugin's id of one prompt: the same id is
  handed the same decision again for ten minutes or until the turn ends, so an answer lost on its way
  reaches its next try, and no other call is. Such a call waits at most 100 s, then answers
  `{"v":1,"waiting":true}`. One that is refused is told why, as an error.
- `permission_denied` is hidden from Claude (`HIDDEN_OPERATIONS`); `review_plan` and `ask_permission`
  are listed, as the plugin's mod calls them, and a refused call of any of the three is answered
  nothing (`QUIET_OPERATIONS`).
- A fourth hook tool, `permission_denied` (`PUT /api/v1/agent/denials`, `PermissionDeniedInput`:
  `PermissionInput`'s fields, its own `cwd` doc, and `reason`), tells the person of a tool call
  Claude Code's auto mode blocked, for the plugin's PermissionDenied hook, which calls it from the
  plugin's next release (0.6.1 calls `send_update` there): an update titled `Auto mode blocked: <tool>`, its body the
  call drawn as a permission prompt's context draws it, a file shown from `cwd`, then the reason, in
  the project `cwd` names. A call too large to show whole is never refused: it shows the most of it
  an ask holds, each part longer than that cut, never inside a character, and followed by
  `(cut at 256 KiB)`, its title and reason whole. Only a reason too large for an ask is refused. It
  is keyed as a permission prompt is, the reason with it, so the same block again while the update
  is unread rejoins it; it is no hook's ask, so neither a turn's end nor the hooks' hour closes it.
  It answers at once, never a task, `Sent: update "…" (…).` as text on either surface, and nothing
  to a caller refused new asks, opening nothing. `CoreRpc` gains
  `permissionDenied(caller, input, client, mode)`, and a person's store `denied`. No agent follows
  its update, so no one may ask back on it, its owner included: the update keeps the call it tells
  of (`hook_request`, its input cut to fit an ask), which marks it; its `permissions.askBack` is
  false for every reader, a question back is refused with 422 `reply.invalid` ("No agent hears
  replies on this update."), and no wait is noted on it, so a rejoin puts off no close.
  `@loopbacktools/contract`'s `Shareable` gains `unheard`, which `permissionsOf` reads: left out,
  an agent hears the ask, as before. A relayed ask's head carries it, and the workspace's store
  takes a head without it, as a person's store on older code sends during a deploy, as one an agent
  hears, where it refused the whole batch until both ran this code.
- Spaces gain migration `0016_hooks`: the column `hook` on asks (`plan` or `permission`), and
  `asks_open_hooks`, a partial index of the open hooks' asks by when an agent last waited on them,
  which the alarm reads. `0015_ask_text` no longer indexes the asks a space holds itself: it owes it,
  in `owed_backfills`, and the space writes it once every migration has run, reading the asks as the
  current code does. Inside the migration it read them through a store selecting columns a later
  migration adds, which a space from before them hasn't got.
- A permission prompt's question carries the tool call it is about, `QuestionAsk.permission`
  (`PermissionRequest { tool, input, cwd }`, the input as the hook passed it, whole), so the inbox
  can draw the command, the edit or the input it would allow beside the question the server words.
  An agent's own question, and a prompt opened before, carry none. Only the question is refused for
  its size, as before; the tool call rides with it only while the two together fit an ask, and past
  that the question opens without it, its context still showing the input whole. Spaces gain
  migration `0023_hook_request`, the column `hook_request` on asks, safe to run again.
- A note on lines of a diff of several files names the file they are in: `LineRange.file`, its path
  as the diff names it, where it is now or where it was for one deleted, and the lines are numbered
  as that file numbers them. A `file` on any block but a diff, or naming no file of its diff, is
  refused with 422 `reply.invalid`; left out, a diff's lines are numbered across the whole diff, as
  before. The agent is told the note's file (`n1 on src/b.ts:2 …`). `@loopbacktools/contract`
  exports `diffFiles` and `diffSide`, which read a diff a file at a time.
- The tool list weighs 25,483 bytes with the hooks' four tools, its field descriptions saying an
  image's regions need its width and height, and `read_ask`'s description saying it reads an ask's
  notes, not only its open ones, which a closed review shows in full. Its budget stays 26,000.

### The shared edge

- `createEdge` in `@loopbacktools/server/edge` serves the routes and the MCP tools. A deployment
  gives it ports: `gate`, `cores`, `budgets`, `inbox`, and optionally `admit` and `meter`.
- An inbox on another origin than the edge's can call `/api/v1/*` from a browser: the edge sends
  CORS headers for `new URL(inbox.home(origin)).origin` only, and answers its preflight.
- A core that is still behind the edge answers 503 `core.retry_later` with `Retry-After`.
- The public documents (`/api/v1/openapi.json`, `/llms.txt` and the protected resource metadata)
  carry `Cache-Control: public, max-age=300`. Every other response is `no-store`.
- `admit` turns a caller away with a structured `Refusal`. A route answers it at its status. On
  MCP the agent is still served `initialize`, `tools/list` and `tasks/*`, each tool call is
  answered with the refusal's message, and a 2025-era client's cancel of a call is still passed on
  to the core (see the shared edge's cancels below).
- A `Refusal` has a `kind`: `"all"`, which a refusal without one is, or `"new asks"`, which refuses
  only a call that would open a new ask, through `ask_question`, `request_review`,
  `request_action` or `send_update`, as tools or as their routes, and never answers them with a
  task. Those calls reach the core asked only to continue, so a blocking call that rejoins its ask
  still waits for and gets the reply; anything else opens nothing and is answered with the refusal,
  at its status on a route. A review's next round is `update_ask`, which no refusal of new asks
  stops, and so are another way to do an action and a change to an update. Every other tool,
  `tasks/*` and every other route are served, so a conversation already started carries on.
  A refusal of all serves the hooks that put a decision to the person, `review_plan` and
  `ask_permission`, as tools and as their routes (`/agent/plans`, `/agent/permissions`), as a
  refusal of new asks does: no decision, or `ask` with the refusal's words from PreToolUse for an
  outward command, where they used to answer the refusal as an error the hook showed in the
  terminal. The hooks that only tell, `permission_denied` and `terminal_answered` (and `/denials`
  and `/terminal`), are answered with nothing, storing nothing, and no core hears of them. Every
  other call keeps the refusal's words.
- An admitted caller carries the verified token's `claims`.
- `Access` carries `as`: `"person"` for the person's own credential, as their inbox holds, and
  `"agent"` for one their agents hold. Every gate sets it. The edge refuses an agent's credential a
  reply, a snooze or wake, and an archive or unarchive with 403 `reply.not_a_person`, before the
  core hears of the call; the core never sees `as`.
- `LOOPBACK_TOKENS` gives each person two tokens, `{"<name>": {"inbox": "<token>", "agents":
  "<token>"}}`: `tokensGate` lets the inbox's token in as the person and the agents' as their
  agents. Both are required and must differ, and each is held to every check a token was: at least
  32 characters, not one character repeated, and no one else's. A person given anything but their
  two tokens is refused, a single token among it, as their agents could answer their asks with it,
  and so is anything else in a person's entry; every refusal names the shape. A person named with
  space before or after their name is refused too, without the name repeated, since a tool that
  trims what it's given, as a remover does, would never find them. So is one whose name breaks the
  rule every display name is held to (`nameProblem`): a character that shows nothing or a control
  character anywhere in it, a zero-width space at its end among them, which `trim()` leaves, more
  than `NAME_MAX` code points, or nothing but joiners and selectors. The refusal says which, never
  the name. A joiner inside a name, as in an emoji sequence, is kept. `readTokens` answers
  `{ people: [{ id, inbox, agents }] }`.
- `jwtGate` takes a required `as(claims)`, which says whether a verified token is the person's or an
  agent's.
- `jwtGate` refuses a token without an `exp` that is a finite time, `1e400` among them, with 401,
  where it let one in as never running out (`expiresAt` `Infinity`). A login whose tokens carry no
  `exp` must add one. It takes `maxLifetimeSeconds`: set, every token must carry an `iat` as well,
  and one issued to live longer than that, `exp` less `iat`, is refused however little of it is
  left, so no token issued with a longer life is let in, whatever the skew between the login's clock
  and the edge's. So is one whose `iat` is further ahead of the edge's clock than that, so none let
  in has more than twice the most left. Set it to the lifetime the login issues tokens with, and
  wait that long after someone leaves, plus the most the login's clock may run ahead of the edge's,
  before `removePerson`, which holds while the login stamps `iat` when it issues a token. Unset, a
  removal rests on the login's own lifetimes, and the deployment must wait out the longest token it
  issues before `removePerson`. One that is no positive number of seconds, `NaN` among them, refuses
  the gate as it is made (`NotConfigured`).
- `jwtGate` takes `maxAuthAgeSeconds`, the most age a person's sign-in may have for an operation
  that deletes, or changes who holds authority. Their sign-in is the token's `auth_time`, OpenID
  Connect's claim for when they last signed in, which the login stamps on every token it issues from
  that sign-in, an agent's included. Set, the core refuses, with 403 `auth.reauthenticate` ("Sign in
  again to …: it needs a recent sign-in."), changing nothing, once this much has passed by its own
  clock since `auth_time`, or since the edge's now when `auth_time` is later, so a login whose clock
  runs ahead stretches nothing, or to a token without an `auth_time` that is a finite time:
  `Groups_remove`, `Groups_setMembers`, and `Asks_setAudience` when the audience would change who
  may give the ask a final answer, granting it or taking it away. A share that changes only who sees
  an ask, or leaves who decides it as it was, is served, and so is every other operation: reads,
  replies, snoozes and archives, making and renaming a group, issuing a ticket, and every agent
  tool, none of which deletes or moves authority. A token whose `auth_time` is later than its `iat`,
  or than the edge's clock when it has no `iat`, by the whole second, is refused 401 at the gate: a
  sign-in can't come after its own token. Unset, nothing is read of `auth_time` and nothing is
  refused for it, as before. One that is no positive number of seconds refuses the gate as it is
  made (`NotConfigured`). The gate hands the core no option and no claim: `Admitted.freshUntil`, and
  the core's `Caller.freshUntil` after it, are a required `Freshness`: the instant, in ms, from
  which the sign-in is no longer recent, `"never"`, or `"unbounded"` where the gate asks for no
  recent sign-in. Every gate says it: `tokensGate`, with no sign-in to bound, says `"unbounded"`, as
  does `jwtGate` without the option, and an upload's anonymous caller is `"never"`. A caller built
  without it doesn't compile, so whatever builds or rebuilds one, as a meter may, passes it on. The
  core compares an instant with its own clock as each such operation runs, and refuses a caller
  whose freshness it can't read, missing, `NaN`, `Infinity` or any other value, as never recent. A
  sign-in is recent only while less than the most age has passed since it, as
  `now - auth_time < max`: one exactly that old is stale, where the core kept it as recent. A login
  that holds its own routes to a recent sign-in, counting one exactly its most age old as stale,
  agrees with the core at the boundary, to the millisecond where it stamps `auth_time` with the
  sign-in's fraction of a second, and can answer with the same code, so one path in an inbox
  handles both.
- A token-gated deployment's `/llms.txt` tells agents to send the person's agents token, never
  their inbox's, and not to install the Claude Code plugin, which can't connect to it yet. One
  whose agents sign in with OAuth tells them to install the plugin alone and sign in to its server,
  and to remove a `loopback` server they added themselves before, which would take its place.
- `cores.of(workspace, access)` is told what the gate verified, or `null` for a workspace read from
  an upload address or event ticket. An adapter makes no core on a call: a deployment that makes a
  core per workspace makes each once, as the workspace is made, and answers a vouched call that
  finds it not made yet with `RetryLater`. Only verified workspaces are remembered as checked for
  their revision.
- The edge remembers a workspace's revision check only once it has succeeded, never while it runs,
  so a request never awaits another request's pending check.
- `NoCore` is what a `cores` adapter throws for an address no gate vouched for that names a
  workspace with no core. An upload answers 404 `upload.not_found`, and an event ticket is refused
  as an invalid ticket. The edge cancels the body of an upload it answers without reading it.
- `meter` is handed a `MeterScope`: the request's id and `waitUntil`, the `workspace` whose core it
  wraps, and the `admitted` caller, `null` for an upload or a ticket's socket.
- The `inbox` port gains `home(origin)`, where `/llms.txt` tells agents the person's inbox is.
- `inboxAt(origin)` is an `Inbox` for an inbox on another origin, with the app's paths, and
  `inboxOriginOf(value)` reads a setting to its origin, refusing a value that isn't an http(s) URL,
  and to `undefined` when it is unset, empty or blank.
- `rpcOf` types a core Worker's binding as `CoreRpc`, for a `cores` port.
- The server's `VERSION` is generated from its package.json, and no `dist/package.json` ships.
- An event ticket escapes `(` and `)` in its workspace, so it is always a valid subprotocol token.
- The event socket hands the core `loopback.v1` alone of the subprotocols a client offers, and none
  when it doesn't offer it, so the ticket a browser offers beside it goes no further than the edge.
  It used to pass `Sec-WebSocket-Protocol` on whole, the ticket in it, to the core and on to the
  store.
- Every refusal of an event ticket is one answer, 401 `TICKET_REFUSED` with no `WWW-Authenticate`,
  whether the edge, the core or the store refused it. The edge's own, for a ticket it can't route or
  one naming a workspace with no core, carried `WWW-Authenticate: Bearer realm="loopback"`, so a
  stranger could tell a workspace with no core from one whose core refused the ticket. A ticket is no
  bearer credential. A socket opened with a token keeps the challenge on its 401.
- `Loopback-Revision` is read as code writes it: only `4` names revision 4, and `04`, `4.0`, `0x4`,
  `4e0` and `+4` are refused with 409 `reload`, where each was read as 4. A store reads the core's
  header the same way, and takes one written otherwise for none, never for newer code.
- An upload address escapes the `!`, `'`, `(`, `)` and `*` that `encodeURIComponent` leaves in each
  of its parts, and the upload command an agent is handed shell-quotes each value in it, so a
  workspace named with a `'` no longer ends the command's quotes early.
- The edge names a request by its `CF-Ray` only when the header is shaped as Cloudflare writes one,
  sixteen lowercase hex digits, a dash and three capitals, and by a fresh UUID otherwise. A client
  can send the header itself, and what it wrote was on every edge line of the request and quoted in
  its incident.
- `jwtGate` keeps a display name only when it is at most 100 code points (`NAME_MAX`) and holds no
  control (Cc) and no character that shows nothing (Default_Ignorable_Code_Point), the bidi controls
  among them, but the zero-width joiner and non-joiner and the text and emoji selectors, which shape
  an emoji sequence or a Persian or Indic name, and is not blank, a name of whitespace or of those
  alone being blank (`nameProblem`, which returns why a name isn't kept or `undefined`, and
  `NAME_MAX`, both from `/names`). It names the
  caller by their id otherwise, as it does for a token with no name, where it kept any name that
  wasn't blank, which reached every sharee.
- The edge runs a method of a core's stub named by a symbol, as `Symbol.dispose`, on the stub
  itself, so a core a `cores` port hands back as an RPC stub is let go of through `using`, where it
  threw "Illegal invocation".
- Every blocking call's `Wait`, on every route and tool, is built one way (`waitOn`): its `progress`
  throws `CallerGone` once the edge has heard its client go, so the core leaves the reply for the
  retry. It hears that from the incoming request's `signal`, and on MCP also from the SDK's signal
  for the call, which aborts when the response stream is cancelled. The request's
  catches a client gone before the 2025-era SDK listens for it, and the SDK's a stream cancelled
  while the request's signal stays quiet. A callback into a request whose client has gone may still
  answer, so its answering proves nothing. The `CallerGone` message names the signal that fired. A
  `meter` that wraps the wait lets its throw reach the core.
- **A deployment needs its edge's Worker to run with the `enable_request_signal` compatibility flag,
  or a compatibility date of 2026-11-17 or later.** Without either, the runtime never aborts a
  request's signal when its client disconnects. A deployed edge with the flag once seemed not to
  hear an agent that had left (2026-11-16). That fits an agent that never left, and reproduces
  locally: an MCP client of the 2025 era that cancelled its call on a request of its own, and stayed
  connected (below).
- An MCP client of the 2025 era that cancels a tool call while staying connected is heard. Such a
  client, the SDK's default, sends `notifications/cancelled` on a request of its own, and goes on
  reading the call's response stream. Neither of the call's signals aborts, and the cancel reaches
  a server built for its own request, so the call went on waiting. It was handed the person's reply,
  which the client dropped, and the retry opened a second ask (measured live, 2026-11-17). Now:
  - the edge gives each 2025-era client a session as it connects, an `Mcp-Session-Id` on the answer
    to its `initialize`, which the client names on every request after. The edge keeps nothing of
    it;
  - each tool call's `Wait` is named by that session and the call's JSON-RPC id (`Wait.call`);
  - a cancel in that session is passed on to the core (`cancelCall`) before it is answered. A core
    that can't be told is logged as a warning, and the cancel is answered as before. A caller the
    deployment refuses everything is passed on too: a cancel opens nothing, and only stops a call
    that may have begun before the refusal, keeping its reply for a retry once the caller is let in.

  The edge reads at most 64 KiB of a POST ahead of the SDK, from a copy of its body, to find these.
  A longer body, such as a large review, and one that fails as it is read, are left to the SDK, which
  answers them as it did before.

  A request that names no session, from a client connected before it was given one, is served as
  before. A 2026-07-28 client cancels a call by closing its stream, which the edge already hears.

### The core

- `askQuestion` and `requestReview` take a fifth argument, `mode` (`OpenMode`):
  `undefined` or `"open"` opens, and `"continue"` only rejoins the ask a retried call opened, or
  opens the revision of a review its caller raised and the person asked changes on, which has none
  yet. Any other call answers the new outcome `{ outcome: "not_opened" }` and writes nothing.
- On `CoreRpc` their `client`, `wait` and `mode` are required in position, each `string | undefined`,
  `Wait | undefined` and `OpenMode | undefined`, so a caller or a wrapper, such as a deployment's
  `meter`, that passes fewer doesn't compile. A meter passes all five on, and records nothing for
  `not_opened`. The `Core` entrypoint takes them as `CoreRpc` does, every one required in position,
  as do `requestAction`, `sendUpdate`, `reviewPlan` and `askPermission`.
- A call that reaches a space as it restarts onto newer code is tried again on a fresh stub when
  the operation is safe to run twice, as a snapshot is, rather than ending in a 500 incident. A
  refusal counts as that restart when Cloudflare marks it `durableObjectReset` or its message is
  the space's restart reason. A call that may have run, as a reply, still fails, and an overloaded
  space is still never retried. Handing an inbox's socket to its space, and erasing a space, are
  retried the same way.
- A reply that lands while a call waits is handed over only once the call's `progress` says its
  caller is still there. A caller that has gone leaves the reply undelivered, so its retry with the
  same arguments rejoins the ask and gets it, rather than opening a second ask. Before, a reply
  landing within a lap of the caller leaving was marked delivered to no one. This holds when the
  runtime notices the client has gone, and the edge hears it (see the shared edge). A callback's
  stub may still answer once its client has left, so the edge's own word is what counts. A client
  that drops silently, as a lost network or a sleeping laptop does, still answers `progress`, and its
  reply is still marked delivered to no one. On MCP, the check is one more progress notification,
  just before the reply, for a client that asked for them.
- A wait that ends because its caller left is noted in one INFO line: the ask, the lap, whether a
  reply was about to be handed over, and what the caller's callback said, at most 300 characters.
  On Loopback's edge that names the signal that told it. Nothing of the person or their words.
- `Wait` gains an optional `call`, the name its edge gave the blocking call, and `CoreRpc` gains
  `cancelCall(caller, call)`: the caller cancelled that call on another request, and stayed
  connected. Then:
  - the call's wait stops at once, or as it opens, when the cancel came first;
  - a reply is handed over only to a call that hasn't been cancelled;
  - a cancel that lands at most 30 s after the handover (`TAKE_BACK_WINDOW_MS`) takes the reply
    back, undelivered, since a client that cancelled drops what the call answers, and its cancel
    follows at once. A later cancel leaves the reply handed over: the client may well have used it,
    and the MCP spec lets a receiver ignore a cancel of a request it has answered.

  The retry with the same arguments then rejoins the ask and gets the reply, whether the person
  replied within a lap of the cancel, laps after it, or with no one waiting. A call is kept under a
  hash of the caller's actor and its name, so one person's cancel never reaches another's call, and
  a cancel is kept for the reattach window. Each one is noted in the INFO line above, as "The caller
  cancelled the call on another request." An agent's move on an ask, answering a follow-up, makes
  every reply on it the agent's for good: no cancel takes one back. A wrapper of `CoreRpc`, such as
  a deployment's `meter`, passes `cancelCall` on.

- Spaces gain migration `0008_call_cancellations`: the `call_cancellations` table, and
  `entries.delivered_to`, the call a reply was handed to.

- The core's operations are each an `Effect.fn`, named as a store's are `Space.<op>`: the inbox's
  `Inbox.<op>` and the agent's `Agent.<op>`, as `Inbox.read` or `Agent.askQuestion`, and the stores
  and files they reach `Spaces.<op>` and `Files.<op>`. A defect's frames on a `core.call_died` line
  name the operation it died in, where they held the generator's frames alone.

- An ask on its agent's move, after the person asked back, asked for changes or said they can't,
  closes on its own once its agent has gone: no wait open on it and no task following it, the test
  the inbox's "waiting on the agent" reads. It closes at least an hour after the agent was last
  there, or after the person's reply when no agent was there then, and never while a dropped call
  made again with its arguments could still rejoin it: not before the reattach window has run out,
  an hour and ten minutes after the agent's wait was last written, so such a call finds it open and
  is handed the person's reply. It closes as the agent's close "The agent didn't respond", origin
  `expiry`, through the ask-events port as any close is. It is the alarm's `gone` job
  (`space/gone.ts`), beside `hooks`, which keeps a hook's ask. An agent's wait on such an ask is
  written down as it starts and as it ends, and a task's following as it ends, not every ten
  minutes, so the hour never runs from before the agent left; an agent that comes back starts it
  again, and one there when it comes due puts it off. The close is decided in its own transaction,
  so an ask its agent answered meanwhile stays open. It reads no ask a later revision wrote, and
  answers its next time from the asks it read and didn't try to close, so an ask it can't read never
  keeps the alarm set for a time already past, which would run again at once, for good. The person's
  reply stays in the thread; one no call took is voided with the close, as the hooks job's expiry
  voids one. A task or wait that completes with the gone job's close is told that the ask closed as
  no agent responded to it for an hour, that the person's reply is in its thread (`read_ask` shows
  it), and to open a new ask to carry on, fitted to a question back, a request for changes or a
  can't, never "You closed it."; `read_ask`'s header says the same. One that completes with any
  other close the server made is told the close in its own words.
- Spaces gain migration `0024_awaiting_agent`: `asks_awaiting_agent`, a partial index of the asks on
  their agent's move that no hook opened, which the job reads, so it costs what those asks cost. An
  ask back writes one more row, its place in it. Before it is made, once, each such ask already kept
  counts its agent as there as late as code before may have left unwritten (ten minutes, and a
  task's following past its last poll) or as it took the person's reply, so no ask kept from before
  closes sooner than an hour after its agent was there. Asks stuck from before close once their
  store wakes.
- A store's alarm learns every job's time on its first call, socket or socket close after it wakes
  (`Alarm.wake`), and sets itself for the earliest, so what a store holds that nothing made due
  since it started is never left without the alarm it needs. The follows job says its time without
  running (`next`), as every job of a person's store now does, so an alarm none of them needs, as
  the gone job's for an ask its agent then answered, is deleted rather than kept. A change that arms
  a job for later than the time the alarm holds for it keeps the sooner time, so two relays armed a
  moment apart never put the alarm off, where once every job's time was known the second moved it
  later.
- A store, `Space` or `Person`, serves `call` and `erase` over RPC and nothing else. The hooks a
  store's kind overrides, its jobs, admitting a call, readying, forgetting, a person's groups,
  refusing an inbox, the reader and its clock, and the runner they use, were methods TypeScript
  calls protected, which are on the prototype like any other, so whatever held a store's stub could
  call each by name. Each is named by a symbol now, which a binding can't name, exported from
  `@loopbacktools/server/core` (`jobsHook`, `admitHook`, `readyHook`, `forgetHook`, `groupsOfHook`,
  `refusesInboxHook`, `readingHook`, `clockHook` and `runInStore`), so a deployment's subclass of either
  overrides one as `protected override [readyHook]()` where it overrode the protected method, and
  calls the one it overrides as `super[readyHook]()`.
- The core keeps a picture for the workspace and for each person in it, in its own `FILES`, with the
  files of the store that holds it: `spaces/<ref>/pictures/<id>.webp` (`pictureKey`, `picturesOf`),
  the holder being `{ kind: "workspace" }` or `{ kind: "person", person }` (`PictureHolder`), so no
  person's id, `"workspace"` included, names the workspace's picture, and the id 22 base64url
  characters the host picks (`isPictureId`). `CoreRpc` gains two host calls, both repeatable:
  `readPicture(space, holder, id)` streams one as WebP, and answers 404 for an id not shaped like
  one, one the holder hasn't, and another holder's, so a picture's address is its key; and
  `removePicture(space, holder)` deletes the holder's pictures and nothing else. Neither makes a store
  or registers anyone. A holder of neither kind is the host's bug, thrown as a `TypeError`.
  `CoreBindings` gains an optional `IMAGES`, an Images binding.
- `CoreRpc` gains `setPicture(space, holder, id, body, length)`, the host's call that takes a picture:
  the core reads the body's bytes, exactly `length` of them, has `IMAGES` read their type and size,
  makes one 256px square WebP of the first frame (`fit: "cover"`, `gravity: "face"` for a person and
  `"auto"` for the workspace, `anim: false`), drops that WebP's `EXIF` and `XMP ` chunks and clears
  `VP8X`'s flags for them, whatever Images kept of the image's metadata, and stores it at the id the
  host picked beside the holder's other pictures, answering 201 with the id. It refuses with 413
  `picture.too_large` over 10 MB and 501 `picture.unavailable` without `IMAGES`, both before reading
  a byte and letting the body go; 422 `picture.unreadable` for a body shorter or longer than
  `length`, bytes Images can't read, or a WebP made of them that isn't one whole RIFF container;
  415 `picture.type` for anything but JPEG, PNG, WebP, GIF, HEIC or AVIF, SVG included, read from
  the bytes, as the call takes no type; 422 `picture.dimensions` past 12,000 px a side or
  100,000,000 pixels; and 503 `picture.limit` when Images answers 9422, the month's transforms
  spent. A refusal stores nothing and leaves the picture before. An id names one stored picture for
  good: a store of an id the holder already has a picture at is answered 201 at once, before a byte
  is read or Images asked, and that picture keeps its first stamp. An id not shaped like one, or a
  length that isn't a whole number of bytes, is the host's bug, thrown as a `TypeError`. Its body is
  spent, so it isn't in `REPEATABLE_CALLS`.
- `CoreRpc` gains `keepPicture(space, holder, id)`, which a host calls once it has recorded the id
  of a picture it stored: it deletes the holder's pictures stored before that one, so a record that
  fails leaves the picture the host names, and the next keep takes the stray. Of two keeps that race,
  the picture stored later stays. An id the holder has no picture at deletes nothing. It is in
  `REPEATABLE_CALLS`. A holder of neither kind, or an id not shaped like one, is the host's bug,
  thrown as a `TypeError`.
- `keepPicture` takes an optional `held`, the id of the picture a host read as the holder's when it
  began a copy, or `null` for none: the keep then happens only if that is still the newest picture
  they have apart from the one kept and those in `own`, an optional array of the host's own strays:
  copies it stored for that holder itself, by its own log of its `setPicture` calls for that holder
  in that workspace, and doesn't name as their picture. Otherwise it is refused as 409
  `picture.changed`, which `ProblemCode` gains, deleting nothing (`PictureChanged`): its `newest` is
  the id of the newest picture stored since `held`, apart from those. A host converges by keeping
  again with the same `held`, adding `newest` to `own` when it is one of its strays, and stopping on
  any other picture: one not in its own log, which is hers or a rival copier's, or the copy it names
  as their picture. So a copy of a person's picture into one of their workspaces never deletes
  a picture they took there while it was on its way. One stored the same millisecond as `held`
  counts as newer. A keep that happens deletes every picture `own` names, and `held` unless it is
  the one kept, wherever it was stored, before the one kept or after it, as either is after a
  picture stored again, which keeps its first stamp; a refused keep deletes nothing, `held`
  included. The keep decides by one listing and deletes only what it showed, the picture held
  last. It answers `undefined` when it keeps, as it did. A kept copy's keep made again finds `held`
  gone and counts every picture left as stored since, so it may be refused, naming a picture left
  between the one kept and `held`, which no keep deletes; a refused repeat deletes nothing. Without
  `held` it is as it was. A `held` neither `null` nor shaped like an id, an `own` that isn't an
  array of ids, an `own` beside no `held`, and an `own` naming the one kept or `held` are the host's
  bug, thrown as a `TypeError`, deleting nothing.
- `removePerson` erases the files kept under a person's ref whether or not the workspace's registry
  holds them, so a picture kept for someone who never opened Loopback goes with them. Still no store
  is made for them. `erase` takes the workspace's own picture and those of the people its registry
  holds, and no one else's: a picture kept for someone it doesn't hold goes with their removal.

### MCP Tasks

- `ask_question` and `request_review` answer with a task when the client declares the Tasks
  extension. The task id is `<operation>:<askId>:<turn>`, and it is bound to the caller's space.
- These tools no longer publish an `outputSchema` or return `structuredContent`. Every client reads
  the reply as JSON text.
- A cancelled task stays cancelled, even once the person replies. The ask stays open, and the
  agent gets the reply by asking again with the same arguments.
- The hook tools, `review_plan` and `ask_permission`, never answer with a task, whatever the client
  declares: a hook reads its decision from the call's own text.
- `tasks/get` is held while its task works: the edge hands `followTask` a `Wait` (`checkOn`), for
  the plan's `holdMs` (30 s, at most 50, under a client's 60 s for an answer's first byte), and the
  core holds the check on a socket to the store until there is news. News answers `working` with a
  250 ms poll, and the fresh check takes the reply, so none is marked received on a dead connection;
  a check held to its end answers `working` with a 1 s poll. A caller that has gone lets go at its
  next lap, heard from the request's signal or the response stream's cancel (`DEPARTURES.stream`).
  A cancel is news to a held check, which answers it as cancelled. A check whose socket can't open
  is followed with an older edge's lease, `tasks/update` holds nothing, and no check is held past
  50 s. `Budgets` gains `holdMs`, and the edge exports `holdFor` and `MAX_HOLD_MS`.

### MCP skills

- The MCP server serves two skills through the Skills extension (`io.modelcontextprotocol/skills`):
  `handoff`, which hands a session off to a fresh context of itself across `/clear` through a
  `request_action` whose reply survives the clear, and `release`, which puts what goes out and the
  deploy plan's check to the person as a `request_review`, deploys only on its approval, and never
  retries a deploy the client's permission check refused. Claude Code lists them as
  `/plugin_loopback_loopback:handoff` and `/plugin_loopback_loopback:release`.
- Each skill is a folder under `packages/server/skills/`. `pnpm generate` writes them into the edge,
  which serves the same skills to every caller, refused or not, as a public answer, each file
  versioned by its digest and changed only by a release. Every deployment serves them through
  `/edge` with no change of its own.
- The edge declares resources with `listChanged: false` beside the tools, so a listen for their
  changes is acknowledged and closed at once. No tool, field or row is added.

### Release lines

- `packRelease(options)` from `@loopbacktools/server/release` packs a release line: its packages,
  their folders, what each tarball must hold, the `carrier` whose tarball holds `release.json`, and
  the packages it supersedes. It returns the line's `pin`, and refuses a tarballs' folder that holds
  the workspace or is in a package's folder. `pnpm pack:release` packs the server line with it: the
  contract, the server and the client, superseding `protocol`, `core` and `sdk`.
- `release.json` holds a hash of every file and of each dependency and peer, and records `carrier`,
  `superseded` and `peerRanges`, the range the packages declare for each peer.
- `checkReleases(root, lines)` holds an install to every line given, each `{ release, pin }`. The
  pin is `{ version, commit, manifest }`, where `manifest` is the sha256 of the line's
  `release.json`, which `packRelease` prints. A peer one line takes from another is held to its
  range, and the other line checks its files. The range is matched with `semver`, which the check
  loads only once the server line is among the lines and its `semver` is the one it records. At the
  version the line was tested with, the peer must also be the build it was tested with.
- A deployment checks every line it installs in one call: a package of ours installed that none of
  the lines given releases or supersedes is a violation, so a line left out fails the check.
- `readRelease()` reads the server line's release, and `releaseOf(root, carrier)` another line's,
  from the copy of its carrier that `root`, the folder of a package that depends on it, imports.
- The pin a pack prints, the vendor note a deployment keeps of each line it vendors, and the stamp
  of an unreleased line's version are the release module's, so the UI line and the deployments read
  them with its readers, not each with a pattern of its own. `formatPin` writes a pin as a pack
  prints it, `{ version: "…", commit: "…", manifest: "…" }`, and `readPin` reads it back, from the
  pin alone or from everything a pack printed. `sourceLine` writes `vendor/SOURCE`'s line for a line
  vendored, `<repository> <commit packed> <pin>`, and `readSource` reads each line back as
  `{ repo, packed, pin }`, refusing a line that is neither blank nor one, a line whose commit packed
  isn't its pin's, and a repository with two lines, with a `PinRefusal`. `isUnreleased` and
  `unreleasedRevision` read the stamp `pnpm pack:unreleased` puts at the end of a version's
  prerelease, with build metadata after it or not.
- `runReleaseScript(script, work)` runs a release script's work, telling a `PackRefusal` or a
  `PinRefusal` on stderr as `<script>: <why>`, without a stack, and exiting 1. The server's pack
  scripts run through it, and a line built on the server line can run its own.
