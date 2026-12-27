import type {
	AskStatus,
	Audience,
	Entry,
	List,
	PermissionEvent,
	Position,
	UploadType,
	QuestionPrompt,
	ReviewPrompt,
	UpdatePrompt,
} from "@loopbacktools/contract";
import {
	ActionPrompt as ActionPromptSchema,
	AskCommon as AskCommonSchema,
	AskStatus as AskStatusSchema,
	Entry as EntrySchema,
	PermissionRequest as PermissionRequestSchema,
	QuestionPrompt as QuestionPromptSchema,
	REVISION,
	ReviewPrompt as ReviewPromptSchema,
	UpdatePrompt as UpdatePromptSchema,
} from "@loopbacktools/contract/schema";
import { cursorOf, positionOf } from "@loopbacktools/contract";
import type { PersonSettings, SettingsChange } from "@loopbacktools/contract";
import { Context, Effect, Layer, Option, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql";
import { EVENTS } from "../../log/events.ts";
import { SafeMessage } from "../../log/index.ts";
import { recordForAgents } from "../domain/ask.ts";
import type { AskRecord, EntryRecord, Hook, Marks } from "../domain/ask.ts";
import type { SocketEnd } from "../domain/ends.ts";
import { newId } from "../domain/ids.ts";
import { SCAN_PAGES } from "../domain/pages.ts";
import type { Paged } from "../domain/pages.ts";
import type { HeldBack } from "../domain/errors.ts";
import { Reader, StoreOwner, visible } from "../domain/reader.ts";
import {
	findsAll,
	mayHoldAll,
	SEARCH_DECODES_AT_MOST,
	SEARCH_READS_AT_MOST,
	searchTerms,
} from "../domain/search.ts";
import { read } from "./read.ts";
import { stored } from "./storage.ts";

interface AskRow {
	readonly id: string;
	readonly kind: string;
	readonly key: string;
	readonly status: string;
	readonly prompt: string;
	readonly version: number;
	readonly blocking: string | null;
	readonly project: string | null;
	readonly client: string | null;
	readonly raisedBy: string | null;
	readonly audience: string | null;
	/** What each person the audience names was stamped with, as JSON by their id. */
	readonly audienceEpochs: string | null;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly closedAt: string | null;
	readonly lastWaitedAt: string | null;
	readonly leftAt: string | null;
	readonly hook: string | null;
	/** The tool call a permission prompt is about, as JSON (`PermissionRequest`). */
	readonly hookRequest: string | null;
	/** The newest revision any of the ask was written at, its thread included. */
	readonly revision: number;
}

interface EntryRow {
	readonly askId: string;
	readonly seq: number;
	readonly body: string;
	readonly deliveredAt: string | null;
	readonly voidedAt: string | null;
	readonly promptId: string | null;
	readonly revision: number;
}

/** The head of the name a client's approvals are kept under in the settings, before the client's. */
const APPROVALS = "approvals:";

/** A column holding JSON, parsed. */
const parsedJson = (json: string): Result.Result<Schema.Json, string> => {
	try {
		// oxlint-disable-next-line typescript/no-unsafe-assignment -- conflict: JSON.parse returns any, and what it parses is JSON
		const value: Schema.Json = JSON.parse(json);

		return Result.succeed(value);
	} catch {
		return Result.fail("it is not JSON");
	}
};

/**
 * An ask whose thread this code can't read, as a deploy once left half-written, say: a defect for an
 * operation, which must see the whole thread, and for the relay an ask it can never send. Its message
 * is fixed text: why the thread can't be read could quote what's in it, and it crosses the store's
 * RPC as a defect, as itself (`rpc.ts`'s exit codec).
 */
export class ThreadUnreadable extends Schema.TaggedError<ThreadUnreadable>()("ThreadUnreadable", {
	askId: Schema.String,
}) {
	static readonly [SafeMessage] = "An ask's thread can't be read.";

	override get message(): string {
		return ThreadUnreadable[SafeMessage];
	}
}

/** Which hook opened an ask, as stored, or why it can't be read. */
const hookOf = (column: string | null): Result.Result<Hook | null, string> =>
	column === null || column === "plan" || column === "permission"
		? Result.succeed(column)
		: Result.fail(`it was opened by the hook "${column}"`);

/** A column holding a message as JSON, decoded. */
const parsed = <A>(schema: Schema.Codec<A, unknown>, json: string): Result.Result<A, string> =>
	Result.flatMap(parsedJson(json), (value) => read(schema, value));

/** A stored ask, its prompt parsed. */
type Parsed = Omit<AskRow, "prompt"> & { readonly prompt: Schema.Json };

/**
 * What each person a stored ask's audience names was stamped with as it was shared with them
 * (`AskRecord.audienceEpochs`), by their id: the number of their last removal, never served.
 */
const Epochs = Schema.Record(Schema.String, Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)));

/**
 * Who raised a stored ask and who its asker shares it with, read by the contract's own schemas of
 * those fields of an ask: every ask names both, so a row missing either can't be read.
 */
const Named = Schema.Struct({
	raisedBy: AskCommonSchema.fields.raisedBy,
	audience: AskCommonSchema.fields.audience,
});

/**
 * A stored ask as this code reads it, or why it can't: what a deploy once left half-written, say.
 * What `read` hands back holds nothing from a newer revision, so it is what this code writes.
 */
const recordOf = (row: Parsed): Result.Result<AskRecord, string> =>
	Result.gen(function* () {
		// A column holding nothing is a field the row lacks.
		const fields: Array<readonly [string, Schema.Json]> = [];

		for (const [name, json] of [
			["raisedBy", row.raisedBy],
			["audience", row.audience],
		] as const) {
			if (json !== null) {
				fields.push([name, yield* parsedJson(json)]);
			}
		}

		const named = yield* read(Named, Object.fromEntries(fields));

		const head = {
			id: row.id,
			key: row.key,
			status: yield* read(AskStatusSchema, row.status),
			version: row.version,
			blocking: row.blocking,
			project: row.project,
			client: row.client,
			raisedBy: named.raisedBy,
			// One kept before whoever an ask is shared with could only see it may say `canDecide`: it says
			// so to no one any more.
			// SAFETY: the column holds an audience this code wrote, decoded by the contract's own schema
			// of it, which reads the groups as a fresh array.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the record holds the contract's published types, whose arrays are mutable where the schema's are readonly; no check narrows readonly to mutable, and typing either side the other's way would change the contract's published types
			audience: { ...named.audience, canDecide: false } as Audience,
			// None on an ask shared with no one by name, or before shares were stamped.
			audienceEpochs: row.audienceEpochs === null ? {} : yield* parsed(Epochs, row.audienceEpochs),
			createdAt: row.createdAt,
			updatedAt: row.updatedAt,
			closedAt: row.closedAt,
			lastWaitedAt: row.lastWaitedAt,
			leftAt: row.leftAt,
			hook: yield* hookOf(row.hook),
			hookRequest:
				row.hookRequest === null ? null : yield* parsed(PermissionRequestSchema, row.hookRequest),
		};

		switch (row.kind) {
			case "question": {
				const prompt = yield* read(QuestionPromptSchema, row.prompt);

				// SAFETY: the prompt is decoded by the contract's own schema of it, and `read` refused
				// anything in it from a newer revision.
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the record holds the contract's published types, whose arrays are mutable where the schema's are readonly; no check narrows readonly to mutable, and typing either side the other's way would change the contract's published types
				return { ...head, kind: "question", prompt: prompt as QuestionPrompt } as const;
			}

			case "review": {
				const prompt = yield* read(ReviewPromptSchema, row.prompt);

				// SAFETY: the prompt is decoded by the contract's own schema of it, and `read` refused
				// anything in it from a newer revision, as an unknown block of content.
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the record holds the contract's published types, whose arrays are mutable where the schema's are readonly; no check narrows readonly to mutable, and typing either side the other's way would change the contract's published types, and its blocks' unknown member is one `read` refused
				return { ...head, kind: "review", prompt: prompt as ReviewPrompt } as const;
			}

			case "action": {
				const prompt = yield* read(ActionPromptSchema, row.prompt);

				return { ...head, kind: "action", prompt } as const;
			}

			case "update": {
				const prompt = yield* read(UpdatePromptSchema, row.prompt);

				// SAFETY: the prompt is decoded by the contract's own schema of it, and `read` refused
				// anything in it from a newer revision, as an unknown block of content.
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the record holds the contract's published types, whose arrays are mutable where the schema's are readonly; no check narrows readonly to mutable, and typing either side the other's way would change the contract's published types, and its blocks' unknown member is one `read` refused
				return { ...head, kind: "update", prompt: prompt as UpdatePrompt } as const;
			}

			default:
				return yield* Result.fail(`it is of the kind "${row.kind}"`);
		}
	});

/** A stored ask as this code reads it, or why it can't. */
const askOf = (written: AskRow): Result.Result<AskRecord, string> =>
	Result.flatMap(parsedJson(written.prompt), (prompt) => recordOf({ ...written, prompt }));

/**
 * A stored thread entry as this code reads it, or why it can't: each entry is stamped once, with
 * the revision it was written at, and one from a later revision than this code's is never read.
 */
const entryOf = (row: EntryRow): Result.Result<EntryRecord, string> =>
	row.revision > REVISION
		? Result.fail(`it was written at revision ${row.revision}, after this code's`)
		: Result.map(
				Result.flatMap(parsedJson(row.body), (body) => read(EntrySchema, body)),
				(entry) => ({
					askId: row.askId,
					seq: row.seq,
					// SAFETY: the entry is decoded by the contract's own schema of it, and `read` refused
					// anything in it from a newer revision, as an unknown outcome of a reply.
					// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the record holds the contract's published types, whose arrays are mutable where the schema's are readonly; no check narrows readonly to mutable, and typing either side the other's way would change the contract's published types, and its replies' unknown member is one `read` refused
					entry: entry as Entry,
					deliveredAt: row.deliveredAt,
					voidedAt: row.voidedAt,
					promptId: row.promptId,
				}),
			);

