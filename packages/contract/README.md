# @loopbacktools/contract

The [Loopback](https://github.com/LoopBackTools/loopback) API contract. One TypeSpec definition
(`spec/main.tsp`) describes the REST operations an inbox uses, the operations an agent calls, which
are also its MCP tools, and the frames the event socket sends. This package carries the definition,
for each edge to compile its routes and tools from, and what is generated from it:

- `@loopbacktools/contract`: framework-free TypeScript types for every shape, such as `Ask`, `Reply`
  and `ServerEvent`.
- `@loopbacktools/contract/openapi.json`: the OpenAPI 3.1 document, for clients in any language.
- `@loopbacktools/contract/document`: the same document as a module, which an edge serves.
- `@loopbacktools/contract/schema`: Effect schemas for every message, generated from the
  definition, and `REVISION`, the revision they read. Decode what you receive with these, never cast
  it. Each union a release can grow ends in an `unknown` member, so a message from a newer revision
  keeps what it can show ([versioned messages](../../docs/versioned-messages.md)).
- `@loopbacktools/contract/room`: the frames of a thread's room, which the event socket carries once
  a room's pass opens it, written here beside the definition rather than generated from it: their
  types, `decodeClientFrame` and `decodeServerFrame`, and the room's limits (`MAX_FRAME_BYTES`,
  `MAX_EDIT_INSERT_BYTES`, `MAX_WORDS`, `PALETTE_SIZE`).

`@loopbacktools/server/edge` builds its routes and tools from this definition, so a deployment
compiles none of it. To compile the definition yourself, put `import "@loopbacktools/contract";` in
a `main.tsp` of your own, emitting `typespec-hono` and `typespec-http-mcp`; install
`@typespec/compiler`, `@typespec/http`, `@typespec/openapi` and `@typespec/versioning` beside it.
[`packages/server/spec/main.tsp`](../server/spec/main.tsp) is the example.

It was `@loopbacktools/protocol` before 0.8.

To build a frontend, use [`@loopbacktools/client`](https://www.npmjs.com/package/@loopbacktools/client), which
is typed with these.

## Stability

Until 1.0, a minor release may change this package's API. Pin the minor version you build on.

MIT licensed.
