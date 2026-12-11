// A host's call to a workspace's core that the core refuses, as a new core refuses `ready` until its
// stores answer, and whose answer the host takes a moment after the core gave it, as hosted's control
// plane and edge do across the Workers for Platforms dispatch that reaches each core. How the core's
// call ends is read from the edge test Worker's tail (vitest.config.ts, `core-tail`), as Workers Logs
// records it in production: there, every such refusal the core threw ended as cancelled for having
// hung, a Workers Issue on the core, while every call the core answered ended as answered. So the
// core answers its refusals as values (`ServiceResult`), and its callers read them through its
// adapter (`coreCalls`), which raises them in the caller's own invocation.
//
// The host is `LateCaller` (./worker.ts), a Durable Object whose input gate stays closed for
// `TAKES_MS` after it calls, so the core's answer waits that long to be taken. A store that doesn't
// answer is the workspace's store refusing every call as the platform refuses one it couldn't
// deliver (`Space.unreachable`, ./worker.ts), as a new core's store does for its first seconds.
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { personName } from "../../src/core/space/rpc.ts";
import { workspaceStub } from "../core/stores.ts";
import { core, OWNER } from "./helpers.ts";
import type { Person, Space } from "./worker.ts";

/** How one of the core's calls ended, as its tail tells it. */
interface Ended {
	readonly method: string;
	readonly outcome: string;
	readonly exceptions: ReadonlyArray<string>;
}

/**
 * How long the host takes to take the core's answer: well past the moment the core is done with the
 * call, as an answer crossing to another Worker is, and well within the test's time.
 */
const TAKES_MS = 50;

/** The Worker that keeps how each of the core's calls ended, which only this file's project binds. */
const coreTail = () => {
	const tail = env.CORE_TAIL;

	if (tail === undefined) {
		throw new Error("Only the upload-workers project binds CORE_TAIL (vitest.config.ts).");
	}

	return tail;
};

/**
 * The calls to `method` the core ended since the tail was last cleared, once at least one has: a
 * call's tail is handed over only once it has ended, so it is polled for, for 5 s at most. The tail
 * is cleared after.
 */
const endedOnce = async (method: string): Promise<ReadonlyArray<Ended>> => {
	let ended: Array<Ended> = [];

	for (let tries = 0; tries < 100 && !ended.some((call) => call.method === method); tries++) {
		// oxlint-disable-next-line no-await-in-loop -- polled one read after another until the tail has arrived
		await scheduler.wait(tries === 0 ? 0 : 50);
		// oxlint-disable-next-line no-await-in-loop -- as above
		ended = await (await coreTail().fetch("http://core-tail/")).json();
	}

	await coreTail().fetch("http://core-tail/?clear");
	const calls = ended.filter((call) => call.method === method);

	if (calls.length === 0) {
		throw new Error(`No call to ${method} ended within 5 s.`);
	}

	return calls;
};

/** A host of its own for a workspace, which takes the core's answers late. */
const host = (space: string) => exports.LateCaller.getByName(space);

/** Steers a workspace's store to refuse every call and upgrade, as a new core's store does at first. */
const refusing = async (space: string) => {
	await runInDurableObject(workspaceStub(space), (instance: Space) => {
		instance.unreachable = "the store isn't up yet";
	});
};

/** A new workspace, whose store refuses every call, as a new core's store does at first. */
const unanswering = async () => {
	const space = crypto.randomUUID();
	await refusing(space);

	return space;
};

/** A workspace no call has reached, whose store answers. */
const answering = () => crypto.randomUUID();

/** What the core answered a refusal with, as its adapter raises it in the host: its code. */
const UNREACHABLE = "StoreUnreachable";

/** How a call the core ended as answered reads in its tail. */
const answered = (method: string): ReadonlyArray<Ended> => [
	{ method, outcome: "ok", exceptions: [] },
];