/** An ask's thread as this code reads it, from its entry rows in order, or why it can't be. */
const threadOf = (rows: ReadonlyArray<EntryRow>): Result.Result<Array<EntryRecord>, string> =>
	Result.gen(function* () {
		const thread: Array<EntryRecord> = [];

		for (const row of rows) {
			thread.push(
				yield* Result.mapError(entryOf(row), (why) => `entry ${row.seq} can't, as ${why}`),
			);
		}

		return thread;
	});

/** Rows by the ask each is on, in the order they came. */
const byAsk = (rows: ReadonlyArray<EntryRow>): Map<string, Array<EntryRow>> => {
	const grouped = new Map<string, Array<EntryRow>>();

	for (const row of rows) {
		const thread = grouped.get(row.askId);

		if (thread === undefined) {
			grouped.set(row.askId, [row]);
		} else {
			thread.push(row);
		}
	}

	return grouped;
};

/** How many ids in a row a store draws for one new row before it takes itself to be broken. */
const DRAWS = 8;

/**
 * Keeps a new row under a new id, as `insert` writes the row `row` builds around it, answering whether
 * it kept it. An id another row already has is drawn again: ids are short, so unique only within the
 * store that holds them.
 */
const underNewId = <A extends { readonly id: string }>(
	row: (id: string) => A,
	insert: (row: A) => Effect.Effect<boolean>,
	what: string,
): Effect.Effect<A> =>
	Effect.gen(function* () {
		for (let draw = 0; draw < DRAWS; draw++) {
			const drawn = row(newId());

			if (yield* insert(drawn)) {
				return drawn;
			}
		}

		return yield* Effect.die(
			new Error(`No id drawn for a new ${what} was free, in ${DRAWS} draws.`),
		);
	});

/**
 * What an agent's move made of what an ask shows, as the store keeps it with the move: what it
 * shows, at which version, and what blocks the agent.
 */
export interface Revision {
	readonly prompt: AskRecord["prompt"];
	readonly version: number;
	readonly blocking: string | null;
}

/**
 * A page of asks, and where the next one starts, if one does: a cursor (`cursorOf`, when each last
 * changed and its id). `stopped` when a search read as far as it reads before the page was full, and
 * `heldBack` when it passed over an ask it may have found that is kept and that this code can't read
 * (`AskStore.heldBack`).
 */
export interface RecordPage {
	readonly records: Array<AskRecord>;
	readonly nextBefore: string | null;
	readonly stopped: boolean;
	readonly heldBack: boolean;
}

/**
 * What a search of the asks looks for (`AskSearch` in the core's RPC), at most `limit` of them, and
 * only those after `before`, a cursor a page of a search gave (`RecordPage.nextBefore`), when given.
 */
export interface SearchRequest {
	readonly query?: string | undefined;
	readonly project?: string | undefined;
	readonly open?: boolean | undefined;
	readonly limit: number;
	readonly before?: string | undefined;
	/**
	 * As an agent searches: each ask as an agent reads it (`recordForAgents`), its words matched on
	 * that, so a hook's tool call finds nothing and counts toward no limit.
	 */
	readonly forAgents?: boolean | undefined;
}

/** When an ask last changed: when it closed, for a closed ask. A search lists asks by it. */
const changedAt = (row: Pick<AskRow, "closedAt" | "updatedAt">): string =>
	row.closedAt ?? row.updatedAt;

/**
 * Where an ask stands in a search's order: when it last changed, in ms since the epoch, then its id,
 * so asks that changed at the same moment, as a run of closes in one turn does, keep an order of
 * their own and a page that ends among them carries on from the right one.
 */
const changedPosition = (row: Pick<AskRow, "closedAt" | "updatedAt" | "id">): Position => ({
	at: Date.parse(changedAt(row)),
	id: row.id,
});

/** A search's position's moment, as the changed-at times are stored. */
const changedIso = (position: Position): string => new Date(position.at).toISOString();

/** How many asks a search by words reads at once, newest first, with their threads. */
const SEARCH_PAGE = 500;

const first = <A, R>(effect: Effect.Effect<Array<A>, never, R>) =>
	Effect.map(effect, (rows) => Option.fromNullishOr(rows[0]));

/** The records the reader may see, in the order given: the one check every read makes. */
const seen = (records: ReadonlyArray<AskRecord>) =>
	Effect.filter(records, (record) => visible(record));

/** The first of the records read, if the reader may see it. */
const firstSeen = (records: Effect.Effect<Array<AskRecord>>) =>
	Effect.flatMap(records, (found) => first(seen(found.slice(0, 1))));

/**
 * Persistence for asks and their threads. Storage failing is a defect, not an error to handle.
 *
 * Every ask and entry is stamped with the revision of the contract it was written at. An ask's is the
 * newest any of it was written at, its thread included, so code reading it knows from that alone
 * whether it can. One from a later revision than this code's, as after a rollback, is never read:
 * left out of every list and found by no lookup, so nothing here rewrites it. Everything read is
 * decoded, and a row that doesn't decode is passed over the same way, and logged, rather than
 * handed on. See docs/versioned-messages.md.
 *
 * Every read that answers with an ask reads it as someone: the call's `Reader`, in the store whose
 * person `StoreOwner` names. It keeps only the asks they may see (`visible`), so an operation that
 * reads an ask without saying who reads it does not compile.
 */
