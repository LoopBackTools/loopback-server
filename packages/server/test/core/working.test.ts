import type { Block, ReviewInput } from "@loopbacktools/contract";
import { runInDurableObject } from "cloudflare:test";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { roomName } from "../../src/core/space/rooms.ts";
import { EVENTS } from "../../src/log/events.ts";
import { eventsUpgrade } from "../../src/rpc/index.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { holdWorkspace, releaseWorkspace } from "./clock.ts";
import { HZ, listen } from "./room-helpers.ts";
import { personClientFor, personStub } from "./stores.ts";
import {
	facetsReached,
	failNextRoomCall,
	holdNextWorking,
	workingAsked,
	workingDecoded,
} from "./worker.ts";
import type { Room } from "./worker.ts";

/**
 * What people are editing in a review's diagrams, in its thread's room, before a reply carries it
 * (spec 5.7): the store reads it from the room while the room is live (`Space.workingOf`), and
 * read_ask tells the agent of it, and carries it as `working`. Every edit here is made as a person
 * makes one, on a room socket opened with a pass through the core's entry point.
 */

const ADA = { id: "ada" };

const run = Effect.runPromise;

const DAY = 24 * 60 * 60_000;

/** Board 1's source, as the agent sends it (spec 5.3). */
const BOARD = `${[
	"flowchart LR",
	'  stripe["Stripe<br>Outside"]',
	'  webhooks["webhooks<br>Worker"]',
	'  ledger[("LEDGER<br>D1 database")]',
	'  retries["RETRIES<br>Queue · 2s → 64s"]',
	'  retrier["retrier<br>Worker"]',
	'  dead_letters["DEAD_LETTERS<br>R2 bucket"]',
	"  stripe -->|POST| webhooks",
	"  webhooks -->|apply| ledger",
	"  webhooks -->|on failure| retries",
	"  retries --> retrier",
	"  retrier -.->|retry apply| ledger",
	"  retrier -->|after 6 attempts| dead_letters",
].join("\n")}\n`;

/** Where each of board 1's boxes is, as a person lays it out. */
const POSITIONS = [
	"  stripe: [0, 170]",
	"  webhooks: [250, 170]",
	"  ledger: [500, 0]",
	"  retries: [500, 170]",
	"  retrier: [750, 170]",
	"  dead_letters: [750, 350]",
];

/** A front matter holding `positions`, as the canvas writes one (spec 4.6). */
const front = (positions: ReadonlyArray<string>) =>
	["---", "positions:", ...positions, "---", ""].join("\n");

/** Board 1 with the box a person adds. */
const WITH_BOX = BOARD.replace(
	'R2 bucket"]\n',
	'R2 bucket"]\n  alert_on_call["Alert on-call<br>Slack #billing-ops"]\n',
);

const ARROW = "  dead_letters --> alert_on_call\n";

/** Board 1 as people edit it in its room, an edit at a time: laid out, a box, an arrow, its place. */
const STEPS = [
	`${front(POSITIONS)}${BOARD}`,
	`${front(POSITIONS)}${WITH_BOX}`,
	`${front(POSITIONS)}${WITH_BOX}${ARROW}`,
	`${front([...POSITIONS, "  alert_on_call: [500, 350]"])}${WITH_BOX}${ARROW}`,
] as const;

/** Board 1 edited, the 692-byte source of spec 5.4's golden. */
const EDITED = STEPS[3];

const diagram = (source: string, syntax: "mermaid" | "dot" = "mermaid"): Block => ({
	type: "diagram",
	syntax,
	source,
});

const SOURCE_A = "graph TD\n  a --> b\n";
const SOURCE_B = "graph LR\n  c --> d\n";

/** A review whose blocks 2 and 3 are diagrams, and block 1 is not. */
const REVIEWING: ReviewInput = {
	title: "The design",
	content: [{ type: "markdown", text: "Read this first." }, diagram(SOURCE_A), diagram(SOURCE_B)],
	project: "rooms",
};

/** Board 1, the review's only block. */
const BOARD_1: ReviewInput = {
	title: "Webhook retries: proposed architecture",
	content: [diagram(BOARD)],
	project: "billing-api",
};

