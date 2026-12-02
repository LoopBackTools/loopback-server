# anti-slop

`anti-slop/` holds the Oxlint plugins of [dmmulroy/anti-slop](https://github.com/dmmulroy/anti-slop),
by Dillon Mulroy, as that repository's installer copies them.

- Source: that repository's `skills/install-anti-slop/assets/anti-slop`, the installer's own copy, at
  commit `d2a9aea3b896ffcb291a85f2c1301aa2543ad8c8` (2026-09-13), unchanged through upstream
  `63dbb09` (2026-11-20).
- Identity: `anti-slop/` is that path's git tree, `54b50f11bed7f52ca1948f8802f4df591644762f`, byte
  for byte. `scripts/tooling.test.ts` computes the folder's tree from the files on disk and holds it
  to that id, the same pin in loopback-server, loopback-ui, hosted and self-host. So nothing
  is added inside the folder, this record included, and an edit there fails the check.
- Installed paths:
  - `anti-slop/index.ts`, the generic plugin, registered as `anti-slop`;
  - `anti-slop/effect/index.ts`, the Effect plugin, registered as `anti-slop-effect`;
  - their `rules/` and `shared/` beside each, and `anti-slop/vendor/eslint-stylistic/`, with its own
    `LICENSE` and `UPSTREAM.md`.
- Deviations: none.

Both plugins are registered in `oxlint.config.ts` at the repository root, which is where their rules
are configured. The copy is kept out of lint and formatting there and in `.oxfmtrc.json`. To update
it, follow the skill's update procedure, then move the pin in all four repositories together.

## License

MIT License

Copyright (c) 2026 Dillon Mulroy

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
associated documentation files (the "Software"), to deal in the Software without restriction,
including without limitation the rights to use, copy, modify, merge, publish, distribute,
sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or
substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES
OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