export class AskStore extends Context.Service<
	AskStore,
	{
		/** The ask with this id, if the reader may see it. */
		readonly find: (
			id: string,
		) => Effect.Effect<Option.Option<AskRecord>, never, Reader | StoreOwner>;
		/**
		 * When the ask with this id was opened and last changed, if it is kept and a later release
		 * wrote on it what this code can't read. Who it is shared with is written in that release's
		 * words, so only the store's own person is told.
		 */
		readonly heldBack: (
			id: string,
		) => Effect.Effect<Option.Option<HeldBack>, never, Reader | StoreOwner>;
		/**
		 * The asks with these ids that the reader may see, leaving out any this code can't read. The
		 * ids travel as one parameter, so as many may be named as a page holds.
		 */
		readonly findMany: (
			ids: ReadonlyArray<string>,
		) => Effect.Effect<Array<AskRecord>, never, Reader | StoreOwner>;
		/**
		 * The newest ask with this key, waited on since `since`, that a retry may rejoin: one still
		 * open, or one closed holding a reply that never reached the agent. An update closed so only
		 * for a call that takes `readings`, as a task does: a call that waits for nothing from an
		 * update never takes its reading, and to it the same update sent once it's closed is news.
		 * Only one the reader may see.
		 */
		readonly findRetry: (
			key: string,
			since: string,
			readings?: boolean,
		) => Effect.Effect<Option.Option<AskRecord>, never, Reader | StoreOwner>;
		/**
		 * The permission prompt whose decision a hook's call on PreToolUse took, which the call Claude
		 * Code makes on PermissionRequest for the same tool call right after it may be handed again, as
		 * an `ask` rule of the person's settings, or plan mode, has the harness show its own prompt even
		 * after PreToolUse allowed: the newest ask under `key`, when it is a closed permission prompt put
		 * from PreToolUse whose latest reply was handed over at or after `since` and voided by nothing.
		 * Only one the reader may see.
		 */
		readonly findHandBack: (
			key: string,
			since: string,
		) => Effect.Effect<Option.Option<AskRecord>, never, Reader | StoreOwner>;
		/**
		 * Hands the latest reply on a permission prompt `findHandBack` found back, untaken, for the
		 * call on PermissionRequest to take, and records the prompt as put from PermissionRequest, so
		 * it is handed back no more.
		 */
		readonly handBack: (id: string) => Effect.Effect<void>;
		/**
		 * Records the hook event a permission prompt is put to the person from, as it now is: as a
		 * call from PermissionRequest rejoins one put from PreToolUse, the harness's own prompt shows
		 * too.
		 */
		readonly setPermissionEvent: (id: string, event: PermissionEvent) => Effect.Effect<void>;
		/**
		 * Keeps a new ask under a new id, which it draws: `record` builds the ask around it. It answers
		 * the ask as kept.
		 */
		readonly insert: (record: (id: string) => AskRecord) => Effect.Effect<AskRecord>;
		readonly touchWaited: (id: string, at: string) => Effect.Effect<void>;
		/**
		 * Writes down that the agent was last there at `at`, as its following ended, on an ask on its
		 * agent's move without a hook, when nothing later is written: answers whether it wrote it.
		 * Any other ask is left as it is.
		 */
		readonly touchLeft: (id: string, at: string) => Effect.Effect<boolean>;
		/**
		 * Writes down that the agent's last wait on the ask ended at `at` with no reply for it: it was
		 * seen to leave, so a store started since shows no agent waiting on it (`followed`).
		 */
		readonly touchAbandoned: (id: string, at: string) => Effect.Effect<void>;
		/**
		 * Writes down that an agent is seen waiting on the ask again, or for the first time on one a task
		 * opened: it is no longer one its agent left (`touchAbandoned`).
		 */
		readonly touchBack: (id: string) => Effect.Effect<void>;
		/**
		 * Sets who the ask is shared with beyond its owner, and what each person it names was stamped
		 * with (`epochs`): none kept for an audience that names no one person. It is no turn of the
		 * ask, so when it last changed (`updated_at`) stays as it was, as a person's marks leave it.
		 */
		readonly setAudience: (
			id: string,
			audience: Audience,
			epochs: Readonly<Record<string, number>>,
		) => Effect.Effect<void>;
		/**
		 * Every open ask a hook opened, with its key, which begins with whose turn it is of, which hook
		 * opened it, as stored, and when an agent last waited on it, the longest unwaited first.
		 */
		readonly openHooks: Effect.Effect<
			ReadonlyArray<{
				readonly id: string;
				readonly key: string;
				readonly hook: string;
				readonly lastWaitedAt: string | null;
			}>
		>;
		/**
		 * Every ask on its agent's move that no hook opened, with when an agent was last written down
		 * as waiting on it, and when it last changed, which on the agent's move is the person's reply
		 * that left it so. One a later revision wrote is left out, as every read leaves it: this code
		 * can't close it.
		 */
		readonly awaitingAgent: Effect.Effect<
			ReadonlyArray<{
				readonly id: string;
				readonly lastWaitedAt: string | null;
				readonly updatedAt: string;
			}>
		>;
		/**
		 * Voids, at `at`, the person's replies on the closed permission prompts of one agent's turn,
		 * `scope`, the head of their keys, that a call waited on since `since`, that a call could still
		 * be handed (`voided_at`): each that no call has taken, which was never delivered and now never
		 * will be, so no call rejoins its prompt for it (`findRetry`, `takeReply`); and each a named
		 * call took at or after `takenSince`, which that call's cancel could otherwise take back
		 * undelivered (`takeBack`). It reads the scope's asks by their keys, and writes a row only for a
		 * reply it voids. It answers how many it voided.
		 */
		readonly voidReplies: (
			scope: string,
			since: string,
			takenSince: string,
			at: string,
		) => Effect.Effect<number>;
		/**
		 * An ask's thread, for the ask a read found (`find`, `findMany`, `page`): so an operation reads
		 * only the thread of an ask its reader may see, as it can't name one by its id. One holding an
		 * entry this code can't read is a defect.
		 */
		readonly thread: (record: AskRecord) => Effect.Effect<Array<EntryRecord>>;
		/**
		 * The threads of several asks a read found, by their ids, leaving out each ask whose thread
		 * this code can't read.
		 */
		readonly threads: (
			records: ReadonlyArray<AskRecord>,
		) => Effect.Effect<Map<string, Array<EntryRecord>>>;
		/**
		 * One turn's write to the ask: appends the entries of `turn` to its thread and sets its
		 * status, as one update of the ask's row. `state` and `sort_at`, which the inbox's index
		 * holds, are written only when the status becomes `closed`, so a turn that leaves the ask
		 * open writes the row alone. `waited`, the agent's move handing the ask back, stamps
		 * `last_waited_at` in the same write, with no agent seen waiting on it until a wait socket opens
		 * (`left_at`, which `touchBack` clears), and
		 * `revision`, what an agent's move made of what the ask shows, is kept in it too.
		 */
		readonly move: (
			askId: string,
			turn: ReadonlyArray<Entry>,
			status: AskStatus,
			at: string,
			waited: boolean,
			revision?: Revision,
		) => Effect.Effect<Array<EntryRecord>>;
		/**
		 * Marks the entry handed to the agent, by the blocking call `to` names when the caller named it
		 * (`null` otherwise), so a cancel of that call can take it back.
		 */
		readonly markDelivered: (
			askId: string,
			seq: number,
			at: string,
			to: string | null,
			promptId: string | null,
		) => Effect.Effect<void>;
		/**
		 * Whether the reply at `seq` is voided (`voided_at`): a turn's end, or a close the server made,
		 * has it reach no call.
		 */
		readonly isVoided: (askId: string, seq: number) => Effect.Effect<boolean>;
		/**
		 * The prompt the reply at `seq` was handed to, or `null` for a call that named none: on a closed
		 * ask, whose reply is a decision, once it has been handed over. None otherwise. Once the turn has
		 * ended for a prompt's ask (`endPromptAsks`), `""`, a prompt no call names: its decision is no
		 * call's after, though the turn's end forgot which prompt took it (`endPrompts`), which would
		 * leave it reading as a call's that named none.
		 */
		readonly decidedFor: (
			askId: string,
			seq: number,
		) => Effect.Effect<Option.Option<string | null>>;
		/**
		 * The newest closed ask under `key` whose latest reply was handed to the prompt `promptId` and
		 * voided by nothing. Only one the reader may see.
		 */
		readonly findAnswered: (
			key: string,
			promptId: string,
		) => Effect.Effect<Option.Option<AskRecord>, never, Reader | StoreOwner>;
		/**
		 * The one ask a retry may rejoin (`findRetry`) that a prompt opened for the call `key` names, as
		 * a prompt's key is its call's, then its own (`${key}.…`). None where there are two: nothing
		 * tells a call that names no prompt which is its own.
		 */
		readonly findPrompted: (
			key: string,
			since: string,
		) => Effect.Effect<Option.Option<AskRecord>, never, Reader | StoreOwner>;
		/** Makes the permission prompt `id` the prompt's whose key is `key`, put from PermissionRequest. */
		readonly adopt: (id: string, key: string) => Effect.Effect<void>;
		/**
		 * Forgets which prompts the replies of an agent's turn, `scope`, were handed to, as it ends, and
		 * any handed over before `before`, too old to be handed again, as of a turn that never ended.
		 */
		readonly endPrompts: (scope: string, before: string) => Effect.Effect<void>;
		/**
		 * Writes down, at `at`, that the turn of one agent, `scope`, has ended for each permission
		 * prompt a plugin's prompt opened in it, as their keys say (`${call}.${prompt}`), that a call
		 * waited on since `since`, as `voidReplies` reads them: no try of one opens an ask after it
		 * (`promptEnded`). One written down already is left as it is.
		 */
		readonly endPromptAsks: (scope: string, since: string, at: string) => Effect.Effect<void>;
		/**
		 * The asks of one agent's turn, `scope`, the head of their keys, that the plugin's prompt whose
		 * key ends `own` (`${call}.${prompt}`) opened or made its own, open or closed, that a call waited
		 * on since `since`, as `voidReplies` reads them.
		 */
		readonly promptAsks: (
			scope: string,
			own: string,
			since: string,
		) => Effect.Effect<ReadonlyArray<{ readonly id: string; readonly status: string }>>;
		/**
		 * Writes down, at `at`, that the permission prompt whose ask is `id` is over, as the harness's own
		 * prompt answered it, as its turn's end would (`endPromptAsks`, `endPrompts`): no try of it opens an
		 * ask after it (`promptEnded`), and which prompt its replies were handed to is forgotten, so none is
		 * handed again. One written down already is left as it is.
		 */
		readonly endPromptAsk: (id: string, at: string) => Effect.Effect<void>;
		/** Whether the turn has ended for a permission prompt under `key` (`endPromptAsks`, `endPromptAsk`). */
		readonly promptEnded: (key: string) => Effect.Effect<boolean>;
		/**
		 * Writes down the box a held permission call put in its client's terminal (an MCP elicitation),
		 * `id` as the edge named it, for the ask `askId`, raised for `actor`'s call, at `at` (ms). The
		 * same id again is left as it is.
		 */
		readonly elicit: (id: string, askId: string, actor: string, at: number) => Effect.Effect<void>;
		/**
		 * What became of the box `id`, `decision`, from `actor`: the terminal's answer, or `withdrawn`
		 * as the edge took it away. Written down once, and only for the person whose call it was. Answers
		 * the box's ask, or `undefined` where nothing was written: no such box, another person's, or one
		 * settled already. `undecided`, the call handed back, writes nothing, and answers the ask of a box
		 * of the person's whatever became of it.
		 */
		readonly answerElicitation: (
			id: string,
			actor: string,
			decision: string,
		) => Effect.Effect<string | undefined>;
		/** What the terminal decided in the box `id`, if it answered it. */
		readonly elicited: (id: string) => Effect.Effect<string | undefined>;
		/** The person's settings: each on unless they turned it off. */
		readonly settings: Effect.Effect<PersonSettings>;
		/** Sets each of the person's settings `change` names, and keeps the rest. */
		readonly changeSettings: (change: SettingsChange) => Effect.Effect<void>;
		/**
		 * Marks every human entry on the ask as handed to the agent, which its move on the ask shows it
		 * had: none can be taken back after. One already handed over for good is left as it is, and so
		 * is one a turn's end voided, which nothing delivered.
		 */
		readonly markAllDelivered: (askId: string, at: string) => Effect.Effect<void>;
		/**
		 * Voids, at `at`, every reply on the ask no call has taken, as a permission prompt's close at the
		 * end of its turn does: never delivered, and now never to be. Writes a row only for each it
		 * voids.
		 */
		readonly voidUntakenOn: (askId: string, at: string) => Effect.Effect<void>;
		/**
		 * Records that the caller cancelled the blocking call `call` names, and forgets the cancels
		 * recorded before `forgetBefore`.
		 */
		readonly cancelCall: (call: string, at: string, forgetBefore: string) => Effect.Effect<void>;
		/** Whether the caller cancelled the blocking call `call` names. */
		readonly callCancelled: (call: string) => Effect.Effect<boolean>;
		/**
		 * Marks every entry handed to the blocking call `call` names at or after `since` as not handed
		 * to the agent, but for one a turn's end voided, which stays as it was: it reaches nothing.
		 */
		readonly takeBack: (call: string, since: string) => Effect.Effect<void>;
		/**
		 * Up to `limit` asks of a list, newest first: the open ones by when they were created, the
		 * closed ones by when they closed. Starts before the position `before` names, or at the newest
		 * when null. It reads one row past the page, which says whether the list carries on. The closed
		 * list leaves out those the person `unarchivedBy` names archived, when it names one, and both
		 * leave out those the reader may not see. A page that leaves out so many it runs out of rows
		 * to examine (`SCAN_PAGES`) comes back short, with more to come from `stoppedAt`, the last row
		 * it examined.
		 */
		readonly page: (
			list: List,
			before: Position | null,
			limit: number,
			unarchivedBy?: string,
		) => Effect.Effect<Paged<AskRecord>, never, Reader | StoreOwner>;
		/**
		 * Asks found by a search, the newest first, by when each last changed, with where the next page
		 * starts. By words, those whose words hold every one of them (`findsAll`), read with their threads as
		 * the search goes: it reads at most `SEARCH_READS_AT_MOST` asks, and decodes at most
		 * `SEARCH_DECODES_AT_MOST` of those whose stored text may hold its words (`mayHoldAll`), and past
		 * either stops, with where to carry on. It leaves out the asks the reader may not see, and reads no more to make up for
		 * them. It writes nothing.
		 */
		readonly search: (
			request: SearchRequest,
		) => Effect.Effect<RecordPage, never, Reader | StoreOwner>;
		/** Records that an agent stopped following the reply to its turn `afterSeq`. */
		readonly cancelTask: (askId: string, afterSeq: number, at: string) => Effect.Effect<void>;
		readonly taskCancelledAt: (
			askId: string,
			afterSeq: number,
		) => Effect.Effect<Option.Option<string>>;
		/**
		 * Whether the thread's room is live: made for a socket, and not yet finished (`room_live` 1 to
		 * 3). A finished room owed its deletion (4) isn't: nothing calls it again.
		 */
		readonly roomLive: (askId: string) => Effect.Effect<boolean>;
		/**
		 * Marks the thread's room live, as its first socket is admitted, unless it is finished and owed
		 * its deletion (4): that one stays owed it. Answers whether it was marked.
		 */
		readonly markRoom: (askId: string) => Effect.Effect<boolean>;
		/**
		 * Those of the threads named whose rooms are live, owed a close or a finish or not; every one
		 * whose room is, given none. A finished room owed its deletion isn't live.
		 */
		readonly liveRooms: (askIds?: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>>;
		/** The threads whose rooms the store still holds: live, or finished and owed their deletion. */
		readonly heldRooms: Effect.Effect<ReadonlyArray<string>>;
		/**
		 * Writes on the thread's flag that its room is owed `debt`: a close is owed only by a room still
		 * live, and a finish or a deletion owed stays owed whatever is owed after it.
		 */
		readonly oweRoom: (askId: string, debt: RoomDebt) => Effect.Effect<void>;
		/** The threads whose rooms are owed something, each with the most it is owed. */
		readonly roomDebts: Effect.Effect<
			ReadonlyArray<{ readonly askId: string; readonly debt: RoomDebt }>
		>;
		/**
		 * Writes that the thread's room has been paid `debt`: a room owed a close is live again, one
		 * owed a finish is owed its deletion, and one deleted is no longer live. A flag that has moved
		 * on to more than a close or a finish is left.
		 */
		readonly paidRoom: (askId: string, debt: RoomDebt) => Effect.Effect<void>;
		/** Keeps that the thread's room has a socket to close at `at`, in ms: once for each moment. */
		readonly roomEndsAt: (askId: string, at: number) => Effect.Effect<void>;
		/** The threads whose rooms have sockets to close by `by`. */
		readonly roomsEnding: (by: number) => Effect.Effect<ReadonlyArray<string>>;
		/** Forgets each moment up to `by` at which the thread's room had sockets to close. */
		readonly roomEnded: (askId: string, by: number) => Effect.Effect<void>;
		/** The soonest moment at which a room has sockets to close, or null for none. */
		readonly nextRoomEnd: Effect.Effect<number | null>;
	}
>()("loopback/AskStore") {
	static readonly layer = Layer.effect(
		AskStore,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			// Rows from a later revision are left out by every query, never read.
			const columns = sql.literal(`
				id, kind, key, status, prompt, version, blocking, project, client,
				raised_by AS raisedBy, audience, audience_epochs AS audienceEpochs,
				created_at AS createdAt, updated_at AS updatedAt,
				closed_at AS closedAt, last_waited_at AS lastWaitedAt, left_at AS leftAt, hook,
				hook_request AS hookRequest, revision
			`);

			const entryColumns = sql.literal(`
				ask_id AS askId, seq, body, delivered_at AS deliveredAt, voided_at AS voidedAt,
				prompt_id AS promptId, revision
			`);

			/** The entries on the asks named, in order. */
			const entriesOn = (ids: ReadonlyArray<string>) =>
				ids.length === 0
					? Effect.succeed<ReadonlyArray<EntryRow>>([])
					: sql<EntryRow>`
							SELECT ${entryColumns} FROM entries
							WHERE ask_id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
							ORDER BY ask_id, seq
						`.pipe(stored);

			/** The asks among `rows` this code can read. */
			const readable = Effect.fnUntraced(function* (rows: ReadonlyArray<AskRow>) {
				const records: Array<AskRecord> = [];

				for (const row of rows) {
					const record = askOf(row);

					// Why it can't be read could quote what it holds, so its line names it alone.
					if (Result.isSuccess(record)) {
						records.push(record.success);
					} else {
						yield* Effect.logError("An ask can't be read, so it's left out").pipe(
							Effect.annotateLogs({ event: EVENTS.askUnreadable, "loopback.ask.id": row.id }),
						);
					}
				}

				return records;
			});

			const asks = (statement: Effect.Effect<ReadonlyArray<AskRow>, SqlError.SqlError>) =>
				statement.pipe(stored, Effect.flatMap(readable));

			/** Whether the reader is the store's own person: no one is, in the workspace's store. */
			const readsOwn = Effect.gen(function* () {
				const { person } = yield* StoreOwner;

				return (yield* Reader).id === person;
			});

			/** The ask with this id as stored, whoever reads it. */
			const askById = (id: string) =>
				asks(sql<AskRow>`SELECT ${columns} FROM asks WHERE id = ${id} AND revision <= ${REVISION}`);

			// An operation must see its whole thread, so one it can't read is a defect.
			const thread = Effect.fnUntraced(function* (id: string) {
				const rows = yield* sql<EntryRow>`
					SELECT ${entryColumns} FROM entries
					WHERE ask_id = ${id} ORDER BY seq
				`.pipe(stored);

				const entries = threadOf(rows);

				if (Result.isSuccess(entries)) {
					return entries.success;
				}

				return yield* Effect.die(new ThreadUnreadable({ askId: id }));
			});

			const threads = Effect.fnUntraced(function* (ids: ReadonlyArray<string>) {
				const rows = byAsk(yield* entriesOn(ids));
				const byId = new Map<string, Array<EntryRecord>>();

				for (const id of ids) {
					const each = threadOf(rows.get(id) ?? []);

					if (Result.isSuccess(each)) {
						byId.set(id, each.success);
					} else {
						yield* Effect.logError("An ask's thread can't be read, so the ask is left out").pipe(
							Effect.annotateLogs({ event: EVENTS.threadUnreadable, "loopback.ask.id": id }),
						);
					}
				}

				return byId;
			});

			/** Where a search narrows its asks to a project, when it names one. */
			const inProject = (project: string | undefined) =>
				project === undefined ? sql.literal("1") : sql`asks.project = ${project}`;

			/**
			 * The records among `rows` this code can read and the reader may see, open or closed as the
			 * search asked, and whether any of the others is held back from them (`heldBack`).
			 */
			const matching = Effect.fnUntraced(function* (
				rows: ReadonlyArray<AskRow>,
				open: boolean | undefined,
			) {
				const wanted = rows.filter(
					(row) => open === undefined || (row.status !== "closed") === open,
				);

				const ours = wanted.filter((row) => row.revision <= REVISION);

				return {
					shown: yield* seen(yield* readable(ours)),
					heldBack: ours.length < wanted.length && (yield* readsOwn),
				};
			});

			return AskStore.of({
				find: (id) => firstSeen(askById(id)),

				heldBack: Effect.fnUntraced(function* (id) {
					const [times] = yield* sql<HeldBack>`
						SELECT created_at AS createdAt, updated_at AS updatedAt FROM asks
						WHERE id = ${id} AND revision > ${REVISION}
					`.pipe(stored);

					return times !== undefined && (yield* readsOwn) ? Option.some(times) : Option.none();
				}),

				findMany: (ids) =>
					ids.length === 0
						? Effect.succeed([])
						: Effect.flatMap(
								asks(sql<AskRow>`
									SELECT ${columns} FROM asks
									WHERE id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
										AND revision <= ${REVISION}
								`),
								seen,
							),

				findRetry: (key, since, readings = false) =>
					firstSeen(
						asks(sql<AskRow>`
							SELECT ${columns} FROM asks
							WHERE key = ${key}
								AND revision <= ${REVISION}
								AND last_waited_at >= ${since}
								AND (
									status != 'closed'
									OR (
										(kind != 'update' OR ${readings ? 1 : 0} = 1)
										AND EXISTS (
											SELECT 1 FROM entries
											WHERE entries.ask_id = asks.id
												AND entries.author = 'human'
												AND entries.delivered_at IS NULL
												AND entries.voided_at IS NULL
										)
									)
								)
							ORDER BY created_at DESC
							LIMIT 1
						`),
					),

				findAnswered: (key, promptId) =>
					firstSeen(
						asks(sql<AskRow>`
							SELECT ${columns} FROM asks
							WHERE key = ${key} AND revision <= ${REVISION} AND status = 'closed'
								AND EXISTS (
									SELECT 1 FROM entries
									WHERE entries.ask_id = asks.id
										AND entries.prompt_id = ${promptId}
										AND entries.voided_at IS NULL
										AND entries.seq = (
											SELECT MAX(seq) FROM entries AS latest
											WHERE latest.ask_id = asks.id AND latest.author = 'human'
										)
								)
							ORDER BY created_at DESC
							LIMIT 1
						`),
					),

				findPrompted: (key, since) =>
					Effect.flatMap(
						asks(sql<AskRow>`
							SELECT ${columns} FROM asks
							WHERE key > ${`${key}.`} AND key < ${`${key}/`}
								AND revision <= ${REVISION}
								AND last_waited_at >= ${since}
								AND (
									status != 'closed'
									OR EXISTS (
										SELECT 1 FROM entries
										WHERE entries.ask_id = asks.id
											AND entries.author = 'human'
											AND entries.delivered_at IS NULL
											AND entries.voided_at IS NULL
									)
								)
							LIMIT 2
						`),
						(found) => first(seen(found.length === 1 ? found : [])),
					),

				adopt: (id, key) =>
					sql`
						UPDATE asks
						SET key = ${key},
							hook_request = json_set(hook_request, '$.event', 'PermissionRequest')
						WHERE id = ${id}
					`.pipe(Effect.asVoid, stored),

				isVoided: (askId, seq) =>
					sql<{ readonly voided: number }>`
						SELECT voided_at IS NOT NULL AS voided FROM entries
						WHERE ask_id = ${askId} AND seq = ${seq}
					`.pipe(
						Effect.map((rows) => rows[0]?.voided === 1),
						stored,
					),

				decidedFor: (askId, seq) =>
					sql<{ readonly promptId: string | null }>`
						SELECT
							CASE WHEN asks.prompt_ended_at IS NULL THEN entries.prompt_id ELSE '' END AS promptId
						FROM entries
						JOIN asks ON asks.id = entries.ask_id
						WHERE entries.ask_id = ${askId} AND entries.seq = ${seq}
							AND entries.delivered_at IS NOT NULL AND asks.status = 'closed'
					`.pipe(
						Effect.map((rows) => Option.map(Option.fromNullishOr(rows[0]), (row) => row.promptId)),
						stored,
					),

				// Read through `entries_prompted`, which holds the few there are: each one's ask by its id.
				endPrompts: (scope, before) =>
					sql`
						UPDATE entries INDEXED BY entries_prompted SET prompt_id = NULL
						WHERE prompt_id IS NOT NULL
							AND (
								delivered_at < ${before}
								OR EXISTS (
									SELECT 1 FROM asks
									WHERE asks.id = entries.ask_id
										AND +asks.key > ${`${scope}.`} AND +asks.key < ${`${scope}/`}
								)
							)
					`.pipe(Effect.asVoid, stored),

				// The scope's asks are read by their keys, as `voidReplies` reads them. A prompt's key holds
				// one more segment than its call's: a dot past the call's. (A GLOB pattern as long as a
				// scope is longer than the store allows one.)
				endPromptAsks: (scope, since, at) =>
					sql`
						UPDATE asks SET prompt_ended_at = ${at}
						WHERE key > ${`${scope}.`} AND key < ${`${scope}/`}
							AND instr(substr(key, ${scope.length + 2}), '.') > 0
							AND +hook = 'permission' AND prompt_ended_at IS NULL
							AND last_waited_at >= ${since}
							AND revision <= ${REVISION}
					`.pipe(Effect.asVoid, stored),

				// The scope's asks are read by their keys, as `endPromptAsks` reads them, and the prompt's by
				// its key's last segment.
				promptAsks: (scope, own, since) =>
					sql<{ readonly id: string; readonly status: string }>`
						SELECT id, status FROM asks
						WHERE key > ${`${scope}.`} AND key < ${`${scope}/`}
							AND substr(key, ${-own.length}) = ${own}
							AND +hook = 'permission'
							AND last_waited_at >= ${since}
							AND revision <= ${REVISION}
					`.pipe(stored),

				endPromptAsk: (id, at) =>
					Effect.all([
						sql`
							UPDATE asks SET prompt_ended_at = ${at}
							WHERE id = ${id} AND +hook = 'permission' AND prompt_ended_at IS NULL
						`,
						sql`UPDATE entries SET prompt_id = NULL WHERE ask_id = ${id} AND prompt_id IS NOT NULL`,
					]).pipe(Effect.asVoid, stored),

				elicit: (id, askId, actor, at) =>
					sql`
						INSERT INTO elicitations (id, ask_id, actor, at) VALUES (${id}, ${askId}, ${actor}, ${at})
						ON CONFLICT (id) DO NOTHING
					`.pipe(Effect.asVoid, stored),

				answerElicitation: (id, actor, decision) =>
					(decision === "unanswered"
						? sql<{ readonly askId: string }>`
								SELECT ask_id AS askId FROM elicitations WHERE id = ${id} AND actor = ${actor}
							`
						: sql<{ readonly askId: string }>`
								UPDATE elicitations SET decision = ${decision}
								WHERE id = ${id} AND actor = ${actor} AND decision IS NULL
								RETURNING ask_id AS askId
							`
					).pipe(
						Effect.map((rows) => rows[0]?.askId),
						stored,
					),

				// A client's approvals are kept as `approvals:<client>`, each as the person set it.
				settings: sql<{ readonly name: string; readonly value: number }>`
					SELECT name, value FROM settings WHERE name LIKE 'approvals:%'
				`.pipe(
					Effect.map((rows) => ({
						approvals: Object.fromEntries(
							rows.map((row) => [row.name.slice(APPROVALS.length), row.value !== 0]),
						),
					})),
					stored,
				),

				changeSettings: (change) =>
					Effect.forEach(
						Object.entries(change.approvals ?? {}),
						([client, on]) => sql`
							INSERT INTO settings (name, value)
							VALUES (${`${APPROVALS}${client}`}, ${on ? 1 : 0})
							ON CONFLICT (name) DO UPDATE SET value = excluded.value
						`,
						{ discard: true },
					).pipe(stored),

				elicited: (id) =>
					sql<{ readonly decision: string | null }>`
						SELECT decision FROM elicitations WHERE id = ${id}
					`.pipe(
						Effect.map((rows) => rows[0]?.decision ?? undefined),
						stored,
					),

				promptEnded: (key) =>
					sql<{ readonly ended: number }>`
						SELECT EXISTS (
							SELECT 1 FROM asks
							WHERE key = ${key} AND prompt_ended_at IS NOT NULL AND revision <= ${REVISION}
						) AS ended
					`.pipe(
						Effect.map((rows) => rows[0]?.ended === 1),
						stored,
					),

				findHandBack: (key, since) =>
					firstSeen(
						asks(sql<AskRow>`
							SELECT ${columns} FROM asks
							WHERE id = (
									SELECT id FROM asks
									WHERE key = ${key} AND revision <= ${REVISION}
									ORDER BY created_at DESC
									LIMIT 1
								)
								AND hook = 'permission'
								AND status = 'closed'
								AND json_extract(hook_request, '$.event') = 'PreToolUse'
								AND EXISTS (
									SELECT 1 FROM entries
									WHERE entries.ask_id = asks.id
										AND entries.author = 'human'
										AND entries.voided_at IS NULL
										AND entries.delivered_at >= ${since}
										AND entries.seq = (
											SELECT MAX(seq) FROM entries AS latest
											WHERE latest.ask_id = asks.id AND latest.author = 'human'
										)
								)
						`),
					),

				handBack: (id) =>
					Effect.all([
						sql`
							UPDATE entries SET delivered_at = NULL, delivered_to = NULL, prompt_id = NULL
							WHERE ask_id = ${id}
								AND seq = (
									SELECT MAX(seq) FROM entries AS latest
									WHERE latest.ask_id = ${id} AND latest.author = 'human'
								)
						`,
						sql`
							UPDATE asks
							SET hook_request = json_set(hook_request, '$.event', 'PermissionRequest')
							WHERE id = ${id}
						`,
					]).pipe(Effect.asVoid, stored),

				setPermissionEvent: (id, event) =>
					sql`
						UPDATE asks SET hook_request = json_set(hook_request, '$.event', ${event})
						WHERE id = ${id} AND hook_request IS NOT NULL
					`.pipe(Effect.asVoid, stored),

				insert: (record) =>
					underNewId(
						record,
						(drawn) =>
							sql`
								INSERT INTO asks ${sql.insert({
									id: drawn.id,
									kind: drawn.kind,
									key: drawn.key,
									status: drawn.status,
									prompt: JSON.stringify(drawn.prompt),
									version: drawn.version,
									blocking: drawn.blocking,
									project: drawn.project,
									client: drawn.client,
									raised_by: JSON.stringify(drawn.raisedBy),
									audience: JSON.stringify(drawn.audience),
									created_at: drawn.createdAt,
									updated_at: drawn.updatedAt,
									closed_at: drawn.closedAt,
									last_waited_at: drawn.lastWaitedAt,
									left_at: drawn.leftAt,
									hook: drawn.hook,
									hook_request:
										drawn.hookRequest === null ? null : JSON.stringify(drawn.hookRequest),
									revision: REVISION,
									state: drawn.status === "closed" ? 1 : 0,
									sort_at: Date.parse(
										drawn.status === "closed"
											? (drawn.closedAt ?? drawn.updatedAt)
											: drawn.createdAt,
									),
								})}
								ON CONFLICT (id) DO NOTHING
								RETURNING id
							`.pipe(
								Effect.map((rows) => rows.length > 0),
								stored,
							),
						"ask",
					),

				touchWaited: (id, at) =>
					sql`UPDATE asks SET last_waited_at = ${at} WHERE id = ${id}`.pipe(Effect.asVoid, stored),

				touchLeft: (id, at) =>
					sql<{ readonly id: string }>`
						UPDATE asks SET last_waited_at = ${at}
						WHERE id = ${id} AND hook IS NULL AND status = 'awaiting_agent'
							AND (last_waited_at IS NULL OR last_waited_at < ${at})
						RETURNING id
					`.pipe(
						Effect.map((rows) => rows.length > 0),
						stored,
					),

				touchAbandoned: (id, at) =>
					sql`UPDATE asks SET left_at = ${at} WHERE id = ${id}`.pipe(Effect.asVoid, stored),

				touchBack: (id) =>
					sql`UPDATE asks SET left_at = NULL WHERE id = ${id}`.pipe(Effect.asVoid, stored),

				setAudience: (id, audience, epochs) =>
					sql`
						UPDATE asks
						SET audience = ${JSON.stringify(audience)},
							audience_epochs = ${Object.keys(epochs).length === 0 ? null : JSON.stringify(epochs)},
							revision = MAX(revision, ${REVISION})
						WHERE id = ${id}
					`.pipe(Effect.asVoid, stored),

				// Read from `asks_open_hooks`, which holds the open hooks' asks alone, so it costs what they do.
				openHooks: sql<{
					readonly id: string;
					readonly key: string;
					readonly hook: string;
					readonly lastWaitedAt: string | null;
				}>`
					SELECT id, key, hook, last_waited_at AS lastWaitedAt FROM asks
					WHERE hook IS NOT NULL AND status != 'closed'
					ORDER BY last_waited_at
				`.pipe(stored),

				// Read from `asks_awaiting_agent`, which holds those asks alone, so it costs what they do.
				awaitingAgent: sql<{
					readonly id: string;
					readonly lastWaitedAt: string | null;
					readonly updatedAt: string;
				}>`
					SELECT id, last_waited_at AS lastWaitedAt, updated_at AS updatedAt
					FROM asks
					WHERE hook IS NULL AND status = 'awaiting_agent' AND revision <= ${REVISION}
					ORDER BY updated_at
				`.pipe(stored),

				// The scope's asks are read by their keys (`asks_by_key`), every key in it beginning with the
				// scope and a dot, and those are filtered as `findRetry` filters what it may rejoin. The
				// hook and the status are kept from choosing an index of their own (`+`), which would read
				// every closed ask the store keeps.
				voidReplies: (scope, since, takenSince, at) =>
					sql<{ readonly askId: string }>`
						UPDATE entries SET voided_at = ${at}
						WHERE author = 'human' AND voided_at IS NULL
							AND (
								delivered_at IS NULL
								OR (delivered_to IS NOT NULL AND delivered_at >= ${takenSince})
							)
							AND ask_id IN (
								SELECT id FROM asks
								WHERE key > ${`${scope}.`} AND key < ${`${scope}/`}
									AND +hook = 'permission' AND +status = 'closed'
									AND last_waited_at >= ${since}
									AND revision <= ${REVISION}
							)
						RETURNING ask_id AS askId
					`.pipe(
						Effect.map((rows) => rows.length),
						stored,
					),

				thread: (record) => thread(record.id),

				threads: (records) => threads(records.map((record) => record.id)),

				move: (askId, turn, status, at, waited, revision) =>
					Effect.gen(function* () {
						const [row] = yield* sql<{ readonly last: number }>`
							SELECT COALESCE(MAX(seq), 0) AS last FROM entries WHERE ask_id = ${askId}
						`;

						const moved: Array<EntryRecord> = [];

						for (const entry of turn) {
							const seq = (row?.last ?? 0) + moved.length + 1;
							yield* sql`INSERT INTO entries ${sql.insert({
								ask_id: askId,
								seq,
								author: entry.author,
								body: JSON.stringify(entry),
								delivered_at: null,
								revision: REVISION,
							})}`;
							moved.push({ askId, seq, entry, deliveredAt: null, voidedAt: null, promptId: null });
						}

						// Closing is the one turn that moves the ask in the inbox, and it is computed here, in
						// the one way a position is, so a cursor and the index can't disagree.
						const closing = status === "closed";
						yield* sql`
							UPDATE asks
							SET status = ${status},
								updated_at = ${at},
								revision = MAX(revision, ${REVISION})
								${closing ? sql`, closed_at = ${at}, state = 1, sort_at = ${Date.parse(at)}` : sql``}
								${waited ? sql`, last_waited_at = ${at}, left_at = ${at}` : sql``}
								${
									revision === undefined
										? sql``
										: sql`, prompt = ${JSON.stringify(revision.prompt)}, version = ${revision.version}, blocking = ${revision.blocking}`
								}
							WHERE id = ${askId}
						`;

						return moved;
					}).pipe(stored),

				markDelivered: (askId, seq, at, to, promptId) =>
					sql`
						UPDATE entries SET delivered_at = ${at}, delivered_to = ${to}, prompt_id = ${promptId}
						WHERE ask_id = ${askId} AND seq = ${seq} AND delivered_at IS NULL
					`.pipe(Effect.asVoid, stored),

				markAllDelivered: (askId, at) =>
					sql`
						UPDATE entries SET delivered_at = COALESCE(delivered_at, ${at}), delivered_to = NULL
						WHERE ask_id = ${askId} AND author = 'human' AND voided_at IS NULL
							AND NOT (delivered_at IS NOT NULL AND delivered_to IS NULL)
					`.pipe(Effect.asVoid, stored),

				voidUntakenOn: (askId, at) =>
					sql`
						UPDATE entries SET voided_at = ${at}
						WHERE ask_id = ${askId} AND author = 'human'
							AND delivered_at IS NULL AND voided_at IS NULL
					`.pipe(Effect.asVoid, stored),

				cancelCall: (call, at, forgetBefore) =>
					Effect.all([
						sql`DELETE FROM call_cancellations WHERE cancelled_at < ${forgetBefore}`,
						sql`
							INSERT OR IGNORE INTO call_cancellations (call, cancelled_at)
							VALUES (${call}, ${at})
						`,
					]).pipe(Effect.asVoid, stored),

				callCancelled: (call) =>
					sql`SELECT 1 FROM call_cancellations WHERE call = ${call}`.pipe(
						Effect.map((rows) => rows.length > 0),
						stored,
					),

				takeBack: (call, since) =>
					sql`
						UPDATE entries SET delivered_at = NULL, delivered_to = NULL, prompt_id = NULL
						WHERE delivered_to = ${call} AND delivered_at >= ${since} AND voided_at IS NULL
					`.pipe(Effect.asVoid, stored),

				// A page reads a page's rows and one more, newest first, and keeps those it may show: not an
				// ask that can't be read, nor one the reader may not see, nor one the reader archived, from
				// the closed list. It reads on past those until it has a page and one more, the one that
				// says the list carries on, but examines no more than `SCAN_PAGES` pages' rows: past them
				// it stops short, with more to come, at the last row it examined. So what a page reads
				// never grows with what it leaves out, however much the reader archived or may not see.
				page: (list, before, limit, unarchivedBy) => {
					const state = list === "open" ? 0 : 1;

					const archived =
						list === "open" || unarchivedBy === undefined
							? sql.literal("0")
							: sql`EXISTS (
									SELECT 1 FROM marks
									WHERE marks.person = ${unarchivedBy}
										AND marks.ask_id = asks.id
										AND marks.archived_at IS NOT NULL
								)`;

					const size = limit + 1;

					const scan = (
						from: Position,
						kept: ReadonlyArray<AskRecord>,
						examined: number,
					): Effect.Effect<Paged<AskRecord>, never, Reader | StoreOwner> =>
						sql<AskRow & { readonly sortAt: number; readonly archived: number }>`
							SELECT ${columns}, sort_at AS sortAt, ${archived} AS archived FROM asks
							WHERE state = ${state} AND (sort_at, id) < (${from.at}, ${from.id})
								AND revision <= ${REVISION}
							ORDER BY sort_at DESC, id DESC LIMIT ${size}
						`.pipe(
							stored,
							Effect.flatMap(
								Effect.fnUntraced(function* (rows) {
									const shown = yield* seen(
										yield* readable(rows.filter((row) => row.archived === 0)),
									);

									const records = new Map(shown.map((record) => [record.id, record]));
									const items = [...kept];

									for (const row of rows) {
										const record = records.get(row.id);

										if (record === undefined) {
											continue;
										}

										if (items.length === limit) {
											return { items, more: true };
										}

										items.push(record);
									}

									const last = rows.at(-1);

									if (rows.length < size || last === undefined) {
										return { items, more: false };
									}

									const stop = { at: last.sortAt, id: last.id };

									if (examined + rows.length >= SCAN_PAGES * size) {
										return { items, more: true, stoppedAt: stop };
									}

									return yield* scan(stop, items, examined + rows.length);
								}),
							),
						);

					return scan(before ?? { at: Number.MAX_SAFE_INTEGER, id: "" }, [], 0);
				},

				search: Effect.fnUntraced(function* ({ query, project, open, limit, before, forAgents }) {
					const shown = (record: AskRecord) =>
						forAgents === true ? recordForAgents(record) : record;

					// Only open asks are read from the inbox's index (`state` 0): they are few, and an old
					// one may sit below any number of newer closed asks. The `+` keeps the planner off any
					// index on `status` for closed asks, which it would sort every one of.
					const wanted =
						open === undefined
							? sql.literal("1")
							: sql.literal(open ? "state = 0" : "+status = 'closed'");

					/**
					 * Up to `take` asks before `until` (`changedPosition`), newest first by when each last
					 * changed, then by id, read down `asks_by_changed`, so a page costs about a page of
					 * rows, whatever the space holds; of `project` alone, when `narrowed`. Those a later
					 * release wrote on are among them, so a search can say that it passed them over.
					 */
					const newest = (until: Position | undefined, take: number, narrowed: boolean) =>
						sql<AskRow>`
							SELECT ${columns} FROM asks
							WHERE ${narrowed ? inProject(project) : sql.literal("1")}
								AND ${wanted}
								AND ${
									until === undefined
										? sql.literal("1")
										: sql`COALESCE(closed_at, updated_at) <= ${changedIso(until)}
											AND (COALESCE(closed_at, updated_at) < ${changedIso(until)} OR id < ${until.id})`
								}
							ORDER BY COALESCE(closed_at, updated_at) DESC, id DESC LIMIT ${take}
						`.pipe(stored);

					const after = before === undefined ? undefined : positionOf(before);
					const terms = searchTerms(query ?? "");

					if (terms === undefined) {
						// Without words, one row past the page, to tell whether another follows.
						const rows = yield* newest(after, limit + 1, true);
						const page = rows.slice(0, limit);
						const last = page.at(-1);
						const matched = yield* matching(page, open);

						return {
							records: matched.shown.map(shown),
							heldBack: matched.heldBack,
							// Counted before any is left out, as a closed page's is.
							nextBefore:
								rows.length > limit && last !== undefined ? cursorOf(changedPosition(last)) : null,
							stopped: false,
						};
					}

					// Words that hold nothing to look for match nothing: nothing is read.
					if (terms.size === 0) {
						return { records: [], nextBefore: null, stopped: false, heldBack: false };
					}

					const found: Array<AskRecord> = [];
					const mayHold = mayHoldAll(terms);
					let until = after;
					let scanned = 0;
					let decoded = 0;
					let heldBack = false;

					// The project is matched as each ask is read, so every row read counts toward the bound.
					while (scanned < SEARCH_READS_AT_MOST) {
						const take = Math.min(SEARCH_PAGE, SEARCH_READS_AT_MOST - scanned);
						const rows = yield* newest(until, take, false);
						const last = rows.at(-1);

						if (last === undefined) {
							return { records: found, nextBefore: null, stopped: false, heldBack };
						}

						scanned += rows.length;
						until = changedPosition(last);

						const inProjectRows =
							project === undefined ? rows : rows.filter((row) => row.project === project);

						// What each ask stores, its prompt and its thread's turns as written, is read before
						// anything is decoded: an ask whose text can't hold every word is passed by.
						const written = byAsk(yield* entriesOn(inProjectRows.map((row) => row.id)));

						const candidates = inProjectRows.filter((row) =>
							mayHold(
								[row.prompt, ...(written.get(row.id) ?? []).map((entry) => entry.body)].join(" "),
							),
						);

						const matched = yield* matching(candidates, open);
						heldBack ||= matched.heldBack;

						for (const record of matched.shown) {
							decoded += 1;
							const turns = threadOf(written.get(record.id) ?? []);

							if (Result.isFailure(turns)) {
								yield* Effect.logError(
									"An ask's thread can't be read, so the ask is left out",
								).pipe(
									Effect.annotateLogs({
										event: EVENTS.threadUnreadable,
										"loopback.ask.id": record.id,
									}),
								);
							} else if (
								findsAll(terms, {
									...shown(record),
									thread: turns.success.map((row) => row.entry),
								})
							) {
								found.push(shown(record));
							}

							if (found.length === limit) {
								return {
									records: found,
									nextBefore: cursorOf(changedPosition(record)),
									stopped: false,
									heldBack,
								};
							}

							// As far as a search decodes: the next page carries on from here.
							if (decoded === SEARCH_DECODES_AT_MOST) {
								return {
									records: found,
									nextBefore: cursorOf(changedPosition(record)),
									stopped: true,
									heldBack,
								};
							}
						}

						if (rows.length < take) {
							return { records: found, nextBefore: null, stopped: false, heldBack };
						}
					}

					// As far as a search reads: the next page carries on from the oldest it read.
					return {
						records: found,
						nextBefore: until === undefined ? null : cursorOf(until),
						stopped: true,
						heldBack,
					};
				}),

				cancelTask: (askId, afterSeq, at) =>
					sql`
						INSERT OR IGNORE INTO task_cancellations (ask_id, after_seq, cancelled_at)
						VALUES (${askId}, ${afterSeq}, ${at})
					`.pipe(Effect.asVoid, stored),

				taskCancelledAt: (askId, afterSeq) =>
					sql<{ readonly cancelledAt: string }>`
						SELECT cancelled_at AS cancelledAt FROM task_cancellations
						WHERE ask_id = ${askId} AND after_seq = ${afterSeq}
					`.pipe(
						Effect.map((rows) =>
							Option.map(Option.fromNullishOr(rows[0]), (row) => row.cancelledAt),
						),
						stored,
					),

				roomLive: (askId) =>
					sql<{ readonly live: number }>`
						SELECT room_live AS live FROM asks WHERE id = ${askId}
					`.pipe(
						Effect.map((rows) => {
							const flag = rows[0]?.live ?? 0;

							return flag >= ROOM_FLAG.live && flag < ROOM_FLAG.delete;
						}),
						stored,
					),

				markRoom: (askId) =>
					sql<{ readonly id: string }>`
						UPDATE asks SET room_live = ${ROOM_FLAG.live}
						WHERE id = ${askId} AND room_live = 0
						RETURNING id
					`.pipe(
						Effect.map((rows) => rows.length > 0),
						stored,
					),

				liveRooms: (askIds) =>
					(askIds === undefined
						? sql<{ readonly id: string }>`
								SELECT id FROM asks
								WHERE room_live >= ${ROOM_FLAG.live} AND room_live < ${ROOM_FLAG.delete}
							`
						: sql<{ readonly id: string }>`
								SELECT id FROM asks
								WHERE room_live >= ${ROOM_FLAG.live} AND room_live < ${ROOM_FLAG.delete}
									AND id IN (SELECT value FROM json_each(${JSON.stringify(askIds)}))
							`
					).pipe(
						Effect.map((rows) => rows.map(({ id }) => id)),
						stored,
					),

				heldRooms: sql<{ readonly id: string }>`
					SELECT id FROM asks WHERE room_live >= ${ROOM_FLAG.live}
				`.pipe(
					Effect.map((rows) => rows.map(({ id }) => id)),
					stored,
				),

				oweRoom: (askId, debt) =>
					(debt === "drop"
						? sql`
								UPDATE asks SET room_live = MAX(room_live, ${ROOM_FLAG.drop})
								WHERE id = ${askId} AND room_live >= ${ROOM_FLAG.live}
							`
						: sql`UPDATE asks SET room_live = MAX(room_live, ${ROOM_FLAG[debt]}) WHERE id = ${askId}`
					).pipe(Effect.asVoid, stored),

				// Written as `asks_room_owed` is, `room_live >= 2`, so the read runs on that index alone.
				roomDebts: sql<{ readonly id: string; readonly flag: number }>`
					SELECT id, room_live AS flag FROM asks WHERE room_live >= 2
				`.pipe(
					Effect.map((rows) =>
						rows.map(({ id, flag }) => ({
							askId: id,
							debt: debtOf(flag),
						})),
					),
					stored,
				),

				paidRoom: (askId, debt) =>
					(debt === "delete"
						? sql`UPDATE asks SET room_live = 0 WHERE id = ${askId}`
						: sql`
								UPDATE asks SET room_live = ${debt === "finish" ? ROOM_FLAG.delete : ROOM_FLAG.live}
								WHERE id = ${askId} AND room_live = ${ROOM_FLAG[debt]}
							`
					).pipe(Effect.asVoid, stored),

				roomEndsAt: (askId, at) =>
					sql`INSERT OR IGNORE INTO room_ends (at, ask_id) VALUES (${at}, ${askId})`.pipe(
						Effect.asVoid,
						stored,
					),

				roomsEnding: (by) =>
					sql<{ readonly askId: string }>`
						SELECT DISTINCT ask_id AS askId FROM room_ends WHERE at <= ${by}
					`.pipe(
						Effect.map((rows) => rows.map(({ askId }) => askId)),
						stored,
					),

				roomEnded: (askId, by) =>
					sql`DELETE FROM room_ends WHERE at <= ${by} AND ask_id = ${askId}`.pipe(
						Effect.asVoid,
						stored,
					),

				nextRoomEnd: sql<{ readonly at: number | null }>`SELECT MIN(at) AS at FROM room_ends`.pipe(
					Effect.map(([row]) => row?.at ?? null),
					stored,
				),
			});
		}),
	);
}

