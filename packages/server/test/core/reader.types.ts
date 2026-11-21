// What a store's reads of asks need, held by the compiler: `pnpm typecheck` checks this file, and a
// directive below that nothing needs fails it as unused (TS2578). An operation that reads an ask
// without a reader, and the store's owner, to read it as does not compile. Each read is held twice,
// once without each, so dropping either one fails here.
import type { Effect, Option } from "effect";
import type { AskRecord } from "../../src/core/domain/ask.ts";
import type { Paged } from "../../src/core/domain/pages.ts";
import type { Reader, StoreOwner } from "../../src/core/domain/reader.ts";
import { AskStore } from "../../src/core/space/store.ts";
import type { RecordPage } from "../../src/core/space/store.ts";

// @ts-expect-error A store read needs a reader.
const unread: Effect.Effect<Option.Option<AskRecord>, never, AskStore | StoreOwner> = AskStore.use(
	(s) => s.find("a"),
);

// @ts-expect-error And the store's owner.
const unowned: Effect.Effect<Option.Option<AskRecord>, never, AskStore | Reader> = AskStore.use(
	(s) => s.find("a"),
);

// @ts-expect-error So does a page of a list.
const unpaged: Effect.Effect<Paged<AskRecord>, never, AskStore | StoreOwner> = AskStore.use((s) =>
	s.page("open", null, 50),
);

// @ts-expect-error With the store's owner.
const unownedPage: Effect.Effect<Paged<AskRecord>, never, AskStore | Reader> = AskStore.use((s) =>
	s.page("open", null, 50),
);

// @ts-expect-error And a search.
const unsearched: Effect.Effect<RecordPage, never, AskStore | StoreOwner> = AskStore.use((s) =>
	s.search({ limit: 10 }),
);

// @ts-expect-error With the store's owner.
const unownedSearch: Effect.Effect<RecordPage, never, AskStore | Reader> = AskStore.use((s) =>
	s.search({ limit: 10 }),
);

// Read, so `noUnusedLocals` (TS6133) never lands on a directive's line and satisfies it, and oxlint's
// no-unused-vars passes: each directive then holds only the requirement it names.
void unread;

void unowned;

void unpaged;

void unownedPage;

void unsearched;

void unownedSearch;
