// What a store's reads of asks need, held by the compiler: `pnpm typecheck` checks this file, and a
// directive below that nothing needs fails it as unused (TS2578). An operation that reads an ask
// without a reader, and the store's owner, to read it as does not compile.
import type { Effect, Option } from "effect";
import type { AskRecord } from "../../src/core/domain/ask.ts";
import type { Paged } from "../../src/core/domain/pages.ts";
import { AskStore, type RecordPage } from "../../src/core/space/store.ts";

// @ts-expect-error A store read needs a reader and the store's owner.
const unread: Effect.Effect<Option.Option<AskRecord>, never, AskStore> = AskStore.use((s) =>
	s.find("a"),
);
// @ts-expect-error So does a page of a list.
const unpaged: Effect.Effect<Paged<AskRecord>, never, AskStore> = AskStore.use((s) =>
	s.page("open", null, 50),
);
// @ts-expect-error And a search.
const unsearched: Effect.Effect<RecordPage, never, AskStore> = AskStore.use((s) =>
	s.search({ limit: 10 }),
);
// Read, so `noUnusedLocals` (TS6133) never lands on a directive's line and satisfies it, and oxlint's
// no-unused-vars passes: each directive then holds only the requirement it names.
void unread;
void unpaged;
void unsearched;