/**
 * What a live thread's room is owed: a close of every socket but the owner's (`drop`), as a call to
 * close someone's failed, which stands in for any close of someone's, as each is admitted anew with
 * what they may now do, or refused; its finish (`finish`), as its thread closed and the call to
 * finish it failed, which takes in a close owed, and leaves it owed its deletion once paid; or its
 * deletion (`delete`), once it finished. A room is never deleted in the call that finished it:
 * deleting a facet aborts any call still running on it, as the finish still is as its answer lands.
 * A deletion owed takes in a finish owed, as the room's sockets go with it.
 */
export type RoomDebt = "drop" | "finish" | "delete";

/**
 * A thread's flag (`room_live`): 0 while its room isn't live, 1 while it is, and above that while it
 * is owed something (`RoomDebt`), a higher number taking in a lower.
 */
const ROOM_FLAG = { live: 1, drop: 2, finish: 3, delete: 4 } as const;

/** What a thread's flag above live says its room is owed. */
const debtOf = (flag: number): RoomDebt =>
	flag >= ROOM_FLAG.delete ? "delete" : flag >= ROOM_FLAG.finish ? "finish" : "drop";

/** A row of marks: one person's on one ask. */
interface MarkRow extends Marks {
	readonly person: string;
	readonly askId: string;
}

