import { askPosition, cursorOf, UNSHARED } from "@loopbacktools/contract";
import type { Ask, ServerEvent, Snapshot } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { MAX_ASK_BYTES } from "../../src/core/domain/ask.ts";
import { FIRST_FRAME_BYTES } from "../../src/core/domain/pages.ts";
import type { Caller } from "../../src/rpc.ts";
import { ok } from "./answered.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { personStub } from "./stores.ts";

/**
 * An inbox socket's first frame is one WebSocket message, so it is held to `FIRST_FRAME_BYTES`:
 * each list is cut at the bytes the frame has left, and its cursor is then the last ask kept, so
 * the inbox pages on from there. Through the core's binding, as an edge reaches it, over asks
 * written straight into the person's store: as large as an ask may show, with a thread as large
 * again.
 */

/** The bytes of a frame as the socket sends it: UTF-8. */
const bytesOf = (text: string) => new TextEncoder().encode(text).length;

interface Seeded {
	/** How many asks of each list, and whether each carries a turn as large as its prompt. */
	readonly open: number;
	readonly recent: number;
	/** About how many bytes of words each ask shows: its question's context. */
	readonly shows: number;
	readonly answered?: boolean;
}

/**
 * A person's store holding `open` open asks and `recent` closed ones, each a minute apart, the
 * closed ones the older. Each shows a question with `shows` bytes of context, and with `answered`,
 * a question asked back of `shows` bytes too, as its thread's one turn. Written in one transaction,
 * once the store knows whose it is. Answers the caller.
 */
