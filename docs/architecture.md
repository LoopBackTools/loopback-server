# Architecture

Loopback is an inbox for coding agents. An agent asks a question or requests a review, and a person
answers from the inbox. This repository holds what every deployment of
Loopback shares. A deployment is a Worker that composes it with its own gate, cores and inbox.

## The packages

Five packages, released together at one version. Dependencies point towards the contract.

| Package                   | What it holds                                                                       |
| ------------------------- | ----------------------------------------------------------------------------------- |
| `@loopbacktools/contract` | The TypeSpec definition, the types, schemas and OpenAPI document generated from it. |
| `@loopbacktools/server`   | The core, its RPC, the shared edge and the release check.                           |
| `@loopbacktools/messages` | Messages: its own contract, its core, the mount an edge serves it with, its client. |
| `@loopbacktools/connect`  | Connect: its own contract, the edge a deployment serves it with, and its store.     |
| `@loopbacktools/client`   | A client for the inbox, as a promise client and as an Effect service.               |

Messages is its own product, which a deployment mounts on the edge ([Messages](messages.md)). It
builds on the server only through what the server publishes, and on the contract only for how a
revision is written and read, and the server knows nothing of it.

Connect is a product of its own too, and belongs to a person and not a workspace, so it is mounted on no
edge: a deployment serves it beside the inbox's ([Connect](connect.md)). It shares only the server's log
line and how a store meets newer code.

`scripts/architecture.test.ts` and `packages/server/test/arch` hold the direction. The edge
reaches the core only through `rpc/`, and the core knows nothing of the edge or the release check.

## The 12 entry points of `server`

| Entry point                       | Runs in          | What it is                                                                                                                                                                                                                                                                                                                  |
| --------------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@loopbacktools/server/core`      | a core Worker    | The `Core` entrypoint, the `Space` and `Person` Durable Objects, and `STORE_LOCATIONS`. No default export, and no route.                                                                                                                                                                                                    |
| `@loopbacktools/server/rpc`       | an edge          | `CoreCalls`, typed with the contract's messages, and `coreCalls`, the adapter every caller reads a core through; `CORE_CALLS`, `REPEATABLE_CALLS`, `RAW_CALLS`, `OPERATIONS` and `eventsUpgrade`; and the treaty its answers are carried in (`ServiceResult`, `CallFailed`, `answerOf`, `RPC_REVISION`).                    |
| `@loopbacktools/server/wire`      | an edge          | `CoreRpc`: the core's calls as they cross the binding, each naming `rpc` and answering a `ServiceResult`, for the adapter, the core and a deployment's ports alone.                                                                                                                                                         |
| `@loopbacktools/server/edge`      | an edge Worker   | `createEdge`, the ports and mounts it takes, the gates, budgets and addresses it uses, and which tools answer with a task.                                                                                                                                                                                                  |
| `@loopbacktools/server/body`      | any Worker       | `readBody` and its `BodyLimits`: a request's body read whole, at most so long and for no longer than it may take, with why it wasn't (`BodyUnread`) answered and never thrown. It imports nothing.                                                                                                                          |
| `@loopbacktools/server/log`       | any Worker       | The one log line (`log`, `loggerLayer`, `SafeMessage`), its boundaries (`resultAt` for an RPC call, `answeredAt` for an HTTP request, `isRemote`, `local`), the treaty a Worker answers an RPC call in, and the server's `EVENTS`.                                                                                          |
| `@loopbacktools/server/names`     | any Worker       | `nameProblem` and `NAME_MAX`: the rule `jwtGate` holds a display name to, with the reason, for a login to refuse at save. It imports nothing.                                                                                                                                                                               |
| `@loopbacktools/server/release`   | Node             | `packRelease`, `checkReleases`: release lines, the check that an install is them, and the readers of the pin and the vendor note.                                                                                                                                                                                           |
| `@loopbacktools/server/restart`   | any Worker       | How a store meets newer code, and how each call to one is made (`buildOf`, `isLater`, `Outdated`, `OUTDATED_RETRY`, `RESTART_DELAY_MS`, `restarter`, `restartReason`, `isRestart`, `storeCalls`, `platformRetryable`, `alarmTime`, and the types `Calling` and `Running`), for the server's stores and Messages'.           |
| `@loopbacktools/server/runtime`   | any Worker       | Where a store is made (`storeStub`, `locationOf`, `LOCATION_RULE`), what it runs in, and how it is emptied (`StoreRuntime`, see "How a store is emptied"), for the server's stores and Messages'.                                                                                                                           |
| `@loopbacktools/server/sockets`   | any Worker       | `answerClose`: how a Durable Object's `webSocketClose` answers a socket's Close with one of its own (RFC 6455, section 5.5.1), with the client's code where it may be sent back and 1000 where it may not (section 7.4.1), for the server's stores and rooms, Messages' boards and Connect's stores. It imports nothing.    |
| `@loopbacktools/server/composite` | any Worker, Node | The joined signature of RFC 10073, ML-DSA-87 with ECDSA P-384, good only where both halves are: pairs, signatures under a context, compact JWS, and halves made in two places. It imports nothing. A Worker needs the flag `webcrypto_modern_algorithms`, and Node 24.7 or later; anywhere else it answers `"unsupported"`. |

The core holds each person's asks in a `Person` Durable Object of their own, and each workspace's
registry, groups and pointers to shared asks in its `Space`, each with its own SQLite database, and
the images in R2 (see "The stores"). The edge holds nothing. It checks who is calling, finds
the workspace's core, and calls it over a service binding.

The routes and MCP tools are generated from the contract once, inside `server`. A deployment
writes none of them.

## The stores

Two Durable Object classes, a person's store, which holds asks, and the workspace's, which holds
none, run on one base class (`Store`, `src/core/space/object.ts`), with one migration record, one
alarm and the same inbox sockets (`space/sockets.ts`). Each runs the whole schema and leaves empty
the tables only the other uses. What only asks need is the person's store's alone: its ask, mark,
upload, relay and outbox stores, the projects of its agents' sessions (`space/sessions.ts`), the
agents' waits on its asks (`space/waits.ts`), and the gone and
hooks jobs. The workspace's store runs with what both share, its event tickets, its identity,
its storage transactions and its host, and with none of the person's store's own.

### How a store is emptied

A store's services are built once, and everything it does runs in them. Emptying it, as its erasure
does, ends them, deletes its storage and builds them afresh (`StoreRuntime.empty`,
`src/runtime.ts`), in an order the platform's lock forces. While a Durable Object takes no calls
(`blockConcurrencyWhile`), nothing that began before goes on: no timer set before it fires, and no
answer asked for before it arrives. Effect pauses a fiber every 2,048 steps, wherever it is, by such a
timer. So a store that waits in there for a fiber paused outside waits until the platform resets it,
after 30 seconds. It can wait for one in two ways: ending its services waits for each of their fibers,
and their SQL client lets one fiber at a time at the storage, so one paused with its turn keeps
everyone else's. So:

1. The store refuses whatever reaches it from now on, at once: a person's store as `SpaceErasing`,
   and any other as `Outdated`, having run nothing, which its caller makes again. Nothing waits, as
   what the store is doing may itself wait for that answer, by way of another store.
2. It ends what it is doing, and waits for that, while it still takes events, so whatever is paused
   goes on and ends. If that takes 10 seconds, the store resets itself with nothing deleted
   (`core.erase_stuck`, or Messages' `messages.erase_stuck`), and the erasure is run again.
3. Only then it takes no calls. It does what must be done while it holds its data, and deletes it, in
   services made in there. If what must be done fails, it carries on with all it holds.
4. It is an empty store. An alarm that was running sets none, and a call admitted before is refused.

The same holds for anything else a store does while it takes no calls, as a person's store writing down
whose it is does: it runs in services of its own (`StoreRuntime.alone`). As a store starts, it has
nothing under way, so its own do.

**A store never waits for an answer from outside itself while it takes no calls.** One that doesn't come
would keep everyone out until the platform resets the store. So a person's store registers with its
workspace's store while it still takes calls, once for everyone who calls it meanwhile, and gives up
after 10 seconds, as a store that didn't answer (`REGISTER_MS`): the next call tries again. Only the
writing of what it was told is done alone, and not at all if the store was erased since. An erasure hands
its attention hints over before its first step here, for the same reason.

A person's store keeps no index for search: a search reads its asks newest first, with their
threads, at most the newest 20,000, and writes nothing (`docs/agent-tools.md`, "Recall"). Whether an
agent waits on an ask is read from the sockets open on it, and written nothing for either (see "Whether
an agent waits").

| Store                        | Named                             | Ref                 | Holds                                                                                                                            |
| ---------------------------- | --------------------------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `Person` (`space/person.ts`) | `JSON.stringify([space, person])` | `p` + its object id | the asks that person's agents raise, their threads, uploads, waits and inbox sockets, and each live thread's room, a facet of it |
| `Space` (`space/object.ts`)  | the space                         | its object id       | no asks: the registry of its people's stores, its groups, and the pointers to the asks its people share                          |

Every ask in a person's store names that person as its `owner` and carries its `audience`, which is
`UNSHARED` when it opens. Ask ids are eight characters, unique only within their store, so two
people's asks can share one: outside its store an ask is named by its owner and id (`AskRef`,
`askKey` in the contract), and every merge of two stores' asks keys them so.

- **Refs.** Upload addresses, file keys (`spaces/<ref>/uploads/<uploadId>`) and event tickets
  (`<ref>.<secret>`) carry the store's ref, so nothing routes them by table. A ref, like the
  workspace in an address, is a routing hint and never a credential.
- **Location.** Every store is made with the core's `LOOPBACK_STORE_LOCATION` as its location hint
  (`locationOf`, `storeStub`): a store's place is chosen when it is made, and the core can't learn
  where its workspace's store went, so the hint is the deployment's, which may set it per
  workspace. Unset, no hint is given. Messages' boards and directories are made the same way, by the
  same setting ([Messages](messages.md), "The package").
- **The envelope.** Every call to a store carries a `CallEnvelope`: the code's version, the reader
  (`Me`), and the store it was meant for (`StoreName`). A person's store learns whose it is from its
  person's first call of their own: it registers the person with the workspace's store (`register`,
  into its `people` table), then records its name in `identity`, which every later wake reads once.
  A call meant for another store is a defect, and runs nothing. Nothing else makes a person's store
  learn, as only a store that knows whose it is holds asks: a call by ref, which names no store; an
  agent's wait (`Loopback-Store`), on an ask the store holds; and the workspace's store's call for
  an owner (`CallEnvelope.learns: false`). Each reaching a store that doesn't know, erased with its
  person or its workspace, is refused as `SpaceErasing` and registers no one, so nothing in flight
  can take a removed person back into the registry, or start a registry for an erased workspace. The
  by-ref client, an upload's, answers it as the upload gone (`UploadNotFound`, 404 "No such
  upload."), the wait 401, and the owner's call no ask. The workspace's store learns its own name
  from its first call by name, and records it in `identity` with no person: its sockets, opened by
  ref, need it to reach its people's stores. It takes calls by ref as well.
- **The registry.** Erasing a workspace (`erase`) first marks its erasure as begun in the
  workspace's store (`beginErase`, a row in `erasure`), and from then on the store refuses to
  register anyone (`SpaceErasing`), so a person's store that would learn whose it is fails its call
  and records nothing, and it refuses every sharee path, as it does a removed person's (below). It
  then lists the registry, erases each person's store and their files, then the workspace's files,
  and the workspace's store last, which takes the mark and the registry with it. Every step is safe
  to run again, and the mark and the registry stay until the end, so a run that stops anywhere is
  finished by the next. Files kept for someone the registry doesn't hold, such as a picture a host
  stored before they ever opened Loopback, aren't reached: their removal takes them ("Removing a
  person").
- **Removing a person.** A host whose member leaves, or is removed, calls
  `removePerson(space, person)` once their credentials no longer let them in, and everything their
  agents raised in the workspace goes, shared asks among them. The workspace's store first marks
  their removal as begun (`beginRemoval`, a row in `removals`), in the same transaction writing
  down its number as that of their last (`departures`; "Which removal it is", below): from then on it registers them no
  more, no one reaches their store (an owner it names is no owner, 404, with no store made), their
  relay's batches and their marks are refused (`SpaceErasing`), and so is every sharee path of
  theirs, which checks the reader before it reaches an owner's store (`readerAllowed`): their read,
  reply or file of another person's ask is refused 401, and the workspace's page shares them
  nothing, so no ask shared with the whole workspace outlives the start of their removal. Being in
  the registry is not asked: someone who has never called their own store isn't in it, and still
  reads what is shared with them. Every call to a person's store by name may be refused
  `SpaceErasing` while that store can't join the registry, mid-removal or mid-erasure, and each
  caller answers it: a call of the person's own, their inbox's or their agent's, 401
  `auth.unauthorized`, an agent's wait on an ask among them, which names its store
  (`Loopback-Store`) and is admitted as a call is, so an agent waiting as its store is erased is
  answered 401 when its wait reconnects; one naming them as an owner that reaches their store
  anyway, no ask, 404, and a page leaves their asks out; an agent's task, no task; a cancel,
  nothing. Then, in one transaction, it drops every pointer to their asks, every mark they made in
  `shared_marks` or that sits on an ask of theirs, and their place in every group; each person a
  dropped pointer reached hears `ask.removed` on their workspace sockets, and their own workspace
  sockets are closed with 4001. The same transaction reads the asks shared with them by name, those
  their own principal (`u:<person>`) points at, leaving out an owner whose own removal has begun,
  and the core has each owner's store take them out of those asks' audiences (`removeSharee`),
  called as the owner and never making a store learn whose it is, and only where a share made
  before the removal began names them: the call carries the removal's number, and
  a share stamped with it or above, made with them once they are back, stands however late the
  call lands ("Stamps"). The change is the owner's, an
  `unshared` of `u:<person>` alone, relayed and heard on the owner's inboxes as any share undone
  is, asking no recent sign-in and made while the owner's asks are paused too. Their own pointers
  stay meanwhile, showing them nothing, so a run that stops before every owner's store heard reads
  them again; one owner's store that doesn't answer fails the run before their store is erased,
  once every other owner's store has been tried. While the removal is under way no ask is shared
  with them anew: the core refuses a share naming them with 422 `audience.unknown_person`
  (`sharingWith`), and a relay that lands meanwhile of an ask naming them, shared before the
  removal began, sets no pointer of theirs and answers them (`applyShares`), and the owner's relay
  takes them out of that ask's audience as the removal does (`letGo`) before it forgets the
  batch. Then their store is erased, its sockets closed and its alarm, relay and outbox with it,
  then their files, and last the registry lets them go (`endRemoval`), taking the mark with it and
  every pointer of their own principal, those whose owners' unshares the relay hasn't carried yet
  among them. As with a workspace's erasure, every step is safe to run again and the mark and the
  registry stay until the end, so a run that stops anywhere is finished by the next. For someone
  the registry doesn't hold, put in a group before they ever opened Loopback, the workspace's
  store's side runs all the same, the asks shared with them by name are taken out of their
  audiences, and no store is reached or made for them, but their files are erased all the same, as
  their host may have kept a picture of theirs. Their replies on other people's asks stay, part of
  those asks. If the same id joins again, their store starts empty and
  no ask shared with them before the removal began is shared with them, however late its relay
  lands: once the removal is done, a call by that id is someone joining, whose store joins the
  registry with its first call, so from then on only the gate keeps a departed person out, but every
  share made before the removal is stamped with a lower number than the removal's. A
  relay of one held back until after the removal ends, as by a workspace's store that didn't answer
  it the whole time, sets no pointer of theirs, and the owner's store takes them out of its audience
  as the removal would have; until it does, that store, which still names them, shows the ask to no
  reader at their number, by id, on a page, in a reply or a file. The number is what guarantees it,
  not the timing of any relay: the core reads it with the check that refuses someone being removed,
  in one transaction, so a share whose number was read before the removal began carries the one
  they had until then, whenever it is set. A JWT gate refuses a token without an `exp` that is a
  finite time. With its `maxLifetimeSeconds` set ("The ports"), it also refuses one without an
  `iat`, one issued to live longer than that, however little of it is left, and one whose `iat` is
  further ahead of the edge's clock than that, so none it lets in has more than twice the most left:
  a host that waits the most after a member leaves, plus however far its login's clock may run ahead
  of the edge's, before it calls `removePerson` knows no token of theirs still lets them in, as long
  as the login stamps `iat` when it issues a token, since one it dates later is let in once the
  edge's clock comes within the most of it. With it unset, a removal rests on the login's own
  lifetimes: the host must wait out the longest token its login issues for the gate's audiences, or
  a departed person's token lets them back in, as someone joining. The token gate's tokens are taken
  out first. The workspace's store voids every event ticket it issued them as the removal begins, in
  the same transaction as the rest, and issues them none while it is under way (401); it refuses
  them an inbox socket too. Their own feed's tickets go with their store's erasure, and once it is
  erased a new one onto it is refused 401 as well: the store can't join the registry again, and
  refuses as `SpaceErasing`. A ticket is the one credential no gate checks again, so none issued
  before outlives the removal; after it, a new one needs the gate to let them in, which their
  credentials no longer do. A deployment whose credentials change with a deploy, as the token gate's
  do, calls `removePerson` for whoever it took out: removing a token alone disconnects every socket
  and stops the token being let in, and leaves everything its agents raised, its shared asks still
  listed for the people they reach.
- **Which removal it is.** A run of a removal can hang, be made again and done by another, and go on
  once the person is back. So each removal has a number, whole and above 0, that rises within the
  workspace, and what someone makes there notes the number of their last removal: their store as it
  registers (`identity.removal`), and each share as its stamp. A removal takes only what noted a
  lower number than its own. The workspace's store gives the number (`removalOf`), above every one it
  holds, in a call of its own before `beginRemoval`: the core makes a call again whose answer it
  lost, and a try that lands late then carries a number that is known, where one that drew its own
  would remove someone who is back. While a removal of the same person is under way, that is its
  number, so two at once do the same one, and either ends it. A host whose own store counts its
  removals names the number instead, `removePerson(space, person, { removal })`, given in the write
  that decides on it, which covers the way to the core as well: a call that only arrives once they
  are back is late too. Without it a host looks whether they are still out right before it calls.
  `beginRemoval` goes on where that very removal is under way, takes over one under way with a lower
  number, and otherwise begins only with a number above their last. `endRemoval` ends its own alone,
  and changes nothing where another run has. Either refuses any other as `RemovalLate`, with
  `standing`, the highest number the store holds of anyone's removal, for the host's next to go
  above. The store's rooms (`finishRooms`) and its erasure (`erase`) leave a store that noted the
  removal's number or a higher (`goesWith`), and cut nothing short in it. A store that registered on
  code before the number has noted none and goes with any removal, as none that had one has erased
  it. A file notes the number in R2's own metadata (`FileNotes`): an upload the one its store noted,
  read as its ticket is claimed, before its first byte, and a picture the one the workspace's store
  holds of its person, as they may have one before they have a store. A removal leaves each that
  noted its number or a higher (`Files.erase`), and takes one that noted none. Code before this
  counts `departures.epoch` up by itself, but not where `away` is 1, so each row is written with 0:
  taken back to it, it counts every removal, and taken forward again, the next number is above what
  it counted.
- **Pausing a person's asks.** A host that holds people to a limit calls `pause(space, people, revision)`
  with everyone it has read of a space at once: each paused until a time, in its own words, or carrying
  on. The workspace's store keeps the last word on each person (`pause_words`), by the revision its host
  raises with each reading, so a word that comes late, twice or out of order changes nothing a later one
  said; it answers whose were older. Then the core tells each person's store that there is, which keeps
  its own revision besides, as two calls may reach it the wrong way round. A store made later takes the
  last word as it registers, before its first call is served. Every store is tried, and a call that
  couldn't reach one fails, for its host to say the same words again. A person's store refuses every
  move on its asks while it is paused (`unpaused`, `movable`), by its own clock until the pause's end,
  but for the update telling of an auto-mode block (`denied`), which opens all the same; and the
  clocks that close an ask count no paused time (`pauses`, `askClock`). The feeds say whose are paused
  and until when, in a socket's first frame and a `paused` frame for each change: the person's
  own and, for whoever their asks are shared with, the workspace's, which never says why, and says none
  is to whoever they are shared with no longer. A page lets its wall go by its own clock. Nothing is
  deleted. A word makes no store, nor makes one learn whose it is.
  A core whose host makes no such call keeps no word, and pauses no one.

Which store each call reaches, routed in the core Worker's entrypoint (`core/inbox.ts`,
`core/agent.ts`); the edge passes `owner` on:

| Call                                               | Store                                                                                                                                                                         |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| every agent operation, its waits and uploads       | the caller's own: an agent's actor is its person                                                                                                                              |
| `Snapshots_read`, `Asks_list`                      | the caller's own and the workspace's, a page of each in parallel, merged (`mergeNewest`)                                                                                      |
| `Asks_read`, `Asks_reply`, `Files_read`, the marks | by `owner` (`routeOf`): the caller's own id reaches their store; none, the workspace's; anyone else's, the workspace's store, which reaches that person's store as the caller |
| `Asks_setAudience`                                 | the caller's own, its groups checked in the workspace's first                                                                                                                 |
| `EventTickets_issue`, the event socket             | by `feed`: `own`, the caller's own; `workspace`, the workspace's                                                                                                              |
| `RoomTickets_issue`, a room's socket               | by `owner`, as `Asks_read`; the room is the owner's store's, which issues the pass, through the workspace's store for a sharee                                                |
| `Uploads_store`, a ticketed socket                 | the store its address or ticket names by ref                                                                                                                                  |

An inbox link to an ask names
its owner, `/w/<space>/asks/<askId>?owner=<owner>`. The client's calls on one ask take an `AskRef`,
which an ask is, or a link's owner and id, and `file(uploadId, shownBy)` the ref of an ask that
shows the upload: it keeps no map from id to owner, as ids collide across stores.

### Live updates

An inbox follows two feeds, each on a socket of its own: `own`, its person's store, and
`workspace`, the workspace's store. A ticket is for one feed (`POST /events/tickets?feed=`), issued
by that feed's store and named by its ref. A client that opens its socket with its token names the
feed as `/api/v1/events?feed=`. A ticket without a feed is refused by the contract (400
`request.invalid`), and a socket without one with 400 `events.feed_required`.

- **The ticket is the core's, and spent by its store.** A ticket is `<store ref>.<secret>`, and only
  the core reads it: the edge, and a deployment in front of it, pass it on as it came, with
  `eventsUpgrade` from `@loopbacktools/server/rpc`, the request the core's `fetch` serves at
  `CORE_EVENTS_PATH`. The core Worker splits it and hands the upgrade to the store its ref names
  (`inbox.connect`), with the secret, and the store redeems that itself, in its `fetch`. Of the
  upgrade's headers the store is handed its own, `Upgrade`, `Connection` and `Sec-WebSocket-*`, and
  of the subprotocols offered, `loopback.v1` alone, whoever handed the core the upgrade. A ticket
  the core can't read is refused with 401, and so is one another store issued, or one spent or
  past its minute, unspent where it was issued, each in the same words (`TICKET_REFUSED`). Nothing
  outside a store redeems a ticket.
- **The socket keeps who it is for, and when it ends.** Its attachment is `{ kind: "inbox", revision,
  build, actor, principals, until }`: the ticket's actor, the principals they hold
  (`readerPrincipals`), and the end of the credential the ticket was asked for with (below). On the
  workspace's store those include each group the store finds them in as the socket opens (its
  `groupsOf`); a person's store holds no groups. A person is in at most a hundred groups
  (`MAX_GROUPS_PER_PERSON`): the workspace's page runs a statement for each principal of its
  reader, so each group is one more on every page. A workspace holds at most a thousand groups
  (`MAX_GROUPS_PER_WORKSPACE`), as they are listed whole in one answer. An attachment may hold
  16,384 bytes; a hundred groups' are under 2,048. A wait socket's is `{ kind: "wait", askId,
  revision, build }`.
- **A socket ends as the credential it was opened with runs out** (`SocketEnd`,
  `src/core/domain/ends.ts`). The edge says when that is as it asks for a ticket, a feed's or a
  room's (`until`, null for a credential that never runs out), the store keeps it with the ticket
  (`event_tickets.until`) and then with the socket, and a ticket whose socket would have ended opens
  none. Every frame looks at the end first, one sent the socket and, in a room, one it sends
  (`#standing`, in `space/sockets.ts` and `space/room.ts`), so nothing passes from that moment on.
  The socket is closed then with 4002 (`SOCKET_ENDED_CODE`): by the frame that finds it ended, or by
  the store's alarm (`sockets`, and `room-sockets` for a person's rooms, which have no alarm of their
  own: the store keeps when each has sockets to close, in `room_ends`). An alarm is set no later than
  the start of 2189, the last the platform takes (`alarmTime`), so an end past it, as a token whose
  `exp` is `9999999999` has, is looked at then. The alarm runs on whole five seconds (`closedAt`), so a store with many inboxes open closes
  those that end together in one run. While a deployment is updated, a ticket its edge asks for
  without an end opens a socket that lasts five minutes (`socketEnd`), and a ticket or a socket kept
  in an earlier shape opens none, or is closed with 1012 as it is found: each client connects again.
