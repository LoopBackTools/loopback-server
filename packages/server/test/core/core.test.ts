import type { QuestionInput, Reply } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { describe, expect, it } from "vitest";
import { eventsUpgrade, operationsOf } from "../../src/rpc/index.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { issuedUpload, ok } from "./answered.ts";

/** The core through its binding, as an edge reaches it: the inbox's operations, uploads and sockets. */

const callerIn = (space: string) => callerFor("owner", space);

/** What a ticket the core won't take is refused with, wherever it is refused. */
const TICKET_REFUSED = {
	code: "auth.unauthorized",
	message: "The event ticket is not valid, or was already used.",
};

const colour: QuestionInput = {
	questions: [
		{
			question: "Which colour should the button be?",
			options: [{ label: "Red" }, { label: "Blue" }],
		},
	],
	project: "loopback",
};

const bytes = (...values: Array<number>): ReadableStream<Uint8Array> =>
	new ReadableStream({
		type: "bytes",
		start(controller) {
			controller.enqueue(new Uint8Array(values));
			controller.close();
		},
	});

const read = async (body: ReadableStream<Uint8Array>) => [
	...new Uint8Array(await new Response(body).arrayBuffer()),
];

const firstFrame = (socket: WebSocket) =>
	new Promise<unknown>((resolve) => {
		socket.addEventListener("message", (event) => resolve(JSON.parse(String(event.data))), {
			once: true,
		});
		socket.accept();
	});

