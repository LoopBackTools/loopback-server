# Contributing

Bug reports, fixes and improvements are welcome. Everyone taking part follows the
[code of conduct](CODE_OF_CONDUCT.md).

## Before you start

- **Bugs:** [open an issue](https://github.com/LoopBackTools/loopback-server/issues/new/choose) with what you did,
  what you expected, what happened instead, and the package and its version.
- **Larger changes:** open an issue first, so we can agree on the approach.
- **Security problems:** never in a public issue. See [SECURITY.md](SECURITY.md).

## Where a change belongs

The API, the server and the client are made here. The inbox's components and app are in
[loopback-ui](https://github.com/LoopBackTools/loopback-ui), and self-hosting is in
[loopback](https://github.com/LoopBackTools/loopback).

## Setting up

You need Node 22.23+, 24.22+ or 26.12+, and pnpm 11.

```sh
pnpm install
pnpm generate
```

`pnpm generate` writes the code that comes from the API contract. Run it again after you change the
contract. [`docs/architecture.md`](docs/architecture.md) explains how the packages fit together, and
[`docs/versioned-messages.md`](docs/versioned-messages.md) explains how messages stay compatible.

## The checks

A pull request has to pass these:

```sh
pnpm generate
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
pnpm build
```

`pnpm format` fixes the formatting.

## Pull requests

- Keep a pull request to one change, with its tests and any docs it affects.
- A change in behaviour comes with a test that fails without it.
- Write the commit summary as what the change does ("Refuse an empty project"), and say why in the
  body.

By contributing, you agree that your contributions are licensed under the [MIT licence](LICENSE).
