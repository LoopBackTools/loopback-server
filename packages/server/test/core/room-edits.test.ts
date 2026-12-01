import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { MAX_FRAME_BYTES } from "@loopbacktools/contract/room";
import type { Edited, ServerFrame } from "@loopbacktools/contract/room";
import { RING_SIZE } from "../../src/core/domain/room.ts";
import { admit, freshRoom, open, SENTINEL, settled } from "./room-helpers.ts";

/**
 * A room orders each diagram's edits, keeps the working source and its revision, and catches a
 * reconnecting client up. A room is seeded as its parent seeds one: through `open` and `reset`.
 */

const SEED = "a --> b";

const at = (rev: number, version = 1, block = 0) => ({ version, block, rev });

const seeded = async () => {
	const room = freshRoom();

	await room.open([{ version: 1, block: 0, source: SEED }]);

	return room;
};

const insertAtEnd = (text: string, length: number) => [{ from: length, to: length, insert: text }];

const row = (room: ReturnType<typeof freshRoom>, version = 1, block = 0) =>
	runInDurableObject(room, (_instance, state) =>
		state.storage.sql
			.exec("SELECT rev, source FROM documents WHERE doc = ?", `v${version}.b${block}`)
			.toArray(),
	);

const edit = (rev: number, changes: ReadonlyArray<object>, version = 1) =>
	JSON.stringify({ v: 1, t: "edit", at: at(rev, version), changes, says: "why" });

const isEdited = (rev: number) => (frame: ServerFrame) =>
	frame.t === "edited" && frame.at.rev === rev;

/** A hello naming the one document `count` times, at `rev`. */
const naming = (count: number, rev: number) =>
	JSON.stringify({
		v: 1,
		t: "hello",
		docs: Array.from({ length: count }, () => ({ at: at(rev) })),
	});

const noSentinel = (frame: ServerFrame) => !(frame.t === "refused" && frame.at?.block === SENTINEL);

