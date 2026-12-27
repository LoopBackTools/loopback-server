import type {
	Actor,
	Audience,
	PermissionInput,
	PlanReviewInput,
	QuestionInput,
} from "@loopbacktools/contract";
import { SqliteClient } from "@effect/sql-sqlite-do";
import { AskChange, REVISION } from "@loopbacktools/contract/schema";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { Clock, Effect, Layer, Predicate, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import { AskEvents } from "../../src/core/domain/events.ts";
import { EXPIRED } from "../../src/core/domain/hooks.ts";
import { ANSWER_MS } from "../../src/core/space/alarm.ts";
import { OUTBOX_BATCH, OUTBOX_BATCH_BYTES, outboxJob } from "../../src/core/space/events.ts";
import { JobStreaks } from "../../src/core/space/job-streaks.ts";
import { Host } from "../../src/core/space/services.ts";
import { open } from "../../src/core/space/operations.ts";
import { OutboxStore } from "../../src/core/space/outbox-store.ts";
import { personClient, personName } from "../../src/core/space/rpc.ts";
import { heldAt, holdSleeps, holdWorkspace, storeClock } from "./clock.ts";
import { drain, inStore, personClientFor, personStub, waitingIn } from "./stores.ts";
import type { RecordingPerson } from "./worker.ts";

/**
 * Every change to an ask goes out through the ask-events port its host gives a person's store: the
 * store writes each change to its outbox in the change's own transaction, and its alarm hands the
 * outbox to the port in batches, deleting what the port took. A host that gives no port, as
 * self-host, has no row written. Ada's store is called as the core calls it: her agent's moves and
 * her own replies, each as her.
 */

const DAY = 24 * 60 * 60_000;

/** Ada's agent, as her store names whoever raised its asks. */
const ADA: Actor = { id: "ada" };

/** Ada herself, replying from her inbox, named as her deployment's gate names her. */
const ADA_IN_PERSON: Actor = { id: "ada", name: "Ada" };

/** Ada's agent, with a credential the gate names her by, as it named her when it raised the ask. */
const ADA_NAMED: Actor = { id: "ada", name: "Ada Lovelace" };

/**
 * Holds the clock of the stores of `space` a day ahead, so the outbox a change makes due now is set a
 * day out in real time, and is handed over only when a test runs the store's alarm.
 */
const holdTheOutbox = (space: string) => {
	holdWorkspace(space, Date.now() + DAY);
};

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

/**
 * Ada's store in a workspace of its own, whose host gives it the recording port, which takes what it
 * is handed from here on.
 */
const recording = async () => {
	const space = crypto.randomUUID();
	const stub = exports.RecordingPerson.getByName(personName(space, ADA.id));
	await runInDurableObject(stub, (object: RecordingPerson) => {
		object.recording.published.length = 0;
		object.recording.accepting = true;
		object.recording.roll = undefined;
	});

	const store = personClient(() => stub, {
		revision: REVISION,
		reader: { id: ADA.id, groups: [] },
		store: { space, person: ADA.id },
	});

	return { space, stub, store };
};

type Recorded = Awaited<ReturnType<typeof recording>>;

/** Every place a decoded change says it was read as `unknown`, by path. */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- conflict: no-unknown-parameters refuses unknown for a value the walk recurses into, which is of any kind, as Object.values hands it on, and no declared type takes every one
const unknownsIn = <A>(value: A, path = "$"): Array<string> => {
	if (Array.isArray(value)) {
		return value.flatMap((item, index) => unknownsIn(item, `${path}[${index}]`));
	}

	// Arrays are walked above, so what's left to walk is an object.
	if (!Predicate.isObject(value)) {
		return [];
	}

	const record = value;
	const here = ["kind", "type", "outcome"].some((tag) => record[tag] === "unknown") ? [path] : [];

	return [
		...here,
		...Object.entries(record).flatMap(([key, inner]) => unknownsIn(inner, `${path}.${key}`)),
	];
};

/**
 * A change the port took, held to the contract: it decodes exactly, with nothing read as unknown,
 * as a shape that slipped would turn a change into an unknown one that a reader passes over.
 */
const asTheContractReads = (change: AskChange) => {
	const decoded = Schema.decodeUnknownSync(AskChange)(change, { onExcessProperty: "error" });
	expect(unknownsIn(decoded), JSON.stringify(change).slice(0, 120)).toEqual([]);

	return change;
};

/** Each batch the port took of the store's changes, in the order it took them. */
const published = async ({ stub, space }: Recorded) =>
	(
		await runInDurableObject(stub, (object: RecordingPerson) =>
			object.recording.published
				.filter((batch) => batch.some((change) => change.workspace === space))
				.map((batch) => [...batch]),
		)
	).map((batch) => batch.map(asTheContractReads));

/** Every change the port took of the store's, in the order it took them. */
const changes = async (recorded: Recorded) => (await published(recorded)).flat();

/**
 * Whether the port takes the batches it is handed, and the attention port beside it, which would
 * otherwise set the store's alarm for its own job as each change makes the person due.
 */
const accepting = ({ stub }: Recorded, accepts: boolean) =>
	runInDurableObject(stub, (object: RecordingPerson) => {
		object.recording.accepting = accepts;
		object.recording.hinting = accepts;
	});

/** Whether the store's ports never answer. */
const stalling = ({ stub }: Recorded, stalls: boolean) =>
	runInDurableObject(stub, (object: RecordingPerson) => {
		object.recording.stalling = stalls;
	});

/** The roll every back-off of the store's queues is drawn by from here on, so a row can say when. */
const rolling = ({ stub }: Recorded, roll: number) =>
	runInDurableObject(stub, (object: RecordingPerson) => {
		object.recording.roll = roll;
	});

/** How many changes the store's outbox holds waiting for the port. */
const outboxRows = (stub: DurableObjectStub<Rpc.DurableObjectBranded | undefined>) =>
	waitingIn(stub, "outbox");

/** When the store's alarm is set for, if it is. */
const alarmOf = ({ stub }: Recorded) =>
	runInDurableObject(stub, (_object, state) => state.storage.getAlarm());

/** When the outbox's next try is due, as the store keeps it: 0 while no refusal is being waited out. */
const retryAt = (stub: DurableObjectStub<Rpc.DurableObjectBranded | undefined>) =>
	runInDurableObject(stub, (_object, state) =>
		state.storage.sql
			.exec<{ dueAt: number }>("SELECT due_at AS dueAt FROM job_streaks WHERE job = 'outbox'")
			.toArray()
			.reduce((_, row) => row.dueAt, 0),
	);

/** A question Ada's agent asks, as a background task. */
const question = (text: string) => ({
	kind: "question" as const,
	actor: ADA,
	client: "claude-code",
	input: {
		questions: [{ question: text, options: [{ label: "Yes" }, { label: "No" }] }],
		project: "events",
	} satisfies QuestionInput,
});

/** A review Ada's agent asks for, showing `text`. */
const review = (title: string, text: string) => ({
	kind: "review" as const,
	actor: ADA,
	client: "claude-code",
	input: { title, content: [{ type: "markdown" as const, text }], project: "events" },
});

/** An update Ada's agent sends. */
const update = (title: string) => ({
	kind: "update" as const,
	actor: ADA,
	client: "claude-code",
	input: { title, project: "events" },
});

/** Ada's answer to a question at `version`: Yes. */
const yes = (version = 1) => ({
	outcome: "answered" as const,
	version,
	answers: [{ question: "1", selected: ["Yes"] }],
});

const PLAN = ["# Plan: add farewell", "", "1. Write `farewell(name)` in greet.js."].join("\n");

const REVISED_PLAN = [
	"# Plan: add farewell, tested",
	"",
	"1. Write `farewell(name)` in greet.js.",
	"2. Test it with `pnpm test greet`.",
].join("\n");

/** A plan Claude Code's plan mode would leave with, as the plugin's hook passes it on. */
const planned = (plan: string): PlanReviewInput => ({
	plan,
	planFile: "/Users/ada/.claude/plans/plan-farewell.md",
	session: "session-1",
	cwd: "/Users/ada/projects/events",
});

/** A Bash command Claude Code asks permission for, as the plugin's hook passes it on. */
const bash = (command: string): PermissionInput => ({
	tool: "Bash",
	input: JSON.stringify({ command, description: "Run it" }),
	session: "session-1",
	cwd: "/Users/ada/projects/events",
});

describe("the ask-events port", () => {
	it("writes no outbox row when the host gives no port, and sets no alarm for one", async () => {
		const space = crypto.randomUUID();
		holdTheOutbox(space);
		const store = personClientFor(space, ADA.id);
		const asked = await run(store.open(question("Ship it?")));
		await run(store.reply(asked.id, { outcome: "follow_up", question: "Why now?" }, ADA_IN_PERSON));
		await run(store.update({ askId: asked.id, message: "The release is cut." }));
		await run(store.reply(asked.id, yes(), ADA_IN_PERSON));
		const other = await run(store.open(question("Merge it?")));
		await run(store.close(other.id, "Not needed"));
		const stub = personStub(space, ADA.id);
		expect(await outboxRows(stub)).toBe(0);
		// Nothing else here sets one: no hook's ask, no share, no follow.
		expect(await runInDurableObject(stub, (_object, state) => state.storage.getAlarm())).toBeNull();
	});

	it("hands each change to the port after it commits", async () => {
		const recorded = await recording();
		holdTheOutbox(recorded.space);
		const { store } = recorded;
		const asked = await run(store.open(question("Ship it?")));
		await run(store.reply(asked.id, { outcome: "follow_up", question: "Why now?" }, ADA_IN_PERSON));
		await run(store.update({ askId: asked.id, message: "The release is cut." }));
		await run(store.reply(asked.id, yes(), ADA_IN_PERSON));
		expect(await outboxRows(recorded.stub)).toBe(5);
		expect(await published(recorded)).toEqual([]);

		expect(await runDurableObjectAlarm(recorded.stub)).toBe(true);
		const batches = await published(recorded);
		expect(batches).toHaveLength(1);
		const [batch = []] = batches;
		expect(batch.map((change) => change.type)).toEqual([
			"opened",
			"asked_back",
			"answered",
			"replied",
			"closed",
		]);
		expect(new Set(batch.map((change) => change.id)).size).toBe(5);

		for (const change of batch) {
			expect(change).toMatchObject({
				workspace: recorded.space,
				person: ADA.id,
				askId: asked.id,
			});
		}

		// The agent's open and move are its person's, as their ask names them; each reply is hers.
		expect(batch.map((change) => change.actor)).toEqual([
			ADA,
			ADA_IN_PERSON,
			ADA,
			ADA_IN_PERSON,
			ADA_IN_PERSON,
		]);
		expect(await outboxRows(recorded.stub)).toBe(0);
	});

	it("numbers each change in the order its store made it, never again once the outbox is handed over", async () => {
		const recorded = await recording();
		const { store, stub } = recorded;
		const asked = await run(store.open(question("Ship it?")));
		await drain(stub, "outbox");
		await run(store.reply(asked.id, { outcome: "follow_up", question: "Why now?" }, ADA_IN_PERSON));
		await drain(stub, "outbox");
		await run(store.update({ askId: asked.id, message: "The release is cut." }));
		await run(store.reply(asked.id, yes(), ADA_IN_PERSON));
		await drain(stub, "outbox");
		const other = await run(store.open(question("Merge it?")));
		await drain(stub, "outbox");
		// Handed over three times, the outbox emptied of waiting changes each time, and the numbers
		// carried on: the reply and the close it made, which share a moment, keep their order too.
		expect(
			(await changes(recorded)).map((change) => [change.askId, change.type, change.seq]),
		).toEqual([
			[asked.id, "opened", 1],
			[asked.id, "asked_back", 2],
			[asked.id, "answered", 3],
			[asked.id, "replied", 4],
			[asked.id, "closed", 5],
			[other.id, "opened", 6],
		]);
		expect(await outboxRows(stub)).toBe(0);
	});

	it("names an agent's new version as revised, with the ask as it now shows and no thread", async () => {
		const recorded = await recording();
		const { store } = recorded;
		const asked = await run(store.open(review("Landing page", "Two columns on wide screens.")));
		await run(
			store.reply(
				asked.id,
				{
					outcome: "changes_requested",
					version: 1,
					notes: [{ on: { block: 1 }, text: "One column reads better on phones." }],
				},
				ADA_IN_PERSON,
			),
		);
		await run(
			store.update({
				askId: asked.id,
				content: [{ type: "markdown", text: "One column on every screen." }],
				notes: [{ id: "n1", done: true }],
			}),
		);
		await drain(recorded.stub, "outbox");
		const made = await changes(recorded);
		expect(made.map((change) => change.type)).toEqual(["opened", "replied", "answered", "revised"]);
		expect(made[0]).toMatchObject({
			type: "opened",
			ask: { id: asked.id, version: 1, thread: [] },
		});
		expect(made[2]).toMatchObject({
			type: "answered",
			entry: { author: "agent", notes: [{ id: "n1", done: true }], replaced: { version: 1 } },
		});
		expect(made[3]).toMatchObject({
			type: "revised",
			ask: {
				id: asked.id,
				version: 2,
				thread: [],
				prompt: { content: [{ type: "markdown", text: "One column on every screen." }] },
			},
		});
	});

	it("counts an update, an action and each hook's first ask as opened, and a plan's next round as none", async () => {
		const recorded = await recording();
		const { store } = recorded;
		await run(store.open(update("Deployed")));
		await run(
			store.open({
				kind: "action",
				actor: ADA,
				client: "claude-code",
				input: { title: "Add STRIPE_KEY to the vault", project: "events" },
			}),
		);
		await run(store.permission({ actor: ADA, client: "claude-code", input: bash("pnpm test") }));
		await run(store.plan({ actor: ADA, client: "claude-code", input: planned(PLAN) }));
		await drain(recorded.stub, "outbox");
		expect((await changes(recorded)).map((change) => change.type)).toEqual([
			"opened",
			"opened",
			"opened",
			"opened",
		]);

		await run(store.plan({ actor: ADA, client: "claude-code", input: planned(REVISED_PLAN) }));
		await run(store.permission({ actor: ADA, client: "claude-code", input: bash("pnpm test") }));
		await drain(recorded.stub, "outbox");
		expect((await changes(recorded)).slice(4).map((change) => change.type)).toEqual([
			"answered",
			"revised",
		]);
	});

	it("marks the update telling of a call auto mode blocked as blocked when it opens, and no other ask", async () => {
		const recorded = await recording();
		const { store } = recorded;
		const input = { ...bash("git push --force"), reason: "[Destructive or Unwanted Actions]" };
		await run(store.denied({ actor: ADA, client: "claude-code", input }));
		await run(store.open(update("Deployed")));
		await run(store.permission({ actor: ADA, client: "claude-code", input: bash("pnpm test") }));
		await drain(recorded.stub, "outbox");

		const opened = (await changes(recorded)).map((change) =>
			change.type === "opened" && change.ask.kind !== "unknown"
				? [change.ask.kind, "blocked" in change.ask ? change.ask.blocked : "none"]
				: [change.type],
		);

		expect(opened).toEqual([
			["update", true],
			["update", "none"],
			["question", "none"],
		]);
	});

	it("closes with the agent's reason, and with the hooks job's when nothing waited", async () => {
		const recorded = await recording();
		const { store, stub } = recorded;
		const asked = await run(store.open(question("Ship it?")));
		await run(store.close(asked.id, "Not needed"));
		await drain(stub, "outbox");
		expect((await changes(recorded)).at(-1)).toMatchObject({
			type: "closed",
			askId: asked.id,
			reason: "Not needed",
			actor: ADA,
		});

		const prompt = await run(
			store.permission({ actor: ADA, client: "claude-code", input: bash("pnpm build") }),
		);

		await drain(stub, "outbox");
		await runInDurableObject(stub, (_object, state) => {
			state.storage.sql.exec(
				"UPDATE asks SET last_waited_at = ? WHERE id = ?",
				new Date(Date.now() - 61 * 60_000).toISOString(),
				prompt.id,
			);
		});
		// The alarm the store set for an hour on, run now by the store as it restarts.
		await evictDurableObject(stub);
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		await drain(stub, "outbox");
		expect((await changes(recorded)).at(-1)).toMatchObject({
			type: "closed",
			askId: prompt.id,
			reason: EXPIRED,
			actor: ADA,
		});
	});

	it("records a read update as a reply that closes it", async () => {
		const recorded = await recording();
		const { store } = recorded;
		const sent = await run(store.open(update("Deployed")));
		await run(store.reply(sent.id, { outcome: "read", version: 1 }, ADA_IN_PERSON));
		await drain(recorded.stub, "outbox");
		const made = await changes(recorded);
		expect(made.map((change) => change.type)).toEqual(["opened", "replied", "closed"]);
		expect(made[1]).toMatchObject({ entry: { reply: { outcome: "read" } } });
		expect(made[2]).not.toHaveProperty("reason");
	});

	it("records a person's leaving as an unshare by the owner, named as her agent raised it, of the person alone, however recent her sign-in", async () => {
		const recorded = await recording();
		const { store } = recorded;
		// Her agent's credential names her, as the gate does, so her own changes to it carry her name.
		const asked = await run(store.open({ ...question("Ship it?"), actor: ADA_NAMED }));

		const shared: Audience = {
			workspace: false,
			groups: ["g1"],
			canDecide: false,
			people: ["bo", "cy"],
		};

		await run(store.setAudience(asked.id, shared, ADA_IN_PERSON, true));
		await run(store.removeSharee("bo", [asked.id], 1));
		// Again, it finds him gone, and records nothing.
		await run(store.removeSharee("bo", [asked.id], 1));
		await drain(recorded.stub, "outbox");
		expect((await changes(recorded)).slice(2)).toEqual([
			expect.objectContaining({
				type: "unshared",
				askId: asked.id,
				principals: ["u:bo"],
				audience: { workspace: false, groups: ["g1"], canDecide: false, people: ["cy"] },
				actor: ADA_NAMED,
			}),
		]);
	});

	it("records a share with people as its audience names them, and never what each was stamped with", async () => {
		const recorded = await recording();
		const { store } = recorded;
		const asked = await run(store.open(question("Ship it?")));

		const shared: Audience = {
			workspace: false,
			groups: [],
			canDecide: false,
			people: ["bo", "cy"],
		};

		// Each stamped with how many times the core read they had left, as the store keeps it.
		await run(store.setAudience(asked.id, shared, ADA_IN_PERSON, true, { bo: 0, cy: 0 }));
		await drain(recorded.stub, "outbox");
		const made = await changes(recorded);
		expect(made.slice(1)).toEqual([
			expect.objectContaining({
				type: "shared",
				askId: asked.id,
				principals: ["u:bo", "u:cy"],
				audience: shared,
				actor: ADA_IN_PERSON,
			}),
		]);
		expect(JSON.stringify(made)).not.toMatch(/epoch/iu);
	});

	it("names shares and unshares with the principals they moved", async () => {
		const recorded = await recording();
		const { store } = recorded;
		const asked = await run(store.open(question("Ship it?")));
		const first: Audience = { workspace: true, groups: ["g1"], canDecide: false };
		const second: Audience = { workspace: false, groups: ["g1"], canDecide: false };
		await run(store.setAudience(asked.id, first, ADA_IN_PERSON, true));
		await run(store.setAudience(asked.id, second, ADA_IN_PERSON, true));
		await drain(recorded.stub, "outbox");
		const made = await changes(recorded);
		expect(made.slice(1)).toEqual([
			expect.objectContaining({
				type: "shared",
				askId: asked.id,
				principals: ["w", "g:g1"],
				audience: first,
				actor: ADA_IN_PERSON,
			}),
			expect.objectContaining({
				type: "unshared",
				askId: asked.id,
				principals: ["w"],
				audience: second,
				actor: ADA_IN_PERSON,
			}),
		]);
	});

	it("records nothing for an audience that differs in canDecide alone, as an older page sends it", async () => {
		const recorded = await recording();
		const { store } = recorded;
		const asked = await run(store.open(question("Ship it?")));
		const sees: Audience = { workspace: false, groups: ["g1"], canDecide: false };
		await run(store.setAudience(asked.id, sees, ADA_IN_PERSON, true));
		await drain(recorded.stub, "outbox");
		const before = (await changes(recorded)).length;

		const set = await run(
			store.setAudience(asked.id, { ...sees, canDecide: true }, ADA_IN_PERSON, true),
		);

		expect(set.audience).toEqual(sees);
		await drain(recorded.stub, "outbox");
		expect((await changes(recorded)).slice(before)).toEqual([]);
	});

	it("records nothing for an audience set as it was on an ask never shared", async () => {
		const recorded = await recording();
		const { store, stub } = recorded;
		const asked = await run(store.open(question("Ship it?")));
		await drain(stub, "outbox");
		const before = (await changes(recorded)).length;
		await run(
			store.setAudience(
				asked.id,
				{ workspace: false, groups: [], canDecide: false },
				ADA_IN_PERSON,
				true,
			),
		);
		await drain(stub, "outbox");
		expect((await changes(recorded)).slice(before)).toEqual([]);
	});

	it("carries the ask's whole audience, as it now stands, on every share and unshare", async () => {
		const recorded = await recording();
		const { store } = recorded;
		const asked = await run(store.open(question("Ship it?")));

		const steps: ReadonlyArray<Audience> = [
			{ workspace: true, groups: ["g1"], canDecide: false },
			{ workspace: false, groups: ["g1", "g2"], canDecide: false },
			{ workspace: false, groups: ["g2"], canDecide: false },
			{ workspace: false, groups: [], canDecide: false },
		];

		let seen = 1;

		for (const audience of steps) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const standing = await run(store.setAudience(asked.id, audience, ADA_IN_PERSON, true));
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			await drain(recorded.stub, "outbox");
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const made = (await changes(recorded)).slice(seen);
			seen += made.length;
			// Each step changed the audience, so each recorded at least one change, every one of them
			// carrying the audience the ask has once it was made.
			expect(made.length, JSON.stringify(audience)).toBeGreaterThan(0);

			for (const change of made) {
				expect(change, JSON.stringify(audience)).toMatchObject({ audience: standing.audience });
			}
		}
	});

	it("records nothing of a reply a sharee is refused, and the owner's as hers", async () => {
		const recorded = await recording();
		const { store, stub, space } = recorded;
		const asked = await run(store.open(question("Ship it?")));
		await run(
			store.setAudience(
				asked.id,
				{ workspace: false, groups: ["g1"], canDecide: false },
				ADA_IN_PERSON,
				true,
			),
		);
		await drain(stub, "outbox");
		const before = (await changes(recorded)).length;
		// Bo, in g1, tries to reply in Ada's store, as the workspace's store reaches it for him.
		const bo: Actor = { id: "bo", name: "Bo" };

		const asBo = personClient(() => stub, {
			revision: REVISION,
			reader: { id: bo.id, groups: ["g1"] },
			store: { space, person: ADA.id },
		});

		const refused = await run(Effect.flip(asBo.reply(asked.id, yes(), bo)));
		expect(refused._tag).toBe("AskDenied");
		await run(store.reply(asked.id, yes(), ADA_IN_PERSON));
		await drain(stub, "outbox");
		expect((await changes(recorded)).slice(before)).toEqual([
			expect.objectContaining({ type: "replied", person: ADA.id, actor: ADA_IN_PERSON }),
			expect.objectContaining({ type: "closed", person: ADA.id, actor: ADA_IN_PERSON }),
		]);
	});

	it("writes nothing for a mark, a follow, a rejoin or a retry", async () => {
		const recorded = await recording();
		const { store, stub } = recorded;
		const asked = await run(store.open(question("Ship it?")));
		await run(store.update({ askId: asked.id, message: "The release is cut." }));
		const other = await run(store.open(question("Merge it?")));
		await run(store.close(other.id, "Not needed"));
		await drain(stub, "outbox");
		const before = await published(recorded);
		expect(before.flat()).toHaveLength(4);

		await run(store.snooze(asked.id, ADA.id, new Date(Date.now() + DAY).toISOString()));
		await run(store.wake(asked.id, ADA.id));
		await run(store.archive(other.id, ADA.id));
		await run(store.unarchive(other.id, ADA.id));
		await run(store.followTask(asked.id, 0));
		const rejoined = await run(store.open(question("Ship it?")));
		expect(rejoined.id).toBe(asked.id);
		await run(store.update({ askId: asked.id, message: "The release is cut." }));
		await run(store.close(other.id, "Not needed"));
		expect(await outboxRows(stub)).toBe(0);
		expect(await published(recorded)).toEqual(before);
	});

	it("keeps a batch the port refuses and hands it over once it takes it", async () => {
		const recorded = await recording();
		holdTheOutbox(recorded.space);
		const { store, stub } = recorded;
		await accepting(recorded, false);
		await rolling(recorded, 0.5);
		const asked = await run(store.open(question("Ship it?")));
		await run(store.reply(asked.id, yes(), ADA_IN_PERSON));
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await outboxRows(stub)).toBe(3);
		expect(await published(recorded)).toEqual([]);
		const retry = heldAt(recorded.space) + 7500;
		expect(await alarmOf(recorded)).toBe(retry);

		// A change made meanwhile waits for the batch's retry, rather than trying the port again now.
		await run(store.open(question("Merge it?")));
		expect(await alarmOf(recorded)).toBe(retry);
		expect(await outboxRows(stub)).toBe(4);

		await accepting(recorded, true);
		holdWorkspace(recorded.space, retry);
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		const batches = await published(recorded);
		expect(batches.map((batch) => batch.map((change) => change.type))).toEqual([
			["opened", "replied", "closed", "opened"],
		]);
		expect(await outboxRows(stub)).toBe(0);
	});

	it("keeps a batch the port never answers for, and hands it over again once the port's time is up", async () => {
		const recorded = await recording();
		holdTheOutbox(recorded.space);
		const { store, stub } = recorded;
		await rolling(recorded, 0.5);
		await run(store.open(question("Ship it?")));
		await stalling(recorded, true);
		const sleeps = holdSleeps(recorded.space);

		try {
			const ran = runDurableObjectAlarm(stub);
			await vi.waitFor(() => expect(sleeps.asked).toContain(ANSWER_MS), { timeout: 3000 });
			await stalling(recorded, false);
			sleeps.end();
			expect(await ran).toBe(true);
		} finally {
			sleeps.end();
			await stalling(recorded, false);
		}

		expect(await outboxRows(stub)).toBe(1);
		expect(await published(recorded)).toEqual([]);
		const retry = heldAt(recorded.space) + 7500;
		expect(await alarmOf(recorded)).toBe(retry);

		holdWorkspace(recorded.space, retry);
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect((await changes(recorded)).map((change) => change.type)).toEqual(["opened"]);
		expect(await outboxRows(stub)).toBe(0);
	});

	it("keeps its back-off through a restart: each refusal in a row doubles the wait, however often the store restarts", async () => {
		const recorded = await recording();
		holdTheOutbox(recorded.space);
		const { store, stub } = recorded;
		await accepting(recorded, false);
		await rolling(recorded, 0);
		await run(store.open(question("Ship it?")));
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		const first = await retryAt(stub);
		expect(first - heldAt(recorded.space)).toBe(10_000);

		// What the store keeps of when the outbox tries again (the alarm is the earliest of every job's time, and the attention
		// job's is sooner). The store restarts before each try, as one that sleeps between them does.
		let at = first;
		const waits: Array<number> = [];

		for (let attempt = 0; attempt < 3; attempt += 1) {
			holdWorkspace(recorded.space, at);
			// oxlint-disable-next-line no-await-in-loop -- each try follows the restart before it.
			await evictDurableObject(stub);
			// oxlint-disable-next-line no-await-in-loop -- each try follows the restart before it.
			expect(await runDurableObjectAlarm(stub)).toBe(true);
			// oxlint-disable-next-line no-await-in-loop -- each try is read once it has run.
			const next = await retryAt(stub);
			waits.push(next - at);
			at = next;
		}

		expect(waits).toEqual([20_000, 40_000, 80_000]);
	});

	it("tells a store that wakes the time its last try put the outbox off to, not that it is due now", async () => {
		const recorded = await recording();
		holdTheOutbox(recorded.space);
		const { store, stub } = recorded;
		await accepting(recorded, false);
		await rolling(recorded, 0);
		await run(store.open(question("Ship it?")));
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		const dueAt = await retryAt(stub);
		expect(dueAt - heldAt(recorded.space)).toBe(10_000);

		// What the job says, once the store restarted, of when it is next due, with a change waiting.
		await evictDurableObject(stub);

		const next = outboxJob.next;
		expect(next).toBeDefined();

		const said = await runInDurableObject(stub, (_object, state) => {
			// SAFETY: `next` reads the outbox, the streaks and the clock, and calls nothing of the host.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a host with none of its calls: a whole one would answer, with what the test made up, a call `next` makes by mistake
			const host = {} as Host["Service"];

			return Effect.runPromise(
				(next ?? Effect.succeed(null)).pipe(
					Effect.provide(
						Layer.mergeAll(OutboxStore.layer, JobStreaks.layer).pipe(
							Layer.provide(SqliteClient.layer({ storage: state.storage })),
							Layer.merge(Layer.succeed(AskEvents, AskEvents.of({ publish: () => Effect.void }))),
							Layer.merge(Layer.succeed(Host, host)),
							Layer.merge(Layer.succeed(Clock.Clock, storeClock(state))),
						),
					),
				),
			);
		});

		expect(said).toBe(dueAt);
	});

	it("writes nothing for a change that didn't happen", async () => {
		const recorded = await recording();
		holdTheOutbox(recorded.space);
		const { store, stub } = recorded;
		const asked = await run(store.open(question("Ship it?")));
		const refused = await run(Effect.flip(store.reply(asked.id, yes(2), ADA_IN_PERSON)));
		expect(refused._tag).toBe("AskChanged");
		expect(await outboxRows(stub)).toBe(1);
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect((await changes(recorded)).map((change) => change.type)).toEqual(["opened"]);
	});

	it("hands over at most a hundred changes at a time", async () => {
		const recorded = await recording();
		holdTheOutbox(recorded.space);
		const { store, stub } = recorded;
		// The first ask through the store client, as the core opens one, so the store learns whose it
		// is. The other 149 run the store's own `open` inside it, each in its own transaction with its
		// change and its alarm, as a call does, but in one round trip (`inStore`): under a loaded full
		// run each call into a store waits its turn (measured: 150 calls took 3-12 s there against
		// 0.06-0.17 s alone, while the same CPU work in the test took 1.4-2.3 times as long), which is
		// not what this checks.
		await run(store.open(question("Is 0 the one?")));
		await inStore(
			stub,
			ADA.id,
			Effect.forEach(
				Array.from({ length: 149 }, (_, index) => index + 1),
				(index) => open(question(`Is ${index} the one?`)),
				{ discard: true },
			),
		);
		expect(await outboxRows(stub)).toBe(150);

		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		for (let runs = 0; runs < 5 && (await outboxRows(stub)) > 0; runs += 1) {
			// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
			expect(await runDurableObjectAlarm(stub)).toBe(true);
		}

		expect((await published(recorded)).map((batch) => batch.length)).toEqual([100, 50]);
		expect(await outboxRows(stub)).toBe(0);
	});

	it("reads no more of the outbox than a batch can take", async () => {
		// Three changes of about 600 KiB each: the second passes a batch's bytes, the third is unread.
		const large = Array.from({ length: 3 }, (_, index) => ({
			type: "closed" as const,
			reason: String(index).repeat(600 * 1024),
			id: crypto.randomUUID(),
			at: "2026-11-18T12:00:00.000Z",
			workspace: "acme",
			person: ADA.id,
			askId: "rvw4plnm",
			actor: ADA,
		}));

		const read = await runInDurableObject(personStub(crypto.randomUUID(), ADA.id), (_o, state) =>
			Effect.runPromise(
				Effect.gen(function* () {
					const outbox = yield* OutboxStore;
					yield* outbox.append(large);

					return yield* outbox.next(OUTBOX_BATCH, OUTBOX_BATCH_BYTES);
				}).pipe(
					Effect.provide(
						OutboxStore.layer.pipe(Layer.provide(SqliteClient.layer({ storage: state.storage }))),
					),
				),
			),
		);

		expect(read.map((row) => row.change.id)).toEqual(large.slice(0, 2).map((change) => change.id));
	});

	it("hands over at most a mebibyte at a time", async () => {
		const recorded = await recording();
		holdTheOutbox(recorded.space);
		const { store, stub } = recorded;
		const opened: Array<string> = [];

		// Five reviews of about 240 KiB each, within an ask's 256 KiB: four fit a mebibyte, not five.
		for (let index = 0; index < 5; index += 1) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const big = await run(store.open(review(`Big ${index}`, "x".repeat(240 * 1024))));
			opened.push(big.id);
		}

		for (const text of ["Ship it?", "Merge it?"]) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			opened.push((await run(store.open(question(text)))).id);
		}

		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		for (let runs = 0; runs < 5 && (await outboxRows(stub)) > 0; runs += 1) {
			// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
			expect(await runDurableObjectAlarm(stub)).toBe(true);
		}

		const batches = await published(recorded);
		expect(batches.map((batch) => batch.length)).toEqual([4, 3]);
		expect(batches.flat().map((change) => change.askId)).toEqual(opened);
		expect(await outboxRows(stub)).toBe(0);
	});
});