- **The client has its next socket open before that** (`followed`, `packages/client/src/socket.ts`).
  The ticket's answer says how many seconds its socket lasts, in the header `Loopback-Socket-Lasts`,
  so a client's own clock needs to be right by no one else's. Half a minute before the end, or
  halfway through a socket that lasts less than a minute, it asks for a ticket with the credential it
  holds by then, and opens a socket with it. A feed hears the one in use until the server ends it,
  then carries on with the next from the frame the first stopped at: each change is heard once, the
  next one's first frame isn't, as all it says is known, and the loaded pages stay. It starts afresh
  from that frame instead when the one in use closed with any other code, or ended before the next
  had begun, as something may have been missed then. A room moves to the next as it is admitted on it.
  A next socket that can't be opened, or would end no later, as with a credential that isn't renewed,
  changes nothing: the one in use is heard until it ends, and the client connects again as after any
  close, which is also all that a client does that doesn't know the header.
  A socket whose connection died on the way never says that it closed, so its silence tells, whether or
  not it has an end. The client pings each socket every 25
  seconds, and the platform answers without waking the store (`setWebSocketAutoResponse`). After two
  pings in a row with neither an answer nor a frame (`UNANSWERED_AT_MOST`) the client opens another, as
  it does ahead of an end, or takes the one it opened for that, and goes on from its first frame.
  Whoever follows it hears of a drop only where no other begins within ten seconds
  (`REPLACED_WITHIN_MS`). A first frame is heard only once all of it is here, with the answers
  waiting behind it, so ten pings may pass before it comes (`UNANSWERED_BEFORE_FIRST`): a page's
  megabytes over a slow line are no silence. A socket that never opens counts as silent the same
  way, and a ticket that hasn't come within 30 seconds (`TICKET_WITHIN_MS`) is asked for again, as a
  request over a connection that died may never be answered. Messages' clients open no second
  connection, as each asks again from its cursor and is sent what it missed, while a feed has no
  cursor and begins with a whole snapshot, which lets go of every loaded page: so the two differ on
  purpose.
- **A change in someone's groups closes their workspace sockets.** Setting a group's members closes
  the workspace sockets of the people it added or removed, and removing a group those of everyone
  who was in it, with 4001 "Your groups changed." (`Host.regrouped`). Each reconnects holding the
  groups its person is in now, and its first frame starts its inbox afresh. A socket being accepted
  as the change lands has read the groups from before it, and has nothing yet to close: the store
  counts each person's changes in memory, and closes the socket the same way once it is held if
  their count moved while it was accepted.
- **A change goes only to the sockets that may see it.** A store keeps its inbox sockets in a map
  from each principal to the sockets that hold it. A change to an ask goes to the sockets under the
  ask's principals (`principalsOf`), each once (`Host.broadcast`), each hearing the ask as its own
  reader reads it (`heardBy`): stamped with what they may do with it (`permissionsOf`), whoever's
  call changed it, so a sharee's reply reaches its owner's own socket as the owner's, and heard
  only where that stamp lets them see it. A person's ask reaches its owner's sockets, and those of
  everyone it is shared with. Hibernation keeps the
  sockets and not the map, so the map is built on its first use after a wake from the attachments
  of the sockets accepted under the tag `inbox`, never reading an agent's wait; a closing socket
  leaves it. An inbox socket another build accepted is closed with 1012 as it is found, so it
  reconnects onto this code.
- **A shared ask reaches its people through the workspace's store.** Its owner's store tells only
  its owner's sockets; the relay carries it to the workspace's store, where `applyShares`, once it
  has moved the pointers, sends it to the workspace sockets under the principals it reaches whose
  reader may see it and isn't its owner (`Host.broadcast`), each frame carrying what that reader
  may do with it, though the relay read it as its owner, and their own snooze and archive
  (`shared_marks`). An ask relayed by its head alone, past 1 MiB, sends no such
  frame. Each socket under a principal it was dropped from whose reader may no longer see it hears
  `{ type: "ask.removed", askId, owner }`, whole or not. Its owner never hears it on their
  workspace feed, whose page leaves out their own asks too. A change in someone's groups sends no
  `ask.removed`: the 4001 close and the reconnect's first frame do that work (RV-26).
- **What changes while a socket opens is kept for it.** Its first frame is read after its groups,
  and in the workspace's store that read waits on the people's stores (`findMany`), while other
  calls run. Meanwhile every frame sent its person is kept for it, in order (`#accepting`), and
  sent once it is held, after its first frame: but for an `ask.updated` about an ask the first
  frame has a later copy of (by `updatedAt`), which would set it back. A socket whose groups
  changed meanwhile is closed with 4001 and sent none of it, as it may hold asks they lost, and one
  sent more than 4 MiB of frames meanwhile is closed with 4001 too ("Too much changed while it
  opened."): each reconnects onto a fresh first frame. Everyone a change reaches who may do the
  same with the ask and has the same marks on it, or none, is sent the one frame, written once: one
  frame for each distinct pair of permissions and marks, not one for each person.
- **Each feed starts from its store's page.** A socket's first frame is its store's snapshot, the
  newest fifty open and fifty closed asks (`PAGE_SIZE`, in the contract), as its reader may see
  them, with each list's cursor.
  The closed list leaves out the asks its reader archived. A page reads on past what it leaves out,
  but examines at most four pages' rows (`AskStore.page`): past them it stops short, and its cursor
  is the last row it examined, so a page's cost never grows with how much its reader archived.
- **The first frame is bounded by bytes.** It is one WebSocket message, so it holds at most
  `FIRST_FRAME_BYTES` of JSON, 16 MiB (`src/core/domain/pages.ts`): half the 32 MiB Cloudflare
  documents for a message a Worker receives, as it documents none for one it sends, until the
  rehearsal measures what is delivered. `boundedSnapshot` keeps the open list from its newest ask
  while the frame holds it, then the closed list from the bytes left. A list cut short carries its
  cursor on the last ask kept, or on its start when it keeps none, so the inbox's `more` pages on
  from there and skips none. Measuring is CPU only: each ask's JSON once.
- **The client merges the feeds** (`mergeInboxes`, `packages/client/src/inbox.ts`) into the one
  `InboxState` the UI reads. Each feed is kept with `applyEvent`. Each ask, by `askKey`, shows once,
  the copy with the later `updatedAt` (a feed's over a loaded page's on a tie), in `open` while open
  and `recent` once closed. The inbox is `live` once both feeds are, and `reconnecting` while either
  is. It is `stopped`, with the `refusal`, once either feed met one no wait would change
  (`reconnecting`, `socket.ts`): any 4xx but 408 and 429, and a 401 only as the sixth in a row, since
  each reconnect asks for a fresh credential. It then keeps what it held. Each list carries on
  (`more`) from the newer of the feeds' cursors, where neither has loaded past, and from the last
  page `more(list)` loaded once there is one. A page that comes back short with more to come stopped
  short on the server, so `more(list)` asks on until a page's worth has come. Each list stops there
  (`reaches`, in the contract), as `mergeNewest` does on the server: an ask a feed holds or hears of
  past that point waits for the page that holds it, so a list never skips what lies between, and is
  kept meanwhile in `heard`, by `askKey`, as it was heard last, for a front end showing it beside the
  lists to read. A feed's snapshot lets go of the loaded pages, and a page that no longer carries on
  from where its list does is let go when it lands. An `ask.removed` frame drops the ask it names, by
  its owner and id, from the feed's lists and from every loaded page.

### A thread's room

Each live thread has a room (`Room`, `space/room.ts`): its peers and their pointers, relayed and never
stored, and the working source of each diagram of the version the thread is at. It is a facet of the
thread's owner's store, named `room:<askId>` (`space/rooms.ts`), so nothing but that store reaches it,
and nothing routes to it by a ref of its own.

- **An inbox asks for a pass at `POST /asks/{id}/room?owner=`** (`RoomTickets_issue`), naming the
  thread's owner as a read does, and offers it on the event socket as it offers a feed's, as
  `loopback.ticket.<ticket>` beside `loopback.v1`. The edge wraps it with its workspace, as a feed's,
  and the room answers the upgrade with `loopback.v1`, as a feed's store does, so a browser that
  offered it takes the socket. Only the person is issued one: an agent's credential is refused with
  403 `reply.not_a_person` before the core hears of it, as an agent is in the room by its own wait. A
  thread the caller may not see is no thread (404), and a closed one has no room (409 `ask.closed`).
- **A pass onto a room is an event ticket.** The store issues it (`roomTicket`) only to someone who
  may see the thread, kept by its hash for its minute in `event_tickets` with the thread, its kind
  (`room`) and whom it admits: their name, the groups and the number of their last removal
  they were read with, and the
  rate their presence is held to (`hz`, below). Its
  owner asks their own store; a sharee asks through the workspace's store (`roomTicketTheirs`), which
  reads them in their groups, as `readTheirs` does, and asks for one only once it holds a pointer to
  the thread under one of their principals, so every room socket of theirs is one its pointers find
  as their access changes; until the relay lands, their inbox doesn't list the thread either. A
  pointer to a closed thread is asked about too, so a sharee is told it is closed (409), as its owner
  is, and not that there is no thread. The socket opens as a feed's does, at
  `CORE_EVENTS_PATH`, and the store that issued the pass spends it. It reads their access again,
  against the thread as it stands, so a pass issued before a change admits only what they may do now:
  they must see the thread, and only its owner may edit. Making the room ready and handing
  it the socket wait on the room, and the store takes other calls meanwhile, so the admission notes,
  before it reads their access, how often the room and their access to it have moved (counted in
  memory while an admission to the room is in flight, and dropped once none is), and once the room
  holds the socket catches up with what moved:
  a thread closed meanwhile has its room finished, a new version starts it afresh, and a change to
  what they may do closes their socket with 4001. The thread is marked live before anything is asked
  of its room, so whatever lands meanwhile reaches it.
- **The store hands the room the upgrade as a request of its own:** the upgrade's `Upgrade` and
  `Sec-WebSocket-*` headers, and whom it admits (`x-loopback-room-admit`), so no header of a client's
  reaches the room.
- **The store drives the room as the thread moves; the room never reads the thread.** Before its
  first socket, the room is seeded with the current version's diagrams at revision 0, whatever kind
  of thread it is, and the thread is marked live (`room_live`, on the thread: nothing else lists the
  rooms). A new version starts it afresh (`reset`), a verdict, any reply but a question back,
  freezes the version (`freeze`), and an agent's wait on the thread lists the agent among its peers
  until its last wait ends. Closing the thread, by any reply that closes it, the agent's close or an
  expiry, finishes the room (its sockets closed with 1000) and leaves it owed its deletion, which
  the store's alarm pays a moment later in a call of its own: deleting a facet aborts any call still
  running on it, as the finish still is as its answer lands, which the platform logs as an
  exception. Once it is deleted, the thread is marked no longer live. The store's erasure ends every
  room still live before its storage goes, as its `deleteAll` is not sure to end a running facet, in
  two calls the core makes of the store: the operation `finishRooms`, called as the store's person
  through `call` with its version envelope as every call is, finishes each room, and `erase`, the
  next, deletes each, calling none first, which ends it whatever its state, so one that couldn't
  finish is ended all the same. The finished ones go before the store stops taking calls
  (`deleteFinishedRooms`), with its other calls between, as the platform gives a store that takes
  none 30 seconds (`blockConcurrencyWhile`) and a person may have thousands; what is left is deleted
  once the store has ended whatever it was doing (see "How a store is emptied"). A room it can't delete fails the erasure once every other room is ended, as rooms it can't
  list do (`core.rooms_unfinished`): it erases nothing, to be run again, both calls. A call to a
  room that fails is logged (`core.room_unmoved`) and the thread's change stands; the next socket
  admitted brings the room back to the thread's version. So is a read of it that fails for an
  agent's read, which answers without what the room holds (below). One that closes someone's
  sockets, or finishes the room, leaves what it owes on the thread's flag (2, a close of every
  socket but the owner's; 3, the room's finish, then its deletion; 4, its deletion alone, as every
  finish leaves it), in the same transaction as the store's alarm is set for it, and the alarm pays
  it (`roomsJob`), backing off from 5–10 s to five minutes until it lands. A room owed its deletion
  is no longer live, so nothing calls it again. The rooms job runs first in the alarm and pays only
  what was owed as it began, so a room finished in a run, by it or by a job after it, is deleted in
  the next. The flag is cleared only once the room is deleted.
