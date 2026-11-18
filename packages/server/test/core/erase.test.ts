import { describe, expect, it } from "@effect/vitest";
import { env, exports } from "cloudflare:workers";
import { Effect } from "effect";
import { fileKey, filesOf } from "../../src/core/files.ts";
import { personName, personRef } from "../../src/core/space/rpc.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { insertOldAsk, spaceClientFor, workspaceStub } from "./stores.ts";

/** Stores a file where an upload to the workspace's store would have put it. */
const store = async (space: string, uploadId: string) => {
	const key = fileKey(exports.Space.idFromName(space).toString(), uploadId);
	await env.FILES.put(key, new Uint8Array([1, 2, 3]));
	return key;
};

/** The ref of a person's store, as its files are kept under. */
const refOf = (space: string, person: string) =>
	personRef(exports.Person.idFromName(personName(space, person)).toString());

/** A host removing a tenant, through the binding, as an edge reaches the core. */
const erase = (space: string) => core().erase(space);

/** The questions a workspace's store holds, open and closed. */
const questionsIn = async (space: string) => {
	const client = spaceClientFor(space);
	const [open, recent] = await Effect.runPromise(
		Effect.all([client.page("open", null, 50), client.page("recent", null, 50)]),
	);
	return [...open.items, ...recent.items].map(
		(item) => item.kind === "question" && item.prompt.question,
	);
};

const bytes = (...values: number[]): ReadableStream<Uint8Array> =>
	new ReadableStream({
		type: "bytes",
		start(controller) {
			controller.enqueue(new Uint8Array(values));
			controller.close();
		},
	});

describe("erasing a space", () => {
	it("deletes its asks and files, closes its inboxes, and leaves every other space alone", async () => {
		await insertOldAsk("doomed", { question: "Keep this?" });
		await insertOldAsk("kept", { question: "Still here?" });
		const doomedFiles = [await store("doomed", "one"), await store("doomed", "two")];
		const keptFile = await store("kept", "one");

		const upgrade = await workspaceStub("doomed").fetch(
			new Request("https://loopback.test/", { headers: { Upgrade: "websocket" } }),
		);
		const socket = upgrade.webSocket!;
		const closed = new Promise<string>((resolve) => {
			socket.addEventListener("close", (event) => resolve(event.reason));
		});
		socket.accept();

		await erase("doomed");

		expect(await closed).toBe("The space was erased.");
		expect(await questionsIn("doomed")).toEqual([]);
		for (const key of doomedFiles) expect(await env.FILES.head(key)).toBeNull();

		expect(await questionsIn("kept")).toEqual(["Still here?"]);
		expect(await env.FILES.head(keptFile)).not.toBeNull();
	});

	it("carries on as an empty space that takes new asks", async () => {
		const owner = callerFor("owner", "reused");
		const before = await core().askQuestion(owner, { question: "Before?", project: "erase-test" });
		await erase("reused");
		const after = await core().askQuestion(owner, { question: "After?", project: "erase-test" });
		const snapshot = await core().Snapshots_read(owner, {});
		expect(snapshot.body.open.map((item) => item.id)).toEqual([
			after.outcome === "started" && after.askId,
		]);
		expect(before.outcome).toBe("started");
	});

	it("finishes on a second run what a first left, and erases a space that never held anything", async () => {
		await erase("never-used");
		await store("half-done", "left-behind");
		await erase("half-done");
		const listed = await env.FILES.list({
			prefix: filesOf(exports.Space.idFromName("half-done").toString()),
		});
		expect(listed.objects).toEqual([]);
	});

	it("erases every person's store and their files with the workspace", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const upload = await core().createUpload(ada, "image/png");
		const stored = await core().Uploads_store(ada, {
			spaceId: upload.spaceId,
			token: upload.token,
			"Content-Type": "image/png",
			length: 3,
			body: bytes(1, 2, 3),
		});
		expect(stored.status).toBe(201);
		const asked = await core().requestReview(ada, {
			title: "With a picture",
			content: [{ type: "image", uploadId: upload.uploadId }],
			project: "erase-test",
		});
		const theirs = await core().askQuestion(bo, { question: "Bo's?", project: "erase-test" });
		if (asked.outcome !== "started" || theirs.outcome !== "started") throw new Error("setup");
		const files = (person: string) => env.FILES.list({ prefix: filesOf(refOf(space, person)) });
		expect((await files("ada")).objects).toHaveLength(1);
		expect(await Effect.runPromise(spaceClientFor(space).people())).toEqual(["ada", "bo"]);

		await erase(space);

		expect(await Effect.runPromise(spaceClientFor(space).people())).toEqual([]);
		expect((await files("ada")).objects).toEqual([]);
		expect((await files("bo")).objects).toEqual([]);
		expect((await core().Asks_read(ada, { id: asked.askId, owner: "ada" })).status).toBe(404);
		expect((await core().Asks_read(bo, { id: theirs.askId, owner: "bo" })).status).toBe(404);
	});
});