describe("a room's documents", () => {
	it("tells a client that is current nothing, on hello", async () => {
		const room = await seeded();
		const a = await open(room, admit("ann"));

		a.socket.send(JSON.stringify({ v: 1, t: "hello", docs: [{ at: at(0) }] }));
		await settled(a);

		expect(
			a.frames.filter(
				(frame) =>
					frame.t !== "admitted" &&
					frame.t !== "peers" &&
					!(frame.t === "refused" && frame.at?.block === SENTINEL),
			),
		).toEqual([]);
	});

	it("applies an edit on the current revision, and tells everyone, the sender too", async () => {
		const room = await seeded();
		const a = await open(room, admit("ann"));
		const b = await open(room, admit("bob"));

		a.socket.send(edit(0, insertAtEnd("!", SEED.length)));

		const expected: Edited = {
			v: 1,
			t: "edited",
			at: at(1),
			changes: insertAtEnd("!", SEED.length),
			says: "why",
			by: "ann",
			client: a.admitted.client,
		};

		expect(await a.heard(isEdited(1))).toEqual(expected);
		expect(await b.heard(isEdited(1))).toEqual(expected);
		expect(await row(room)).toEqual([{ rev: 1, source: `${SEED}!` }]);
	});

	it("refuses an edit on an old revision as behind, and changes nothing", async () => {
		const room = await seeded();
		const a = await open(room, admit("ann"));
		const b = await open(room, admit("bob"));

		a.socket.send(edit(0, insertAtEnd("!", SEED.length)));
		await b.heard(isEdited(1));
		b.socket.send(edit(0, insertAtEnd("?", SEED.length)));

		expect(await b.heard((frame) => frame.t === "refused")).toEqual({
			v: 1,
			t: "refused",
			at: at(0),
			reason: "behind",
			rev: 1,
		});
		expect(await row(room)).toEqual([{ rev: 1, source: `${SEED}!` }]);
	});

	it("refuses an edit from a peer who cannot edit", async () => {
		const room = await seeded();
		const a = await open(room, admit("ann", false));

		a.socket.send(edit(0, insertAtEnd("!", SEED.length)));

		expect(await a.heard((frame) => frame.t === "refused")).toMatchObject({
			reason: "cannot-edit",
		});
		expect(await row(room)).toEqual([{ rev: 0, source: SEED }]);
	});

	it("refuses an edit to a document or version it does not hold as stale", async () => {
		const room = await seeded();
		const a = await open(room, admit("ann"));

		a.socket.send(edit(0, [], 2));
		a.socket.send(JSON.stringify({ v: 1, t: "edit", at: at(0, 1, 5), changes: [], says: "" }));
		await settled(a);

		expect(
			a.frames.filter((frame) => frame.t === "refused" && frame.at?.block !== SENTINEL),
		).toMatchObject([{ reason: "stale" }, { reason: "stale" }]);
	});

	it("refuses invalid and oversized changes, and stays open", async () => {
		const room = await seeded();
		const a = await open(room, admit("ann"));

		a.socket.send(edit(0, [{ from: 0, to: 999, insert: "" }]));
		a.socket.send(edit(0, insertAtEnd("x".repeat(40 * 1024), SEED.length)));
		await settled(a);

		expect(
			a.frames.filter((frame) => frame.t === "refused" && frame.at?.block !== SENTINEL),
		).toMatchObject([{ reason: "invalid" }, { reason: "too-large" }]);
		expect(await row(room)).toEqual([{ rev: 0, source: SEED }]);
	});

	it("tells a person's other tab of an edit, as that tab's client", async () => {
		const room = await seeded();
		const tab1 = await open(room, admit("ann"));
		const tab2 = await open(room, admit("ann"));

		tab1.socket.send(edit(0, insertAtEnd("!", SEED.length)));

		expect(await tab2.heard(isEdited(1))).toMatchObject({
			by: "ann",
			client: tab1.admitted.client,
		});
	});

	it("replays what a reconnecting client missed, in order", async () => {
		const room = await seeded();
		const a = await open(room, admit("ann"));
		let length = SEED.length;

		for (let rev = 0; rev < 4; rev += 1) {
			a.socket.send(edit(rev, insertAtEnd(String(rev), length)));
			length += 1;
		}

		await a.heard(isEdited(4));

		const b = await open(room, admit("bob"));

		b.socket.send(JSON.stringify({ v: 1, t: "hello", docs: [{ at: at(1) }] }));
		await settled(b);

		const replayed = b.frames.filter((frame) => frame.t === "edited");

		expect(replayed.map((frame) => (frame.t === "edited" ? frame.at.rev : -1))).toEqual([2, 3, 4]);
		expect(replayed.map((frame) => (frame.t === "edited" ? frame.past : undefined))).toEqual([
			true,
			true,
			true,
		]);
		expect(b.frames.some((frame) => frame.t === "source")).toBe(false);
	});

	it("sends the whole source to a client past the ring", { timeout: 30_000 }, async () => {
		const room = await seeded();
		const a = await open(room, admit("ann"));
		let length = SEED.length;

		for (let rev = 0; rev < RING_SIZE + 1; rev += 1) {
			a.socket.send(edit(rev, insertAtEnd("x", length)));
			length += 1;
		}

		await a.heard(isEdited(RING_SIZE + 1), 15_000);

		const b = await open(room, admit("bob"));

		b.socket.send(JSON.stringify({ v: 1, t: "hello", docs: [{ at: at(0) }] }));

		expect(await b.heard((frame) => frame.t === "source", 15_000)).toEqual({
			v: 1,
			t: "source",
			at: at(RING_SIZE + 1),
			source: SEED + "x".repeat(RING_SIZE + 1),
		});
	});

	it("answers each document a hello names once, however many times it names it, and refuses a hello naming more than 200", async () => {
		const room = await seeded();
		const a = await open(room, admit("ann"));
		a.socket.send(edit(0, insertAtEnd("!", SEED.length)));
		await a.heard(isEdited(1));
		const answers = () => a.frames.filter((frame) => frame.t !== "peers" && noSentinel(frame));

		// Ahead of the room, it takes the whole source; behind it, the updates it missed.
		for (const [rev, answer] of [
			[5, { v: 1, t: "source", at: at(1), source: `${SEED}!` }],
			[
				0,
				{
					v: 1,
					t: "edited",
					at: at(1),
					changes: insertAtEnd("!", SEED.length),
					says: "why",
					by: "ann",
					client: a.admitted.client,
					past: true,
				},
			],
		] as const) {
			a.frames.length = 0;
			a.socket.send(naming(200, rev));
			// oxlint-disable-next-line no-await-in-loop -- each hello is answered before the next is sent, so each answer is read alone
			await settled(a);

			expect(answers()).toEqual([answer]);
		}

		// A thousand within the frame's limit, and more documents than one hello may name.
		const thousand = naming(1000, 0);
		expect(new TextEncoder().encode(thousand).length).toBeLessThan(MAX_FRAME_BYTES);
		a.frames.length = 0;
		a.socket.send(thousand);
		await settled(a);

		expect(answers()).toEqual([{ v: 1, t: "refused", reason: "invalid" }]);
	});

	it("leaves a seeded document alone when it is opened again", async () => {
		const room = await seeded();
		const a = await open(room, admit("ann"));

		a.socket.send(edit(0, insertAtEnd("!", SEED.length)));
		await a.heard(isEdited(1));
		await room.open([{ version: 1, block: 0, source: "other" }]);

		expect(await row(room)).toEqual([{ rev: 1, source: `${SEED}!` }]);
	});

	it("starts a new round on reset, and refuses the old version's edits as stale", async () => {
		const room = await seeded();
		const a = await open(room, admit("ann"));

		await room.reset(2, [{ block: 0, source: "c --> d" }]);

		expect(await a.heard((frame) => frame.t === "source")).toEqual({
			v: 1,
			t: "source",
			at: at(0, 2),
			source: "c --> d",
		});
		expect(await row(room, 1)).toEqual([]);
		expect(await row(room, 2)).toEqual([{ rev: 0, source: "c --> d" }]);

		a.socket.send(edit(0, insertAtEnd("!", SEED.length), 1));

		expect(await a.heard((frame) => frame.t === "refused")).toMatchObject({ reason: "stale" });
	});
});
