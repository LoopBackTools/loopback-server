# @loopbacktools/server

The [Loopback](https://github.com/LoopBackTools/loopback) server, in 12 entry points:

| Entry point                       | What it is                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@loopbacktools/server/core`      | The core: each person's asks in a `Person` Durable Object, their images in R2, and `STORE_LOCATIONS`, where its stores may be made.                                                                                                                                                                                                             |
| `@loopbacktools/server/rpc`       | `CoreCalls`, what an edge calls the core with, and `coreCalls`, the adapter it calls it through; `CORE_CALLS`, `REPEATABLE_CALLS`, `RAW_CALLS` and `OPERATIONS`; and the treaty its answers are carried in, `ServiceResult`, `CallFailed`, `answerOf` and `RPC_REVISION`.                                                                       |
| `@loopbacktools/server/wire`      | `CoreRpc`: the core's calls as they cross the binding, each naming `rpc` and answering a `ServiceResult`. Only the adapter, the core and a deployment's ports read it.                                                                                                                                                                          |
| `@loopbacktools/server/edge`      | The shared edge: the routes and MCP tools, with a deployment's ports and mounts plugged in.                                                                                                                                                                                                                                                     |
| `@loopbacktools/server/body`      | `readBody`, `BodyLimits`, `BodyRead` and `BodyUnread`: a request's body read whole, at most so long and for no longer than it may take, with why it wasn't answered and never thrown. `withoutStrayBody`: a GET or a HEAD without the body it came with. It imports nothing.                                                                    |
| `@loopbacktools/server/log`       | `loggerLayer`, `log`: the one log line every part writes; its boundaries, `resultAt` for an RPC call and `answeredAt` for an HTTP request, `isRemote` and `local`; the treaty an RPC call is answered in; and the server's `EVENTS`.                                                                                                            |
| `@loopbacktools/server/names`     | `nameProblem`, `NAME_MAX`: the rule the JWT gate holds a display name to, with the reason, for a login to refuse at save. It imports nothing.                                                                                                                                                                                                   |
| `@loopbacktools/server/release`   | `packRelease`, `checkReleases`: release lines, the check that an install is them, and the readers of the pin and the vendor note.                                                                                                                                                                                                               |
| `@loopbacktools/server/restart`   | `buildOf`, `isLater`, `Outdated`, `OUTDATED_RETRY`, `RESTART_DELAY_MS`, `restarter`, `restartReason`, `isRestart`, `storeCalls`, `platformRetryable`, `alarmTime` and the types `Calling` and `Running`: how a store meets newer code, how each call to one is made, and when its alarm is set for, for the server's stores and Messages'.      |
| `@loopbacktools/server/runtime`   | `storeStub`, `locationOf`, `LOCATION_RULE` and `StoreRuntime`: where a store is made, what it runs in, and how it is emptied, or does something while it takes no calls, for the server's stores and Messages'.                                                                                                                                 |
| `@loopbacktools/server/sockets`   | `answerClose`: how a Durable Object's `webSocketClose` answers a socket's Close with one of its own, as RFC 6455 says it must, with the client's code where it may be sent back and 1000 where it may not. It imports nothing.                                                                                                                  |
| `@loopbacktools/server/composite` | `generateCompositeKeyPair`, `compositeSign`, `compositeVerify`, `signCompactJws`, `verifyCompactJws`, `joinCompositeSignature` and the rest: the joined signature of RFC 10073, ML-DSA-87 with ECDSA P-384, good only where both halves are: pairs, signatures under a context, compact JWS, and halves made in two places. It imports nothing. |

```sh
pnpm add @loopbacktools/server effect
```

The core and its RPC were `@loopbacktools/core` before 0.8.

See [the architecture](../../docs/architecture.md)
for how the pieces fit.

## The core

A whole core Worker is one line:

```ts
export { Core, Person, Room, Space } from "@loopbacktools/server/core";
```

Declare `Space`, `Person` and `Room` as SQLite Durable Objects, bind `FILES` to an R2 bucket, and declare
`CF_VERSION_METADATA`. Bind `IMAGES` to take pictures: it is optional. Set `LOOPBACK_STORE_LOCATION` to a location hint, such as `weur`, to have
every store made there. It has no default export, so no route or `workers.dev` address reaches it:
an edge calls it through a service binding that names its `Core` entrypoint. A deployment that
reaches its core through a binding that can't name one exports `Core` as its own Worker's default,
and gives that Worker no route.

`IMAGES` is Cloudflare Images. The core keeps a workspace's picture and each person's in `FILES`,
one 256 px WebP each, and uses `IMAGES` to make it from what it is handed. It needs no plan
change: Images Free covers 5,000 unique transformations a month, and past that new transforms
answer error 9422 until the month turns, with nothing charged, which the core refuses as 503
`picture.limit`. One workspace stays far inside that. Every core bound to one account shares its
allowance, so one workspace's uploads can spend it for all of them. Without the binding, a picture upload answers
501 `picture.unavailable`, and reads and removals of the pictures it keeps carry on. See the
architecture's "Pictures".

To be handed every change to an ask, or told whose Your turn may have changed, export the stores
`withPorts(provide)` makes as `Person` and `Space` instead, where `provide(env)` is a layer serving
`AskEvents`, `Attention` or both: see the architecture's "The ask-events port" and "The attention
port". Without them, nothing is written down for either. The attention port's `publish(people)`
answers `{ untaken }`, the people it couldn't take now, none where it took them all: the store keeps
only those, and hands each over again after a back-off of their own, from 5 to 10 s up to five
minutes, so one it can't take holds no one else back; it fails with `AttentionUnavailable` to refuse
the batch whole, which holds the store's every hint for a back-off as long. Answer only people you
expect to take later, and drop those you never will: the store keeps handing them over until you
take them or it is erased. With the attention port, erasing a workspace hints everyone its registry
holds, and every store, a person's as their removal erases it among them, hands its hints to the
port before it goes, best effort: what the port doesn't take is erased with the rest, counted in one
line (`core.attention_dropped`). So an erase or a removal never fails or stops for the port, and
waits on it at most about 11 s for each store. Whatever takes the hints should read the truth again
on its own (`attention`) now and then, as a hint can always be lost.

## The edge

An edge is a Worker that exports what `createEdge` builds from its ports:

```ts
import {
	APP_INBOX,
	budgetsFor,
	createEdge,
	rpcOf,
	tokensGate,
	tokensPeople,
} from "@loopbacktools/server/edge";

export default createEdge({
	gate: (env) => tokensGate(env.LOOPBACK_TOKENS),
	// One core holds every workspace here. `rpcOf` types the binding as the core's RPC.
	cores: (env) => ({ of: () => rpcOf(env.CORE) }),
	budgets: () => budgetsFor("free"),
	inbox: () => APP_INBOX,
	// Who a workspace's groups can hold and its threads be shared with: here, everyone
	// `LOOPBACK_TOKENS` names.
	people: (env) => tokensPeople(env.LOOPBACK_TOKENS),
});
```

`people.list(access)` is handed what the gate verified for the caller: an edge in front of many
workspaces answers with the people of the workspace that access opens, and no one else's.

`LOOPBACK_TOKENS` gives each person two tokens, one for their inbox and one for their agents:

```json
{ "owner": { "inbox": "<token>", "agents": "<token>" } }
```

Generate each with `openssl rand -hex 32`. Write each person's name without space before or after
it: the gate refuses such a name, without repeating it, as a tool that trims what it's given would
never find that person to remove them. It holds each name to the rule a display name is held to
(`nameProblem`, below), and refuses one that breaks it, saying why but not the name. Only the
inbox's token answers an ask, snoozes, archives or shares one, or changes the workspace's groups: an
agent's is refused with 403 `reply.not_a_person`, so an agent can't approve its own plan or
permission, nor change who sees what. It may do everything else. A gate behind a login, `jwtGate`,
says which a token is with its required `as(claims)`, and, given `website(claims)`, whether it was
issued to a client whose code goes to a website, which runs no hooks and so is listed none of the
plugin's tools on `/mcp`; without it, no token is. A token is signed with `EdDSA`, `ES256` or
`RS256`, unless `algorithms` names others: see below. It refuses a token without an `exp` that is a
finite time, and, given `maxLifetimeSeconds`, one without an `iat`, issued to live longer than that,
or stamped as issued further ahead of the edge's clock than that. Without `maxLifetimeSeconds`, any
`exp` is taken, and a removal rests on the login's own lifetimes: the host waits out the longest
token its login issues before `removePerson`, or a departed person's token lets them back in. Given
`maxAuthAgeSeconds`, it holds what deletes, or changes who holds authority, to a recent sign-in, the
token's `auth_time`: removing a group and setting who is in one are refused with 403 `auth.reauthenticate` once that long has passed since
`auth_time`, or since the edge's now when `auth_time` is later, or to a token without one, and a
token whose `auth_time` is later than its `iat`, by the whole second, is refused outright.
Everything else, every agent tool among it, is served as before. Without `maxAuthAgeSeconds`, a
caller's freshness is `"unbounded"`, as every token-gated caller's is, nothing asks for a recent
sign-in, and a stolen token deletes as its holder could. A `Caller` must say its `freshUntil`:
whatever wraps the core and rebuilds one passes it on. It keeps a display name only when
`nameProblem` finds nothing against it: not blank (a name of whitespace or of the joiners and
selectors that shape an emoji or a Persian or Indic name alone is), at most `NAME_MAX` code points,
and no control or character that shows nothing. Otherwise it names the caller by their id. A login
imports both from `@loopbacktools/server/names`, which imports nothing, to refuse such a name as it
is saved, and to say why (`"blank"`, `"tooLong"` or `"unshown"`):

```ts
import { nameProblem } from "@loopbacktools/server/names";

const usable = (name: string) => nameProblem(name) === undefined;
```

A login that binds a token to its client's key, as a native app's is with DPoP (RFC 9449), puts the
key's thumbprint in the token's `cnf.jkt`. `jwtGate` takes such a token only as
`Authorization: DPoP <token>`, with a proof of that key in a `DPoP` header: ES256, `typ`
`dpop+jwt`, made for the request's method and URL without its query, for that token, and at most 60
seconds old or 5 ahead of the edge's clock. It keeps no `jti` and asks for no nonce. Sent as
`Bearer`, a bound token is refused with 401 and `WWW-Authenticate: DPoP error="invalid_token",
algs="ES256"`, and a proof that fails says `error="invalid_dpop_proof"`. A token without `cnf.jkt`
is a bearer token and nothing more. Nothing needs setting for it, unless something in front of the
Worker hands it another URL than the one the client called: then give `publicOrigin`, the origin the
clients call, such as `https://api.example.com`, and the gate checks the proof's URL at it.

A login can sign its tokens so that a quantum computer can't forge one, with the joined signature of
RFC 10073, `ML-DSA-87-ES384` (`@loopbacktools/server/composite`). `jwtGate` takes them only where it's
told, and then needs the Worker's compatibility flag `webcrypto_modern_algorithms`:

```ts
jwtGate({ ...options, algorithms: ["ML-DSA-87-ES384", "EdDSA"] });
```

The login publishes its joined keys in the same key set, each with a `kid`, which such a token must
name. Deploy a gate that takes both kinds before the login issues the new one, and take `"EdDSA"` away
once the last token signed with it has run out. A Worker without the flag answers such a token with 500
`server.not_configured`, and its log names the flag. It's never a 401, which would send everybody to
sign in again. These tokens are long, about 7 KB each in the `Authorization` header: Node refuses a
request with more than 16 KB of headers, and some proxies a line of more than 8 KB.

`admit`, `meter` and `feedback` are optional ports: without `feedback`, the deployment has no
`submit_feedback` tool. Each port is read once for each `env` object: pass the
Worker's own `env` to the edge, never a copy. `admit(admitted, request, scope)` is handed the
request's scope, its id and `waitUntil`, as a meter is.

`createEdge(ports, mounts)` takes a deployment's mounts after its ports, and a deployment with none
calls `createEdge(ports)`. A `Mount` is a unit of the deployment's served behind the edge's gate: a
`name` of its own, the `paths` it answers, as `run_worker_first` patterns (`/x/*`, or one path) that
no route of the edge's or other mount's takes, the `headers` its paths speak, each with the value
every answer to them names, which the edge's CORS lets the inbox's origin send and read, its
`skills`, each in a folder of its own, the
`tools` its part registers, none the inbox's and each declared by one mount, the MCP `extensions`
its part serves, each declared by one mount, `cores(env)`, how its cores are read from the
environment, `serves(env)`, whom of the callers the gate let in it serves, everyone without it, and
`serve(call)`, what it serves one of them with. A caller it doesn't serve is answered 404 on its
paths. `serves` may answer with a promise, and the request waits for it. The edge reads `cores` and `serves` from the environment, and hands the mount the caller's call
alone (`MountCall`): who they are and until when, the request's id, which its lines name, `waitUntil`,
the deployment's budgets, and `core()`, the core of their workspace:

```ts
const notes: Mount<Env, NotesCalls> = {
	name: "notes",
	paths: ["/notes/*"],
	headers: {},
	skills: {},
	tools: ["read_notes"],
	extensions: [],
	cores: (env) => (access, requestId) => notesCalls(env.NOTES_CORE, access.workspace, requestId),
	serves: (env) => (admitted) => env.NOTES_FOR.includes(admitted.access.workspace),
	serve: (call) => ({
		fetch: async (request) => answerNotes(request, await call.core()),
		mcp: notesPart(call),
	}),
};
```

The call's core is refused, with the edge's own 401, once the caller's credential has run out, as the
edge reaches it and at each call to it. So it is methods alone (`MountMethods`), and whatever else the
mount acts through, as a bucket, is reached by one of them. What a mount opens that outlives the
request, as a live socket, it opens to end at `call.admitted.expiresAt`.

A caller the gate refuses gets the edge's 401, the deployment's admission
isn't asked, and the answers name neither the inbox's revision nor its build: see the architecture's
"The ports".

A mount's part of the MCP server (`McpPart`) is served on the edge's one `/mcp`, after the inbox's
tools, to a caller the mount serves: its tools, its tasks under the server's one Tasks extension,
each by the ids it `owns`, and its skills. A 2025-era client's cancel of one of its calls reaches
nothing: the call answers, and the client drops the answer. The edge hands it each request as a
`MountRequest`, and publishes what its tools are built from as the inbox's are: `waitOn`, `checkOn`,
`Departure`, `CallerGone` and `agentRefusal`. See the architecture's "The ports", "While the credential
lasts" and "MCP Tasks".

The edge `createEdge` makes says which paths it serves, its mounts' among them. A Worker that serves
its inbox as its static assets gives them the edge's `workerFirst` as their `run_worker_first`,
adding any routes of its own; one that routes a request between the edge and its own routes asks the
edge's `isEdgePath(pathname)`:

```ts
const edge = createEdge(ports, mounts);

export default {
	fetch: (request: Request, env: Env, ctx: ExecutionContext) =>
		edge.isEdgePath(new URL(request.url).pathname)
			? edge.fetch(request, env, ctx)
			: env.ASSETS.fetch(request),
};
```

`inboxOriginOf(value)` reads an inbox setting to its origin, or to `undefined` when it is unset or
blank.
`TASK_OPERATIONS`, `OPENING_OPERATIONS` and `ASKING_OPERATIONS` say which tools answer with a task,
which of those open an ask, and which put something to the person.

## Calling the core

`@loopbacktools/server/rpc` is what an edge imports: the core's RPC, `CoreRpc`, typed with
[`@loopbacktools/contract`](https://www.npmjs.com/package/@loopbacktools/contract)'s messages only,
and `CORE_CALLS`, every call it serves, for a deployment that wraps its core call by call.

```ts
const wait = {
	budgetMs: 600_000,
	keepAliveMs: 25_000,
	progress: async (step) => notifyTheClient(step),
};
const outcome = await env.CORE.askQuestion(caller, input, client, wait, undefined);
```

Every call takes the caller first, `{ space, actor: { id, name? }, role }`, which the edge's gate
established: the core has no gate of its own. A blocking call waits as long as its `Wait` allows,
calling `progress` every `keepAliveMs`, and once more before it hands a reply over; a `progress`
that rejects means the caller has gone, and the reply stays for its retry, which rejoins the ask.
Reject once you hear the client go: the request's `signal` aborted, or the response stream
cancelled. Run the Worker with the `enable_request_signal` compatibility flag, or a compatibility date
of 2026-11-17 or later: without either, the signal never fires on a disconnect. A callback into a
request whose client has gone may still answer. A client that cancels a call without leaving, as a
2025-era MCP client does on a request of its own, is heard only by name: give the wait a `call`
that the cancel can name too, and pass the cancel on with `cancelCall(caller, call)`.
`erase(space)` removes a tenant's asks, tickets and images.

Deploy the core before its edge. A core serves edges at its own revision of the contract or older,
and `revision()` says which it speaks.

## Release lines

```ts
import { checkReleases, readRelease, releaseOf } from "@loopbacktools/server/release";

// `root` is the install's root; `app` is the folder of a package that depends on the carrier.
const violations = await checkReleases(root, [
	{ release: readRelease(), pin: { version, commit, manifest } },
	{ release: releaseOf(app, "@loopbacktools/app"), pin: uiPin },
]);
```

It runs under Node, from a deployment's own test, and returns how the install differs from every
release line it runs. Give it every line in one call: a package of ours installed that none of the
lines given releases is named. `root` is the install's root; `releaseOf` takes the folder of a
package that depends on the carrier, which is the root only when the root depends on it. Each line's
`pnpm pack:release`, a call to `packRelease`, prints its pin: the version, the commit, and
`manifest`, the sha256 of the line's `release.json`.

The pin's text is this module's to write and read, so a deployment reads it with the module's
readers, never with a pattern of its own: `readPin` reads a pin from what a pack printed, whose last
line it is. A deployment that vendors a line records it in `vendor/SOURCE`, a `sourceLine` per
repository, `<repository> <commit packed> <pin>`, and reads the pins back with `readSource`, which
refuses a line that isn't one and a repository named twice. `isUnreleased` tells the version of a
line packed with `pnpm pack:unreleased`, and `runReleaseScript` runs a pack script, telling its
refusal without a stack.

```ts
import { readFileSync } from "node:fs";
import { readSource } from "@loopbacktools/server/release";

const pins = new Map(
	readSource(readFileSync("vendor/SOURCE", "utf8")).map(({ repo, pin }) => [repo, pin]),
);
```

## Stability

Until 1.0, a minor release may change this package's API. Pin the minor version you build on.

MIT licensed.
