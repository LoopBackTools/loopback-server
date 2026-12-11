import { SqliteClient } from "@effect/sql-sqlite-do";
import { UNSHARED } from "@loopbacktools/contract";
import { runInDurableObject } from "cloudflare:test";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import type { AskRecord } from "../../src/core/domain/ask.ts";
import { newId } from "../../src/core/domain/ids.ts";
import { AskStore, UploadStore } from "../../src/core/space/store.ts";
import type { Caller } from "../../src/rpc/index.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { personStub } from "./stores.ts";
import { issuedUpload } from "./answered.ts";

/**
 * Asks and uploads are named by short ids: every reply and every move repeats one, and a UUID is 36
 * characters. Eight characters of lowercase base32 (RFC 4648's alphabet, `a`–`z` and `2`–`7`) carry
 * 40 random bits, unique within the store that holds them.
 */
describe("newId", () => {
	it("draws ids of eight lowercase base32 characters, each one new", () => {
		const ids = Array.from({ length: 1000 }, newId);

		for (const id of ids) {
			expect(id).toMatch(/^[a-z2-7]{8}$/);
		}

		expect(new Set(ids).size).toBe(ids.length);
	});

	it("uses every character of the alphabet, so each carries its five bits", () => {
		const seen = new Set(Array.from({ length: 1000 }, newId).join(""));
		expect([...seen].toSorted().join("")).toBe("234567abcdefghijklmnopqrstuvwxyz");
	});
});

const AT = "2026-11-18T09:00:00.000Z";

/** A question as the store keeps it, under `id`. */
const question = (id: string): AskRecord => ({
	id,
	key: "a-key",
	kind: "question",
	status: "awaiting_human",
	version: 1,
	blocking: null,
	prompt: { questions: [{ question: "Drawn again?" }] },
	project: "loopback",
	client: null,
	raisedBy: { id: "ada" },
	audience: UNSHARED,
	audienceEpochs: {},
	createdAt: AT,
	updatedAt: AT,
	closedAt: null,
	lastWaitedAt: null,
	leftAt: null,
	hook: null,
	hookRequest: null,
});

/** Runs `program` against the stores of the caller's own store, inside its Durable Object. */
const inSpace = <A>(caller: Caller, program: Effect.Effect<A, never, AskStore | UploadStore>) =>
	runInDurableObject(personStub(caller.space, caller.actor.id), (_object, state) =>
		Effect.runPromise(
			program.pipe(
				Effect.provide(
					Layer.mergeAll(AskStore.layer, UploadStore.layer).pipe(
						Layer.provide(SqliteClient.layer({ storage: state.storage })),
					),
				),
			),
		),
	);

describe("a store", () => {
	it("draws another id for a new ask whose first draw is taken, and leaves the ask holding it", async () => {
		const caller = callerFor("owner");

		const held = await core().askQuestion(
			caller,
			{
				questions: [{ question: "Mine?" }],
				project: "loopback",
			},
			undefined,
			undefined,
			undefined,
		);

		if (held.outcome !== "started") {
			throw new Error(held.outcome);
		}

		expect(held.askId).toMatch(/^[a-z2-7]{8}$/);
		const drawn: Array<string> = [];

		const kept = await inSpace(
			caller,
			Effect.gen(function* () {
				const store = yield* AskStore;

				// The first draw comes out as the id an ask already holds, as a collision would.
				return yield* store.insert((id) => question(drawn.push(id) === 1 ? held.askId : id));
			}),
		);

		expect(drawn).toHaveLength(2);
		expect(kept.id).toBe(drawn[1]);
		const read = await core().Asks_read(caller, { id: held.askId, owner: "owner" });
		expect(
			read.status === 200 &&
				read.body.kind === "question" &&
				read.body.prompt.questions[0]?.question,
		).toBe("Mine?");
		expect((await core().Asks_read(caller, { id: kept.id, owner: "owner" })).status).toBe(200);
	});

	it("draws another id for a new upload whose first draw is taken", async () => {
		const caller = callerFor("owner");
		const held = issuedUpload(await core().createUpload(caller, "image/png"));
		expect(held.uploadId).toMatch(/^[a-z2-7]{8}$/);
		const drawn: Array<string> = [];

		const kept = await inSpace(
			caller,
			Effect.gen(function* () {
				const uploads = yield* UploadStore;

				return yield* uploads.insert((id) => ({
					id: drawn.push(id) === 1 ? held.uploadId : id,
					tokenHash: "a-hash",
					contentType: "image/png",
					maxBytes: 1,
					status: "pending",
					size: null,
					createdAt: AT,
					expiresAt: AT,
				}));
			}),
		);

		expect(drawn).toHaveLength(2);
		expect(kept.id).toBe(drawn[1]);
	});
});