/** A fresh workspace, ada's store as her own calls reach it, and her agent as the core is called. */
const fresh = () => {
	const space = crypto.randomUUID();

	return {
		space,
		ada: personClientFor(space, "ada"),
		stub: personStub(space, "ada"),
		agent: callerFor("ada", space),
	};
};

type Ada = ReturnType<typeof fresh>["ada"];

/** Ada's agent opens a review, following it as a task so no call waits on it. */
const review = async (ada: Ada, input: ReviewInput = REVIEWING) =>
	(await run(ada.open({ actor: ADA, kind: "review", input, client: "Claude Code", asTask: true })))
		.id;

/** Ada's own room socket on her thread, opened through the core's entry point and admitted. */
const enter = async (ada: Ada, askId: string) => {
	const ticket = await run(ada.roomTicket(askId, "Ada", HZ));

	const response = await core().fetch(
		eventsUpgrade(`${ticket.storeRef}.${ticket.secret}`, { Upgrade: "websocket" }),
	);

	const { webSocket } = response;

	if (webSocket === null) {
		throw new Error(`Not upgraded: ${response.status}`);
	}

	const opened = listen(webSocket);
	await opened.heard((frame) => frame.t === "admitted");

	return opened;
};

type Entered = Awaited<ReturnType<typeof enter>>;

/**
 * Replaces the whole of a document's source `from` with `to`, as an edit at revision `rev`, and
 * waits for the room to order it, at `rev + 1`.
 */
const edit = async (
	socket: Entered,
	block: number,
	rev: number,
	from: string,
	to: string,
	version = 1,
) => {
	socket.socket.send(
		JSON.stringify({
			v: 1,
			t: "edit",
			at: { version, block, rev },
			changes: [{ from: 0, to: from.length, insert: to }],
			says: "an edit",
		}),
	);

	await socket.heard(
		(frame) =>
			frame.t === "edited" &&
			frame.at.version === version &&
			frame.at.block === block &&
			frame.at.rev === rev + 1,
	);
};

/**
 * What ada's store answers of what people are editing in the thread's room, read at `version`, as
 * read_ask reads it at the version it read the review at.
 */
const workingIn = (ada: Ada, askId: string, version = 1) => run(ada.workingOf(askId, version));

/** Whether ada's thread's room is live, as her store's flag on it says. */
const liveIn = (stub: ReturnType<typeof personStub>, askId: string) =>
	runInDurableObject(
		stub,
		(_object, state) =>
			state.storage.sql
				.exec<{ live: number }>("SELECT room_live AS live FROM asks WHERE id = ?", askId)
				.one().live,
	);

/** The thread's room, as its owner's store reaches it: a facet of the store. */
const roomIn = (state: DurableObjectState, askId: string) =>
	state.facets.get<Room>(roomName(askId), () => ({ class: state.exports.Room }));

/** What read_ask answers the agent, read in full. */
const readBy = async (agent: ReturnType<typeof fresh>["agent"], askId: string) => {
	const read = await core().readAsk(agent, { askId });

	if (read.outcome !== "read") {
		throw new Error(JSON.stringify(read));
	}

	return read;
};

/**
 * Ada asks back on round 1 of her review with the diagrams she sends, as she would from the room,
 * and her agent answers, so it is her move again on the same round.
 */
const askBack = async (
	ada: Ada,
	askId: string,
	diagrams: ReadonlyArray<{ readonly block: number; readonly source: string }>,
) => {
	await run(
		ada.reply(
			askId,
			{ outcome: "follow_up", version: 1, question: "Is this right?", diagrams: [...diagrams] },
			ADA,
		),
	);
	await run(ada.update({ askId, message: "Yes, as it stands." }));
};

/** What the warning a store writes as a room call fails holds. */
interface UnmovedLine {
	readonly event?: string;
	readonly message?: string;
	readonly "loopback.ask.id"?: string;
}

/** The warnings of a room call that failed the store wrote while `during` ran, on `askId`. */
const unmovedWhile = async (askId: string, during: () => Promise<void>) => {
	const warned = vi.spyOn(console, "warn");

	try {
		await during();

		return warned.mock.calls
			.map(([line]) => {
				const written: UnmovedLine | undefined = line;

				return written;
			})
			.filter((line) => line?.event === EVENTS.roomUnmoved && line["loopback.ask.id"] === askId);
	} finally {
		warned.mockRestore();
	}
};