- **A change in someone's access closes their room sockets with 4001,** as for feed sockets, and each
  reconnects with a fresh pass, admitted with what they may now do, or refused. Who changed is known
  where the change is made. As the owner changes a thread's audience, or takes out someone who is
  leaving, the owner's store closes the sockets of those it no longer names, or of everyone but the
  owner when it lost a group or the workspace. As a group changes, or
  a removal begins, the workspace's store has the owner's store of each thread still open shared with
  them by its pointers close their sockets and void their unspent passes (`leaveRooms`). A group
  change names only those it took out, as being put in a group takes nothing from anyone, and owes
  each owner's store a leave, kept in `room_leaves` in the change's own transaction: the change never
  waits on an owner's store, and the workspace's store's alarm delivers each leave (`leavesJob`),
  logging an owner's store that doesn't answer within 30 seconds (`ANSWER_MS`,
  `core.rooms_unreached`) and trying it again, backing off from 5–10 s to five minutes, until it
  does. A pass issued before the change admits its holder until the leave lands, which then closes
  their socket. The change sets the alarm for its own moment, so while the owners' stores answer the
  leave lands as soon as the platform runs it: the code adds no wait but a round of calls for each
  16 owners queued ahead, milliseconds locally. An owner's store that doesn't answer, or whose
  room's close fails, holds the socket open until it does, and then up to five minutes more, the
  longest wait between tries. A removal reaches the owners' stores last, once its own side is done,
  which never waits on one: every one is tried, and then it fails as the first that failed did, to
  be run again. Its mark keeps the groups the person was in as it began, so the run after finds the
  threads they had by a group, though they have left them by then.
- **A room holds each socket's presence to the plan's rate,** `Budgets.roomHz`: 20 frames a second
  on Paid and 10 on Free. The edge adds it to `RoomTickets_issue`, the pass carries it, and the room
  keeps it on the socket and says it in `admitted.hz`, so the canvas throttles to it. Each socket's
  pointers and its selections each have a bucket of a second's worth, refilling as it goes, in the
  room's memory alone: a frame with no token is dropped, never relayed. A pointer that has gone
  takes none, as one dropped would leave the others drawing a pointer no one holds, and nor does a
  hello. A socket whose pointers, selections and hellos in one window of a second, from the first it
  counts, come to more than four times its rate is closed with 1008. Edits are neither dropped nor
  counted: dropping one would stall the order the room keeps, and a canvas that reconnects sends
  every edit it holds back to back. A `hello` names at most 200 documents, and the room answers each
  once; it is counted toward the 1008 close, as each one ahead of the room draws a whole source,
  though a client says one as it is admitted and a canvas may say another to catch up. Whatever
  reaches the room from a socket it has closed, with 4001, 4002, 1008, 1012 or 1000, is heard no
  more: the room marks the socket's attachment as it closes it (`Room.#close`), so a client that
  never answers the close edits nothing with what it may no longer do. Whatever it closed one for, it
  tells the others at once who is left (`#tellWhoLeft`), without waiting for that answer.
- **An agent's read reads what the room holds, and never makes a room.** While it is the person's
  move on a review with a diagram, `read_ask` (`readAsk`, `core/agent.ts`) asks the owner's store
  what people are editing in it, at the version it read (`workingOf(askId, version)`,
  `space/working.ts`, owner-only). The store reads the thread's `room_live` flag first and answers
  nothing unless the room is live, owed a drop or not, so the read never decodes the review, makes a
  facet or sets the flag; only then does it read the review and the room's documents
  (`Room.documents()`, read only). It keeps each document at that version, past revision 0 and not
  emptied, on a Mermaid diagram block of the version, whose source differs byte for byte, positions
  included, from what the person last sent of it on that version, a question back's `diagrams`, or
  else from the version's (`lastSent`, `domain/ask.ts`), and reads the thread only when one is
  left to compare. A read at a version the review has moved on from answers nothing. It answers each
  with the source it compared it with, and `read_ask` diffs from that source, so the one thread read
  decides both what is told and what its edits are counted from, even when a reply lands between
  `read_ask`'s two reads. `read_ask` tells the agent of them after the thread and carries them over
  HTTP as `working`, without that source; a room whose read fails is logged as `core.room_unmoved`,
  and the read answers without them.
- **The client joins a room with `room(ask, { revs })`** (`packages/client/src/client.ts`), on the
  socket a feed's is opened on (`ticketedSocket`) and with its reconnects (`RECONNECT`), each with a
  fresh pass. Once admitted it says `hello` with what `revs()` says then, on every reconnect too, and
  it drops what it is given to send while it is away. Before its socket ends it is admitted on the
  next, says `hello` there and closes the one before, `open` throughout ("Live updates"). It
  reconnects after any close but the room's 1000, a 4001, a 4002, a 1012 and a 1008 among them, and
  ends at a 1000, on `close()`, or when a pass is refused with 403, 404 or 409, which no wait would
  change: its `state()` says which.

## An ask's audience

The asker shares an ask by setting its audience (`PUT /asks/{id}/audience?owner=`,
`Asks_setAudience`): the whole workspace, some of its groups, some of its people by id, or no one.
Whoever it reaches may only see it. Only the person shares, with their own credential, and only on their own ask, which they name by its owner,
themselves, and id: any other owner is no ask, and reaches no store. The edge first checks that
everyone it names but the caller is one the deployment's `people` port lists (422
`audience.unknown_person`, "The ports"), as only the deployment knows who is a member. The core
refuses more than a hundred groups or a hundred people (422 `audience.too_many_groups`,
`audience.too_many_people`), checks the groups with the workspace's store (`unknownGroups`, 422
`audience.unknown_group`), and refuses someone whose removal from the workspace has begun
(`sharingWith`, 422 `audience.unknown_person`, "Stamps"). Then it sets it in the asker's store
(`setAudience`, `space/audience.ts`), which keeps each group and each person once, in order, leaves
the owner out of the people (an owner is never their own sharee), leaves the `people` key off an
audience of no one person (it is optional in the contract, so an edge from before people still reads
it), and tells the asker's own inboxes. Who may do what with it is `permissionsOf`, in the contract,
and the asker's store is the truth: every read of it there, by anyone, is held to it, and every ask
it serves is stamped with what its reader may do with it (`Ask.permissions`, `toAsk`), which a front
end offers its moves by. Every ask names who raised it and its audience, `UNSHARED` as it opens; a
row that names neither can't be read, and is left out and logged as any row that doesn't decode is.
`permissionsOf` gives anyone but its owner `see` and nothing else, as only the person answers their
own agent, and no one else's words reach it. An audience still carries `canDecide`, which older pages
read and send: it is taken, kept false, and read as false from a row that says otherwise (`recordOf`).
No one, its owner included, may ask back on an update no agent
follows, one telling of a call auto mode blocked: `permissionsOf` gives no one `askBack` on it, by
`Shareable.unheard`, which the store's record says (`unheard`: an update that keeps a tool call in
`hook_request`), and the store refuses a question back on it with 422 `reply.invalid` before it asks
who may (`checkHeard`). A relayed ask's head carries `hook` and `unheard`, so the workspace's store
stamps a sharee's frames as the owner's store stamps their reads. Whatever reaches an agent of
someone else's reply names them (`replies.ts`).

- **Pointers.** The workspace's store lists a shared ask from `shared`: one pointer for each
  principal it reaches (`w`, `g:<group>`, `u:<person>` for each person it names; never `u:<owner>`,
  whose own feed has it), keyed `(principal, state, at, ask_id, owner)`: `state` 0 at when it opened
  while open, 1 at when it closed once closed, and the owner beside the id, as ids are unique only
  within a store. Setting a pointer moves the open one to where the ask closed, or keeps one where
  there was none (`SharedStore.set`); `can_decide` is written only when it changed. Removing a group
  drops its pointers in one statement before the group goes, and an ask that still names it gets
  none back: `applyShares` sets no pointer for a group the workspace doesn't have. Removing a person
  takes them out of every audience that names them, sets no `u:<person>` pointer while it is under
  way, and drops theirs in one statement as it ends ("Removing a person"); no share made before it
  points at them again ("Stamps").
