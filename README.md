# loopback-server

The [Loopback](https://github.com/LoopBackTools/loopback) server: the API contract, the core that holds
every space's asks, and the client SDK, in one workspace. Loopback is a human-in-the-loop inbox for
coding agents, an MCP server on Cloudflare Workers.

| Package                                        | What it is                                                                                                    |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| [`@loopbacktools/contract`](packages/contract) | The API contract: the TypeSpec definition, its generated types and the OpenAPI document.                      |
| [`@loopbacktools/server`](packages/server)     | The core, at `@loopbacktools/server/core`, and the RPC an edge calls it over, at `@loopbacktools/server/rpc`. |
| [`@loopbacktools/client`](packages/client)     | A client for the inbox: read and answer what agents ask, and follow it live.                                  |

The three packages share one version. Dependencies point inward, towards the contract, and
`scripts/architecture.test.ts` holds that.

## Working on it

```sh
pnpm install
pnpm generate && pnpm typecheck && pnpm lint && pnpm format:check && pnpm test && pnpm build
```

MIT licensed.