const seeded = async ({ open, recent, shows, answered = false }: Seeded): Promise<Caller> => {
	const caller = callerFor("ada");
	ok(await core().Snapshots_read(caller, {}));
	await runInDurableObject(personStub(caller.space, "ada"), (_object, state) => {
		state.storage.transactionSync(() => {
			for (let index = 0; index < recent + open; index += 1) {
				const closed = index < recent;
				const at = new Date(Date.UTC(2026, 0, 1) + index * 60_000).toISOString();
				const id = `ask${String(index).padStart(5, "0")}`;
				state.storage.sql.exec(
					`INSERT INTO asks (id, kind, key, status, prompt, raised_by, audience, created_at,
						updated_at, closed_at, revision, state, sort_at)
					 VALUES (?, 'question', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					id,
					`key-${index}`,
					closed ? "closed" : answered ? "awaiting_agent" : "awaiting_human",
					JSON.stringify({
						questions: [{ question: `Which ${index}?` }],
						context: "x".repeat(shows),
					}),
					JSON.stringify(caller.actor),
					JSON.stringify(UNSHARED),
					at,
					at,
					closed ? at : null,
					REVISION,
					closed ? 1 : 0,
					Date.parse(at),
				);

				if (answered) {
					state.storage.sql.exec(
						`INSERT INTO entries (ask_id, seq, author, body, revision) VALUES (?, 1, 'human', ?, ?)`,
						id,
						JSON.stringify({
							author: "human",
							reply: { outcome: "follow_up", question: "y".repeat(shows) },
							at,
						}),
						REVISION,
					);
				}
			}
		});
	});

	return caller;
};

/** The first frame of the caller's own inbox socket, as it was sent, and what it holds. */
const firstFrame = async (caller: Caller) => {
	const issued = await core().EventTickets_issue(caller, { feed: "own" });

	if (issued.status !== 201) {
		throw new Error(`No ticket: ${JSON.stringify(issued.body)}`);
	}

	const [ref = "", secret = ""] = issued.body.ticket.split(".");

	const response = await core().fetch(
		new Request(`http://core/spaces/id/${ref}/events?ticket=${encodeURIComponent(secret)}`, {
			headers: { Upgrade: "websocket" },
		}),
	);

	expect(response.status).toBe(101);
	const socket = response.webSocket;

	if (socket === null) {
		throw new Error("No socket.");
	}

	const sent = new Promise<string>((resolve) => {
		socket.addEventListener("message", (event) => resolve(String(event.data)), { once: true });
	});

	socket.accept();
	const text = await sent;
	socket.close();
	const frame: ServerEvent = JSON.parse(text);

	if (frame.type !== "snapshot") {
		throw new Error(`The first frame was ${frame.type}.`);
	}

	return { bytes: bytesOf(text), snapshot: frame.snapshot };
};

/** Every ask of one list after `before`, page by page, as the inbox's `more` loads them. */
const pagesFrom = async (caller: Caller, open: boolean, before: string) => {
	const items: Array<Ask> = [];
	let cursor: string | undefined = before;

	while (cursor !== undefined) {
		const page: { readonly items: ReadonlyArray<Ask>; readonly nextBefore?: string } = ok(
			// oxlint-disable-next-line no-await-in-loop -- each page is read from where the page before it ended
			await core().Asks_list(caller, { open, before: cursor, limit: 50 }),
		).body;

		items.push(...page.items);
		cursor = page.nextBefore;
	}

	return items;
};

const idsOf = (asks: ReadonlyArray<Ask>) => asks.map((ask) => ask.id);

describe("an inbox socket's first frame", () => {
	it("cuts the first frame at FIRST_FRAME_BYTES, with a cursor to the rest", async () => {
		// Fifty open asks, each as large as an ask may show and asked back as much: about 25 MiB.
		const caller = await seeded({ open: 50, recent: 0, shows: MAX_ASK_BYTES, answered: true });
		const { bytes, snapshot } = await firstFrame(caller);
		expect(bytes).toBeLessThanOrEqual(FIRST_FRAME_BYTES);
		expect(snapshot.open.length).toBeGreaterThan(0);
		expect(snapshot.open.length).toBeLessThan(50);
		const last = snapshot.open.at(-1);

		if (last === undefined) {
			throw new Error("No ask was kept.");
		}

		expect(snapshot.nextOpen).toBe(cursorOf(askPosition(last, "open")));
		expect(snapshot.recent).toEqual([]);
		expect(snapshot).not.toHaveProperty("nextRecent");
	});

	it("pages on from the cut without skipping or repeating an ask", async () => {
		// Fifty of each list as large as an ask may show, asked back as much: the open list fills the
		// frame, and the closed list starts from its first ask.
		const caller = await seeded({ open: 50, recent: 50, shows: MAX_ASK_BYTES, answered: true });
		const { bytes, snapshot } = await firstFrame(caller);
		expect(bytes).toBeLessThanOrEqual(FIRST_FRAME_BYTES);
		const cut: Snapshot = snapshot;
		expect(cut.nextOpen).toBeDefined();
		expect(cut.nextRecent).toBeDefined();
		const open = [...idsOf(cut.open), ...idsOf(await pagesFrom(caller, true, cut.nextOpen ?? ""))];

		const recent = [
			...idsOf(cut.recent),
			...idsOf(await pagesFrom(caller, false, cut.nextRecent ?? "")),
		];

		expect(open).toHaveLength(50);
		expect(new Set(open).size).toBe(50);
		expect(recent).toHaveLength(50);
		expect(new Set(recent).size).toBe(50);
		// Newest first, across the cut.
		expect(open).toEqual(open.toSorted().toReversed());
		expect(recent).toEqual(recent.toSorted().toReversed());
	});

	it("sends a first frame of small asks whole", async () => {
		const caller = await seeded({ open: 50, recent: 50, shows: 1024 });
		const { bytes, snapshot } = await firstFrame(caller);
		expect(bytes).toBeLessThan(FIRST_FRAME_BYTES);
		expect(snapshot.open).toHaveLength(50);
		expect(snapshot.recent).toHaveLength(50);
		expect(snapshot).not.toHaveProperty("nextOpen");
		expect(snapshot).not.toHaveProperty("nextRecent");
	});
});
