# Loopback Connect

**Status:** built, and in the server line from 0.13.0, released at the line's version. Its contract's first
revision is closed: it stays served, and later revisions only add to it.

Connect is how a person's devices find their Macs, pair with them, and are removed. It carries nothing
else: what a phone and a Mac say to each other goes straight between them, sealed, and never through here.

## What it can do, and can't

**It can take access away, and can never give it.** Who may reach a Mac is a list inside that Mac.

- **Adding a device** takes a device that is already on the list. It signs the new one's own keys, and the
  Mac checks that itself. A service that lies can stop a pairing. It can't finish one.
- **Removing a device** is an order the service hands to every Mac. Each signs that it was done.
- **What two devices say while they pair** passes through as it is. The new device shows six digits, and the
  person types them on the device that is on the list already. Someone in between could make them match only by
  luck, one time in a million, and digits that don't match end the pairing. A new device that scanned the
  other's square code knows by it that it has the right one. One that didn't scan has the person type three
  digits back on it, and there luck is one time in a thousand. Each pairing takes one try, and an app should
  let a device open no more than five in an hour.
- **A service that has been broken into** learns a person's devices: their names, their public keys,
  when each was last seen, and where each Mac is reached. It learns nothing that opens a Mac. It can also keep
  a removal from a Mac, or say on the web that one was done when it wasn't. An app on a paired device can
  tell, as it checks the Mac's own signature. A sign-in on the web can't.

It belongs to a person, not a workspace. Each has one Durable Object, with its own SQLite, made by the
first device they register.

## The package

| Import                                     | What it is                                                                                                        |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `@loopbacktools/connect/contract`          | The contract's types, its codes and its wire                                                                      |
| `@loopbacktools/connect/contract/schema`   | An Effect schema for every message                                                                                |
| `@loopbacktools/connect/contract/document` | The OpenAPI document of each revision                                                                             |
| `@loopbacktools/connect/edge`              | `createConnect`, the fetch handler a deployment serves `/connect/*` with                                          |
| `@loopbacktools/connect/store`             | `connectStore`, the Durable Object and the ports it takes, `eraseFrom`, `endSignIn`, `stopAccount` and `liftStop` |

`vectors/connect-v1.json` holds bytes, ids, digits, signatures, messages and a Mac's pass that every side must
agree on, whatever it is written in.

## Adding it to a deployment of your own

This is the service alone. The Macs and phones need an app that speaks its contract, and none is in this
repository.

Self-hosted Loopback is one Worker. Connect goes in the same one, beside the inbox's edge.
`packages/connect/dev` is this, whole and tested. Install it at the version of the server beside it:

```sh
pnpm add @loopbacktools/connect
```

**1. The Worker** hands Connect its own paths, and exports its store:

```ts
const connect = createConnect<Env>({
	store: () => exports.ConnectStore,
	callers: (env) => callersOf(gateFrom(env)),
});

export default {
	fetch: async (request, env, ctx) =>
		connect.isConnectPath(new URL(request.url).pathname)
			? connect.fetch(request, env, ctx)
			: edge.fetch(request, env, ctx),
} satisfies ExportedHandler<Env>;

export class ConnectStore extends connectStore<Env>({}) {}
```

**2. `callersOf` says who a request is from,** by the gate the inbox is behind, which `gateFrom(env)` stands
for above: put your own there. **It must refuse a token a
person's agents hold.** An agent has no business adding or removing a device:

```ts
const callersOf =
	(gate: Gate): Callers =>
	(request) =>
		gate.authenticate(request).pipe(
			Effect.mapError(
				({ challenge }) => new Unauthorized(challenge === undefined ? {} : { challenge }),
			),
			Effect.catchDefect((defect) =>
				defect instanceof RetryLater ? Effect.fail(new CannotSay()) : Effect.die(defect),
			),
			Effect.filterOrFail(
				({ access }) => access.as === "person",
				() => new Unauthorized({}),
			),
			Effect.map(({ access: { actor }, expiresAt }) => ({
				person: actor.id,
				may: "everything" as const,
				signIn: actor.id,
				expiresAt,
			})),
		);
```

**Every caller names its sign-in,** by an id that stays the same as its tokens are renewed, and never by a
token. Each sign-in has limits of its own. So whoever holds a stolen phone can't use up what the person
needs to remove it from somewhere else. The token gate gives each person one token of their own, so above
that is their one sign-in. With a login that keeps a session for each device, name the session, as a JWT's
`sid` does. A login that can't say which sign-in a token is from isn't one for Connect.

