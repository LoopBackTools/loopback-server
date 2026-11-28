import type { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { MAX_FRAME_BYTES } from "../../src/core/domain/room.ts";
import { decodeClientFrame } from "../../src/core/domain/room-frames.ts";

const at = { block: 1, version: 2, rev: 3 };

const invalid = { t: "invalid" };

interface Body {
	readonly t: string;
	readonly [key: string]: Schema.Json | undefined;
}

const frame = (body: Body) => JSON.stringify({ v: 1, ...body });

const editSaying = (says: string) => frame({ t: "edit", at, changes: [], says });

const selectOf = (count: number) =>
	frame({ t: "select", at, targets: Array.from({ length: count }, () => ({ kind: "box", id: "a" })) });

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
		const text = frame({ t: "edit", at, changes: [], says: "x", pad: "a".repeat(MAX_FRAME_BYTES) });

		expect(new TextEncoder().encode(text).length).toBeGreaterThan(MAX_FRAME_BYTES);
		expect(decodeClientFrame(text)).toEqual(invalid);
	});

	it("is invalid at exactly one byte past the limit, and valid at the limit", () => {
		const base = frame({ t: "hello", docs: [], pad: "" });
		const pad = (size: number) => frame({ t: "hello", docs: [], pad: "a".repeat(size) });
		const room = MAX_FRAME_BYTES - new TextEncoder().encode(base).length;

		expect(decodeClientFrame(pad(room))).toMatchObject({ t: "hello" });
		expect(decodeClientFrame(pad(room + 1))).toEqual(invalid);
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
		expect(decodeClientFrame(frame({ t: "pointer", at, saying: "a".repeat(141) }))).toEqual(invalid);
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

	it("is invalid when a change starts at a negative offset", () => {
		const changes = [{ from: -1, to: 0, insert: "" }];

		expect(decodeClientFrame(frame({ t: "edit", at, changes, says: "x" }))).toEqual(invalid);
	});

	it("is invalid when a change starts at a fractional offset", () => {
		const changes = [{ from: 1.5, to: 2, insert: "" }];

		expect(decodeClientFrame(frame({ t: "edit", at, changes, says: "x" }))).toEqual(invalid);
	});
});