const marksOf = (row: MarkRow): Marks => ({
	snoozedUntil: row.snoozedUntil,
	archivedAt: row.archivedAt,
});

const changed = (statement: Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError>) =>
	statement.pipe(
		Effect.map((rows) => rows.length > 0),
		stored,
	);

/**
 * Persistence for each person's own marks on asks: until when they snoozed one, and when they archived
 * one. A person is named by their actor's id. A row left with neither mark is deleted. Each write
 * answers whether it changed anything.
 */
export class MarkStore extends Context.Service<
	MarkStore,
	{
		/** The person's marks on each of the asks named that has any, by ask. */
		readonly of: (
			person: string,
			askIds: ReadonlyArray<string>,
		) => Effect.Effect<Map<string, Marks>>;
		/** Every person's marks on the ask, by person. */
		readonly on: (askId: string) => Effect.Effect<Map<string, Marks>>;
		/** Snoozes the ask for the person until `until`, moving the time of a snooze already set. */
		readonly snooze: (person: string, askId: string, until: string) => Effect.Effect<boolean>;
		readonly wake: (person: string, askId: string) => Effect.Effect<boolean>;
		/** Archives the ask for the person at `at`, unless they already have: then the first time stays. */
		readonly archive: (person: string, askId: string, at: string) => Effect.Effect<boolean>;
		readonly unarchive: (person: string, askId: string) => Effect.Effect<boolean>;
	}