describe("what people are editing in a review's room, as its store reads it", () => {
	it("answers each diagram whose source the room holds edited, in block order, at its revision", async () => {
		const { ada, stub } = fresh();
		const askId = await review(ada);
		const socket = await enter(ada, askId);
		const b = `${SOURCE_B}  d --> e\n`;
		const a = `${SOURCE_A}  b --> c\n`;

		await edit(socket, 3, 0, SOURCE_B, b);
		await edit(socket, 2, 0, SOURCE_A, `${SOURCE_A}  b\n`);
		await edit(socket, 2, 1, `${SOURCE_A}  b\n`, a);

		expect(await workingIn(ada, askId)).toEqual([
			{ block: 2, rev: 2, source: a, from: SOURCE_A },
			{ block: 3, rev: 1, source: b, from: SOURCE_B },
		]);
		expect(await liveIn(stub, askId)).toBe(1);
		socket.socket.close();
	});

	it("answers none while the thread has no room, and neither makes one nor marks one live", async () => {
		const { ada, stub } = fresh();
		const askId = await review(ada);

		expect(await workingIn(ada, askId)).toEqual([]);
		expect(facetsReached).not.toContain(roomName(askId));
		expect(await liveIn(stub, askId)).toBe(0);
	});

	it("answers none while no source differs from the version's: one edited and edited back is left out", async () => {
		const { ada } = fresh();
		const askId = await review(ada);
		const socket = await enter(ada, askId);

		expect(await workingIn(ada, askId)).toEqual([]);

		await edit(socket, 2, 0, SOURCE_A, `${SOURCE_A}  x\n`);
		await edit(socket, 2, 1, `${SOURCE_A}  x\n`, SOURCE_A);

		expect(await workingIn(ada, askId)).toEqual([]);
		socket.socket.close();
	});

	it("answers none once the review is closed, though its room is still owed its finish", async () => {
		const { space, ada, stub } = fresh();
		// The store's alarm, which pays the finish owed, runs only as the test runs it.
		holdWorkspace(space, Date.now() + DAY);

		try {
			const askId = await review(ada);
			const socket = await enter(ada, askId);
			await edit(socket, 2, 0, SOURCE_A, `${SOURCE_A}  b --> c\n`);
			failNextRoomCall("finish", "remove");

			await run(ada.close(askId, "Not needed now."));

			expect(await liveIn(stub, askId)).toBeGreaterThanOrEqual(1);
			expect(await workingIn(ada, askId)).toEqual([]);
		} finally {
			releaseWorkspace(space);
		}
	});

	it("leaves out what the room holds of another version than the review's, as when it missed the new round", async () => {
		const { ada } = fresh();
		const askId = await review(ada);
		const socket = await enter(ada, askId);
		await edit(socket, 2, 0, SOURCE_A, `${SOURCE_A}  b --> c\n`);
		failNextRoomCall("reset");

		// The next round shows the same diagrams, so only the version tells the room's edit apart.
		await run(
			ada.update({
				askId,
				content: [{ type: "markdown", text: "Read this, round 2." }, ...REVIEWING.content.slice(1)],
			}),
		);
		expect((await run(ada.get(askId))).version).toBe(2);

		expect(await workingIn(ada, askId, 2)).toEqual([]);
		// Nor does a read at round 1, which is over, though the room still holds its edit.
		expect(await workingIn(ada, askId, 1)).toEqual([]);
		socket.socket.close();
	});

	it("answers what the room holds at the version it is read at, against that version's blocks, as when the next round lands between read_ask's two reads", async () => {
		const { ada } = fresh();
		const askId = await review(ada);
		const socket = await enter(ada, askId);
		await edit(socket, 2, 0, SOURCE_A, `${SOURCE_A}  b --> c\n`);

		// Round 2 changes block 2, and its room starts afresh from it. Edited back to round 1's
		// source there, block 2 differs from round 2's alone.
		const next = "graph TD\n  a --> c\n";

		await run(
			ada.update({
				askId,
				content: [
					{ type: "markdown", text: "Read this, round 2." },
					diagram(next),
					diagram(SOURCE_B),
				],
			}),
		);

		await edit(socket, 2, 0, next, SOURCE_A, 2);

		expect(await workingIn(ada, askId, 1)).toEqual([]);
		expect(await workingIn(ada, askId, 2)).toEqual([
			{ block: 2, rev: 1, source: SOURCE_A, from: next },
		]);
		socket.socket.close();
	});

	it("leaves out a document for a block that is no Mermaid diagram of the version, and never throws on one", async () => {
		const { ada, stub } = fresh();

		const askId = await review(ada, {
			...REVIEWING,
			content: [...REVIEWING.content, diagram("digraph { a -> b }", "dot")],
		});

		const socket = await enter(ada, askId);

		// Documents for the markdown block and for a block the version doesn't have, as a room could
		// hold them.
		await runInDurableObject(stub, (_object, state) =>
			roomIn(state, askId).open([
				{ version: 1, block: 1, source: "Read this first." },
				{ version: 1, block: 9, source: "graph TD\n  z\n" },
			]),
		);

		await edit(socket, 1, 0, "Read this first.", "Read this first, edited.");
		await edit(socket, 9, 0, "graph TD\n  z\n", "graph TD\n  y\n");
		await edit(socket, 4, 0, "digraph { a -> b }", "digraph { a -> c }");
		await edit(socket, 2, 0, SOURCE_A, `${SOURCE_A}  b --> c\n`);

		expect(await workingIn(ada, askId)).toEqual([
			{ block: 2, rev: 1, source: `${SOURCE_A}  b --> c\n`, from: SOURCE_A },
		]);
		socket.socket.close();
	});

	it("leaves out a document the room holds at revision 0, the agent's own text", async () => {
		const { ada, stub } = fresh();
		const askId = await review(ada);
		const socket = await enter(ada, askId);

		// A round seeded with another source than the version's, which only an edit would make.
		await runInDurableObject(stub, (_object, state) =>
			roomIn(state, askId).reset(1, [{ block: 2, source: "graph TD\n  z\n" }]),
		);

		expect(await workingIn(ada, askId)).toEqual([]);
		socket.socket.close();
	});

	it("leaves out a diagram people emptied in the room, as no working source is empty", async () => {
		const { ada } = fresh();
		const askId = await review(ada);
		const socket = await enter(ada, askId);
		await edit(socket, 2, 0, SOURCE_A, "");
		await edit(socket, 3, 0, SOURCE_B, `${SOURCE_B}  d --> e\n`);

		expect(await workingIn(ada, askId)).toEqual([
			{ block: 3, rev: 1, source: `${SOURCE_B}  d --> e\n`, from: SOURCE_B },
		]);
		socket.socket.close();
	});

	it("compares each diagram with what they last sent of it on the version, on a question back, else with the version's", async () => {
		const { ada } = fresh();
		const askId = await review(ada);
		const socket = await enter(ada, askId);
		const a1 = `${SOURCE_A}  b --> c\n`;
		const a2 = `${a1}  c --> d\n`;
		const b1 = `${SOURCE_B}  d --> e\n`;

		await edit(socket, 2, 0, SOURCE_A, a1);
		await edit(socket, 3, 0, SOURCE_B, b1);
		await askBack(ada, askId, [
			{ block: 2, source: a1 },
			{ block: 3, source: b1 },
		]);

		expect(await workingIn(ada, askId)).toEqual([]);

		// Block 2 edited again and sent alone: block 3 is still what the first one sent.
		await edit(socket, 2, 1, a1, a2);
		await askBack(ada, askId, [{ block: 2, source: a2 }]);

		expect(await workingIn(ada, askId)).toEqual([]);

		// Edited back to the version's source, block 3 differs from what they sent of it.
		await edit(socket, 3, 1, b1, SOURCE_B);

		expect(await workingIn(ada, askId)).toEqual([{ block: 3, rev: 2, source: SOURCE_B, from: b1 }]);
		socket.socket.close();
	});

	it("reads round 2 against round 2's blocks, not against what was sent on round 1", async () => {
		const { ada } = fresh();
		const askId = await review(ada);
		const socket = await enter(ada, askId);
		const a1 = `${SOURCE_A}  b --> c\n`;

		await edit(socket, 2, 0, SOURCE_A, a1);
		await askBack(ada, askId, [{ block: 2, source: a1 }]);

		// Round 2 keeps block 2 as the agent had it, and Ada makes the same edit again on round 2.
		await run(
			ada.update({
				askId,
				content: [
					{ type: "markdown", text: "Read this, round 2." },
					diagram(SOURCE_A),
					diagram(SOURCE_B),
				],
			}),
		);
		expect((await run(ada.get(askId))).version).toBe(2);

		await edit(socket, 2, 0, SOURCE_A, a1, 2);

		expect(await workingIn(ada, askId, 2)).toEqual([
			{ block: 2, rev: 1, source: a1, from: SOURCE_A },
		]);
		socket.socket.close();
	});

	it("counts a verdict on the version as sent, when the agent answers it without a new round", async () => {
		const { ada, agent } = fresh();
		const askId = await review(ada);
		const socket = await enter(ada, askId);
		const a1 = `${SOURCE_A}  b --> c\n`;

		await edit(socket, 2, 0, SOURCE_A, a1);
		await run(
			ada.reply(
				askId,
				{ outcome: "changes_requested", version: 1, diagrams: [{ block: 2, source: a1 }] },
				ADA,
			),
		);

		// The agent answers in words alone, which leaves round 1 on her move.
		await run(ada.update({ askId, message: "Which arrow did you mean?" }));

		const now = await run(ada.get(askId));
		expect([now.version, now.status]).toEqual([1, "awaiting_human"]);

		expect(await workingIn(ada, askId, 1)).toEqual([]);
		expect((await readBy(agent, askId)).message).not.toContain("Being edited now");
		socket.socket.close();
	});

	it("answers none, and logs the room call that failed, when the room can't say what it holds", async () => {
		const { ada } = fresh();
		const askId = await review(ada);
		const socket = await enter(ada, askId);
		await edit(socket, 2, 0, SOURCE_A, `${SOURCE_A}  b --> c\n`);
		let answered: unknown;

		const warned = await unmovedWhile(askId, async () => {
			failNextRoomCall("documents");
			answered = await workingIn(ada, askId);
		});

		expect(answered).toEqual([]);
		expect(warned).toEqual([
			expect.objectContaining({
				message: "A thread's room couldn't say what people are editing in it",
			}),
		]);
		socket.socket.close();
	});
});