**Every caller says when its token ends,** in milliseconds since 1970, or `Infinity` for one that never does, as
one in `LOOPBACK_TOKENS`. The inbox's gates say it as `expiresAt`. Your `callers` looks at a token when the call
comes, and its body may take a while longer. So the person's store looks again, by its own clock, as it makes the
change. No call acts later than five minutes after it came, whatever its token says.

A sign-in that isn't tied to one device, as a website's isn't, gets `may: "list-and-remove"`. It can then
list devices and remove them, and nothing else.

Where the sign-in can't be checked just now, fail with `CannotSay`. The caller is told to try again, and
isn't let in. `jwtGate` says so by dying with the server's `RetryLater`, when its keys are out of reach. A
`limit` may fail with `CannotSay` too.

**3. The configuration** declares the store as a SQLite Durable Object, beside the inbox's:

```ts
ConnectStore: exports.durableObject({ storage: "sqlite" }),
```

It also declares a secret, `CONNECT_KEY`:

```ts
CONNECT_KEY: bindings.secret(),
```

Set it to the base64 of 32 random bytes, such as `openssl rand -base64 32` makes. Every Mac's pass is made
with it (below). Without one it can use, Connect answers every call with `server.not_configured`.

And it turns on the compatibility flag `webcrypto_modern_algorithms`:

```ts
compatibilityFlags: ["nodejs_compat", "enable_request_signal", "webcrypto_modern_algorithms"],
```

A device's keys are ML-DSA-87, which Workers check only with that flag. Without it, each call that has a
signature to check is answered with `server.not_configured`, and the log has an error that names the flag.

And it limits how long one call may keep the processor:

```ts
limits: { cpuMs: 2000 },
```

Without it, Cloudflare lets a call compute for 30 seconds, and the calls beside it wait for that long. A Mac that
gets no answer for 10 seconds takes it for an outage, and lets in the devices on the list it has, though one of
them may have been removed since. The limit covers the Worker's stores as well: their messages and alarms. It makes
such a wait unlikely and doesn't rule it out, as Cloudflare lets a Worker go over it now and then. A call that is
stopped gets Cloudflare's error 1102. So look at your Worker's longest calls first, under "CPU time" in its metrics,
and stay well above them.

Node 22 and its tools are enough to build and serve it. Only Connect's own tests need Node 26 or later, as they make
such keys, which a server never does, and as they run Connect's code outside a Worker, whose runtime reads and writes
base64 and hex by itself. Node 24 doesn't.

A deployment that serves the inbox as its assets also adds Connect's `WORKER_FIRST` to the paths that go to
the Worker before a file is looked for.

## How a Mac is reached

| Way                                                     | What a deployment needs             |
| ------------------------------------------------------- | ----------------------------------- |
| A tunnel of Loopback's                                  | `tunnels`, one of the store's ports |
| A tunnel of the person's own                            | Nothing                             |
| An address of the person's own, as on a private network | Nothing                             |

The Mac says its own address in the last two. A deployment without `tunnels` answers a Mac that asks for one
with `tunnel.unavailable`, and everything else works.

## A Mac's pass

Every call a Mac makes carries a pass, beside its signature. The edge checks it first, and refuses a call
without a good one with `pass.invalid`. Otherwise anybody who knows a store's address could sign with new
keys without end, and each of those calls would wake the store.

A pass is an HMAC-SHA-256 over the store's address and the Mac's machine key, by `CONNECT_KEY`. A Mac gets
it through its app, which reads it from the answer to a registration or from the list of devices. A sign-in
that may only list and remove is never given one. It isn't a secret: it does nothing without the machine key
it is for.

**To change the key, deploy three times.** `CONNECT_KEY` takes two keys with a comma between. Both are
taken, and the first makes new passes:

1. `<old>,<new>`. Passes are still made with the old key. Let every Worker with the old key alone be gone
   before you go on, or one of them would refuse a pass made with the new key.
2. `<new>,<old>`. A Mac that connects with a pass of the old key is given its new one.
3. `<new>`, once the Macs have had time to connect. One that hasn't is refused until the person opens the
   app at it, which reads its new pass.

A key that was lost or replaced at once does the same to every Mac as the third step does to one that was
away.

## What a deployment may give it