>()("loopback/MarkStore") {
	static readonly layer = Layer.effect(
		MarkStore,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			const columns = sql.literal(`
				person, ask_id AS askId, snoozed_until AS snoozedUntil, archived_at AS archivedAt
			`);

			/** Forgets the person's row on the ask once it holds neither mark. */
			const tidy = (person: string, askId: string) =>
				sql`
					DELETE FROM marks
					WHERE person = ${person} AND ask_id = ${askId}
						AND snoozed_until IS NULL AND archived_at IS NULL
				`.pipe(Effect.asVoid, stored);

			return MarkStore.of({
				// The ids travel as one JSON parameter: SQLite in a Durable Object binds at most 100.
				of: (person, askIds) =>
					askIds.length === 0
						? Effect.succeed(new Map())
						: sql<MarkRow>`
								SELECT ${columns} FROM marks
								WHERE person = ${person}
									AND ask_id IN (SELECT value FROM json_each(${JSON.stringify(askIds)}))
							`.pipe(
								Effect.map((rows) => new Map(rows.map((row) => [row.askId, marksOf(row)]))),
								stored,
							),
				on: (askId) =>
					sql<MarkRow>`SELECT ${columns} FROM marks WHERE ask_id = ${askId}`.pipe(
						Effect.map((rows) => new Map(rows.map((row) => [row.person, marksOf(row)]))),
						stored,
					),
				snooze: (person, askId, until) =>
					changed(sql`
						INSERT INTO marks (person, ask_id, snoozed_until) VALUES (${person}, ${askId}, ${until})
						ON CONFLICT (person, ask_id) DO UPDATE SET snoozed_until = excluded.snoozed_until
						WHERE snoozed_until IS NOT excluded.snoozed_until
						RETURNING 1
					`),
				wake: (person, askId) =>
					changed(sql`
						UPDATE marks SET snoozed_until = NULL
						WHERE person = ${person} AND ask_id = ${askId} AND snoozed_until IS NOT NULL
						RETURNING 1
					`).pipe(Effect.tap(() => tidy(person, askId))),
				archive: (person, askId, at) =>
					changed(sql`
						INSERT INTO marks (person, ask_id, archived_at) VALUES (${person}, ${askId}, ${at})
						ON CONFLICT (person, ask_id) DO UPDATE SET archived_at = excluded.archived_at
						WHERE archived_at IS NULL
						RETURNING 1
					`),
				unarchive: (person, askId) =>
					changed(sql`
						UPDATE marks SET archived_at = NULL
						WHERE person = ${person} AND ask_id = ${askId} AND archived_at IS NOT NULL
						RETURNING 1
					`).pipe(Effect.tap(() => tidy(person, askId))),
			});
		}),
	);
}

