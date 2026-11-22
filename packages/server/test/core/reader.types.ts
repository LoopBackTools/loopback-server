// What a store's reads of asks need, held by the compiler: `pnpm typecheck` checks this file, and a
// directive below that nothing needs fails it as unused (TS2578). An operation that reads an ask
// without a reader, and the store's owner, to read it as does not compile. Each read is held twice,
// once without each, so dropping either one fails here. A thread is read only for an ask a read
// found, so it is never read without them either.
import { Effect } from "effect";
import type { Option } from "effect";
import type { AskRecord } from "../../src/core/domain/ask.ts";
import type { Paged } from "../../src/core/domain/pages.ts";
import type { Reader, StoreOwner } from "../../src/core/domain/reader.ts";
import { AskStore } from "../../src/core/space/store.ts";
import type { RecordPage } from "../../src/core/space/store.ts";

// @ts-expect-error A store read needs a reader.
const unread: Effect.Effect<
	Option.Option<AskRecord>,
	never,
	AskStore | StoreOwner
> = Effect.flatMap(AskStore, (s) => s.find("a"));

// @ts-expect-error And the store's owner.
const unowned: Effect.Effect<Option.Option<AskRecord>, never, AskStore | Reader> = Effect.flatMap(
	AskStore,
	(s) => s.find("a"),
);

// @ts-expect-error So do several asks, by their ids.
const unreadMany: Effect.Effect<Array<AskRecord>, never, AskStore | StoreOwner> = Effect.flatMap(
	AskStore,
	(s) => s.findMany(["a"]),
);

// @ts-expect-error With the store's owner.
const unownedMany: Effect.Effect<Array<AskRecord>, never, AskStore | Reader> = Effect.flatMap(
	AskStore,
	(s) => s.findMany(["a"]),
);

// @ts-expect-error And the ask a retry rejoins.
const unreadRetry: Effect.Effect<
	Option.Option<AskRecord>,
	never,
	AskStore | StoreOwner
> = Effect.flatMap(AskStore, (s) => s.findRetry("key", "2026-01-01T00:00:00.000Z"));

// @ts-expect-error With the store's owner.
const unownedRetry: Effect.Effect<
	Option.Option<AskRecord>,
	never,
	AskStore | Reader
> = Effect.flatMap(AskStore, (s) => s.findRetry("key", "2026-01-01T00:00:00.000Z"));

// @ts-expect-error So does a page of a list.
const unpaged: Effect.Effect<Paged<AskRecord>, never, AskStore | StoreOwner> = Effect.flatMap(
	AskStore,
	(s) => s.page("open", null, 50),
);

// @ts-expect-error With the store's owner.
const unownedPage: Effect.Effect<Paged<AskRecord>, never, AskStore | Reader> = Effect.flatMap(
	AskStore,
	(s) => s.page("open", null, 50),
);

// @ts-expect-error And a search.
const unsearched: Effect.Effect<RecordPage, never, AskStore | StoreOwner> = Effect.flatMap(
	AskStore,
	(s) => s.search({ limit: 10 }),
);

// @ts-expect-error With the store's owner.
const unownedSearch: Effect.Effect<RecordPage, never, AskStore | Reader> = Effect.flatMap(
	AskStore,
	(s) => s.search({ limit: 10 }),
);

// @ts-expect-error A thread is read for an ask a read found, which its reader may see, not an id.
const unfound = Effect.flatMap(AskStore, (s) => s.thread("a"));

// @ts-expect-error And so are several asks' threads.
const unfoundThreads = Effect.flatMap(AskStore, (s) => s.threads(["a"]));

// Read, so `noUnusedLocals` (TS6133) never lands on a directive's line and satisfies it, and oxlint's
// no-unused-vars passes: each directive then holds only the requirement it names.
void unread;

void unowned;

void unreadMany;

void unownedMany;

void unreadRetry;

void unownedRetry;

void unpaged;

void unownedPage;

void unsearched;

void unownedSearch;

void unfound;

void unfoundThreads;
