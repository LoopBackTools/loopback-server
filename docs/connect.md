# Loopback Connect

**Status:** being built. Its contract's first revision is open, so anything here can still change, and no
release has it yet.

Connect is how a person's devices find their Macs, pair with them, and are removed. It carries nothing
else: what a phone and a Mac say to each other goes straight between them, sealed, and never through here.

## What it can do, and can't

**It can take access away, and can never give it.** Who may reach a Mac is a list inside that Mac.

- **Adding a device** takes a device that is already on the list. It signs the new one's own keys, and the
  Mac checks that itself. A service that lies can stop a pairing. It can't finish one.
- **Removing a device** is an order the service hands to every Mac. Each signs that it was done.
- **What two devices say while they pair** passes through as it is. The people compare the digits on both
  screens, which no one in between can make match.
- **A service that has been broken into** learns a person's devices: their names, their public keys,
  when each was last seen, and where each Mac is reached. It learns nothing that opens a Mac.

It belongs to a person, not a workspace. Each has one Durable Object, with its own SQLite, made by the
first device they register.

## The package

| Import                                     | What it is                                                                            |
| ------------------------------------------ | ------------------------------------------------------------------------------------- |
| `@loopbacktools/connect/contract`          | The contract's types, its codes and its wire                                          |
| `@loopbacktools/connect/contract/schema`   | An Effect schema for every message                                                    |
| `@loopbacktools/connect/contract/document` | The OpenAPI document of each revision                                                 |
| `@loopbacktools/connect/edge`              | `createConnect`, the fetch handler a deployment serves `/connect/*` with              |
| `@loopbacktools/connect/store`             | `connectStore`, the Durable Object and the ports it takes, and `eraseFrom` an account |

`vectors/connect-v1.json` holds bytes, ids, digits and signatures that every side must agree on, whatever it
is written in.

## Adding it to a deployment of your own

Self-hosted Loopback is one Worker. Connect goes in the same one, beside the inbox's edge.
`packages/connect/dev` is this, whole and tested.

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

**2. `callersOf` says who a request is from,** by the gate the inbox is behind. **It must refuse a token a
person's agents hold.** An agent has no business adding or removing a device:

```ts
const callersOf =
	(gate: Gate): Callers =>
	(request) =>
		gate.authenticate(request).pipe(
			Effect.mapError(() => new Unauthorized({})),
			Effect.catchDefect((defect) =>
				defect instanceof RetryLater ? Effect.fail(new CannotSay()) : Effect.die(defect),
			),
			Effect.filterOrFail(
				({ access }) => access.as === "person",
				() => new Unauthorized({}),
			),
			Effect.map(({ access }) => ({ person: access.actor.id, may: "everything" as const })),
		);
```

A sign-in that isn't tied to one device, as a website's isn't, gets `may: "list-and-remove"`. It can then
list devices and remove them, and nothing else.

Where the sign-in can't be checked just now, fail with `CannotSay`. The caller is told to try again, and
isn't let in. `jwtGate` says so by dying with the server's `RetryLater`, when its keys are out of reach. A
`limit` may fail with `CannotSay` too.

**3. The configuration** declares the store as a SQLite Durable Object, beside the inbox's:

```ts
ConnectStore: exports.durableObject({ storage: "sqlite" }),
```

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

## What a deployment may give it

- **`tunnels`** makes, rests and removes tunnels. Its names are the store's own and are never used twice. A
  removal that can't be done is tried until it is, so no tunnel outlives its Mac.
- **`phone`** tells a person's phones that something on a Mac needs them. It is given the sign-ins that
  registered their phones, the Mac's id, and an id the Mac made up. It never gets a name, or a word about
  what it is. Without it, nothing is told and nothing is kept.
- **`limit`**, on `createConnect`, says whether one more call may be made now. It is asked before any store is
  reached, and is told what the call counts against:
  - **a Mac's key**, once its signature is proved. Its one connection (`live`) and its other `calls` are to be
    counted apart, so that nothing else a Mac asks can keep it from hearing of removals;
  - **the store that a Mac's call names**, `live` and `calls` apart again. Anybody who knows a store's address
    can make new keys without end, and each call wakes the store only to be refused. Set it far above what a
    household makes, and below the thousand calls a second that one store can take. Set low, it would let a
    stranger keep somebody's Macs from calling;
  - **a person's sign-in**, or the person where their token names none, so that a stolen phone can't use up
    what is needed to remove it.

  **Without it nothing is limited.**

## What stands in front of it

Whatever refuses a call because too much was asked must answer **429, never a 5xx**. A Mac takes a 5xx for
a service that isn't there, and lets the devices on its own list in after a while. A 429 keeps it waiting,
so nobody on the same internet address can open that way for it by asking too often.

nginx answers 503 for its own limits unless it is told otherwise
([`limit_req`](https://nginx.org/en/docs/http/ngx_http_limit_req_module.html),
[`limit_conn`](https://nginx.org/en/docs/http/ngx_http_limit_conn_module.html)):

```nginx
limit_req_status 429;
limit_conn_status 429;
```

## Deleting an account

`eraseFrom(namespace, person, env)` erases a person's store. Call it when their account is deleted. It is safe
to repeat, and is never served over HTTP. Everything goes at once but the names of tunnels that are
still up, until they are gone too. The store refuses that person for ten minutes more, which must be longer
than any token of theirs is good for. A token in `LOOPBACK_TOKENS` never runs out, so take the person out of
there first, and then erase. Otherwise their next call after ten minutes begins a new, empty store.

## What is logged

Connect writes in the server's one log line, as `loopback-connect`. No line names a person, a device, a store,
an address or a tunnel, and none holds a message. The events are in `packages/connect/src/log/index.ts`.
