# anti-slop

Vendored Oxlint plugins from [dmmulroy/anti-slop](https://github.com/dmmulroy/anti-slop), MIT,
by Dillon Mulroy.

- Source path: `skills/install-anti-slop/assets/anti-slop`.
- Identity: the source path's git tree, `54b50f11bed7f52ca1948f8802f4df591644762f`, the same at
  commit `d2a9aea3b896ffcb291a85f2c1301aa2543ad8c8` (2026-09-13) and through upstream `63dbb09`
  (2026-11-20). Its parent, `skills/install-anti-slop/assets`, is tree
  `3aba313847b9dc66ed06c4fd1501f459c05e0bc7`, which holds it alone.
- Installed paths:
  - `tools/oxlint/anti-slop/index.ts`, the generic plugin, registered as `anti-slop`;
  - `tools/oxlint/anti-slop/effect/index.ts`, the Effect plugin, registered as `anti-slop-effect`;
  - their `rules/` and `shared/` beside each, and `vendor/eslint-stylistic/`, with its own
    `LICENSE` and `UPSTREAM.md`.
- Deviations: none. The files are the upstream path's, byte for byte; this file is the only
  addition.

Both plugins are registered in `oxlint.config.ts` at the repository root, which is where their
rules are configured. The copy is kept out of lint and formatting there and in `.oxfmtrc.json`.