describe("read_ask while people edit a review's diagrams", () => {
	it("tells board 1 with its two edits at rev 4 as spec 5.7 gives it, and carries the source as working", async () => {
		const { ada, agent } = fresh();
		const askId = await review(ada, BOARD_1);
		const socket = await enter(ada, askId);
		expect(new TextEncoder().encode(EDITED).length).toBe(692);

		await edit(socket, 1, 0, BOARD, STEPS[0]);
		await edit(socket, 1, 1, STEPS[0], STEPS[1]);
		await edit(socket, 1, 2, STEPS[1], STEPS[2]);
		await edit(socket, 1, 3, STEPS[2], STEPS[3]);

		const read = await readBy(agent, askId);

		expect(read.working).toEqual([{ block: 1, rev: 4, source: EDITED }]);
		expect(
			read.message.endsWith(
				[
					"",
					"",
					"Being edited now, not sent yet: diagram 1 at rev 4, 2 edits:",
					"```diff",
					"@@ line 18 @@",
					'+  alert_on_call["Alert on-call<br>Slack #billing-ops"]',
					"@@ line 25 @@",
					"+  dead_letters --> alert_on_call",
					"```",
					"Diagram 1 as it is now, with where each box is under positions:",
					`\`\`\`mermaid\n${EDITED.trimEnd()}\n\`\`\``,
					"Their reply carries the diagram as they send it.",
				].join("\n"),
			),
		).toBe(true);
		socket.socket.close();
	});

	it("tells the review's one diagram, only laid out in the room, as the diagram laid out only", async () => {
		const { ada, agent } = fresh();
		const askId = await review(ada, BOARD_1);
		const socket = await enter(ada, askId);
		await edit(socket, 1, 0, BOARD, STEPS[0]);

		const read = await readBy(agent, askId);

		expect(read.working).toEqual([{ block: 1, rev: 1, source: STEPS[0] }]);
		expect(
			read.message.endsWith(
				[
					"",
					"",
					"Being edited now, not sent yet: the diagram at rev 1, laid out only. Nothing it says changed.",
					"The diagram as it is now, with where each box is under positions:",
					`\`\`\`mermaid\n${STEPS[0].trimEnd()}\n\`\`\``,
					"Their reply carries the diagram as they send it.",
				].join("\n"),
			),
		).toBe(true);
		socket.socket.close();
	});

	it("leaves out the edits they sent on a question back the agent answered, and counts only those made since", async () => {
		const { ada, agent } = fresh();
		const askId = await review(ada, BOARD_1);
		const socket = await enter(ada, askId);

		await edit(socket, 1, 0, BOARD, STEPS[0]);
		await edit(socket, 1, 1, STEPS[0], STEPS[1]);
		await edit(socket, 1, 2, STEPS[1], STEPS[2]);
		await edit(socket, 1, 3, STEPS[2], STEPS[3]);
		await askBack(ada, askId, [{ block: 1, source: EDITED }]);

		const answered = await readBy(agent, askId);

		expect(answered.message).toContain("They asked back on round 1, with 2 edits: Is this right?");
		expect(answered.message).not.toContain("Being edited now");
		expect("working" in answered).toBe(false);

		const third = EDITED.replace("Slack #billing-ops", "PagerDuty");
		await edit(socket, 1, 4, EDITED, third);

		const read = await readBy(agent, askId);

		expect(read.working).toEqual([{ block: 1, rev: 5, source: third }]);
		expect(
			read.message.endsWith(
				[
					"",
					"",
					"Being edited now, not sent yet: diagram 1 at rev 5, 1 edit:",
					"```diff",
					"@@ line 18 @@",
					'-  alert_on_call["Alert on-call<br>Slack #billing-ops"]',
					'+  alert_on_call["Alert on-call<br>PagerDuty"]',
					"```",
					"Diagram 1 as it is now, with where each box is under positions:",
					`\`\`\`mermaid\n${third.trimEnd()}\n\`\`\``,
					"Their reply carries the diagram as they send it.",
				].join("\n"),
			),
		).toBe(true);
		socket.socket.close();
	});

	it("diffs what people are editing from what the store compared it with, as when a question back lands between read_ask's two reads", async () => {
		const { ada, agent } = fresh();
		const askId = await review(ada, BOARD_1);
		const socket = await enter(ada, askId);
		const third = EDITED.replace("Slack #billing-ops", "PagerDuty");

		await edit(socket, 1, 0, BOARD, STEPS[0]);
		await edit(socket, 1, 1, STEPS[0], STEPS[1]);
		await edit(socket, 1, 2, STEPS[1], STEPS[2]);
		await edit(socket, 1, 3, STEPS[2], STEPS[3]);
		await edit(socket, 1, 4, EDITED, third);

		// read_ask has read the review, nothing sent on it yet, when Ada asks back with board 1 as it
		// stood before the last edit; only then does the store read the thread and the room.
		const hold = holdNextWorking();
		const reading = readBy(agent, askId);
		await hold.reached;

		await run(
			ada.reply(
				askId,
				{
					outcome: "follow_up",
					version: 1,
					question: "Is this right?",
					diagrams: [{ block: 1, source: EDITED }],
				},
				ADA,
			),
		);
		hold.release();

		const read = await reading;

		expect(read.message).not.toContain("They asked back");
		expect(read.working).toEqual([{ block: 1, rev: 5, source: third }]);
		expect(
			read.message.endsWith(
				[
					"",
					"",
					"Being edited now, not sent yet: diagram 1 at rev 5, 1 edit:",
					"```diff",
					"@@ line 18 @@",
					'-  alert_on_call["Alert on-call<br>Slack #billing-ops"]',
					'+  alert_on_call["Alert on-call<br>PagerDuty"]',
					"```",
					"Diagram 1 as it is now, with where each box is under positions:",
					`\`\`\`mermaid\n${third.trimEnd()}\n\`\`\``,
					"Their reply carries the diagram as they send it.",
				].join("\n"),
			),
		).toBe(true);
		socket.socket.close();
	});

	it("answers in full without working when the room can't say what it holds", async () => {
		const { ada, agent } = fresh();
		const askId = await review(ada, BOARD_1);
		const socket = await enter(ada, askId);
		await edit(socket, 1, 0, BOARD, STEPS[0]);
		const told = (await readBy(agent, askId)).message;
		failNextRoomCall("documents");

		const read = await readBy(agent, askId);

		expect("working" in read).toBe(false);
		expect(read.message).toBe(told.slice(0, told.indexOf("\n\nBeing edited now")));
		expect(read.message.endsWith(`\`\`\`mermaid\n${BOARD.trimEnd()}\n\`\`\``)).toBe(true);
		socket.socket.close();
	});

	it("never decodes the review for what people are editing while its room isn't live", async () => {
		const { ada, agent } = fresh();
		const askId = await review(ada, BOARD_1);

		await readBy(agent, askId);

		expect(workingAsked).toContain(askId);
		expect(workingDecoded).not.toContain(askId);

		// Once its room is live, the read decodes the review to read the room against it.
		const socket = await enter(ada, askId);
		await readBy(agent, askId);

		expect(workingDecoded).toContain(askId);
		socket.socket.close();
	});

	it("tells an open update's diagram as people edit it, as a review's", async () => {
		const { ada, agent } = fresh();

		const update = (
			await run(
				ada.open({
					actor: ADA,
					kind: "update",
					input: { title: "Where it stands", content: [diagram(SOURCE_B)], project: "rooms" },
				}),
			)
		).id;

		const socket = await enter(ada, update);
		await edit(socket, 1, 0, SOURCE_B, `${SOURCE_B}  d --> e\n`);

		const read = await readBy(agent, update);
		expect(read.working).toEqual([{ block: 1, rev: 1, source: `${SOURCE_B}  d --> e\n` }]);
		expect(read.message).toContain("Being edited now, not sent yet: diagram 1 at rev 1, 1 edit:");
		socket.socket.close();
	});

	it("asks the store only of a review that shows a diagram, on the person's move", async () => {
		const { ada, agent } = fresh();

		const asked = async (askId: string) => {
			workingAsked.length = 0;
			const read = await readBy(agent, askId);

			return { asked: workingAsked.includes(askId), working: "working" in read };
		};

		const editing = await review(ada);
		const socket = await enter(ada, editing);
		await edit(socket, 2, 0, SOURCE_A, `${SOURCE_A}  b --> c\n`);
		expect(await asked(editing)).toEqual({ asked: true, working: true });

		// Asked back on, it is the agent's move: the edit stands in the room, and isn't asked for.
		await run(ada.reply(editing, { outcome: "follow_up", version: 1, question: "Why two?" }, ADA));
		expect(await asked(editing)).toEqual({ asked: false, working: false });

		await run(ada.close(editing, "Not needed now."));
		expect(await asked(editing)).toEqual({ asked: false, working: false });
		socket.socket.close();

		const prose = await review(ada, {
			...REVIEWING,
			content: [{ type: "markdown", text: "Prose." }],
		});

		expect(await asked(prose)).toEqual({ asked: false, working: false });

		const update = (
			await run(
				ada.open({
					actor: ADA,
					kind: "update",
					input: { title: "Where it stands", content: [diagram(SOURCE_B)], project: "rooms" },
				}),
			)
		).id;

		const onUpdate = await enter(ada, update);
		await edit(onUpdate, 1, 0, SOURCE_B, `${SOURCE_B}  d --> e\n`);
		// An open update's diagrams are edited in its room as a review's are.
		expect(await asked(update)).toEqual({ asked: true, working: true });
		onUpdate.socket.close();

		const question = (
			await run(
				ada.open({
					actor: ADA,
					kind: "question",
					input: { questions: [{ question: "Which store?" }], project: "rooms" },
					asTask: true,
				}),
			)
		).id;

		expect(await asked(question)).toEqual({ asked: false, working: false });
	});
});