/**
 * Who a pass onto a thread's room admits there, beside whom it was issued to: the name they go by
 * in it, the groups and the number of their last removal they were read with as it was issued (`Reading`), which their
 * access is read with again as the pass is spent, and how many pointer frames, and as many
 * selection frames, the room relays from their socket a second (`hz`), as the edge that asked for
 * the pass budgets it (`Budgets.roomHz`).
 */
const RoomAdmit = Schema.Struct({
	name: Schema.String,
	groups: Schema.Array(Schema.String),
	epoch: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
	hz: Schema.Finite.check(Schema.isGreaterThan(0)),
});

export type RoomAdmit = typeof RoomAdmit.Type;

/** A pass onto a thread's room: the thread, by its id, and who it admits there. */
export interface RoomPass {
	readonly askId: string;
	readonly admit: RoomAdmit;
}

/**
 * An event ticket as it is kept: whom it was issued to, until when it can be spent, when the socket it
 * opens ends (`SocketEnd`), and, for a room's, the room.
 */
export interface KeptTicket {
	readonly actorId: string;
	readonly expiresAt: string;
	readonly until: SocketEnd;
	readonly room?: RoomPass;
}

/**
 * A kept ticket as this code reads it: an inbox's, or a room's whose thread and admit it can read.
 * Any other, of a kind it doesn't know or a room's it can't read, is none, so no pass ever opens a
 * socket of another kind than it was issued for.
 */
