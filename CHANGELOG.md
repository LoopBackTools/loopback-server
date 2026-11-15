# Changelog

## Unreleased (0.8.0-dev.0)

The three packages share one version.

### Packages

- `@loopbacktools/protocol` is now `@loopbacktools/contract`.
- `@loopbacktools/core` is now `@loopbacktools/server`: the core at `@loopbacktools/server/core`
  and its RPC at `@loopbacktools/server/rpc`.
- `@loopbacktools/sdk` is now `@loopbacktools/client`.
- `@loopbacktools/server` gains `/edge`, the shared edge, and `/release`, the release check.

### Contract revision 3

- Event tickets and upload addresses carry the workspace: three parts,
  `<workspace>.<spaceId>.<secret>` and `/api/v1/uploads/<workspace>/<spaceId>/<token>`, where
  `spaceId` is the core's id for the space. Revision 2's two-part forms are still read.

### The shared edge

- `createEdge` in `@loopbacktools/server/edge` serves the routes and the MCP tools. A deployment
  gives it ports: `gate`, `cores`, `budgets`, `inbox`, and optionally `admit` and `meter`.
- A core that is still behind the edge answers 503 `core.retry_later` with `Retry-After`.
- The public documents (`/api/v1/openapi.json`, `/llms.txt` and the protected resource metadata)
  carry `Cache-Control: public, max-age=300`. Every other response is `no-store`.
- `admit` turns a caller away with a structured `Refusal`. A route answers it at its status. On
  MCP the agent is still served `initialize`, `tools/list` and `tasks/*`, and each tool call is
  answered with the refusal's message.
- An admitted caller carries the verified token's `claims`.
- `cores.of(workspace, access)` is told what the gate verified, or `null` for a workspace read from
  an upload address or event ticket, for which an adapter never makes or repairs a core. Only
  verified workspaces are remembered as checked for their revision.
- `meter` is handed a `MeterScope`: the request's id and `waitUntil`, the `workspace` whose core it
  wraps, and the `admitted` caller, `null` for an upload or a ticket's socket.
- The `inbox` port gains `home(origin)`, where `/llms.txt` tells agents the person's inbox is.
- `rpcOf` types a core Worker's binding as `CoreRpc`, for a `cores` port.
- The server's `VERSION` is generated from its package.json, and no `dist/package.json` ships.
- An event ticket escapes `(` and `)` in its workspace, so it is always a valid subprotocol token.

### MCP Tasks

- `ask_question`, `request_review` and `send_briefing` answer with a task when the client declares
  the Tasks extension. The task id is `<operation>:<askId>:<turn>`, and it is bound to the caller's
  space.
- These three tools no longer publish an `outputSchema` or return `structuredContent`. Every
  client reads the reply as JSON text.
- A cancelled task stays cancelled, even once the person replies. The ask stays open, and the
  agent gets the reply by asking again with the same arguments.

### Release check

- `pnpm pack:release` packs the three packages with `release.json`, which holds a hash of every
  file and of each dependency.
- `checkRelease(root, release, pin)` from `@loopbacktools/server/release` holds an install to it.
  The pin is `{ version, commit, manifest }`, where `manifest` is the sha256 of `release.json`,
  which `pnpm pack:release` prints.
