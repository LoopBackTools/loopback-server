# @loopbacktools/connect

Loopback Connect: how a person's devices find their Macs, pair with them, and are removed.

**The service can take access away, and can never give it.** Who may reach a Mac is a list inside that
Mac. Nothing this package sends can add to it: a new device is approved by one already on the list,
signed over the new device's own keys, and the Mac checks that itself. What two devices say while they
pair passes through here unread.

It belongs to a person, not a workspace: one Durable Object each, with its own SQLite. It runs with no
tunnels of its own and no phone to tell, and both are ports a deployment may give it.

| Import                                     | What it is                                              |
| ------------------------------------------ | ------------------------------------------------------- |
| `@loopbacktools/connect/contract`          | The contract's types, its codes and its wire            |
| `@loopbacktools/connect/contract/schema`   | An Effect schema for every message                      |
| `@loopbacktools/connect/contract/document` | The OpenAPI document of each revision                   |
| `@loopbacktools/connect/edge`              | The fetch handler a deployment serves `/connect/*` with |
| `@loopbacktools/connect/store`             | The Durable Object, and the ports it takes              |

[`docs/connect.md`](https://github.com/LoopBackTools/loopback-server/blob/main/docs/connect.md) says how
to add it to a deployment of your own. `dev/` is one, for local runs and the end-to-end tests.

`spec/main.tsp` is the one definition of the contract. `vectors/connect-v1.json` holds bytes, ids, digits,
signatures, messages and a Mac's pass that every side must agree on, whatever it is written in.