- **`tunnels`** makes, rests and removes tunnels. Its names are the store's own and are never used twice. A
  removal that can't be done is tried until it is, so no tunnel outlives its Mac. Each try of one says in
  `isStopped` whether the account is stopped then (below). Where all your tunnels share what may be asked of
  Cloudflare, keep the last of it for the removals of accounts that aren't. Without a budget of your own,
  ignore it.
  - **Each call says its `turn`,** a number that goes up whenever something else is wanted of that tunnel. The
    store gives up on a call after 30 seconds, so an older one may reach you late. Keep the highest you were
    told. A `make`, a `rest` or a `replaceKey` with a lower one does nothing and answers `TunnelsOvertaken`.
    The same number comes again with each try.
  - **A `remove` is never refused,** whatever its `turn`, and may come while a `make` of the same tunnel is
    still under way. From then on that name is gone for good: answer anything but `remove` with `TunnelsGone`.
  - After either of those two answers the store says again what it wants, by a higher `turn`, or lets the Mac
    start another tunnel. So a store that was put back to an earlier time mends itself.
- **`phone`** tells a person's phones that something on a Mac needs them. It is given the sign-ins that
  registered their phones, the Mac's id, and an id the Mac made up. It never gets a name, or a word about
  what it is. Without it, nothing is told and nothing is kept.
- **`limit`**, on `createConnect`, says whether one more call may be made now. It is asked before any store is
  reached, and is told what the call counts against:
  - **a Mac's key**, once its pass and its signature are proved. Its one connection (`live`), its asking for its
    `tunnel` and its other `calls` are each to be counted apart. Otherwise a Mac that asks too much could keep
    itself from hearing of removals. And its connection would end each minute, as asking for its tunnel is how
    it answers that there's something new about it;
  - **a person's sign-in**, so that a stolen phone can't use up what is needed to remove it. Its `removals` and
    its other `calls` are to be counted apart too.

  **Without it nothing is limited** but what the store counts by itself: a person's devices and windows, what
  waits for them, and the Macs one sign-in registers, 20 in a day at most.

## What stands in front of it

A Mac opens its door without asking only where the service can't be reached at all. So it has to tell an
answer of ours from silence: **a 5xx without the header `Loopback-Connect-Refusal` counts as silence,** and after
some seconds of it a Mac that was accepted in the last 24 hours lets in the devices on the list it has. One
that was removed meanwhile may still be on that list. Every refusal of Connect's own has the header. What
stands in front of it has to keep to two things, or somebody could bring a silence about.

**It answers 429, never a 5xx, where it refuses because too much was asked.** A 429 keeps a Mac waiting, so
nobody on the same internet address can open it by asking too often.

**Its own 500, 502, 503 and 504 carry the header.** It gives those where it has run out of connections, or
where Connect is there and is too busy to answer, and somebody may be able to cause either.

