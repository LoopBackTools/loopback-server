import type { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { decodeClientFrame, decodeServerFrame, MAX_FRAME_BYTES } from "../src/room.ts";

const at = { block: 1, version: 2, rev: 3 };

const invalid = { t: "invalid" };

interface Body {
	readonly t: string;
	readonly [key: string]: Schema.Json | undefined;
}

const frame = (body: Body) => JSON.stringify({ v: 1, ...body });

/** What a pointer or a selection is on, of a kind the room may or may not know. */
interface TargetBody {
	readonly kind: string;
	readonly [key: string]: Schema.Json;
}

const editSaying = (says: string) => frame({ t: "edit", at, changes: [], says });

/**
 * An edit whose one change inserts `insert`, which the schema names, so it pads a frame to any
 * size.
 */
const editInserting = (insert: string) =>
	frame({ t: "edit", at, changes: [{ from: 0, to: 0, insert }], says: "x" });

const selectOf = (count: number) =>
	frame({
		t: "select",
		at,
		targets: Array.from({ length: count }, () => ({ kind: "box", id: "a" })),
	});

const helloOf = (count: number) =>
	frame({ t: "hello", docs: Array.from({ length: count }, () => ({ at })) });

/** A pointer over `target`, halfway across it and a quarter down. */
const pointerOver = (target: TargetBody) =>
	frame({ t: "pointer", at, over: { target, x: 0.5, y: 0.25 } });

/** A selection of `target` alone, with `caret` if given, as the room decodes it. */
const selectingOnly = (target: TargetBody, caret?: number) =>
	decodeClientFrame(frame({ t: "select", at, targets: [target], caret }));

/** `count` emoji, each two UTF-16 units. */
const emoji = (count: number) => "\u{1F600}".repeat(count);

const pointerSaying = (saying: string) => frame({ t: "pointer", at, saying });

describe("decodeClientFrame", () => {
	it("decodes a hello with its documents", () => {
		expect(decodeClientFrame(frame({ t: "hello", docs: [{ at }] }))).toEqual({
			v: 1,
			t: "hello",
			docs: [{ at }],
		});
	});

	it("decodes a pointer with a position, a target, a drag and a saying", () => {
		const body = {
			t: "pointer",
			at,
			x: 10,
			y: 20.5,
			over: { target: { kind: "arrow", from: "a", to: "b", nth: 0 }, x: 0.5, y: 0.25 },
			dragging: true,
			saying: "PagerDuty, not Slack?",
		};

		expect(decodeClientFrame(frame(body))).toEqual({ v: 1, ...body });
	});

	it("decodes a pointer that has gone", () => {
		expect(decodeClientFrame(frame({ t: "pointer", at, gone: true }))).toEqual({
			v: 1,
			t: "pointer",
			at,
			gone: true,
		});
	});

	it("decodes a select with every kind of target and a caret", () => {
		const targets = [
			{ kind: "box", id: "a" },
			{ kind: "group", id: "g" },
			{ kind: "arrow", from: "a", to: "b", nth: 1 },
			{ kind: "column", id: "c" },
			{ kind: "row", nth: 2 },
			{ kind: "task", id: "t" },
			{ kind: "cell", row: 1, column: "B" },
			{ kind: "lines", start: 3, end: 4 },
		];

		const body = { t: "select", at, targets, caret: 7 };

		expect(decodeClientFrame(frame(body))).toEqual({ v: 1, ...body });
	});

	it("decodes an edit with its changes", () => {
		const body = {
			t: "edit",
			at,
			changes: [{ from: 0, to: 2, insert: "hi" }],
			says: "Sam renamed a box",
		};

		expect(decodeClientFrame(frame(body))).toEqual({ v: 1, ...body });
	});

	it("is invalid past the frame limit", () => {
		const text = editInserting("a".repeat(MAX_FRAME_BYTES));

		expect(new TextEncoder().encode(text).length).toBeGreaterThan(MAX_FRAME_BYTES);
		expect(decodeClientFrame(text)).toEqual(invalid);
	});

	it("is invalid at exactly one byte past the limit, and valid at the limit", () => {
		const room = MAX_FRAME_BYTES - new TextEncoder().encode(editInserting("")).length;

		expect(decodeClientFrame(editInserting("a".repeat(room)))).toMatchObject({ t: "edit" });
		expect(decodeClientFrame(editInserting("a".repeat(room + 1)))).toEqual(invalid);
	});

	it("is invalid when it is not JSON", () => {
		expect(decodeClientFrame("{nope")).toEqual(invalid);
	});

	it("is invalid with the wrong version", () => {
		expect(decodeClientFrame(JSON.stringify({ v: 2, t: "hello", docs: [] }))).toEqual(invalid);
	});

	it("is invalid with an unknown type", () => {
		expect(decodeClientFrame(frame({ t: "dance" }))).toEqual(invalid);
	});

	it("is invalid when saying is over 140", () => {
		expect(decodeClientFrame(frame({ t: "pointer", at, saying: "a".repeat(141) }))).toEqual(
			invalid,
		);
		expect(decodeClientFrame(frame({ t: "pointer", at, saying: "a".repeat(140) }))).toMatchObject({
			t: "pointer",
		});
	});

	it("is invalid when says is over 140", () => {
		expect(decodeClientFrame(editSaying("a".repeat(141)))).toEqual(invalid);
		expect(decodeClientFrame(editSaying("a".repeat(140)))).toMatchObject({ t: "edit" });
	});

	it("is invalid with more than 200 targets", () => {
		expect(decodeClientFrame(selectOf(201))).toEqual(invalid);
		expect(decodeClientFrame(selectOf(200))).toMatchObject({ t: "select" });
	});

	it("is invalid as a hello naming more than 200 documents", () => {
		expect(decodeClientFrame(helloOf(201))).toEqual(invalid);
		expect(decodeClientFrame(helloOf(200))).toMatchObject({ t: "hello" });
	});

	it("is invalid when a change starts at a negative offset", () => {
		const changes = [{ from: -1, to: 0, insert: "" }];

		expect(decodeClientFrame(frame({ t: "edit", at, changes, says: "x" }))).toEqual(invalid);
	});

	it("is invalid when a change starts at a fractional offset", () => {
		const changes = [{ from: 1.5, to: 2, insert: "" }];

		expect(decodeClientFrame(frame({ t: "edit", at, changes, says: "x" }))).toEqual(invalid);
	});

	it("is invalid when a pointer is over a target of a kind it doesn't know", () => {
		expect(decodeClientFrame(pointerOver({ kind: "box", id: "a" }))).toMatchObject({
			t: "pointer",
		});
		expect(decodeClientFrame(pointerOver({ kind: "blob", id: "a" }))).toEqual(invalid);
	});

	it("is invalid when a target's nth, or a selection's caret, is negative or fractional", () => {
		expect(selectingOnly({ kind: "arrow", from: "a", to: "b", nth: 0 }, 0)).toMatchObject({
			t: "select",
		});

		for (const nth of [-1, 1.5]) {
			expect(selectingOnly({ kind: "arrow", from: "a", to: "b", nth })).toEqual(invalid);
			expect(selectingOnly({ kind: "row", nth })).toEqual(invalid);
			expect(selectingOnly({ kind: "row", nth: 1 }, nth)).toEqual(invalid);
		}
	});

	it("is invalid when a pointer's position is past what a number holds, as 1e999 parses to Infinity", () => {
		const text = `{"v":1,"t":"pointer","at":${JSON.stringify(at)},"x":1e999,"y":1}`;

		expect(JSON.parse(text)).toMatchObject({ x: Infinity });
		expect(decodeClientFrame(text)).toEqual(invalid);
		expect(decodeClientFrame(text.replace("1e999", "1e99"))).toMatchObject({ x: 1e99 });
	});

	it("counts what a pointer says, and what an edit says, in UTF-16 units: 70 emoji are 140, and 140 accented letters are too", () => {
		expect(emoji(70)).toHaveLength(140);
		expect(decodeClientFrame(pointerSaying(emoji(70)))).toMatchObject({ t: "pointer" });
		expect(decodeClientFrame(pointerSaying(emoji(71)))).toEqual(invalid);
		expect(decodeClientFrame(editSaying(emoji(70)))).toMatchObject({ t: "edit" });
		expect(decodeClientFrame(editSaying(emoji(71)))).toEqual(invalid);
		expect(decodeClientFrame(pointerSaying("\u00E9".repeat(140)))).toMatchObject({ t: "pointer" });
		expect(decodeClientFrame(editSaying("\u00E9".repeat(140)))).toMatchObject({ t: "edit" });
	});

	it("keeps only the fields each frame names, at every depth, so nothing a client adds is relayed", () => {
		const extra = { pad: "added" };
		const atAdded = { ...at, ...extra };

		const sent = [
			{ t: "hello", docs: [{ at: atAdded, ...extra }], ...extra },
			{
				t: "pointer",
				at: atAdded,
				x: 1,
				over: { target: { kind: "box", id: "a", ...extra }, x: 0.5, y: 0.5, ...extra },
				...extra,
			},
			{ t: "pointer", at: atAdded, gone: true, ...extra },
			{ t: "select", at: atAdded, targets: [{ kind: "row", nth: 1, ...extra }], ...extra },
			{
				t: "edit",
				at: atAdded,
				changes: [{ from: 0, to: 0, insert: "x", ...extra }],
				says: "x",
				...extra,
			},
		];

		expect(sent.map((body) => decodeClientFrame(frame(body)))).toStrictEqual([
			{ v: 1, t: "hello", docs: [{ at }] },
			{
				v: 1,
				t: "pointer",
				at,
				x: 1,
				over: { target: { kind: "box", id: "a" }, x: 0.5, y: 0.5 },
			},
			{ v: 1, t: "pointer", at, gone: true },
			{ v: 1, t: "select", at, targets: [{ kind: "row", nth: 1 }] },
			{ v: 1, t: "edit", at, changes: [{ from: 0, to: 0, insert: "x" }], says: "x" },
		]);
	});
});

const peer = { id: "sam", name: "Sam", kind: "person", tone: 2, canEdit: true, clients: ["c1"] };

describe("decodeServerFrame", () => {
	it("decodes an admission and who is in the room", () => {
		const admitted = { t: "admitted", client: "c1", you: "sam", peers: [peer] };

		expect(decodeServerFrame(frame(admitted))).toEqual({ v: 1, ...admitted });
		expect(decodeServerFrame(frame({ t: "peers", peers: [peer] }))).toEqual({
			v: 1,
			t: "peers",
			peers: [peer],
		});
	});

	it("decodes an admission with the rate its socket's pointers and selections are held to, and one without", () => {
		const admitted = { t: "admitted", client: "c1", you: "sam", peers: [peer], hz: 20 };

		expect(decodeServerFrame(frame(admitted))).toEqual({ v: 1, ...admitted });
		expect(decodeServerFrame(frame({ ...admitted, hz: undefined }))).toEqual({
			v: 1,
			t: "admitted",
			client: "c1",
			you: "sam",
			peers: [peer],
		});
		expect(decodeServerFrame(frame({ ...admitted, hz: 0 }))).toBeUndefined();
		expect(decodeServerFrame(frame({ ...admitted, hz: -1 }))).toBeUndefined();
		expect(decodeServerFrame(frame({ ...admitted, hz: "fast" }))).toBeUndefined();
	});

	it("decodes a pointer, one that has gone and a selection, each with who sent it", () => {
		const pointer = {
			t: "pointer",
			at,
			x: 1,
			over: { target: { kind: "box", id: "a" }, x: 0.5, y: 0.5 },
			saying: "here",
			by: "sam",
			client: "c1",
		};

		const gone = { t: "pointer", at, gone: true, by: "sam", client: "c1" };
		const select = { t: "select", at, targets: [{ kind: "row", nth: 1 }], by: "sam", client: "c1" };

		expect(decodeServerFrame(frame(pointer))).toEqual({ v: 1, ...pointer });
		expect(decodeServerFrame(frame(gone))).toEqual({ v: 1, ...gone });
		expect(decodeServerFrame(frame(select))).toEqual({ v: 1, ...select });
	});

	it("decodes an edit, a source and a refusal", () => {
		const changes = [{ from: 0, to: 1, insert: "b" }];
		const edited = { t: "edited", at, changes, says: "Sam renamed a box", by: "sam", client: "c1" };
		const source = { t: "source", at, source: "flowchart LR" };
		const refused = { t: "refused", at, reason: "behind", rev: 4 };

		expect(decodeServerFrame(frame(edited))).toEqual({ v: 1, ...edited });
		expect(decodeServerFrame(frame({ ...edited, past: true }))).toEqual({
			v: 1,
			...edited,
			past: true,
		});
		expect(decodeServerFrame(frame({ ...edited, past: false }))).toBeUndefined();
		expect(decodeServerFrame(frame(source))).toEqual({ v: 1, ...source });
		expect(decodeServerFrame(frame(refused))).toEqual({ v: 1, ...refused });
		expect(decodeServerFrame(frame({ t: "refused", reason: "invalid" }))).toEqual({
			v: 1,
			t: "refused",
			reason: "invalid",
		});
	});

	it("is none when it is not JSON, of another version, of a type it doesn't know, or not the frame its type says", () => {
		expect(decodeServerFrame("{nope")).toBeUndefined();
		expect(decodeServerFrame(JSON.stringify({ v: 2, t: "peers", peers: [] }))).toBeUndefined();
		expect(decodeServerFrame(frame({ t: "dance" }))).toBeUndefined();
		expect(decodeServerFrame(frame({ t: "admitted", client: "c1", peers: [] }))).toBeUndefined();
		expect(
			decodeServerFrame(frame({ t: "peers", peers: [{ ...peer, kind: "robot" }] })),
		).toBeUndefined();
		expect(decodeServerFrame(frame({ t: "pointer", at, x: 1, by: "sam" }))).toBeUndefined();
		expect(decodeServerFrame(frame({ t: "refused", reason: "bored" }))).toBeUndefined();
	});
});
