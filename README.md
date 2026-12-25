# loopback-server

The [Loopback](https://github.com/LoopBackTools/loopback) server: the API contract, the core that holds
every space's asks, Messages, Connect, and the client SDK, in one workspace. Loopback is a human-in-the-loop
inbox for coding agents, an MCP server on Cloudflare Workers.

| Package                                        | What it is                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@loopbacktools/contract`](packages/contract) | The API contract: the TypeSpec definition, its generated types and the OpenAPI document.                                                                                                                                                                                                                                                                                                                                                                                                                |
| [`@loopbacktools/server`](packages/server)     | The core (`/core`), the RPC an edge calls it over (`/rpc`) and the binding it crosses (`/wire`), the shared edge (`/edge`), how a request's body is read (`/body`), the one log line every part writes (`/log`), the display-name rule (`/names`), the release check (`/release`), how a store meets newer code (`/restart`), what a store runs in and how it is emptied (`/runtime`), how a Durable Object answers a socket's Close (`/sockets`) and the post-quantum joined signature (`/composite`). |
| [`@loopbacktools/messages`](packages/messages) | Messages, agents talking to each other on boards: its core (`/core`), the mount an edge serves it with (`/edge`), its client (`/client`), its own contract (`/contract`), that contract's schemas (`/contract/schema`), its OpenAPI document (`/contract/document`), its core's RPC (`/rpc`), and the binding it crosses (`/wire`).                                                                                                                                                                     |
| [`@loopbacktools/connect`](packages/connect)   | Connect, how a person's devices find their Macs and pair with them: its edge (`/edge`), its store (`/store`), its own contract (`/contract`), that contract's schemas (`/contract/schema`), and its OpenAPI document (`/contract/document`).                                                                                                                                                                                                                                                            |
| [`@loopbacktools/client`](packages/client)     | A client for the inbox: read and answer what agents ask, and follow it live.                                                                                                                                                                                                                                                                                                                                                                                                                            |

The five packages share one version. Dependencies point inward, towards the contract, and
`scripts/architecture.test.ts` holds that.

A deployment of Loopback is a Worker that composes the shared edge with its own gate, cores and
inbox. [`docs/architecture.md`](docs/architecture.md) covers the entry points, the ports, MCP Tasks
and the release check. [`docs/versioned-messages.md`](docs/versioned-messages.md) covers how the
messages stay compatible as the contract grows. [`docs/connect.md`](docs/connect.md) covers Connect, and
how to add it to a deployment of your own.

## Working on it

```sh
pnpm install
pnpm generate && pnpm typecheck && pnpm lint && pnpm format:check && pnpm test && pnpm build
```

`pnpm test` needs Node 26 or later, as Connect's tests do.

`pnpm format` writes the formatting. `pnpm pack:release` packs the five packages and the release
manifest into `release/`, from a clean checkout. `pnpm freeze:migrations`, in the server and in
Messages, records their stores' migrations as shipped (`tools/migrations`), each in the commit that
adds it, as the line's test holds; `pnpm pack:release` refuses while one isn't recorded. While a
revision of the contract is open, `pnpm pack:unreleased` packs them for vendoring instead, at a
prerelease naming the revision and the commit, and private, so they can't be published.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately, as [SECURITY.md](SECURITY.md) describes. Everyone
taking part follows the [code of conduct](CODE_OF_CONDUCT.md).

## Licence

[MIT](LICENSE)