const keptTicket = (row: {
	readonly actorId: string;
	readonly expiresAt: string;
	readonly until: number | null;
	readonly kind: string;
	readonly askId: string | null;
	readonly admit: string | null;
}): Option.Option<KeptTicket> => {
	const { actorId, expiresAt, until } = row;

	if (row.kind === "events") {
		return Option.some({ actorId, expiresAt, until });
	}

	if (row.kind !== "room" || row.askId === null || row.admit === null) {
		return Option.none();
	}

	const { askId } = row;

	return Option.map(Result.getSuccess(parsed(RoomAdmit, row.admit)), (admit) => ({
		actorId,
		expiresAt,
		until,
		room: { askId, admit },
	}));
};

/** Persistence for event tickets, kept only by their hash. */
export class TicketStore extends Context.Service<
	TicketStore,
	{
		/** Keeps a pass: onto the store's inbox socket, or, where it names a room, that room. */
		readonly insert: (tokenHash: string, ticket: KeptTicket) => Effect.Effect<void>;
		/**
		 * Removes the ticket and gives back what was kept of it; none if it is unknown, or of a kind
		 * this code can't read (`keptTicket`).
		 */
		readonly take: (tokenHash: string) => Effect.Effect<Option.Option<KeptTicket>>;
		/** Forgets tickets that expired before `at`. */
		readonly purge: (at: string) => Effect.Effect<void>;
		/** Voids every ticket issued to `actorId` and not yet spent. */
		readonly forget: (actorId: string) => Effect.Effect<void>;
		/**
		 * Voids every pass onto the rooms of the threads named issued to one of `people` and not yet
		 * spent: their access changed, and the next pass they are issued says what it is now.
		 */
		readonly forgetRooms: (
			people: ReadonlyArray<string>,
			askIds: ReadonlyArray<string>,
		) => Effect.Effect<void>;
	}
>()("loopback/TicketStore") {
	static readonly layer = Layer.effect(
		TicketStore,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			return TicketStore.of({
				insert: (tokenHash, { actorId, expiresAt, until, room }) =>
					sql`INSERT INTO event_tickets ${sql.insert(
						room === undefined
							? { token_hash: tokenHash, actor_id: actorId, expires_at: expiresAt, until }
							: {
									token_hash: tokenHash,
									actor_id: actorId,
									expires_at: expiresAt,
									until,
									kind: "room",
									ask_id: room.askId,
									admit: JSON.stringify(room.admit),
								},
					)}`.pipe(Effect.asVoid, stored),
				take: (tokenHash) =>
					sql<{
						readonly actorId: string;
						readonly expiresAt: string;
						readonly until: number | null;
						readonly kind: string;
						readonly askId: string | null;
						readonly admit: string | null;
					}>`
						DELETE FROM event_tickets WHERE token_hash = ${tokenHash}
						RETURNING actor_id AS actorId, expires_at AS expiresAt, until, kind, ask_id AS askId,
							admit
					`.pipe(
						Effect.map((rows) => {
							const [row] = rows;

							return row === undefined ? Option.none() : keptTicket(row);
						}),
						stored,
					),
				purge: (at) =>
					sql`DELETE FROM event_tickets WHERE expires_at < ${at}`.pipe(Effect.asVoid, stored),
				forget: (actorId) =>
					sql`DELETE FROM event_tickets WHERE actor_id = ${actorId}`.pipe(Effect.asVoid, stored),
				forgetRooms: (people, askIds) =>
					sql`
						DELETE FROM event_tickets
						WHERE kind = 'room'
							AND actor_id IN (SELECT value FROM json_each(${JSON.stringify(people)}))
							AND ask_id IN (SELECT value FROM json_each(${JSON.stringify(askIds)}))
					`.pipe(Effect.asVoid, stored),
			});
		}),
	);
}

export interface UploadRecord {
	readonly id: string;
	readonly tokenHash: string;
	readonly contentType: UploadType;
	readonly maxBytes: number;
	readonly status: "pending" | "claimed" | "stored";
	readonly size: number | null;
	readonly createdAt: string;
	readonly expiresAt: string;
}

const one = (statement: Effect.Effect<ReadonlyArray<UploadRecord>, SqlError.SqlError>) =>
	statement.pipe(
		Effect.map((rows) => Option.fromNullishOr(rows[0])),
		stored,
	);

/**
 * Persistence for upload tickets and the uploads they produce, and for which asks show each upload,
 * which says who may read its file.
 */
export class UploadStore extends Context.Service<
	UploadStore,
	{
		/**
		 * Keeps a new upload ticket under a new id, which it draws: `record` builds the ticket around
		 * it. It answers the ticket as kept.
		 */
		readonly insert: (record: (id: string) => UploadRecord) => Effect.Effect<UploadRecord>;
		readonly find: (id: string) => Effect.Effect<Option.Option<UploadRecord>>;
		readonly findByToken: (tokenHash: string) => Effect.Effect<Option.Option<UploadRecord>>;
		readonly setStatus: (
			id: string,
			status: UploadRecord["status"],
			size: number | null,
		) => Effect.Effect<void>;
		/**
		 * Records that the ask shows each of the uploads named: in what it opened with, or in a version
		 * a move made of it. Kept once each, and never forgotten, as its thread keeps every version it
		 * showed. Writes nothing for none.
		 */
		readonly show: (uploadIds: ReadonlyArray<string>, askId: string) => Effect.Effect<void>;
		/** Every ask that shows the upload. */
		readonly asksShowing: (uploadId: string) => Effect.Effect<ReadonlyArray<string>>;
	}
>()("loopback/UploadStore") {
	static readonly layer = Layer.effect(
		UploadStore,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;

			const columns = sql.literal(`
				id, token_hash AS tokenHash, content_type AS contentType, max_bytes AS maxBytes,
				status, size, created_at AS createdAt, expires_at AS expiresAt
			`);

			return UploadStore.of({
				insert: (record) =>
					underNewId(
						record,
						(drawn) =>
							sql`
								INSERT INTO uploads ${sql.insert({
									id: drawn.id,
									token_hash: drawn.tokenHash,
									content_type: drawn.contentType,
									max_bytes: drawn.maxBytes,
									status: drawn.status,
									size: drawn.size,
									created_at: drawn.createdAt,
									expires_at: drawn.expiresAt,
								})}
								ON CONFLICT (id) DO NOTHING
								RETURNING id
							`.pipe(
								Effect.map((rows) => rows.length > 0),
								stored,
							),
						"upload",
					),
				find: (id) => one(sql<UploadRecord>`SELECT ${columns} FROM uploads WHERE id = ${id}`),
				findByToken: (tokenHash) =>
					one(sql<UploadRecord>`SELECT ${columns} FROM uploads WHERE token_hash = ${tokenHash}`),
				setStatus: (id, status, size) =>
					sql`UPDATE uploads SET status = ${status}, size = ${size} WHERE id = ${id}`.pipe(
						Effect.asVoid,
						stored,
					),
				// The ids travel as one JSON parameter: SQLite in a Durable Object binds at most 100.
				show: (uploadIds, askId) =>
					uploadIds.length === 0
						? Effect.void
						: sql`
								INSERT OR IGNORE INTO ask_uploads (upload_id, ask_id)
								SELECT value, ${askId} FROM json_each(${JSON.stringify(uploadIds)})
							`.pipe(Effect.asVoid, stored),
				asksShowing: (uploadId) =>
					sql<{ readonly askId: string }>`
						SELECT ask_id AS askId FROM ask_uploads WHERE upload_id = ${uploadId}
					`.pipe(
						Effect.map((rows) => rows.map((row) => row.askId)),
						stored,
					),
			});
		}),
	);
}