describe("a host's call to the core, its answer taken a moment late", () => {
	it("ends as answered when the core answers ready", async () => {
		await coreTail().fetch("http://core-tail/?clear");
		const space = answering();

		expect(await host(space).ready(space, TAKES_MS)).toBe("answered");
		expect(await endedOnce("ready")).toEqual(answered("ready"));
	});

	it("ends as answered when the core refuses ready, as it does until a new core's stores answer", async () => {
		const space = await unanswering();
		await coreTail().fetch("http://core-tail/?clear");

		expect(await host(space).ready(space, TAKES_MS)).toBe(UNREACHABLE);
		expect(await endedOnce("ready")).toEqual(answered("ready"));
	});

	it("ends as answered when the core refuses pause, as it does until a new core's stores answer", async () => {
		const space = await unanswering();
		await coreTail().fetch("http://core-tail/?clear");

		expect(await host(space).pause(space, [], 1, TAKES_MS)).toBe(UNREACHABLE);
		expect(await endedOnce("pause")).toEqual(answered("pause"));
	});

	it("ends as answered when a deployment's own readiness after the core's isn't ready, answering its code", async () => {
		await coreTail().fetch("http://core-tail/?clear");
		const space = answering();

		expect(await host(space).hookedReady(space, TAKES_MS)).toBe(UNREACHABLE);
		expect(await endedOnce("ready")).toEqual(answered("ready"));
	});

	it("ends as answered when the core answers a socket's upgrade 503, its store unanswered", async () => {
		const space = answering();
		const caller = { ...OWNER, space };
		const issued = await core().EventTickets_issue(caller, { feed: "workspace" });

		if (issued.status !== 201) {
			throw new Error(`The ticket was refused: ${issued.status}`);
		}

		await refusing(space);
		await coreTail().fetch("http://core-tail/?clear");

		expect(await host(space).upgrade(issued.body.ticket, "core", TAKES_MS)).toBe("status 503");
		expect(await endedOnce("fetch")).toEqual(answered("fetch"));
	});

	it("ends as answered when a core that can't run any call answers a socket's upgrade 500", async () => {
		await coreTail().fetch("http://core-tail/?clear");
		const space = answering();

		expect(await host(space).upgrade("a-ticket", "misplaced", TAKES_MS)).toBe("status 500");
		expect(await endedOnce("fetch")).toEqual(answered("fetch"));
	});

	it("ends as answered when a core whose call died answers a socket's upgrade 500", async () => {
		const space = answering();
		const issued = await core().EventTickets_issue({ ...OWNER, space }, { feed: "own" });

		if (issued.status !== 201) {
			throw new Error(`The ticket was refused: ${issued.status}`);
		}

		// The core whose people's binding dies between the upgrade's two asks for its store.
		const people = exports.Person.get(exports.Person.idFromName(personName(space, OWNER.actor.id)));

		const arm = (armed: boolean) =>
			runInDurableObject(people, (instance: Person) => {
				instance.dyingIds.armed = armed;
				instance.dyingIds.asked = 0;
			});

		await arm(true);
		await coreTail().fetch("http://core-tail/?clear");

		expect(await host(space).upgrade(issued.body.ticket, "dying", TAKES_MS)).toBe("status 500");
		await arm(false);
		expect(await endedOnce("fetch")).toEqual(answered("fetch"));
	});

	// The form a caller naming no `rpc` is answered in, for one release: the core throws its refusal
	// as it did, so the tail tells a throw from an answer. Deleted with log/legacy.ts.
	it("ends as cancelled for having hung when a caller naming no rpc takes the thrown refusal late, as 0.10.0 callers did", async () => {
		const space = await unanswering();
		await coreTail().fetch("http://core-tail/?clear");

		expect(await host(space).readyNamingNone(space, TAKES_MS)).toBe(UNREACHABLE);
		expect(await endedOnce("ready")).toEqual([
			{ method: "ready", outcome: "exception", exceptions: [expect.stringContaining("hung")] },
		]);
	});
});

describe("a host's call to the core, its answer taken at once", () => {
	it("ends as answered when the core refuses ready", async () => {
		const space = await unanswering();
		await coreTail().fetch("http://core-tail/?clear");

		expect(await host(space).ready(space, 0)).toBe(UNREACHABLE);
		expect(await endedOnce("ready")).toEqual(answered("ready"));
	});
});