nginx does neither unless it is told to. Its limits
([`limit_req`](https://nginx.org/en/docs/http/ngx_http_limit_req_module.html),
[`limit_conn`](https://nginx.org/en/docs/http/ngx_http_limit_conn_module.html)) answer 503, and its other
failures have no header:

```nginx
limit_req_status 429;
limit_conn_status 429;

location /connect/ {
	# Beside your own proxy_pass, and what a WebSocket needs.
	error_page 500 502 503 504 =503 @connect_away;
}

location @connect_away {
	default_type application/json;
	add_header Loopback-Connect-Refusal retry_later always;
	add_header Retry-After 2 always;
	return 503 '{"code":"retry_later","message":"Connect is out of reach. Try again in a moment."}';
}
```

Leave `proxy_intercept_errors` off, as it is unless you turn it on, so that what Connect itself answers goes
through as it is. While Connect is down, the Macs of everyone on your server then keep their doors shut where
they lose their connection, wake or restart. If nginx is down too, they hear nothing, which is silence.

**These lines don't cover an nginx that is full.** It then closes new connections without a word, which is
silence too, and one machine can fill it by sending half a request on each of many connections. Whoever has
a phone that was removed could get in that way, to a Mac that was accepted in the last 24 hours and loses
its connection meanwhile. Three things make it harder, and none rules it out:

```nginx
worker_rlimit_nofile 16384;

events {
	worker_connections 8192; # 512 unless you say so, and those to Connect count too.
}

http {
	client_header_timeout 5s; # 60s unless you say so.
}
```

- **More connections** take more to fill.
- **A short `client_header_timeout`** takes back a connection whose request hasn't come whole by then. It
  doesn't help against somebody who opens another each time.
- **A limit of connections for each address, in your firewall.** nginx's own `limit_conn` is no use here: it
  counts a connection only once the whole header of a request has been read.

**It also has to let long headers through.** A signed call has its key and its signature in two of them, of
about 4 and 6 KB. nginx takes both as it comes: each fits in one of the four 8 KB buffers that
[`large_client_header_buffers`](https://nginx.org/en/docs/http/ngx_http_core_module.html#large_client_header_buffers)
gives unless you say otherwise.

## Deleting an account

`eraseFrom(namespace, person, { goodForSeconds }, env)` erases a person's store. Call it when their account is
deleted. It is safe to repeat, and is never served over HTTP. Everything goes at once but the names of tunnels
that are still up, until they are gone too, and the ids of sign-ins that ended a few minutes ago (below).

**It answers `{ left }`: whether a tunnel of theirs isn't gone yet.** The store goes on with that by its alarm. The
platform drops an alarm that has failed for a few minutes, as while no code of yours starts, and nobody calls the
store of a person who is gone. So for as long as something is `left`, ask again a day later, which sets it going
again.

**`goodForSeconds` is how much longer a token of theirs may still be let in.** A token that was given out before
can't always be called back, and one that is let in later would begin a new, empty store. So the store refuses
that person for as long as you say and five minutes more, and for ten minutes at the least:

- **Where your tokens end by themselves,** say how long one lasts at most.
- **Where your gate takes none of theirs any more,** say 0. A token in `LOOPBACK_TOKENS` never ends, so take the
  person out of there first, and then erase. There is no number for a token that never ends and is still taken:
  anything but a number from 0 up is refused, and nothing is done.

Said twice, it lasts until the later of the two ends. Whoever gives the same person id out again shuts that person
out until then, and until the last tunnel of the old account is gone.

## Ending a sign-in

`endSignIn(namespace, person, { signIn, goodForSeconds }, env)` tells Connect that one of a person's sign-ins was
ended, as when they lost a phone. `signIn` is the id your `callers` names it by. A token that was given out
before may be good for a while yet, and whoever has the phone could register a Mac of their own with it. So end
the sign-in first, where it gets its tokens, and call this straight after. `goodForSeconds` is as above, for a
token of that sign-in. It is safe to repeat, and is never served over HTTP. Where it fails with `StoreUnreachable`, Connect may not have been told: call it again.

- **Nothing is taken from that sign-in,** for as long as you say and five minutes more, and for ten minutes at the
  least. Each call is answered with `auth.unauthorized`, as for any token that isn't good. Told twice, the later
  time counts.
- **Its pairing windows close,** those it opened and those it took a place in.
- **Nothing else changes.** The devices it registered stay, as do their Macs' calls and the person's other
  sign-ins. `GET /devices` says which sign-in registered each device, so the person can remove those that
  should go. Ask them only once Connect was told, or another could still be registered meanwhile.
- **It holds for somebody who never used Connect too.** After that time nothing is left of it.
- **How many it is told of has no limit here,** as one would let a sign-in that ended back in. Where a person can
  name the sign-in to end, and so make one up, limit how many they name, and count by the sign-in that asks:
  counted by the person, whoever holds a stolen one could use up what is needed to end it.

## Stopping one account

`stopAccount(namespace, { store, saidAt }, env)` turns your tunnels off for one account, as for one that takes
them all. `liftStop(namespace, { store, saidAt }, env)` takes that back. Both go by the store's name, which is
the long one after `/stores/` in the address of a Mac's calls, and not by the person. Both are safe to repeat,
and are never served over HTTP. A name that is no person's store fails with `StoreNotFound`, and makes none.

`saidAt` is when you said it, in milliseconds since 1970, by one clock for every call. **What was said before
the last that the store was told changes nothing,** so a stop that a queue brings late, or twice, doesn't undo
a lift that came after it. Give the time of the command, and not of each try. Each answers `stands`, or
`late` where a newer word was there already. If you know of no newer one, a clock was wrong.

- **Its tunnels are removed, and their addresses with them.** It gets no new tunnel and no new key. Each call
  about a tunnel is answered with `tunnel.stopped`, but for the one that removes it.
- **Nothing else changes.** Its devices are listed, paired and removed as before, and a removal still reaches
  its Macs. An address of the person's own still works.
- **It stays stopped when the account is deleted,** until its last tunnel is gone. You can also stop one that
  was deleted already, while its tunnels are still being removed.
- **Once you lift it,** a Mac that asks for a tunnel gets a new one, at a new address.
- **Its Macs hear of both on their connection,** or on the next one if they're away: each that loses a tunnel as
  you stop the account, and every one as you lift that.

## If you put a store back to an earlier time

A Durable Object's storage can be put back to how it was in the last 30 days. **For a person's store, that
loses every removal asked for since.** Their Macs are told that nothing waits for them, and none can tell
that something is missing. So a device the person removed may still be let in. Have them look through their
devices straight after, on each of their Macs too, and remove again whatever should be gone.

## What is logged

Connect writes in the server's one log line, as `loopback-connect`. No line names a person, a device, a store,
an address or a tunnel, and none holds a message, a pass or `CONNECT_KEY`. The events are in
`packages/connect/src/log/index.ts`.