- **The relay.** A person's store writes a `relay` row in the transaction of each change to a shared
  ask, or one that stopped reaching someone: setting its audience, a reply, the agent's move
  (`update`, a plan's next round) and a close (`close_ask`, the hooks job's expiry, the gone job's,
  and `terminal_answered`'s); and after a
  change in whether an agent waits on it, which no transaction writes (RV-8). One row per ask: each
  change raises its version and merges the principals it dropped. A change to an ask shared with no
  one reads and writes nothing of it. The change's last write makes the relay job (`relayJob`,
  `space/relay.ts`) due, setting the store's alarm in the same transaction, so the row and its alarm
  commit together (a waiting flag's row is written with its alarm in a transaction of their own).
  The job reads up to fifty rows in ask-id order, reads each ask as it then stands, and sends the
  head of them that fits a batch (`firstBatch`: the first always, then up to fifty asks and 1 MiB of
  JSON) to the workspace's store (`applyShares`). An ask past 1 MiB, its thread holding every
  version it replaced, goes by its head alone (`ask: null`): its pointers move, and its people see
  it on their next page. Each row is deleted only at the version sent. Nothing queued stops the
  queue for good: an ask it can't read, its row or its thread, is dropped from the queue and logged,
  while one it couldn't read for now, a storage error say, stays; a row whose dropped principals
  don't read is relayed as dropping none. A batch not taken stays, and is sent again 5 to 10 s on,
  doubling to five minutes, each wait drawn between half its back-off and all of it, so stores that
  failed together spread out (`retryAfter`, as every store's queues wait); after three in a row that
  the workspace's store refused, the first ask queued goes alone, and if the store refuses that too,
  it is logged and dropped, and the asks behind it go on. Only the store's answer is a refusal, a
  failure it gave or a defect it returned: a call it never answered, every try rejected by the
  platform as the object reset or was overloaded or the transport failed (`callSpace` dies with
  `SpaceUnreachable` once its tries are spent), or none answered within 30 seconds (`ANSWER_MS`), or
  refused as `Outdated` until the client stopped waiting for the store to move onto its code
  (`SpaceUnreachable` too), backs off the same way and counts toward no refusal, as does an ask the
  person's store couldn't read for now, so an outage of the workspace's store drops nothing, however
  long. There `applyShares` sets each current principal's pointer and drops each dropped principal
  the ask no longer reaches, so a share undone and done again before the relay ran keeps its
  pointer. Each run takes the number of its read before it reads any ask (`RelayStore.readNumber`,
  one row of `relay_reads`, raised by one each time), and every head it sends carries it; a row's
  own version can't serve, as it begins again at 1 once the row is deleted. The call leaves only
  once the number is stored (the output gate), so none is given out twice. `applyShares` takes a
  head only from a read at or above the latest it took of that ask, which it keeps by owner and ask
  (`shared_versions`) in the pointers' transaction: one below, as a batch whose 30 seconds ran out
  and that landed after the one sent in its place, moves nothing, tells no one, names no one, and
  is answered as taken; one at it is the same batch tried again, taken again so that its answer
  names whom to let go. Those numbers go with the owner's pointers as their removal begins. A head
  with no number, from a person's store on the release before during a deploy, is refused as
  `Outdated` ([versioned messages](versioned-messages.md), section 1), and the relay keeps it until
  that store's newer code sends it. Once the workspace's erasure has begun, or the person's
  removal, it refuses (`SpaceErasing`), and the relay keeps its rows, dropping none. That check
  and every pointer the batch moves are one transaction, so a removal never lands between them, and
  a batch that fails partway moves none. The relay is not the ask-events port: it runs whether or
  not the host gives that port.
- **Stamps.** A share by name outlives no departure. The workspace's store keeps the number of each
  person's last removal (`departures`), which `beginRemoval` writes, 0 for someone never removed.
  Before it sets an audience that names people, the core reads in one transaction of the workspace's
  store (`sharingWith`) which of them is being removed, whom it refuses, and every other one's
  number; the owner's store stamps each person the audience names anew with it (`audience_epochs`,
  JSON by person, beside `audience`), and one it named already keeps the stamp it had, as leaving
  someone in an audience shares nothing with them anew. So a share whose number was read before a
  removal began carries the one they had until then, whenever it is set. The stamps are the stores'
  own: no answer, frame or recorded change carries them, and the contract doesn't name them. The
  relay's head carries them (`epochs`, left out when the audience names no one person), and
  `applyShares` sets `u:<person>` only for someone whose stamp is their number now; anyone else it
  names it answers with the asks naming them so, and the owner's relay takes them out of those
  audiences before it forgets the batch, as it does someone being removed, but only from an ask that
  still stamps them as the batch carried it (`letGo`), so a share its owner unshared and made anew
  with them while the batch was sent stands. Every path by which the workspace's store reaches an
  owner's store for a sharee, a call or an inbox socket's first frame, reads the reader's number
  there and hands it on beside their groups (`Sharee.epoch`, which `Owners` requires, so the
  compiler finds a path that doesn't), and the owner's store counts them among an audience's people
  only when their stamp in it is that number (`audienceFor`, the audience `permissionsOn` hands
  `permissionsOf` for every read there and every ask it serves), so a read by id, a reply, a file or
  a page never shows them a share made before they last left, even while its audience still names
  them. A stamp or a number that isn't there is 0: an audience set before stamps stamps everyone 0,
  so someone who has left before gets no pointer and is let go; and a reader from a workspace's
  store on older code, which has numbered no removal, is at 0. Their removal's calls of the owners'
  stores carry its number, and `removeSharee` takes them out only of a share whose stamp is below
  it.
- **The page.** The workspace's page for a reader (`sharedPage`, served as its `page` and its
  sockets' first frame) is one scan of `shared` per principal the reader holds (`readerPrincipals`):
  their own, `u:<me>`, which holds only what others shared with them by name, as no ask points at
  its owner, the workspace, and each group the store finds them in on every call. Each scan leaves
  out the reader's own asks and, on the closed list, those they archived, and examines at most four
  pages' rows (`SCAN_PAGES`), as a person's store's page does, so a page's cost is about a page per
  principal, never what was archived. `mergeNewest` merges them by position, each ask once by
  `askKey`. Then each owner's asks it names are read from that owner's store as the reader
  (`findMany`), all owners at once: a stale pointer, which the owner no longer shows them, is left
  out, and the page keeps the merge's cursor, so it may come back short. An owner whose store fails
  as it is read has their asks left out the same way, logged, so one person's store never fails
  everyone's page and workspace feed: as a warning when the store never answered,
  `core.shared_asks_unreachable`, and as an error, `core.shared_asks_unreadable`, when it died of
  anything else. So has an owner the registry doesn't hold, or whose removal has begun: their
  store is never called, which would make it learn its name and join the registry again. The core
  merges that page with the reader's own store's, by `askKey`.
- **One shared ask.** A sharee reads, replies to and reads the files of another person's ask through
  the workspace's store (`readTheirs`, `replyTheirs`, `fileTheirs`), which calls the owner's store
  as them, holding the groups it found and the number of their last removal ("Stamps"); the owner's store
  applies the audience. An owner the workspace's registry doesn't hold (`people`) is no ask: its
  store is never reached, so a name a caller makes up never makes a store. A reply is never
  retried, a read is. The file is read from under the owner's store's ref.
- **A sharee's marks** on another person's ask, their snooze and archive, live in the workspace's
  store (`shared_marks`, by person, owner and id), beside the pointers the page scans, so leaving
  out what they archived is a probe there and never a call to the owner (RV-3). `markShared` reads
  the ask from its owner first (one they may not see is no ask; a snooze needs it open, an archive
  closed), tells the reader's workspace sockets once their marks changed, and refuses once the
  erasure has begun, or the reader's removal. The owner's store is read with the workspace's store
  open to other calls, so both checks, and that the owner may still be reached, are made again in
  the transaction that writes the mark. Marks on a person's own asks stay in their store.

## Pictures

A workspace has a picture, and each person has one, which a host serves where it shows a letter
tile or initials. The core stores, transforms and serves them, so a core that serves one workspace has
them too, with no copies to make. A picture lives in the workspace's own bucket (`FILES`),
under the space that holds it:

- a workspace's, at `spaces/<workspace ref>/pictures/<id>.webp`;
- a person's, at `spaces/<person ref>/pictures/<id>.webp`, in each workspace they are in.

A ref is the space's own Durable Object id (`refOf`). The host picks the id, 128 random bits in
base64url, and gives a person's copies in each of their workspaces the same one.

The host calls four things on the core, each by the holder, which is
`{ kind: "workspace" }` or `{ kind: "person", person }` (`PictureHolder`), so no person's id can be
taken for the workspace:

- `setPicture(space, holder, id, body, length)` reads the body, checks it and stores the result
  beside the holder's other pictures.
- `keepPicture(space, holder, id, held?, own?)` deletes the holder's pictures stored before that
  one, and with `held` only if that is still the newest they have apart from it and the host's own
  strays it names in `own`, which it then deletes too, with `held`, wherever they were stored.
- `readPicture(space, holder, id)` streams it back, from under that holder's files alone, so an
  id typed into another holder's address is a 404.
- `removePicture(space, holder)` deletes the holder's pictures.

A holder's picture is the one its host names. The host stores a new one, records its id, and only
then keeps it, so a record that fails, or an answer lost on its way back, leaves the picture the
host names where it was, beside a stray that the next keep takes away. A keep deletes only what was
stored before its own picture under `pictures/`, and the picture it holds and the host's own strays
it vouches for (below), never a later one that raced it, so of two keeps that race the later picture
stays, and an id the holder has no picture at deletes nothing.
A host that copies a person's picture into one of their workspaces passes, as `held`, the id it
read as theirs there when the copy began, or `null` for none. If they took a new picture there while
the copy was on its way, the keep finds it newer than `held` and is refused, 409 `picture.changed`,
deleting nothing and naming the newest picture in `newest`, so the copy never deletes the picture they
just took; the copy stays beside it until a later keep. One stored the same millisecond as `held`
counts as newer. The keep decides by one listing and deletes only the keys that listing showed, the
picture held last: R2 has no conditional delete, so a picture whose put commits after that listing
is never deleted for it, whatever time R2 stamps it with, and a run that fails partway leaves `held`
for the next to decide by. A picture stored since and never kept, as a refused copy or another
copy on its way, refuses every keep naming that `held`, so the host vouches for its own strays in
`own`: copies it stored for that holder itself, by its own log of its `setPicture` calls for that
holder in that workspace, and doesn't name as their picture. It keeps again with the same `held`,
adding `newest` to `own` when it is one of those, and stops on any other picture: one not in its own
log, which is hers or a rival copier's, or the copy it names as their picture, as a rival's that won
is. `held` stays the anchor, so what was stored since it counts whatever is vouched for, and the
loop ends, as the strays are finite. Holding `newest` in place of `held` would count a picture she
took between the two as older, and delete it. A keep that happens deletes what `own` names, and
`held` unless it is the copy, wherever it was stored, before the copy or after it, as either is
after a picture the host stores again, which keeps its first stamp; a refused keep deletes
nothing, `held` included. `own` naming the copy or `held` is the host's bug, thrown as a
`TypeError` before anything is deleted: neither is a stray of the host's own.
Of two copies that race, one that compares before the other is stored keeps and the other is
refused naming it, or both are refused naming each other, and neither is deleted. A person's own
upload passes no `held`: it is the newest by definition.
`keepPicture` is in `REPEATABLE_CALLS`: a run that failed partway is finished by the next, and a
compare-and-keep run again finds `held` gone with the rest and keeps again, unless the first left a
picture stored between the copy and `held`, which no keep deletes. The second run then counts it as
stored since, as it counts every picture once `held` is gone, and is refused naming it, deleting
nothing: a repeat may answer otherwise, and deletes nothing the first left. The check is the
core's own: at most 10 MB, as many bytes as `length` says, a JPEG, PNG, WebP, GIF, HEIC or
AVIF by what `IMAGES` reads from its bytes (never SVG, which it doesn't resize and which can carry
script), and at most 12,000 px a side and 100 MP. Then `IMAGES` makes it a 256 px WebP, cropped to
the face for a person and to what stands out for a workspace. Whatever of the image's metadata
`IMAGES` kept, the core walks that WebP's RIFF container and drops its `EXIF` and `XMP ` chunks,
which can say where a photo was taken, clearing the flags for them in `VP8X` and fixing the RIFF
size (`withoutMetadata`), and that is all that is kept: a WebP it can't walk whole is refused, not
stored. The refusals are 413 `picture.too_large`, 415 `picture.type`, 422 `picture.unreadable`, 422
`picture.dimensions`, 501 `picture.unavailable` when the core declares no `IMAGES`, and 503
`picture.limit` when the account's month of transforms is spent (Images' error 9422). The previous
picture stays through every one. An id names one stored picture for good, as a picture is put only
where none is (R2's `If-None-Match: *`): an id the holder already has a picture at is answered 201
at once, before a byte is read or `IMAGES` asked, and that picture keeps its first stamp.
`setPicture` is not in `REPEATABLE_CALLS`: its body is spent by the first run.

Each copy is transformed by the core that stores it, from the bytes it was handed, rather than
copied from one workspace's bucket to another's. A copy is then the same work as an upload, with
the same checks, and a core never trusts that another's bytes are a picture it made. A copy of an
id the core already holds, delivered again or stored again as a host converges, costs one look in
R2 and no transform. `IMAGES` holds no state, so every core can be bound to one account's Images,
but they then share that account's transforms for the month: one workspace's uploads can spend
them, and every core answers 503 `picture.limit` until the month turns.

No new erase covers pictures, as they are files under the space that holds them, and the erases
that exist take them. Removing a person erases their files, whether or not the registry holds them,
and so their picture, which a host may have kept for someone who never opened Loopback ("Removing a
person"). Erasing a workspace erases its own files, its picture among them, and those of each
person its registry holds ("The registry"). A picture kept for someone the registry doesn't hold
isn't reached by it, so a host that keeps such pictures removes each such person before it erases
the workspace, or deletes the bucket. Keeps, reads and removals need no `IMAGES`.

## The ports

`createEdge` takes one function per port. Each is `(env) => port`, called once for each `env`
object the Worker is handed, and what it returns serves every request after. Pass the Worker's own
`env` to the edge's `fetch`, never a copy: the edge keeps a deployment for each `env` object, so a
copy made per request rebuilds its ports, its MCP endpoint and its memory of each core's revision
every time.

- `gate`: who is calling. `authenticate(request)` answers `Admitted`, or fails `Unauthorized`, with
  the reason the caller is told and, when the gate names one, its 401's challenge (`challenge`, the
  `WWW-Authenticate` value), which the edge sends in place of its own `Bearer realm="loopback"`.
  `Admitted` holds the `access` (`workspace`, `space`, `actor`, `role` and `as`), when the credential
  runs out, the challenge of the 401 its caller is answered from then on, where the gate names one
  (`challenge`), and the verified token's `claims`. `role` is what the caller is in the workspace,
  `owner`, `admin` or `member`, which `whoami` answers and the core reads for who may manage groups.
  `as` is `"person"` for the person's own credential, as their inbox holds, and `"agent"` for one
  their agents hold (see "Only the person answers", below).
  `authorizationServers` lists the logins that issue its credentials, for MCP clients to find.
  `tokensGate` and `jwtGate` are the two the package ships:
  - `tokensGate(setting)` reads `LOOPBACK_TOKENS`, which gives each person two tokens, `{"<name>":
    {"inbox": "<token>", "agents": "<token>"}}`. The inbox's lets them in as the person, and the
    agents' as one of their agents, and every person it names is an `owner`. Each token must be at
    least 32 characters, not one character repeated, and no one else's, the person's other token
    included. A setting it can't trust, one giving a person anything but their two tokens among
    them, answers every request with `NotConfigured`, naming the person and the shape but never a
    token, and so does a person named with space before or after their name, or with a name the
    rule every display name is held to refuses (`nameProblem`), saying why, without the name.
    `readTokens` reads it the same way, for a deploy to check first. A token says nothing of a
    sign-in, so every caller it lets in is fresh without bound (`"unbounded"`).
  - `jwtGate(options)` takes `as(claims)`, which says from a verified token's claims whether it is
    the person's or an agent's. It is required: read a token as the person's only when the login
    says so. Given `website(claims)`, it says too whether the token was issued to a client whose
    code goes to a website (`Admitted.website`), which runs none of the plugin's hooks, so `/mcp`
    lists it none of the plugin's tools and answers a call to one as a call to a tool there is none
    of; without it, no token is, and every token gate's caller keeps them. `audience`
    names the audiences whose tokens are good for everything, and `mountAudiences` those whose tokens
    are good for one mount alone, each with the mount's name (`Admitted.only`): every other path
    refuses such a token, whatever else it is for, and it is let in only as DPoP, for its device. An
    audience named in both refuses the gate as it is made. `deviceClaim` names the claim that says which device that is, such as the
    id the login keeps the device's sign-in under, and such a token without it is refused; unset,
    the device is the thumbprint of the key the token is bound to. `algorithms` names the
    signatures a token may have, `EdDSA`, `ES256` and `RS256` unless it's given. With
    `ML-DSA-87-ES384` among them it takes the joined signature of RFC 10073 too
    (`@loopbacktools/server/composite`): alone, or beside the one a login is leaving while tokens
    signed with that still live. Such a token names its key by `kid` in the same key set, which is
    fetched once for both, and the key decides its kind, never the token's header. Once its
    signature is checked, jose checks its claims as it does any other token's, and everything below
    holds it just the same. The Worker needs the compatibility flag `webcrypto_modern_algorithms`.
    Without it, a token of that kind that names one of the login's keys is answered as a fault of
    the deployment, 500 `server.not_configured`, and never 401, at which a client may throw its
    sign-in away. An empty list refuses the gate as it is made (`NotConfigured`). The caller's role
    is the one value the login signed in the `role` claim (`roleClaim`
    names another), and `member` for anything else, a list of roles among it. Every token must carry
    an `exp` that is a finite time, which is when its admission runs out, and one without is
    refused. With `maxLifetimeSeconds`, every token must carry an `iat` too, and one issued to live
    longer than that, `exp` less `iat` by the login's own clock, is refused however little of it is
    left, as is one whose `iat` is further ahead of the edge's clock than that, so none let in has
    more than twice the most left: set it to the lifetime the login issues tokens with, and a host
    waits that long, plus the most the login's clock may run ahead of the edge's, before
    `removePerson` ("Removing a person"), which holds while the login stamps `iat` when it issues a
    token. Without it, any `exp` is taken, and the host must wait out the longest token the login
    issues. One that is no positive number of seconds, `NaN` among them, refuses the gate as it is
    made (`NotConfigured`). With `maxAuthAgeSeconds`, the gate reads the person's sign-in from the
    token's `auth_time` and hands the core, with the caller (`Caller.freshUntil`), the instant it
    is no longer recent, that long after `auth_time`, or after the edge's now when `auth_time` is
    later, so a login's clock running ahead stretches nothing, or `"never"` for a token without an
    `auth_time` that is a finite time; it refuses outright one whose `auth_time` is later than its
    `iat`, or than the edge's clock when it has none, by the whole second. Without it, every caller
    is `"unbounded"`. Every gate says a caller's freshness, which is required, and a caller whose
    freshness the core can't read is refused as never recent. It looks nothing up: the core compares
    the instant with its own clock as an operation that deletes, or changes who holds authority,
    runs, and refuses one at or past it, so a sign-in exactly that long ago is stale, with 403
    `auth.reauthenticate`, changing nothing: removing a group and setting who is in one.
    Nothing else is refused for it, an agent's tools among them, and nothing travels over
    the inbox's socket but what the stores send it. The core never learns the option or the claim.
    One that is no positive number of seconds refuses the gate as it is made. A token bound to a
    client's key, one whose `cnf` carries a `jkt` (RFC 9449 §6.1), is let in only as
    `Authorization: DPoP <token>`, with a proof of that key in a `DPoP` header (RFC 9449 §4.3,
    §7.1): one JWT, its `typ` `dpop+jwt` and its `alg` ES256, signed by the public P-256 key in its
    `jwk`, whose RFC 7638 thumbprint is the token's `cnf.jkt`; its `htm` the request's method; its
    `htu` the URL called, compared as `URL` normalizes it, without query or fragment; its `ath` the
    token's SHA-256, base64url; and its `iat` at most 60 seconds behind the edge's clock and 5
    ahead, by the whole second. The gate checks the token and its proof and nothing else: it keeps
    no `jti` and issues no nonce, so a proof is good for its one method, URL and token for the
    minute its `iat` allows, and dies with its token. A bound token sent as `Bearer` is refused
    (§7.2: "MUST reject"), and so is a token sent as DPoP with no `cnf.jkt`. Every refusal of a
    token sent as DPoP, and of a bound one sent as `Bearer`, is answered 401 with
    `WWW-Authenticate: DPoP error="invalid_token", algs="ES256"`, or `error="invalid_dpop_proof"`
    when the proof is what failed, the reason in the problem's message. A failure in checking a
    proof that is no refusal of it, jose's or WebCrypto's of the key it carries, is no fault of the
    client's: it dies, 500 with an incident id, as one checking the token does. A token with no
    `cnf.jkt` sent as `Bearer` takes no part in any of it, and its refusals carry the edge's
    `Bearer` challenge. `htu` is compared with the request's own URL, or, with `publicOrigin`, with
    the request's path at that origin, for a deployment behind a hop that hands the gate another
    URL than the one its clients call. A `publicOrigin` that is no origin as `URL` writes one, with
    no path, query or trailing slash, refuses the gate as it is made.
- `cores`: `of(workspace, access, requestId)` gives the binding to the core that holds a workspace,
  as it carries the core's calls (`CoreRpc`, `@loopbacktools/server/wire`), which the edge reads
  through its adapter (`coreCalls`). `access` is what the gate verified, for a call it let into that
  workspace, or `null` for a workspace read from an upload address or an event ticket, which anyone
  can type. `requestId` is the id every edge line names the request by and its client is told in an
  incident, so an adapter the deployment reads a core through itself, as a router that waits for a
  core to serve, names the request on the line it pages; a port that doesn't need it ignores it. An
  adapter makes no core, through `of` or any call on what it returns, `revision()` included (see
  "How a deployment composes them"), and with `null` answers a workspace it doesn't hold as the
  call's own "not found".
- `admit` (optional): the deployment's last word on a caller the gate let in. It sees the `Admitted`,
  the live request, whose body it must not read, and the request's scope, its id and `waitUntil`, as
  a meter's does, for what it does after the answer, such as recording a refusal. It answers a
  `Refusal` (`status`, `code`, `message`, `retryAfterSeconds?`, `kind?`) or `undefined`. It runs for
  every `/mcp` request, an agent's `tasks/get` polls included, so a rate limit allows for polling.
- `meter` (optional): wraps a core, as the edge reads it (`CoreCalls`), in whatever the deployment
  records of the calls made through it.
  Its scope names the `workspace` whose core it wraps and who the gate let in, `admitted`, which is
  `null` for an upload or a socket opened with a ticket, beside the request's id and `waitUntil`.
  The core it returns passes every argument of every call on: for the six that open an ask,
  `askQuestion`, `requestReview`, `requestAction`, `sendUpdate` and the hooks' `reviewPlan` and
  `askPermission`, all five, `mode` included, or a refusal of new asks stops nothing that goes
  through it. `CoreCalls` requires each of them in position (`client`, `wait` and `mode`, each
  possibly `undefined`, but for the hooks' `wait`, which they always take), so a wrapper that drops
  one doesn't compile. It passes `cancelCall` on too, or a cancel that a 2025-era MCP client sends
  without leaving never reaches the call (see below). An outcome of `not_opened` means nothing was
  opened, so the meter records nothing for it. A meter records what a call returns, and counts
  nothing: a blocking call returns only once the person replies or its wait runs out, and a client
  that leaves before then can end the request, and the meter's await with it. Counting is the
  ask-events port's ("The ask-events port"): every ask opened is an `opened` change, whatever came
  of its call. A meter that wraps the `wait` lets its `progress` throw reach the core, which is how
  the core hears its caller has gone (see below).
- `feedback` (optional): where agents' reports of problems with Loopback go (`submit_feedback`), a
  `FeedbackSink`. It is handed each report once, as the shared feedback schema Cloudflare's
  `submit_feedback` sends, which names no one, with its reporter: the HMAC-SHA256 of the caller's
  actor id, keyed by the sink's own `reporterKey`, for its limit of each reporter's reports. It
  succeeds with its own submission id, if it has one, or fails with why it didn't take the report:
  `TooMuch`, `Busy`, `NotAccepted` or `Unreachable`. Without it, the deployment has no
  `submit_feedback`: the tool isn't listed, a call to it is answered as a call to a tool there is none
  of, and its route isn't found. See docs/agent-tools.md, "Feedback".
- `budgets`: what a waiting agent costs, and how many pointer and selection frames a thread's room
  relays from each socket a second (`roomHz`, "A thread's room"). `budgetsFor("free" | "paid",
  overrides)` builds them.
- `people`: who a workspace's groups can hold and its asks can be shared with, which an inbox's
  group picker and Share menu list (`GET /api/v1/people`), and which `Asks_setAudience` holds the
  people a share names to ("An ask's audience"). `list(access)` answers each person in the workspace
  the caller's verified `access` opens, once, as the gate names them, with their email where the
  deployment gives one (`Person`, an `Actor` with an optional `email`), so one edge serving many
  workspaces answers each caller with their own workspace's people. A lookup that is briefly
  unavailable dies with `RetryLater`, as a `cores` adapter's does. The edge serves it without
  reaching a core, and asks it for a share only when the share names someone other than the caller.
  `tokensPeople(setting)` lists each person `LOOPBACK_TOKENS` names, in its order,
  `{ id, name: id }` with no email, their inbox's and agents' tokens being one person, to every
  caller alike, as its deployment has one space; a setting it can't trust answers `NotConfigured`,
  as the gate does. `NO_PEOPLE` lists no one, for a gate that names no one up front, so a share
  there names no one but its owner, whom the core leaves out.
- `inbox`: `url(link)` says where a person finds a space or one of its asks, and `home(origin)`
  where their inbox opens, which `/llms.txt` tells agents. `APP_INBOX` is the inbox
  `@loopbacktools/app` serves, on the edge's own origin. `inboxAt(origin)` is the same paths on
  another origin, and `inboxOriginOf(value)` reads a setting to that origin (an http(s) URL, else it
  throws), or to `undefined` when the setting is unset, empty or blank, so a deploy, its config and
  its Worker read one value the same way. An inbox on another origin (a deployment's own front end,
  or a headless one) calls the API from a browser across origins: the edge allows exactly
  `new URL(inbox.home(origin)).origin` on `/api/v1/*`, with `Vary: Origin`, a 204 preflight, and
  `Retry-After` and the contract and build headers exposed. Any other origin gets no CORS headers,
  and there are no credentials: the API takes bearer tokens. `/mcp` and the event socket are not
  covered, as agents are not browsers and the socket's ticket is its credential.

`createEdge(ports, mounts)` takes the deployment's mounts after its ports, none when it has none:
units of the deployment's served behind the edge, which the edge names nowhere. A `Mount` has a
`name`, its own among the edge's mounts; the `paths` it answers, as `run_worker_first` patterns,
`/x/*` for every path under `/x/` or one path, none taking a path the edge's own routes or another
mount's take; the headers its paths speak, `headers`, each by its name with the value every answer
to its paths names, as Messages' `Loopback-Messages-Revision`; its skill files, `skills`, each skill
in a folder of its own; the names of the tools its part registers, `tools`; the MCP extensions its
part serves beside its tools, `extensions`, by their ids; `cores(env)`, how its cores are read from
the environment, each then asked for by the caller's access and the request's id; `serves(env)`,
whom of the callers the gate let in it serves, everyone without it; and `serve(call)`, what it serves
one of them with, a `MountServed`.

A mount may say five things more, each left out by one that has no need of it:

- **`cors`,** the headers a browser may send to its paths, and read from their answers, beyond `headers`,
  for those only one side writes, such as `If-None-Match` and `ETag`. The edge writes none of them.
- **`streams(method, pathname)`,** which requests' bodies it takes itself, as they come. The edge hands it
  such a request unread once the gate let the caller in, and the mount holds the body to its own size and
  time. The edge lets go of one nobody read.
- **`unserved`,** the code and the message of the 404 a caller it doesn't serve is answered at its paths, so
  its client can tell that from a path no one serves. It is the same for each of them.
- **`offers(env)`,** whom, of those it serves, its tools and skills are listed to on `/mcp`. Anyone else it
  serves has its paths alone, as before there is anything for their agents to act on.
- **`opens(env)`,** how it opens a socket for a browser, which can't send a credential with an upgrade. The
  browser offers a ticket the mount gave out behind the gate, as a subprotocol. The gate isn't asked: the
  edge hands on the ticket and a request of its own with the upgrade's headers alone, and answers a ticket it
  can't read as one whose workspace has no core. The mount's core spends the ticket.

**Whom a mount serves may be asked elsewhere,** as of a service that holds a switch, so `serves` may answer
with a promise. The edge asks once for each request and keeps the answer for no one else. Only `true` lets
the caller in. On `/mcp` it asks `offers` first, and `serves` only of a caller the mount offers its part, and
only for a request that needs that part (`src/edge/mcp/needs.ts`): a list, a call of one of its own tools,
skills or tasks, and a connection's start where it declares an extension. So a switch that is slow to answer
holds up no call of the inbox's or of another mount's. What
`serves` throws is a failure at the mount's paths, never the answer for a caller it doesn't serve; on `/mcp`
it is logged, and the caller has every other part.

The edge reads a mount's `cores`, `serves`, `offers` and `opens` from the environment, once each, as a
request first needs them, and the mount is handed the caller's call alone (`MountCall`), never the environment: who the
gate let in and until when; the request's id, which a line the mount writes of the request names, as
the incident its caller is told does; `waitUntil`; the deployment's budgets, so a call to its paths
waits as long as its part's calls do and the mount reads no setting of its own; `core()`, the core
of the caller's workspace, which looks at the end of their credential as every call of the edge's own
does ("While the credential lasts"); and `people`, who is in that workspace by the deployment's own word,
which looks too, for a mount whose core knows people by their ids alone. Which groups someone is in is
the inbox's core's to say, to another core of the deployment's (`CoreRpc.groupsOf`).

A `MountServed` is the `fetch` that answers the caller's requests to the mount's paths, and `mcp`, the
mount's part of the MCP server, a `McpPart`. `createEdge` refuses, `NotConfigured`, two mounts of one
name, a path in neither form, a path another pattern takes too, a skill in a folder the inbox's
skills or another mount's hold, a tool the inbox has (one it withholds from some callers included),
a tool or an extension two mounts declare, or one mount twice, an extension the edge serves itself
(Tasks and Skills, which serve every part's), and a header that is no field name, with a value no
header carries, the edge's own (any `Access-Control-` one among them), or one two mounts declare, or
one mount twice, in any case.

A mount's part is served on the edge's one `/mcp`, beside the inbox's tools, to a caller the mount
serves and offers it: one connection serves them all. For each request, the edge builds its server as ever, with
the inbox's tools, and then hands each served mount's part, in the deployment's order, the request
as a `MountRequest`: its id, its signal and its response stream's end, when the caller's credential
runs out, the deployment's budgets, `client`, what the program that makes a tool call calls itself,
which nothing checks, `failed`, which answers a call that failed as the inbox's are,
and `wait` and `check`, the waits a tool call and a task's check hand a core, as the inbox's are
handed theirs. The part makes its task store from it
(`store(request)`), and registers its tools on the server (`register(server, tasks, request)`),
making its tasks through `tasks`, a `MountTasks` (see "MCP Tasks"). Every tool on the server is given
the edge's layer for every tool: its schemas converted once per isolate, arguments its schema
refuses refused as an agent reads a refusal (`agentRefusal`), in the SDK's words. The inbox's own
tools have a layer of their own over it, which no mount's tool is given: the plugin's version check,
the hidden listing (`ui.visibility`), the narrowed listing of a diagram's syntax, and the answers of
a caller refused all. A tool is the inbox's by its name, and no name is registered twice on a
server, a tool withheld from the caller included, so a mount's tool never takes an inbox tool's
name. A part attaches an extension as the generated Tasks extension does, asserting first that no
handler is set for its methods. A part that registers a tool or an extension its mount didn't
declare, or registers again an extension the server serves already, is a deployment set up wrong:
logged as `edge.not_configured`, under the request's id, and answered as the SDK answers a server
it couldn't build, a JSON-RPC internal error. The deployment's refusals are
the inbox's: a mount's tools are served to a caller it refused, as to any caller the mount serves.

`@loopbacktools/server/edge` publishes what a mount's part builds its tools from, so it builds none
of its own: `MountRequest`; `waitOn` and `checkOn`, which take the request as it is, with
`Departure`, `Departed`, `Wait` and `CallerGone`; `revisionCheck`, which holds a core to the revision
its caller writes; and `agentRefusal` and `AgentRefusal`, the refusal an agent reads.

A request to a mount's path is the edge's to authenticate, with its own gate: one the gate refuses
is answered the edge's 401, whose challenge names the MCP server's resource metadata where the gate
takes credentials from a login; one whose credential is for another mount alone (`Admitted.only`), the
same; one the mount serves nothing, 404 `not_found`, as a path no one serves, or 404 in the mount's own
words (`unserved`); and one it serves, by the `fetch` it serves them. The deployment's admission isn't asked:
its refusals are the inbox's. The answer has `no-store` and `nosniff`, and each header the mount
declares, with its value, as every answer to its paths but a socket's 101 has, the edge's own 401,
404 and 500 among them; but neither `Loopback-Revision` nor `Loopback-Build`, and a request naming
another revision of the contract is served, as a mount's paths speak a contract of their own. Its
CORS is the API's for the mount's headers: the inbox's origin may send `Authorization`,
`Content-Type`, each header the mount declares and those of its `cors.sent`, and read `Retry-After`,
each it declares and those of its `cors.read`, and none of the inbox's. What a mount throws is logged and answered as what a route throws (see "Logging").

A workspace names the core that holds it. A space is where its asks live. Every gate in this
repository sets the workspace to the space.

### While the credential lasts

The gate judges a request as it begins, before its body is read, so what it refuses costs nothing
more. A request's body may be long in coming, and a call may wait on a core or on the person. So the
edge looks at the end of the credential again (`Admitted.expiresAt`), by the clock of that moment:

- **once the whole of the request is in,** as its call is made (`Deployment.call`, in
  `src/edge/deployment.ts`): for a caller whose credential has run out by then no call is made, on a
  route, on `/mcp` or on a mount's path;
- **each time the call goes to what it acts through:** its core, the people, the feedback sink and the
  inbox's addresses. Each is a `Looking` (`src/edge/looking.ts`), whose every method looks first;
- **before a reply is handed to a call that waited:** the wait's `progress` says the caller has gone,
  `credential` ("A caller that has gone"), and the reply is left for the caller's retry.

A socket's end goes along with its ticket: the store looks at it before each frame, and closes the
socket then ("Live updates").

A caller it refuses then is answered as the gate answers one who comes with that credential: 401
`auth.unauthorized`, with the challenge the gate named for them, or the edge's own. A tool that was
running already answers it as an agent reads a refusal, and a hook's answers nothing, as it does of any
failure. It is no failure of the edge's, and no line is written of it. It looks at the end the gate
gave, and never at the credential again: who a caller is stays the gate's to say. A request with no
credential, as an upload to an address that is one, has no end to look at, and its core checks the
upload as it begins and as it ends.

A deployment's ports are in its calls and nowhere else, so a new route or tool has no way to one that
doesn't look (`test/edge/call.types.ts`), and every operation of the contract is named, as one that is
refused then or as one that acts for nobody (`test/edge/run-out.test.ts`). A mount is handed no way
around it either: its caller's call is all it has, and the call's core looks as it is reached and at
each call to it (`serving`, in `src/edge/deployment.ts`), and is methods alone (`MountMethods`). What a
mount opens that outlives its request, as Messages' live socket, it opens with the end the call names
(`MountCall.admitted.expiresAt`).

### Only the person answers

An agent that could answer its own ask could approve its own plan or permission, and an agent can
reach whatever credential its shell can. So the edge serves what only the person may do for the
person's own credential alone, `as: "person"`:

- replying to an ask, `POST /api/v1/asks/{id}/reply`;
- snoozing and waking it, `POST` and `DELETE /api/v1/asks/{id}/snooze`;
- archiving and unarchiving it, `POST` and `DELETE /api/v1/asks/{id}/archive`;
- setting its audience, `PUT /api/v1/asks/{id}/audience`;
- making, renaming, filling and removing a group, `POST /api/v1/groups`, `PUT` and `DELETE
  /api/v1/groups/{id}`, and `PUT /api/v1/groups/{id}/members`: who is in a group decides who sees
  an ask shared with it.

An agent's credential is refused them with 403 `reply.not_a_person`, before the core hears of the
call, with a message that names what it may not do (`asPerson`): "Only the person can answer an ask:
this credential is an agent's." for an ask, "Only the person can share an ask: this credential is an
agent's." for setting its audience, and "Only the person can change groups: this credential is an
agent's." for a group. Everything else serves either: the snapshot, the asks and a read of one,
`whoami`, event tickets, files, the groups and the people a group can hold, and every agent tool,
over MCP and `/api/v1/agent/*`. The core never sees `as`: the edge decides it. Who may manage groups
at all is the core's to say, by the caller's role: only the workspace's owners and admins
(`mayManageGroups`); a member is refused with 403 `groups.not_allowed`. Where the gate asks for a
recent sign-in (`maxAuthAgeSeconds`, "The ports"), an owner or admin whose sign-in isn't recent is
refused removing a group or setting who is in one with 403 `auth.reauthenticate`, after the role is
checked.

### A caller that has gone

A blocking call hands the core a `Wait`, built the same way for every route and tool (`waitOn`, in
`src/edge/wait.ts`). The core calls its `progress` every lap, and once more before it hands a reply
over. A caller that has gone leaves the reply undelivered, and its retry with the same arguments
rejoins the ask and gets it.

A callback the core makes into a request whose client has left may still answer, so its answering
proves nothing. `progress` throws `CallerGone` once the caller's credential has run out ("While the
credential lasts"), and once the edge has heard its client go, by either of two signals:

- the `signal` of the request the runtime handed the edge, on every surface. It catches a client
  gone before the MCP SDK listens for it, as the SDK's 2025-era server does only once it is built;
- on MCP, the SDK's signal for the call, which it aborts when it ends the call, as it does once the
  response stream is cancelled. That is how a runtime stops streaming to a client that has gone,
  and it leaves the request's signal alone.

The core notes each caller that left in one line, a fact (`core.caller_left`): the ask, the lap,
whether a reply was about to be handed over, and what told it the caller had gone
(`loopback.departure`). `CallerGone`'s message is one of `DEPARTURES`' fixed texts in `src/rpc/`,
`signal`, `sdk`, `stream` or `credential`, which the core names by key: it never writes the message. A
core older than one of them notes that departure as `refused`. A call cancelled on
another request is `cancelled`, and a callback that refused for any other reason `refused`. The line
holds no failure, not even the rejection's type: `loopback.departure` says all of it.

**A deployment needs its edge's Worker to run with the `enable_request_signal` compatibility flag, or
a compatibility date of 2026-11-17 or later.** Before that date and without the flag, the runtime
never aborts the request's signal when a client disconnects. The test Worker sets the flag
(`test/edge/cloudflare.config.ts`). Check a deployment's handling of a departed agent on a deployed
stage, never only locally, where workerd also breaks a callback's stub when its client aborts.

### A store that has gone away

A wait's socket drops when its store restarts, moves onto newer code or can't be reached. The wait opens
it again (`replyTo`, `src/core/agent.ts`), after pauses from 100 ms, doubling, to 5 s, each with jitter,
and calls `progress` before each try, so the client hears that the call is alive and one that has gone
ends it. Each try is ours alone: the stub is made with the platform's own tries off (`OURS_ALONE`), which
would hold it for up to 10 s in silence. A lap with the socket alive starts the count again.

After two minutes of pauses in a row (`AWAY_MS`) the wait ends as its budget does: "No reply yet", with the
same call named as the next move, which rejoins the ask. The core notes it as a warning,
`core.store_unreachable`, naming the ask. A store that goes away as the reply is taken is waited for in the
same way, since each of those calls is safe to run twice. A task's check (`heldTask`) opens its socket once,
and is answered as a plain look where it can't.

A try that neither opens nor fails is given up after ten seconds (`openSocket`, `src/restart.ts`), or
sooner where the call has less time left, and counts as one that failed. That limit holds for every socket
to a store: an agent's wait, an inbox's, and both kinds on a Messages board. An inbox's or a board's live
socket isn't tried again after it, as its client connects again by itself. Giving a try up doesn't stop it
from reaching the store, which would then count an agent as waiting, so a socket that opens too late is
closed as it comes. That closing is handed to the platform's `waitUntil`, since the call has often answered
by then: what a call leaves undone is dropped, and the store keeps the socket. A Worker goes on with it for
at most 30 s after the answer, so a store that takes longer than that keeps the socket still.

### A request's body

The edge takes in each request's body once, whole, before anything reads it (`takeIn`,
`src/edge/bodies.ts`): at most 4 MiB, within the deployment's `bodyMs` (`Budgets`, 60 s on either
plan). It does so only after the gate and the deployment's admission let the caller in, so nobody
turned away has a body read; on `/mcp`, where a caller the deployment refuses is still served, after
the gate alone. What reads the body next, a generated route, the MCP SDK or a mount, reads it from
memory. The time is the body's alone: a call then waits for the person as long as its wait allows.

A body that isn't taken in is answered, and nothing is logged of it: 413 when it is too large, 408 when it
took too long, and 400 when it ended before all of it was sent. Each is a `request.invalid` problem,
and on `/mcp` a JSON-RPC error.

An upload is the one operation that takes a body and asks for no bearer token. Its body is never
taken in: it stays a stream, which the core holds to the ticket's own limits (see "Uploads and tickets").

`@loopbacktools/server/body` is the reader itself, for a Worker beside the edge that takes bodies of
its own.

### A caller that cancels without leaving

An MCP client of the 2025 era, which is the SDK's default, cancels a tool call without leaving. It
sends `notifications/cancelled` on a request of its own, and goes on reading the call's response
stream, dropping whatever the call answers. Neither of the call's signals aborts, and a callback
into the call answers, so nothing above hears it. The edge serves each request with a server of its
own, so the cancel never reaches the call's server either.

So the call is named, and its cancel passed on through the core:

- the edge gives each 2025-era client a session as it connects: an `Mcp-Session-Id` on the answer
  to its `initialize`, which the client names on every request after. The edge keeps nothing of it.
- each of the inbox's tool calls has a `Wait` that carries `call`, the session and the call's
  JSON-RPC id.
- a cancel in that session is passed on as `cancelCall(caller, call)` before it is answered, whoever
  sent it: a cancel opens nothing, so one from a caller the deployment refuses everything is passed
  on too, and stops a call that began before the refusal, keeping its reply.
- one the inbox's core can't be told of is a warning, `edge.cancel_not_passed`, and the call goes on
  waiting, as before cancels were heard.

Only the inbox's calls are named. A mount's tool call names no call (`MountRequest.wait`), so a
2025-era client's cancel of one reaches nothing: the call goes on to answer, and the client drops the
answer.

The edge finds these in the body it took in (see "A request's body"), parsed once and handed on to the
SDK parsed (`src/edge/mcp/cancel.ts`). A body that is no JSON is left to the SDK to answer, and so is a
batch longer than the SDK takes (`BATCH_MAX`, 100 messages), which it refuses whole: the core is told of
none of its cancels.

The core keeps a call under a hash of the caller's actor and its name, in the caller's own store.
When a call is cancelled, its wait stops at once, or as it opens, if the cancel came first. A reply is
handed over only to a call that hasn't been cancelled, and a cancel that lands at most 30 s after the
handover (`TAKE_BACK_WINDOW_MS`, in the space) takes the reply back, undelivered: that covers the
race between the reply going down the call's stream and the cancel the client sends at once. A later
cancel leaves the reply handed over, as the MCP spec lets a receiver ignore a cancel of a request it
has answered: the client may have used the answer. So the retry with the same arguments rejoins the
ask and gets the reply, whenever the person replied. An agent's move on the ask, answering a
follow-up or the notes on it, or closing it, shows it had the replies before it, and no cancel
takes those back. A retry of `update_ask` rejoins the move it repeats while no reply to it has
reached the agent, so it gets that reply even once it closed the ask.

A 2026-07-28 client cancels a call by closing its stream, which the signals above hear. A
2025-era client connected before it was given a session names none, and is served as before.

The live failures that seemed to show the flag wasn't enough (2026-11-16 and 2026-11-17) fit this,
and reproduce locally. The measuring agent was a 2025-era client that cancelled its call and stayed
connected, and closed only once the person had replied, so whether the reply was kept turned on a
race with that close.

### Refusals

A `Refusal`'s `kind` says what it refuses: `"all"`, as a refusal without a kind does, or
`"new asks"`. A refused call on a route answers with the refusal's problem (`{ code, message }`) at
its status, and `Retry-After` when it has `retryAfterSeconds`. On MCP the request is still served,
so an agent can connect, list its tools and follow a task it opened before, and a refused tool call
is answered with the refusal as a tool error, whose text is JSON (`AgentRefusal`).

- `"all"` refuses every route, before it runs, and every tool call. None of them reaches the core.
  What MCP still serves does: `tasks/*` follows a task opened before the refusal, and a 2025-era
  client's cancel of a call is passed on to the core, since it opens nothing and only stops a call
  that may have begun before the refusal, keeping its reply (see "A caller that cancels without
  leaving"). The hooks' calls are the exception. Those that put a decision to the person,
  `review_plan` and `ask_permission`, as tools and as their routes (`PUT /api/v1/agent/plans` and
  `/permissions`), are served as under `"new asks"`, below. A hook shows a refusal in the terminal as its error,
  where no decision lets Claude Code's own prompt decide; so a call that would open a new ask is
  answered no decision (`ask_permission` from PreToolUse, for an outward command, `ask` with the
  refusal's words), one that rejoins its ask is served, and an ordinary command from PreToolUse is
  answered no opinion. The hooks that only tell, `permission_denied`, `terminal_answered` and
  `session_project` (and `/denials`, `/terminal` and `/projects`), are answered nothing, and no core
  hears of them, so an auto-mode block goes untold, a turn's end closes nothing and a session's
  project goes unnamed. Every other call keeps the refusal's words.
- `"new asks"` refuses a call that would open a new ask, through `ask_question`,
  `request_review`, `request_action` or `send_update`, as tools or as their routes
  (`PUT /api/v1/agent/questions`, `/reviews`, `/actions` and `/updates`), and through the hooks'
  `review_plan`'s first round, `ask_permission` and `permission_denied` (`/plans`, `/permissions`
  and `/denials`). A hook's refused call is answered with no decision, an empty text, not the
  refusal, so Claude Code's own prompt shows, and an auto-mode block goes untold; a later round of an
  open plan's review, and a call that rejoins its ask, are served. The
  hooks' `terminal_answered` and `session_project` open nothing, and are served. `open_inbox` (`GET /api/v1/agent/inbox`) is
  answered with the refusal, reaching no core: the plugin's mod calls it to learn whether asks are
  taken. Each call that would open an ask is served,
  its arguments or body read and checked, and asks the core with the mode `"continue"`. A call that
  rejoins the ask a retried call opened is served as ever, so a blocking agent whose wait ran out
  calls again and still gets its reply. A review's next round, after the person asked changes on it,
  is no new ask: it is `update_ask` on the same review, and so are another way to do an action the
  person can't and a change to an update they haven't read. Anything else opens nothing and writes
  nothing, and the core answers `not_opened`, which the edge answers with the refusal. A client that declares the Tasks extension is answered
  inline, never with a task. Everything else is served as it is to a caller let in:
  `update_ask`, `close_ask`, `create_upload`, `tasks/*`, the event socket, uploads and every other
  route. The tools are listed the same, with the same schemas.

## The ask-events port

The core's first outward port: every change to an ask, handed to whatever its host does with them.
Its host gives it by exporting the stores `withPorts(provide)` makes as `Person` and `Space` in
place of the core's: `provide(env)` is a layer serving `AskEvents` (`src/core/domain/events.ts`),
`Attention` ("The attention port"), or both, built from the core Worker's `env`. A host that gives
none has nothing written: the whole product, without a record of its asks. The core holds no Queue,
stream or Pipelines binding, and knows nothing of what the changes are for (counting, the permanent
record). Only the people's stores write changes: the workspace's store holds no asks.

**What it carries.** Each change is an `AskChange` (contract revision 4): its own `id`, unique, its
`seq`, `at`, the `workspace`, the `person` whose store holds the ask, the `askId`, and the `actor`
who made it. `seq` is where it falls in the order its store made changes in, from 1, never used
twice: the order within one store, and so within one ask, the changes one move makes, which share an
`at`, among them. Erasing the store starts it again from 1. The actor of a reply or a share is the
person who made it (`by`); of an agent's or a hook's open, move or close, whose agent raised the
ask, which is its owner; and of an unshare the core makes because someone the ask names left the
workspace, its owner too, as their agent was named when it raised the ask (`raisedBy`). An `opened`
or `revised` ask carries its thread empty, as every turn travels as a change of its own (RV-24), so
a change is at most about twice an ask's 256 KiB: an `answered` entry holds the version it replaced.
A person's reply is held to 256 KiB as an ask is, its words, notes and answers together as JSON
(`checkReplySize`): one past it is refused with 422 `reply.too_large`, writing nothing, so a reply's
change is about an ask's size at most. Each move records, in its own transaction, in this order:

| The move                                                                                                     | Changes                                                                           |
| ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| A question, review or action asked, an update sent; a plan's first review, a permission prompt               | `opened`                                                                          |
| The person asks back (`follow_up`)                                                                           | `asked_back`                                                                      |
| The person asks for changes, or says they can't                                                              | `replied`                                                                         |
| The person answers, approves, says it's done, reads an update, or dismisses it                               | `replied`, `closed` (no reason)                                                   |
| The agent's move that keeps what the ask shows (`update_ask`: an answer, a message, notes moved)             | `answered`                                                                        |
| The agent's move that makes a new version (`update_ask`), a plan's next round (`review_plan`)                | `answered`, `revised`                                                             |
| The agent closes it (`close_ask`); the hooks job closes a hook's ask nothing waited on for an hour           | `closed`, with its reason and origin: `agent`, or `expiry` with `EXPIRED`         |
| The gone job closes an ask on its agent's move, its agent gone an hour, once no dropped call could rejoin it | `closed`, with its reason and origin: `expiry` with `AGENT_GONE`                  |
| Claude Code's own prompt answered a hook's ask first (`terminal_answered`)                                   | `closed`, with its reason and origin `terminal`                                   |
| The asker shares it, or unshares it (`setAudience`)                                                          | `shared` with the principals added, `unshared` with those dropped, either or both |
| Someone the ask names leaves the workspace (`removeSharee`), or its relay lets them go (`letGo`)             | `unshared` of their `u:<person>` alone, by the owner                              |
| A rejoin, a retried move or close, a plan's round on a review that moved since its call read it              | none: it writes nothing                                                           |
| Snooze, wake, archive, unarchive; a follow or a wait; a reply handed over or taken back; a cancel; an upload | none                                                                              |
| A turn's end voids a reply no call took on a permission prompt closed already (`terminal_answered`)          | none: nothing anyone sees changed                                                 |

Only `opened` is counted: every new ask an agent or a hook opens is `opened`, and nothing else is.
Each `shared` and `unshared` carries the ask's whole audience as it now stands (the workspace, the
groups, the people and `canDecide`), which is the truth from then on; its `principals` are only what
moved. An audience set as it was records nothing.

**The outbox.** A person's store writes each change to its `outbox` table (`0020_outbox`, one row
each, by `seq`) in the transaction of the change it describes (`recordChanges`,
`src/core/space/events.ts`), so a change is never lost and never handed over without having
happened: a move refused, or one that writes nothing, records nothing. The same transaction's last
write makes the outbox job due (`outboxJob`, on the store's one alarm): it sets the store's alarm
for now unless it is set sooner (`Host.arm`), and a Durable Object's alarm is a row of its own
SQLite database, so the alarm commits with the change or neither does. The job reads the oldest
changes, no more than one batch can take, and hands the head of them that fits a batch
(`firstBatch`: the first always, then up to 100 changes and 1 MiB of JSON) to the port, in `seq`
order, deleting them once the port takes them, and runs again at once while any are left. It keeps
the last change the port took as the outbox's first row, and skips it after, so the highest `seq`
used is always there for SQLite to number the next row one past; before the port took any, a row
the outbox's migration writes, with no change, holds that place. So handing a change over deletes
one row, as it always did. A batch the port refuses (`AskEventsUnavailable`), or hasn't answered for
within 30 seconds (`ANSWER_MS`), is logged and kept, and handed over again 5 to 10 s on, doubling to
five minutes; a change made meanwhile waits for that retry, the alarm already set for it. No crash
leaves a change without the alarm that hands it over: a store reset as a change commits wakes for
it.

**The port's contract (RV-24).** `publish` takes any batch the core hands it, all or none, at least
once: a batch handed over again after a failure, a crash or 30 seconds without an answer carries the
same change ids. A change the adapter can't deliver is its own to dead-letter, never to refuse for
good, as a refused batch stops the person's outbox behind it; `AskEventsUnavailable` means only "not
now".

## The attention port

The core's second outward port: these people's Your turn may have changed in this workspace. A host
that tells a person of their Your turn while they aren't looking, as a push to their phone does,
gives it (`Attention`, `src/core/domain/attention.ts`), through `withPorts` as it gives the
ask-events port, and asks the truth when it wants it (`attention`, below). A hint carries no state,
only people's ids, so one handed over twice, late or out of order is harmless. It is a port of its
own rather than a second meaning on the ask-events port: an `AskChange` is the owner's record, with
no reader's view. A host that gives none has nothing written.

**Who is made due, and by which store.** Either kind of store writes hints, each for the moves only
it sees, in the move's own transaction (`attentionDue`, `src/core/space/attention.ts`):

| Store            | Move                                                           | People                                                                                                                                                                                                                                        |
| ---------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A person's store | every move that records an `AskChange` ("The ask-events port") | its person                                                                                                                                                                                                                                    |
| A person's store | its person's snooze or wake of their own ask                   | its person                                                                                                                                                                                                                                    |
| The workspace's  | a person's first call, as the registry takes them (`register`) | that person                                                                                                                                                                                                                                   |
| The workspace's  | a relayed batch (`applyShares`)                                | everyone each ask reaches, and everyone it no longer does: `w` the registry, `g:<id>` the group's members, `u:<id>` that person; for a relay that only tells of an agent following, which no Your turn reads, only those it no longer reaches |
| The workspace's  | a sharee's snooze or wake (`markShared`)                       | that sharee                                                                                                                                                                                                                                   |
| The workspace's  | a group's members set (`setMembers`)                           | those it added and those it removed                                                                                                                                                                                                           |
| The workspace's  | a group removed (`removeGroup`)                                | every member it had                                                                                                                                                                                                                           |
| The workspace's  | a removal begun (`beginRemoval`)                               | the person removed, and everyone whose pointer to their asks it drops                                                                                                                                                                         |
| The workspace's  | a removal ended (`endRemoval`)                                 | the person removed                                                                                                                                                                                                                            |
| The workspace's  | an erasure begun (`beginErase`), only as it begins             | everyone the registry holds                                                                                                                                                                                                                   |

A rename, archive and unarchive, which touch no open ask, make no one due, and nor does a move that
writes nothing. Every change to a shared ask reaches the workspace's store by its owner's relay,
so a status change reaches everyone it is shared with.

**Durable as the outbox is.** Each store's `attention` table (`0034_attention`) holds one row for
each person due, written with the move, with the alarm set for the attention job in the same
transaction. The job (`attentionJob`), which the alarm runs after every other so a run that closes
an ask hands its hint over in the same run, hands the port up to 100 people at a time and forgets
each it takes. The port answers the people of a batch it couldn't take now (`{ untaken }`), and each
waits out a back-off of their own, kept on their row (`tries`, `next_at`) so a store started again
keeps it: 5 to 10 s at first, doubling with each time in a row the port couldn't take them to five
minutes. So one it can't take holds back neither the others of the batch nor the next hint for
anyone else, which goes at once, however many it can't take; and a new hint for someone waiting
changes nothing, so they are offered once in each back-off, however often they are hinted. The port
answers only people it expects to take later, and drops those it never will: the store keeps handing
over whoever it answers until it takes them or is erased. A batch the port refuses whole
(`AttentionUnavailable`, or a defect), or hasn't answered for within 30 seconds, is kept as it was,
and the store hands nothing over until a back-off as long has passed, kept in its memory, which a
move meanwhile waits for too. Someone already due is written nothing more, so a move made again
leaves the store as it was; someone made due again while a batch naming them is out with the port
has their row's count raised, so the batch's taking leaves their new hint.

**An erasure never fails or stops for the port, and waits on it at most about 11 s for each store.**
Its hints would go with the stores, so each store, as it erases itself, hands everyone it holds due
to the port first, whether or not they are waiting out a back-off, best effort (`drainAttention`,
while it still takes calls, see "How a store is emptied": ten seconds at most, and a second for a batch begun as
they end). Whoever the port can't take, refuses, doesn't take in a batch that had a second of its
own, or more than that time allows, or who came due only after that, is erased with the rest, counted in one line once they are gone
(`core.attention_dropped`, naming the store, the workspace and how many): at `warn`, or at `error`
where the port died, a fault of its own to fix. An erasure that fails before then, as a room's
deletion can, keeps them for its next run and writes no such line. Deleting what a host must delete
never depends on its notifications: whatever takes the hints corrects itself at its own next read,
as it must for a hint lost any other way.

**The call: `attention(space, person)`.** A host's call (`CoreCalls`), in `REPEATABLE_CALLS`: a
person's Your turn as their inbox has it, read as they read it, every page of their open asks,
their own store's and those the workspace's shares with them, merged as their inbox merges them. It
answers `{ yours, wakes? }`: each ask the contract's `needsMe` holds now, by its owner and id, and
the soonest `wakesAt` of a snoozed ask that would need them once it wakes, as an ISO time, since
nothing fires as a snooze ends. Ids and a time, never an ask's content. Someone the registry
doesn't hold (`holds`), who has never opened Loopback in the workspace or whose removal has begun,
or anyone in a workspace being erased, has none, and no store of theirs is made or reached: an ask
shared with the whole workspace reaches whoever reads it, but no hint of the workspace's shares
reaches someone the registry doesn't hold, so none answered them would ever be withdrawn. Their
store is read without learning whose it is (`learns: false`). The workspace's shares are read whole
or not at all (`wholePage`): an owner's store that fails fails the call, as a store that didn't
answer, where an inbox's page leaves that owner's asks out, as an ask left out would read as an ask
gone. It writes nothing.

## How a deployment composes them

The test Worker, `packages/server/test/edge/worker.ts`, is a whole deployment, one that takes the
changes to its asks:

```ts
import { withPorts } from "@loopbacktools/server/core";
import { createEdge } from "@loopbacktools/server/edge";

export default createEdge(PORTS);
export { Core, Space } from "@loopbacktools/server/core";
export class Person extends withPorts(() => recorder).Person {}
```

`recorder` is a layer serving `AskEvents` that keeps each batch it takes, so the edge's tests see
each change come out of the port after going in through the edge (`test/edge/events.test.ts`). A
deployment that gives both ports exports both stores, `export const { Person, Space } =
withPorts((env) => …)`; one that takes no changes exports the core's `Person` instead.

Its ports are in `test/edge/deployment.ts`:

```ts
import {
	APP_INBOX,
	type EdgePorts,
	rpcOf,
	tokensGate,
	tokensPeople,
} from "@loopbacktools/server/edge";

export const PORTS: EdgePorts<Env> = {
	gate: (env) => tokensGate(env.LOOPBACK_TOKENS),
	cores: (env) => ({ of: () => rpcOf(env.CORE) }),
	budgets: () => TEST_BUDGETS,
	inbox: () => APP_INBOX,
	people: (env) => tokensPeople(env.LOOPBACK_TOKENS),
};
```

One core serves every workspace, so `cores.of` ignores its arguments. A deployment that dispatches
to a core per workspace returns a different binding for each. It makes each workspace's core once,
as the workspace is made, and no call makes one: a call a gate vouched for that finds its
workspace's core not made yet is answered `RetryLater`, and one read from an address, `NoCore`
(below). The edge in front of it is the same.

The edge serves the paths the contract's `EDGE_ROUTES` names: the API, `/api/v1`, with the event
socket and the OpenAPI document under it, the MCP server, `/mcp`, `/llms.txt`, and the MCP server's
protected resource metadata, `/.well-known/oauth-protected-resource` and the same under it by
`/mcp`; and each of its mounts' paths. The edge `createEdge` makes says which, as only it knows its
mounts. Its `workerFirst` is each of them as a `run_worker_first` pattern, its own and then each
mount's, which a deployment that serves its inbox as its assets hands its Worker before looking for a
file, adding any of its own routes; every other path is the inbox's. Its `isEdgePath(pathname)` is
whether one of them takes a path, for a deployment that routes a request between the edge and its
own routes by its path. Every route the edge serves is held to both (`test/edge/exports.test.ts`),
and so is a mount's path (`test/edge/mount.test.ts`), and no other package writes one of the edge's
own paths (`packages/contract/test/wire.test.ts`). Both are the class's of the Worker `createEdge`
returns, and `fetch` its one own property, so a binding to the deployment's default entrypoint
reaches no call of the edge's.

A host that makes a core waits on the core's `ready(space)` before the workspace's first call, as a
new core's stores can't be reached for its first seconds. It answers once the workspace's store
answers and the core's class for its people's stores is bound, and answers `StoreUnreachable` until
then. It makes no person's store and registers no one, so it may be called for a workspace no one
has opened, as often as the host likes (`test/core/ready.test.ts`). A host whose cores serve more
than the inbox runs its own readiness inside the same call: its subclass of `Core` overrides
`[coreReadyHook](space)`, a symbol no binding can name, whose Effect fails only by dying. It passes
the host's pauses on the same way, by `[corePauseHook](space, said, revision)`, run inside `pause`
once this core's stores took the words: one that dies fails the call, and the host says the words
again, which is safe at the same revision (`packages/messages/test/edge/mount.test.ts`). And it
removes a person from the rest by `[coreRemovalHook](space, person, removal)`, run beside this core's
own removal inside `removePerson`, each to its end: the call answers once both are over, and fails
where either did, one that may still be at it before one that came late
(`test/core/late-removal.test.ts`).

**Every call answers what it came to, never a throw.** The runtime ends a JS RPC session only once
its caller lets go of it: a returned value keeps the callee's invocation open until then, and a
thrown error leaves nothing, so a caller that takes a thrown error after the callee has gone idle,
as a host reaching each core from a Worker of its own does, has the callee's call cancelled as hung,
a Workers Issue on the callee for every refusal. So every call of `Core` but `fetch` and `revision`
(`RAW_CALLS`) answers a value, the `ServiceResult` treaty (`@loopbacktools/server/log`):
`{ rpc: 2, ok: true, data }`, `data` exactly what the call answers, contract refusals included, or
`{ rpc: 2, ok: false, error }`, its code one of the core's closed list at revision 2,
`StoreUnreachable`, `CallDied`, `CallInvalid`, `NotConfigured` or `RemovalLate`, with fixed text, a
defect's `incident`, which the core's line names, and a late removal's `standing`. `fetch` answers a
socket's failures as responses: 503 `core.retry_later`, with `Retry-After`, for a store that didn't
answer, 500 `server.not_configured` for a core that can't run any call, and 500 `server.defect`,
naming the incident, for a defect.

What crosses the binding is `CoreRpc` (`@loopbacktools/server/wire`): each call names `rpc`, the
revision of the answer it reads, in its caller, or as a host's call's last argument, after every
other at its full arity, so it never lands where an older core reads something else. Only the
adapter every caller reads a core through, `coreCalls` (`@loopbacktools/server/rpc`), the core, and
a deployment's ports read it, which the architecture rules hold by file. The adapter names `rpc`,
reads each answer (`answerOf`), and raises a failure in the caller as `CallFailed`, so every other
module reads the core as `CoreCalls`, the call's value or a rejection, and none can drop a failure.
It pages for a core's failure as the first alerted Worker to read it (see "Logging"), but for a
removal that came late, which is over and no one's fault. The core
answers every caller at revision 2, the only one there is, and the adapter reads an answer naming no
`rpc` as a defect, `CallDied`: a 0.10.0 core's, which the 0.11 line was the last to read.

A deployment that wraps its core call by call, as a router or a meter does, builds the wrapper from
`CORE_CALLS` (`@loopbacktools/server/rpc`), every call `CoreCalls` serves, which the compiler holds
complete, since a binding's stub answers to every name. It makes a call again, after one that
never answered (`StoreUnreachable`), only if it is in `REPEATABLE_CALLS`: a call whose second run,
with the same arguments, changes nothing the first left and answers as the first did, but for a
kept copy's `keepPicture`, which may be refused ("Pictures"), and a `removePerson` that names its
number, which is late once the first is done. Each is made twice in
`test/core/calls.test.ts`, and so are the reply, the tickets and the group made, which aren't, to
show what their second run changes.

The core Worker declares `Space` and `Person` as SQLite Durable Objects, binds `FILES` to an R2
bucket, declares `CF_VERSION_METADATA`, and sets `LOOPBACK_STORE_LOCATION` where its stores
should be made, if anywhere: one of `STORE_LOCATIONS` (`@loopbacktools/server/core`), which
`isStoreLocation` tells, as the core refuses any other, which stops every store. A deployment that
gives the ports exports the stores `withPorts(provide)` makes as `Person` and `Space` instead ("The
ask-events port", "The attention port"). It has no default export, so a route or a `workers.dev` address reaches nothing in it: an
edge calls it through a service binding that names its `Core` entrypoint. A deployment that reaches
its core through a binding that can't name one exports `Core` as its own Worker's default, and gives
that Worker no route. `test/edge/cloudflare.config.ts` shows the bindings of both, in one Worker:
the edge and the core together, the edge reaching the core through a service binding to the
Worker's own `Core` entrypoint, as it reaches another Worker's.

Deploy the core before its edge. A core serves edges at its own revision of the contract or older.
The edge asks each workspace's core for its `revision()` once, and a core still behind is asked
again, three times over three seconds. It is then refused with 503 `core.retry_later` and
`Retry-After: 5`, so the caller tries again once the deploy lands. Only a workspace a gate vouched
for is remembered as current, and only once its check has succeeded: a request never awaits
another request's check still running, since a Worker may cancel it, so concurrent first calls each
ask the core. One read from an upload address or ticket is asked on each call, so
strangers can't fill or flush the memory. The edge never reaches a core before a call needs it, so
`initialize` and `tools/list` work while a core updates, and so does `open_inbox`, which asks the core
only whether the caller's asks are paused, and waits a second at most for it to say.

A deployment's `Cores` adapter must throw `RetryLater` for its own "being made or updated" signal.
The edge recognises the class, and a plain `Error` from a core or an adapter answers 500.

An adapter throws `NoCore`, from `of` or from the core's `revision()`, when an address no gate
vouched for (`access === null`) names a workspace with no core, or one that can't be named. An
upload answers 404 `upload.not_found`, and an event socket is refused as a bad ticket is. On a call
a gate vouched for, `NoCore` is a defect: 500 with an incident id. An upload answered without the
core reading its body has the body cancelled, so a refusal doesn't hold the connection open.

## Logging

The core and the edge write one line, through the helper in `src/log` (`@loopbacktools/server/log`),
which every deployment writes through too: one flat object, the only argument to `console.error`,
`warn`, `info` or `debug`, never `console.log`, with no `level` key. Workers Logs stores the console
method as the line's level. A line holds:

- `message`, fixed English for its event, and `event`, its stable dotted name, from `EVENTS` in
  `src/log/events.ts`, which queries and Monitors filter on;
- `service.name`, `loopback-core` or `loopback-edge`, and `service.version`, the server's release,
  generated into `src/log/generated/` (Messages' services, `loopback-messages-core` and
  `loopback-messages-edge`, name the same release, generated into its own);
- Loopback's own fields under `loopback.*`, each an id, as `loopback.ask.id` and
  `loopback.request.id`, a count, as `loopback.lap` and `loopback.failures`, a flag, as
  `loopback.handing_over`, or a fixed name, as `loopback.call` and `loopback.departure`, and never
  anything someone wrote;
- what failed, as `exception.type`, and on an error line `exception.stacktrace`, its frames alone,
  and `exception.message` only for an error class that declares its text (`SafeMessage`).

The core's runtimes and the edge's provide `loggerLayer`, so an `Effect.log*` there writes the line.
Code outside Effect, a store's entry points and its sockets, writes through `log`.

**Severity decides what pages.** `error` is a failure a person must act on, which Workers Issues
raises. `warn` is something degraded but handled, as a port backing off or a core being updated,
and never pages: it holds a failure's type alone, never a stack. `info` is a fact, as a caller that
left its wait.

**Each failure is logged once, where it's handled.** Across RPC the callee logs, and the caller
doesn't: the Workers runtime marks every error that crosses a binding `remote` (measured for a
service binding, a loopback entrypoint, a Durable Object's method and `fetch`, and a callback's
rejection back to the core), and the edge logs nothing of what failed when a failure is marked so
(`isRemote`).
So a core defect is one error line, `core.call_died`, in the core, naming the call (`loopback.call`,
the method), the space it was for (`loopback.space.id`) and the incident its answer carries
(`loopback.incident.id`). A core isn't a Worker a host alerts on, so its defect pages from the first
alerted Worker that reads it: the edge's adapter (`coreCalls`) writes one error, `edge.core_failed`,
as it reads the answer, naming the request id the caller is told as its incident, the same call and
space, the code (`error.type`) and the core's incident, and nothing of the failure, which the core's
line holds. The edge answers it 500 with the incident. `edge.core_failed` is an error for a defect,
a setting the core lacks or a call no caller should send, and a warning for a store that didn't
answer. The workspace is named only where a gate vouched for it, never one read from an address. A store that never answered the core (`SpaceUnreachable`), as a new core's
stores don't for its first seconds, nor can while its Worker's class isn't bound yet, is a warning,
`core.store_unreachable`: it passes, and isn't the operator's to fix. So is a store that never
answered another store the core called: the workspace's store reaching an owner's for a sharee's
read, reply, file or mark, or a person's store registering with the workspace's on their first
call. The store that called dies of it, and `SpaceUnreachable` crosses that store's RPC back to the
core as itself, so the core tells it as it tells its own call's. A call that died of
`SpaceUnreachable` with another defect beside it, as an operation that reached two stores at once
might, is a defect of the call's, `core.call_died`. A core that can't run any call, as with a
`LOOPBACK_STORE_LOCATION` that is no location, logs each as an error a person must fix,
`core.not_configured`, and answers it `NotConfigured`, saying what the setting must be and never
what it is, which the edge answers 500 `server.not_configured`. The edge logs a request that died
once, where it answers it (`logUnhandled`):

- a failure the core answered, which its adapter read and paged (`CallFailed`), not again; one no
  adapter paged, as from a binding that doesn't page or a result `fromResult` raised, as a warning,
  `edge.remote_failed`, naming the request, the call, its workspace, the code and the incident;
- a workspace's core being made or updated (`RetryLater`), answered 503, as a warning,
  `edge.retry_later`;
- a deployment that isn't configured as an error, `edge.not_configured`;
- a platform fault of a call to the core, which came back over RPC, as a warning, `edge.core_failed`,
  naming the call, with no failure of its own;
- any other failure that came back over RPC, as from a Worker a deployment's port reaches, as a
  warning, `edge.remote_failed`, naming only the request: that Worker logged it, and the core has no
  line for it;
- anything else as an error, `edge.request_died`, under the request's id, which the caller is told as
  the incident;
- a request its client abandoned, only interrupted, not at all.

**Nothing that leaves a boundary holds content.** A foreign error (D1, Drizzle, `JSON.parse`, a fetch)
can quote what someone wrote in its message, and the runtime records an error that escapes a Worker
as written. So:

- the core's `run` answers a call that died `CallDied`, whose message is fixed, whatever died, and
  one whose store never answered `StoreUnreachable`, fixed too, each a code a caller across RPC, as a
  router waiting for a new core, tells it by;
- a store's entry points other than `call` and `alarm`, its `fetch` and its `webSocketClose`, each
  run all they do as one fiber of the store's runtime, and log what failed once, with the whole
  Cause, so the line counts every failure in it (`loopback.failures`). A failure the platform says
  may be tried again, a reset that isn't for overload, by any defect the Cause holds, is a warning,
  and anything else an error. A socket that fails is `core.socket_failed`, answered with a 500 that
  says nothing of it, and one whose store was reset `core.socket_reset`, answered with the 503 and
  `Retry-After` its restart onto newer code answers, which its inbox reconnects on; one the store's
  erasure interrupted is answered with that 503 too, and not logged. A wait's close that fails is
  `core.socket_close_failed`, and throws nothing to the runtime;
- a store's SQL dies of a `SqlError` only as `StorageFailed` (`space/storage.ts`), fixed text, which
  carries as its own the marks the platform put on what its storage threw, two levels down in the
  `SqlError` that SQLite on a Durable Object wraps it in, so a reset that surfaced through SQL is
  answered as a reset, and a call to its alarm that the platform rejects dies as `StorageFailed` too
  (`storedCall`); the architecture rules hold `src/core/space` to it, with no `Effect.orDie` and no
  `SqlError` caught by its tag outside that file;
- a store's alarm that fails logs it once, `core.alarm_failed`, with the whole Cause, so the line
  counts every failure in it (`loopback.failures`), and sets itself again ten seconds on, as a job
  that died runs again, rather than throwing, which the runtime would record as an uncaught exception;
  an alarm a change set while it failed, due sooner, is left where it is; one only interrupted, as
  the store's erasure interrupts it, is set again the same way and not logged; only one that can't
  be set again throws `AlarmFailed`, fixed text, for the runtime to try again;
- a store's answer to a call that it can't encode, as an operation answering with something JSON
  can't carry, is logged where it happened, `core.answer_unencodable`, with what failed and never
  the encoder's message, whatever that says, so no content of the answer reaches a log or a
  rejection (the encoder in use doesn't quote it, but that is its choice), and the call dies of
  `AnswerUnencodable`, fixed text, which the core logs as a call that died, `core.call_died`; it
  never leaves the store as a rejection, which the core would read as a store that never answered;
- the errors of ours that cross a store's RPC, `SpaceUnreachable` and `ThreadUnreadable`, declare
  their text, and cross it as themselves, decoded back into their classes by the exit codec
  (`space/rpc.ts`), where any other defect crosses as an `Error` of its name;
- a line never holds a foreign error's message, nor a line of its stack that isn't a frame.

An error class declares its text as `static readonly [SafeMessage] = "…"`, a string literal, and the
architecture rules hold every one in `src` to that, and nothing to assigning it after
(`test/arch/architecture.test.ts`), by the rule Messages' architecture test holds its own `src` to
as well (`tools/safe-messages`). `test/log/boundaries.test.ts` holds the rest, in the edge's test
Worker: a store that fails on a reply's words, quoted by a `SyntaxError`, leaves them in no line, no
error that leaves the core, and no answer, and neither does a store whose answer holds words beside
a value JSON can't carry.

**A deployment's Worker keeps the same rules** with the log's own helpers, never copies of them:

- `isRemote(failure)` tells a failure the runtime marked `remote`, and `local(failure)` is the
  failure to write beside a line, or nothing for one marked so, which the Worker it came from
  logged;
- `resultAt(call, at)` is the boundary a Worker answers an RPC call at: the call's Effect, answered
  as its `ServiceResult`, never a throw. A typed failure is the code its tag maps to (`failures`); a
  `CallFailed` passed on from another Worker is its code where the Worker's list holds it, and
  `CallDied` keeping its incident otherwise; a defect `unreachable` says is a store that never
  answered is `StoreUnreachable`, one warning; anything else is `CallDied`, one error,
  `boundary.call_failed` unless the Worker names its own line, naming the call and a fresh incident,
  which the answer carries. Its lines go through the fiber's logger, so the Worker provides
  `loggerLayer` for its own service where it runs it;
- an adapter over a binding (`adapter`, `@loopbacktools/server/rpc`) is the only code that calls a
  callee, as `coreCalls` is a core's: it names `rpc`, reads each answer (`answerOf`) and raises a
  failure as `CallFailed` in its caller, and pages for a core's;
- `answeredAt(call, Safe)` is the boundary a Worker answers an HTTP request at, its fetch handler. A
  failure of its own, typed or a defect, is logged there once, as an error, `boundary.call_failed`,
  naming the call (`loopback.call`), and the request dies with `Safe`, an error class whose text is
  fixed (`SafeMessage`), in its place. A failure marked `remote`, or one already answered with
  `Safe`, as by a boundary inside it, goes on as it came, unlogged. `test/log/boundary.test.ts`
  holds it.

## Uploads and tickets

What the edge hands out carries the workspace, so it can route to the core with no table. The
workspace is a routing hint and never a credential: the edge hands it to `cores.of` with `null` for
`access`, and the core checks the secret.

- An event ticket is `<workspace>.<core's ticket>`, the workspace escaped, so its first dot ends it,
  and the core's ticket passed on as it came (see "Live updates"). It is issued to the person who
  asked for it, and the store opens the socket for them, never for whoever the upgrade's headers
  name: the socket hears every ask as they read it, with their own `snoozedUntil`, `archivedAt` and
  `permissions`, and alone hears their marks change.
- An upload address is `/api/v1/uploads/<workspace>/<storeRef>/<token>`.

An upload address names a person's store by its ref, `storeRef`, which issues it (see "The stores").
An event ticket names the store of the feed it opens, which issues it and spends it (see "Live
updates").

A ticket or an address that names no workspace is refused: the ticket with 401, as the core
refuses one it can't read, and the address as no route.

## Each agent's harness

The server's paradigms are its own, and no harness's. A plugin is idiomatic to its harness, Claude
Code's or Codex's; the server's concepts fit each harness conceptually, without mapping one for one:
a permission request, held for the answer or checked first; a decision, allow, deny or none; a plan
for review; a turn ended; a request answered in the harness itself; a call the harness's own check
blocked; a session's project.

So a client is named in one place, `src/edge/clients/`, a file for each with its profile, which
`profileOf` finds from the call. It says what only testing tells of the client's harness: whether its
permission hook calls again or makes one call, held, whether its hooks read an elicitation box beside
that call, and from which version, and whether its hooks can call a tool hidden from the model; how
its requests name it; what the person calls it; and how an agent connects it, which a deployment's
`/llms.txt` gives under a heading for each client. What a plugin knows of itself it
states on its calls. A hook's call that names no `client` is the released Claude Code plugin's; one naming a client
with no profile is refused, saying so.

The replies a hook reads are the server's own, in the one form both harnesses read
(`hookSpecificOutput`, with `{}` for no decision), so the core words them for every client. Where one
names the harness to its person, the edge hands the core the name from the client's profile, and the
core names the agent where none is handed, as an older edge's call during a rollout hands none.

Anywhere else no code names a client, and the core names none even in a comment:
`test/arch/clients.test.ts` holds it.

## MCP Tasks

Four tools wait for the person: `ask_question`, `request_review` and `request_action`, which open an
ask, and `update_ask` when its move hands the ask back to them. A client that declares the Tasks
extension (`io.modelcontextprotocol/tasks`) on its request is answered at once with a task, and
polls it with `tasks/get`. A client that does not declare it blocks for the reply, as before. An ask
the space refuses is answered inline, as the blocking call answers it, and so is a move on the
person's move, which brings no reply of its own: their reply reaches the task or call already
waiting on the ask, or a blocking call whose wait ran out once it is made again.

`send_update` answers with a task too, to a client that declares the extension: an update needs no
answer, so its task completes with the person's first reply on it, whatever it is, read, a question
back or dismissed. A client that does not declare it is answered at once, and waits for nothing.

`@loopbacktools/server/edge` publishes the lists: `TASK_OPERATIONS`, every tool that answers with a
task; `OPENING_OPERATIONS`, those that open an ask, every one of them but `update_ask`; and
`ASKING_OPERATIONS`, the four that wait for the person, every one but `send_update`, by which the
plugin's Stop hook tells a question asked in the background.

`close_ask`, `search_asks`, `read_ask`, `create_upload` and `open_inbox` answer at once, never with
a task, whatever the client declares. A task or call following an ask `close_ask` closes completes
with "You closed it."; one following an ask the gone job closed, with why it closed, that the
person's reply is in its thread, and to open a new ask to carry on; one following any other close the
server made, with the close's own words.

The hook tools, `review_plan` and `ask_permission`, never answer with a task either, whatever the
client declares: they are not in `TASK_OPERATIONS`. The Loopback plugin's `mcp_tool` hooks call
them, and a hook reads its decision from the call's own text, so each blocks for the person, for as
long as its wait allows, and answers the hook's JSON (see `docs/agent-tools.md`, "Plan mode and
permission prompts"). The plugin sets the hooks' timeout to 3,600 seconds. Claude Code's hook calls
declare no Tasks and carry no `progressToken`, so no progress is sent to them while they wait. An
`update_ask` that hands a hook's ask back to the person answers at once, too: the decision reaches
Claude Code only through the hook's next call. The third hook tool, `terminal_answered`, answers at
once with nothing: it closes the hooks' asks Claude Code's own prompt answered first, a plan's
review as the plan goes ahead and the rest as the agent's turn ends, as the terminal's close (origin
`terminal`), and a hook's call still waiting on one is answered with no decision. A hook's ask is
kept under a key that begins with whose turn it is of (the agent's actor, the session and the
subagent, if any), and a permission prompt's adds the tool, its input and the working directory, so
the same command run from another directory is asked afresh. A permission prompt is about one tool
call, which ends with its turn, so the turn's end closes its scope's prompts even when one owes the
agent a reply, voiding that reply with the close rather than marking it delivered, and voids a reply
no call took on one closed already (`entries.voided_at`, never marked delivered), which no reader
hands over after: no retry rejoins it, and no wait on it is handed it. A plan's review, a
conversation that can span turns, is left open while it owes the agent a reply. The fourth hook
tool, `permission_denied`, answers at once too, never with a task, saying it sent the update that
tells the person of a call Claude Code's auto mode blocked. The update is kept under the same kind
of key as a permission prompt, with the classifier's reason, so the same block again rejoins it while
it is unread; it is no hook's ask, so neither a turn's end nor the hooks' hour closes it. It keeps the
call it tells of in `hook_request`, which marks it as an update no agent follows: no one may ask back
on it, and no wait is ever noted on it, so a rejoin writes nothing and puts off no close. The fifth,
`session_project`, answers at once with nothing too: the plugin's mod calls it with the project it
worked out from where a session started, and the person's store keeps it for the agent's actor and
the session (`session_projects`, `space/sessions.ts`), the latest in place of any before. A hook's
ask of the session opens in that project, not the one its working directory names, since the
working directory moves with the agent's shell and a subagent's worktree has its own; a session
never named, as an older plugin's, falls back to the working directory's last part (`projectOf`).
The working directory still keys a prompt, so naming a project changes no ask's identity. Each
project kept drops those more than 30 days older than it, in the same write, so no alarm is needed.

- The task id is `<operation>:<askId>:<turn>`, such as `ask_question:<askId>:0`. The core numbers
  an opening as turn 0, and an agent's move as the thread entry it is, and the ask id is random:
  eight characters of lowercase base32. Each id is the inbox's by its operation's name and a colon
  first (`inboxOwns`), and no mount's id may be one.
- A task is bound to the caller's own store, which is what a token's person opens. A task id from
  another person's store, or another space, is answered as a task that never was.
- The core keeps the task, so the edge stores nothing. Retention is the ask's: until the space is
  erased.
- `tasks/cancel` stops following the reply. The ask stays open and the person can still answer it.
- A refused caller's `tasks/*` are served, so an agent still collects the replies to asks it
  opened before.
- `tasks/get` is held while the task works (see "Whether an agent waits").

### The tasks of the inbox and its mounts

A server serves one Tasks extension, as the SDK attaches one, so the inbox's tasks and each served
mount's share its `tasks/get`, `tasks/update` and `tasks/cancel`. The edge makes it for each request
over every part's tasks (`partsTasks`, `src/edge/mcp/tasks.ts`):

- each method is sent to the part that owns the task's id (`McpPart.owns`, `inboxOwns` for the
  inbox's), and an id no part owns is answered as a task that never was. Two parts owning one id is
  a defect, answered through the request's `failed`;
- the extension binds a task to the caller as the gate let them in, its principal the workspace, the
  space and the actor, and hands that on to the owning part's store as `access`, as it was: the edge
  never puts a principal of the inbox's in its place. Each part keeps its tasks to its own principal:
  a mount's store to the one it is handed, or to one its own core keeps, and the inbox's to the space
  the caller's token opened, whose core holds its asks and refuses a task of another space, so its
  store reads no principal;
- each part makes its tasks through the `MountTasks` it is handed, whose `create` is the extension's
  own, and reaches that part's store with the context the part gave it, and nothing of the edge's. A
  task whose id isn't its maker's alone is refused as it is made, as no later check could reach it.

The edge's tests hold the id shapes apart: 1,000 of each part's ids, each owned by exactly one part
(`test/edge/mount-mcp.test.ts`).

### Whether an agent waits

Whether an agent waits on an ask is read from the wait sockets open on it, which a person's store
accepts (`space/waits.ts`) and which outlive its hibernating: nothing is written while an agent
waits, and no alarm is set. A blocking call holds one for as long as its wait allows. So does a
task's check: the edge hands `followTask` a `Wait` for each `tasks/get` (`checkOn`), as it hands a
blocking call one, which carries whether the caller is still there (`progress`, rejecting once the
request's signal aborts or the client cancels the response stream) and how long the check may be held (`Budgets.holdMs`, 30 s on either plan,
under the 60 s a client waits for an answer's first byte, and cut short before the caller's
credential runs out; the core holds none past 50 s whatever its edge says). The core looks at the
task first, and one that completed, was cancelled or works on while the store is paused answers at
once; so does a wait with no time to hold, as `tasks/update`'s, an acknowledgement. Otherwise it
holds the check on a wait socket opened under the task's name (`taskCall`), and one that can't open
is followed as an older edge's check is, with its lease:

- **News** (a reply, a close, a pause) ends it at once, answered `working` with a 250 ms poll. A held
  check hands nothing over, as its connection may be the one that died: the fresh check takes the
  reply, so a reply is never marked received on a dead connection. A cancel of the task reaches its
  socket alone (`Waiting.leave`), and the check answers it as cancelled.
- **A caller that has gone** ends it at its next lap (`keepAliveMs`), its socket closed, so the store
  hears the agent left.
- **A check held to its end** answers `working` with a 1 s poll, and its socket stays open 25 s after
  (`OVERLAP_MS`, by the Worker's `waitUntil`), or until the next frame, so the next check's socket
  opens over it and the agent never looks gone between two checks.

When an ask's last wait socket closes and no lease holds it (below), inboxes hear at once that no
agent waits. On the person's move, its agent left it with no reply, which the store writes down
once (`left_at`, `touchAbandoned`), in the same write as its wait; not while the store is paused,
which ended every wait itself. No agent is seen waiting on an ask until a wait socket opens on it:
an opening and an agent's move handing the ask back set `left_at` in their own write, and a socket
opening clears it (`touchBack`), whatever call or check it is; a retry rejoining and an older edge's
poll leave it as it is. A restart drops every socket, so a store reads an agent as still waiting on
an ask on the person's move that one was seen waiting on, `left_at` clear, and whose wait was written
down within the last ten minutes (`last_waited_at`, written as often as a wait is,
`NOTE_WAITING_EVERY_MS`), until its next check opens a socket, or closes one (`followed`). A store
first starting on this code, or again after code before it ran (search's backfill found struck off,
`owed`), marks each ask on the person's move that code left with no `left_at` and no task's following
stored ahead (`followed_until`, which code before this wrote), as no agent is known to wait on it.

An agent waiting with no socket open, by that restart cover or an older edge's lease, is waited on
until a known moment, which no alarm tells of: the later of the lease's end and ten minutes past the
last stamp. The ask says it (`Ask.waitingUntil`), and an inbox stops showing the agent waiting then;
while a socket is open there is none, as its close says when it ends. It was declared a release
before a core sent it, as a key a core answers an edge with must be (`docs/versioned-messages.md`).

So an ask's life, opened, waited on, answered and taken, writes its first check's row and the stamps
a retry's window needs: 12 rows at 5 minutes, 14 at 30 and 58 at 8 hours, and with the ask-events
port 18, 20 and 64, and 2 alarm calls (`budget.test.ts`, "what waiting writes").

An older edge's plain check, with no wait, as one reaches a core updated before it during a rollout
(cores go before the edge), answers at once, and the ask shows an agent following it until its next
poll is due, with room for it to be late: a lease the store keeps in memory alone (`Leases`),
writing nothing, so it is lost as the store hibernates between polls, and the next poll takes it
again. Storing it would write a row for every poll, as this release stopped doing, for what only an
older edge sends, between a core's deploy and its edge's. The ask says when it runs out
(`waitingUntil`).

The store kept a task's following in `followed_until`, with an alarm for when it ran out, until this
release: nothing writes it now, and code before this reads it after a rollback as no one following.
It goes, with its index, a release later.

No tool publishes an `outputSchema`. Each answers an MCP client with one block of plain text: a
reply as a header line naming the ask and its id, only what is new, and the move owed next (see
`docs/agent-tools.md`, "What the agent sees"); `open_inbox` as the address alone; and a refusal
(401, 404, 409 or 422) as a tool error (`isError: true`) whose text is JSON (`AgentRefusal`). A task completes
with the same text as the blocking call. Over HTTP the same operations answer JSON: `AgentReply`,
whose `message` is that text, `InboxLink`, or the refusal's `Problem` (`{ code, message }`).

## Release lines

A release line is a set of packages released together, at one version, from one commit. This
repository releases the server line: the contract, the server, Messages, Connect and the client.
`loopback-ui` releases the UI line, `@loopbacktools/inbox` and `@loopbacktools/app`, which takes the
client as a peer. A deployment runs the same build of every line it installs, and checks all of them
in one call: a package of ours installed that none of the lines given releases or supersedes is a
violation, so a line left out of the call fails the check rather than going unchecked.

`packRelease` from `@loopbacktools/server/release` packs a line from a clean checkout. It is given
the line's packages and their folders, what each tarball must hold, the package that carries the
manifest, the packages the line supersedes, and the contract's revision still being built, if any,
which it refuses to release while there is one. It empties the tarballs' folder first, so it refuses
one that holds the workspace or is in a package's folder. `pnpm pack:release` is the server
line's call to it (`scripts/server-line.ts`): it writes the tarballs into `release/`, and
`release.json` into the server's. The manifest holds:

- `version` and `commit` of the release;
- `carrier`, the package whose tarball holds `release.json`;
- every file of each package's tarball, with its sha256;
- `superseded`, the packages the line replaced;
- the exact version of each peer and each direct dependency the packages were tested with, other
  than one another;
- `peerRanges`, the range the packages declare for each peer. Two packages of a line that declare
  one peer with different ranges are refused;
- a digest of the installed folder of each peer and dependency, `contents`.

While a revision of the contract is open, `pnpm pack:unreleased` packs the server line for vendoring
it into the UI line and the deployments during development, never for publishing. It is the same
call with `unreleased: true`, which refuses when no revision is open, and it packs the same way: a
clean checkout, a frozen install, generate and build, the checks of what each tarball must hold, the
manifest in the server's tarball, and the pin printed last. Every package is at a prerelease naming
the open revision and the commit: the line's version with `r<revision>.g<short sha>` appended to its
prerelease, `0.8.0-dev.0.r4.g34fd463`, or as its prerelease when it has none, `0.8.0-r4.g34fd463`.
The `g` keeps a short sha that is all digits valid semver. The packages' dependencies on one
another, the server's own version, the manifest and the pin carry it, and the manifest records the
real commit. Every package is also marked `private`, so `npm publish` and `pnpm publish` refuse its
tarball: a published version can't be taken back. Both are written into the packages' `package.json`
files only once the checkout and its install are checked, and the files are put back however packing
ends, so the checkout is left clean. `checkReleases` holds such a line to its pin as it holds a
release: the prerelease is what marks it. A release's packages are never private.

`checkReleases(root, lines)` returns the list of violations, empty when the install is every line
it is given, where `root` is the install's root. Each line is `{ release, pin }`. `readRelease()`
reads the server line's manifest from the server package, and `releaseOf(root, carrier)` reads
another line's from the copy of its carrier that code in `root` imports. There, `root` is the folder
of a package that depends on the carrier: the install's root when the root depends on it, or that
workspace package's folder, as an `apps/app` that depends on `@loopbacktools/app` is.
`pin` is `{ version, commit, manifest }`: what the deployment expects. `manifest` is the sha256 of
the line's `release.json`, and `packRelease` prints all three as its last line. Before publishing,
the deployment takes them from its vendor note; after, the version is the one it depends on.

The pin's text, the vendor note's and the unreleased stamp are the release module's, so the UI line
and the deployments read them with its readers, never with a pattern of their own that a change to
the packer would leave behind:

- `formatPin(pin)` writes a pin as `packRelease` prints it,
  `{ version: "…", commit: "…", manifest: "…" }`, and `readPin(printed)` reads it back, from the pin
  alone or from everything a pack printed, whose last line it is;
- `vendor/SOURCE`, the note a deployment, or a line built on another, keeps of each line it vendors,
  holds a line per repository, `<repository> <commit packed> <pin>`. `sourceLine` writes one, from
  `{ repo, packed, pin }`, and `readSource(text)` reads each back. A line that is neither blank nor
  one, a line whose commit packed isn't its pin's, and a second line for a repository are refused,
  with a `PinRefusal`, and `sourceLine` refuses to write a line `readSource` would refuse;
- `isUnreleased(version)` tells an unreleased line's version by the stamp at the end of its
  prerelease, with build metadata after it or not, and `unreleasedRevision(version)` reads the open
  revision from it;
- a release script runs its work through `runReleaseScript(script, work)`, which tells a
  `PackRefusal` or a `PinRefusal` on stderr as `<script>: <why>`, without a stack, and exits 1. A
  fault is thrown. The server's pack scripts run through it, and the UI line's can.

A release that differs from its pin is a violation, and so is a copy of its carrier whose
`release.json` has another sha256, or holds another release than the one checked. A fork packed
with the same script, or a patch that rewrites `release.json` to match the files it changed, does
not pass.

Lines checked together hold each other's packages as their own:

- a peer one line takes from another, as the UI line takes the client, is held to the range its
  `peerRanges` declares, prereleases included. Its files are checked by the line that releases it.
  The range is matched with `semver`, which the check loads only once it has verified it, below;
- at the version a line was tested with, such a peer must also be the build it was tested with, by
  its `contents` digest: dev builds share a version, which the range can't tell apart. Another
  version in the range passes on the range alone;
- every package of ours installed, in the store, linked into the deployment or a package in the
  store, or bundled in one, must be released or superseded by one of the lines given. The
  deployment's own workspace packages are not installed packages, and are left out;
- every import of a package of any line given, from the deployment, a package in the store or
  another line, must be one of its installed copies;
- a line checked alone holds such a peer to the exact version and contents it was tested with, as
  it holds every other.

It catches:

- a released package whose files differ, from a patch, an override, another registry, a `file:`,
  git, URL or alias fork, a vendored tarball or a link;
- a peer or direct dependency (`hono`, `zod`, `jose`, the MCP SDK, `effect`) whose version or
  contents differ, patched ones included;
- a peer from another line outside the range the line declares, or at the version the line was
  tested with but from another build;
- a package of ours that none of the lines given releases: a line left out of the call;
- a package a line releases that isn't installed: a deployment installs every package of each line
  it checks, Messages among the server line's whether it mounts Messages or not;
- a superseded package still installed: for the server line, `@loopbacktools/protocol`, `core` or
  `sdk`;
- a copy of a released package bundled at the root of a dependency;
- a workspace whose package record is missing or unreadable (it fails closed).

Its limits:

- the check runs inside the package it checks. It is a tripwire against drift made through the
  package manager, not a guard against someone editing the check itself, or the deployment's test
  that runs it;
- it loads one package besides Node's own, `semver`, and only to match a peer from another line to
  its range. Before loading it, it holds the copy the server package would load to the version and
  contents the server line's manifest records. That needs the server line among the lines checked:
  without it, or when that copy differs, the check loads no `semver`, matches no range, and names
  each such peer as unmatched. A check with no peer from another line never loads it. Once loaded,
  `semver` runs inside the check like the check's own code;
- transitive dependencies;
- a fork hidden in a nested folder, or under another letter case, by a dependency;
- bundler and runtime aliasing: wrangler, esbuild or vite `alias`, tsconfig `paths`, loaders;
- a `link:` folder's own `node_modules`;
- a fork that the deployment declares as a workspace project of its own, when the call leaves out
  the line it forks: pnpm records it as a project, so it is the workspace's own. Passing every line
  catches it;
- a dependency whose install script writes into its own folder.

### Running it from a deployment's test

A deployment that runs both lines checks them in one call:

```ts
import { checkReleases, readRelease, releaseOf } from "@loopbacktools/server/release";
import { expect, it } from "vitest";

it("runs the releases it pins", async () => {
	// The install's root, and the folder of a package that depends on the UI line's carrier: the root
	// itself when the root depends on it, here a workspace package.
	const root = new URL("..", import.meta.url).pathname;
	const app = new URL("../apps/app", import.meta.url).pathname;
	// As each line's `pnpm pack:release` printed it.
	const server = {
		version: "0.8.0",
		commit: "<the loopback-server commit the release was packed from>",
		manifest: "<the sha256 of its release.json>",
	};
	const ui = {
		version: "0.8.0",
		commit: "<the loopback-ui commit the release was packed from>",
		manifest: "<the sha256 of its release.json>",
	};
	expect(
		await checkReleases(root, [
			{ release: readRelease(), pin: server },
			{ release: releaseOf(app, "@loopbacktools/app"), pin: ui },
		]),
	).toEqual([]);
});
```

Run it under Node, not in a Worker. Update a pin when the deployment takes a new release of its line.