describe("the core, through its binding", () => {
	it("says who the caller is, with their role", async () => {
		const space = crypto.randomUUID();
		expect(await core().Session_whoami(callerFor("ada", space, "admin"), {})).toEqual({
			status: 200,
			body: { space, actor: { id: "ada" }, role: "admin" },
		});
	});

	it("opens a question and, asked not to wait, starts it as a task", async () => {
		const opened = await core().askQuestion(
			callerIn(crypto.randomUUID()),
			colour,
			undefined,
			undefined,
			undefined,
		);

		expect(opened.outcome).toBe("started");

		if (opened.outcome !== "started") {
			return;
		}

		expect(opened.taskId).toBe(`${opened.askId}:0`);
	});

	it("reads an open ask, and answers 404 for one it does not hold", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await core().askQuestion(caller, colour, undefined, undefined, undefined);

		if (opened.outcome !== "started") {
			throw new Error(opened.outcome);
		}

		const snapshot = ok(await core().Snapshots_read(caller, {}));
		expect(snapshot.status).toBe(200);
		expect(JSON.stringify(snapshot.body)).toContain(opened.askId);
		expect((await core().Asks_read(caller, { id: opened.askId, owner: "owner" })).status).toBe(200);
		const missing = await core().Asks_read(caller, { id: "no-such-ask", owner: "owner" });
		expect(missing).toMatchObject({ status: 404, body: { code: "not_found" } });
	});

	it("takes a reply, and refuses a second one", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await core().askQuestion(caller, colour, undefined, undefined, undefined);

		if (opened.outcome !== "started") {
			throw new Error(opened.outcome);
		}

		const reply: Reply = {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: ["Red"] }],
		};

		const own = { id: opened.askId, owner: "owner", reply };
		expect((await core().Asks_reply(caller, own)).status).toBe(200);
		expect(await core().Asks_reply(caller, own)).toMatchObject({
			status: 409,
			body: { code: "ask.closed" },
		});
	});

	it("waits for the reply, saying it is still there while it waits", async () => {
		const caller = callerIn(crypto.randomUUID());
		const steps: Array<number> = [];

		const waiting = core().askQuestion(
			caller,
			colour,
			undefined,
			{
				budgetMs: 10_000,
				keepAliveMs: 200,
				progress: async (step) => {
					steps.push(step);
				},
			},
			undefined,
		);

		// The person replies once the agent is waiting.
		let askId: string | undefined;

		for (let tries = 0; askId === undefined && tries < 50; tries++) {
			// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
			await new Promise((resolve) => {
				setTimeout(resolve, 100);
			});
			// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
			const snapshot = ok(await core().Snapshots_read(caller, {}));

			if (snapshot.status === 200) {
				askId = snapshot.body.open[0]?.id;
			}
		}

		if (askId === undefined) {
			throw new Error("The question never opened.");
		}

		await new Promise((resolve) => {
			setTimeout(resolve, 500);
		});
		await core().Asks_reply(caller, {
			id: askId,
			owner: "owner",
			reply: { outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] },
		});
		const outcome = await waiting;
		expect(outcome).toMatchObject({ outcome: "replied", askId });

		if (outcome.outcome !== "replied") {
			return;
		}

		expect(outcome.message).toBe(
			`Answered: question "Which colour should the button be?" (${askId}).\nQuestion 1: "Red"`,
		);
		expect(steps.length).toBeGreaterThanOrEqual(1);
	});

	it("says there is no reply yet when the wait's budget runs out", async () => {
		const outcome = await core().askQuestion(
			callerIn(crypto.randomUUID()),
			colour,
			undefined,
			{
				budgetMs: 600,
				keepAliveMs: 200,
				progress: async () => {},
			},
			undefined,
		);

		expect(outcome).toMatchObject({ outcome: "waiting" });

		if (outcome.outcome !== "waiting") {
			return;
		}

		expect(outcome.message).toBe(
			`No reply yet: question "Which colour should the button be?" (${outcome.askId}).\nNext: ask_question again with the same arguments, to keep waiting. It rejoins this ask.`,
		);
	});

	it("issues an upload, stores its bytes, and reads them back", async () => {
		const caller = callerIn(crypto.randomUUID());
		const issued = issuedUpload(await core().createUpload(caller, "image/png"));

		if (issued.outcome !== "issued") {
			throw new Error(issued.outcome);
		}

		const stored = await core().Uploads_store(caller, {
			storeRef: issued.storeRef,
			token: issued.token,
			"Content-Type": "image/png",
			length: 3,
			body: bytes(1, 2, 3),
		});

		expect(stored).toMatchObject({ status: 201, body: { uploadId: issued.uploadId, size: 3 } });
		const file = await core().Files_read(caller, { uploadId: issued.uploadId, owner: "owner" });
		expect(file.status).toBe(200);

		if (file.status !== 200) {
			return;
		}

		expect(file.contentType).toBe("image/png");
		expect(await read(file.body)).toEqual([1, 2, 3]);
	});

	it("refuses a body that runs past or stops short of its length", async () => {
		const caller = callerIn(crypto.randomUUID());

		for (const body of [bytes(1, 2, 3, 4), bytes(1, 2)]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const issued = issuedUpload(await core().createUpload(caller, "image/png"));

			if (issued.outcome !== "issued") {
				throw new Error(issued.outcome);
			}

			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const stored = await core().Uploads_store(caller, {
				storeRef: issued.storeRef,
				token: issued.token,
				"Content-Type": "image/png",
				length: 3,
				body,
			});

			expect(stored).toMatchObject({ status: 422, body: { code: "upload.incomplete" } });
			expect(
				// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
				(await core().Files_read(caller, { uploadId: issued.uploadId, owner: "owner" })).status,
			).toBe(404);
		}
	});

	it("answers 404 for an upload to a space it did not mint", async () => {
		const stored = await core().Uploads_store(callerIn("anyone"), {
			storeRef: "f".repeat(64),
			token: "nope",
			"Content-Type": "image/png",
			length: 3,
			body: bytes(1, 2, 3),
		});

		expect(stored.status).toBe(404);
	});

	it("refuses an image over the limit before spending its ticket", async () => {
		const caller = callerIn(crypto.randomUUID());
		const issued = issuedUpload(await core().createUpload(caller, "image/png"));

		if (issued.outcome !== "issued") {
			throw new Error(issued.outcome);
		}

		const upload = {
			storeRef: issued.storeRef,
			token: issued.token,
			"Content-Type": "image/png",
		} as const;

		expect(
			await core().Uploads_store(caller, {
				...upload,
				length: issued.maxBytes + 1,
				body: bytes(1, 2, 3),
			}),
		).toMatchObject({ status: 413, body: { code: "upload.too_large" } });
		expect(
			await core().Uploads_store(caller, { ...upload, length: 3, body: bytes(1, 2, 3) }),
		).toMatchObject({ status: 201, body: { uploadId: issued.uploadId, size: 3 } });
	});

	it("limits an image to 10 MB and a video to 50 MB, each by its own ticket", async () => {
		const caller = callerIn(crypto.randomUUID());
		const IMAGE = 10_485_760;
		const VIDEO = 52_428_800;
		const image = issuedUpload(await core().createUpload(caller, "image/png"));
		const video = issuedUpload(await core().createUpload(caller, "video/mp4"));

		if (image.outcome !== "issued" || video.outcome !== "issued") {
			throw new Error("setup");
		}

		expect([image.maxBytes, video.maxBytes]).toEqual([IMAGE, VIDEO]);

		const store = (
			ticket: typeof image,
			contentType: string,
			length: number,
			body: ReadableStream<Uint8Array>,
		) =>
			core().Uploads_store(caller, {
				storeRef: ticket.storeRef,
				token: ticket.token,
				"Content-Type": contentType,
				length,
				body,
			});

		// A length is refused before the body is read, so the limits are tried by length alone.
		const over = await store(image, "image/png", IMAGE + 1, bytes(1));
		expect(over).toMatchObject({ status: 413, body: { code: "upload.too_large" } });

		if (over.status !== 413) {
			return;
		}

		expect(over.body.message).toMatch(/image/i);
		expect(over.body.message).toMatch(/video/i);
		expect(await store(video, "video/mp4", VIDEO + 1, bytes(1))).toMatchObject({
			status: 413,
			body: { code: "upload.too_large" },
		});
		// Just under an image's limit but past an image's: the video ticket takes it past the length
		// check (and stops at its short body), where the image ticket, still unspent, refuses it.
		expect(await store(video, "video/mp4", VIDEO, bytes(1))).toMatchObject({
			status: 422,
			body: { code: "upload.incomplete" },
		});
		expect(await store(image, "image/png", IMAGE, bytes(1))).toMatchObject({
			status: 422,
			body: { code: "upload.incomplete" },
		});
	});

	it("stores a video past an image's limit and serves it back as the video it is", async () => {
		const caller = callerIn(crypto.randomUUID());
		const issued = issuedUpload(await core().createUpload(caller, "video/webm"));

		if (issued.outcome !== "issued") {
			throw new Error(issued.outcome);
		}

		expect(issued.maxBytes).toBe(52_428_800);
		const size = 10_485_761;

		const stored = await core().Uploads_store(caller, {
			storeRef: issued.storeRef,
			token: issued.token,
			"Content-Type": "video/webm",
			length: size,
			body: new Response(new Uint8Array(size)).body!,
		});

		expect(stored).toMatchObject({ status: 201, body: { uploadId: issued.uploadId, size } });
		const file = await core().Files_read(caller, { uploadId: issued.uploadId, owner: "owner" });

		if (file.status !== 200) {
			throw new Error(String(file.status));
		}

		expect(file.contentType).toBe("video/webm");
		expect((await new Response(file.body).arrayBuffer()).byteLength).toBe(size);
	});

	it("accepts an inbox's socket by ticket, sending the space first", async () => {
		const caller = callerIn(crypto.randomUUID());
		const issued = await core().EventTickets_issue(caller, { feed: "own", until: null });

		if (issued.status !== 201) {
			throw new Error(String(issued.status));
		}

		const { ticket } = issued.body;
		const upgrade = await core().fetch(eventsUpgrade(ticket, { Upgrade: "websocket" }));
		expect(upgrade.status).toBe(101);
		const socket = upgrade.webSocket;

		if (socket === null) {
			throw new Error("No socket.");
		}

		expect(await firstFrame(socket)).toMatchObject({ type: "snapshot" });
		socket.close();

		const spent = await core().fetch(eventsUpgrade(ticket, { Upgrade: "websocket" }));
		expect(spent.status).toBe(401);
		expect(await spent.json()).toEqual(TICKET_REFUSED);
		const plain = await core().fetch(eventsUpgrade(ticket, {}));
		expect(plain.status).toBe(426);
		expect(await plain.json()).toEqual({
			code: "events.upgrade_required",
			message: "Connect with a WebSocket.",
		});
	});

	it("reads its own ticket, refusing one it can't read as one it didn't issue", async () => {
		const caller = callerIn(crypto.randomUUID());
		const issued = await core().EventTickets_issue(caller, { feed: "own", until: null });

		if (issued.status !== 201) {
			throw new Error(String(issued.status));
		}

		const { ticket } = issued.body;
		const ref = ticket.slice(0, ticket.indexOf("."));

		for (const unread of [
			"nonsense",
			ref,
			`${ref}.`,
			ticket.slice(ref.length),
			`p${"0".repeat(64)}.secret`,
			`w.${ticket}`,
		]) {
			// oxlint-disable-next-line no-await-in-loop -- each ticket is offered once the one before it was refused, so a failure names the ticket it was for
			const refused = await core().fetch(eventsUpgrade(unread, { Upgrade: "websocket" }));
			expect(refused.status, unread).toBe(401);
			// oxlint-disable-next-line no-await-in-loop -- read as its upgrade is refused, above
			expect(await refused.json(), unread).toEqual(TICKET_REFUSED);
		}

		// The ticket it issued still opens the socket: none of those spent it.
		const upgrade = await core().fetch(eventsUpgrade(ticket, { Upgrade: "websocket" }));
		expect(upgrade.status).toBe(101);
		upgrade.webSocket?.accept();
		upgrade.webSocket?.close();
	});

	it("answers any address but its socket's as no route", async () => {
		const issued = await core().EventTickets_issue(callerIn(crypto.randomUUID()), {
			feed: "own",
			until: null,
		});

		if (issued.status !== 201) {
			throw new Error(String(issued.status));
		}

		const [ref = "", secret = ""] = issued.body.ticket.split(".");

		const elsewhere = await core().fetch(
			new Request(`http://core/spaces/id/${ref}/events?ticket=${secret}`, {
				headers: { Upgrade: "websocket" },
			}),
		);

		expect(elsewhere.status).toBe(404);
		expect(await elsewhere.json()).toEqual({ code: "not_found", message: "No such route." });
	});

	it("erases a space and its files", async () => {
		const caller = callerIn(crypto.randomUUID());
		const opened = await core().askQuestion(caller, colour, undefined, undefined, undefined);
		const issued = issuedUpload(await core().createUpload(caller, "image/png"));

		if (opened.outcome !== "started" || issued.outcome !== "issued") {
			throw new Error("setup");
		}

		await core().Uploads_store(caller, {
			storeRef: issued.storeRef,
			token: issued.token,
			"Content-Type": "image/png",
			length: 3,
			body: bytes(1, 2, 3),
		});
		await core().erase(caller.space);
		expect(await core().Snapshots_read(caller, {})).toEqual({
			status: 200,
			body: { open: [], recent: [] },
		});
		expect(
			(await core().Files_read(caller, { uploadId: issued.uploadId, owner: "owner" })).status,
		).toBe(404);
	});

	it("hands an edge the contract's operations and nothing else, each through the binding", async () => {
		const operations = operationsOf(core());
		expect(Object.keys(operations).toSorted()).toEqual([
			"Asks_archive",
			"Asks_list",
			"Asks_read",
			"Asks_reply",
			"Asks_setAudience",
			"Asks_snooze",
			"Asks_unarchive",
			"Asks_wake",
			"EventTickets_issue",
			"Files_read",
			"Groups_create",
			"Groups_list",
			"Groups_remove",
			"Groups_rename",
			"Groups_setMembers",
			"RoomTickets_issue",
			"Session_whoami",
			"Settings_read",
			"Settings_update",
			"Snapshots_read",
			"Uploads_store",
		]);
		const caller = callerIn(crypto.randomUUID());
		expect(await operations.Session_whoami(caller, {})).toEqual({
			status: 200,
			body: { space: caller.space, actor: { id: "owner" }, role: "owner" },
		});
		expect(await operations.Asks_list(caller, {})).toEqual({
			status: 200,
			body: { items: [] },
		});
	});

	it("says which revision of the contract it speaks", async () => {
		expect(await core().revision()).toBe(REVISION);
	});
});
