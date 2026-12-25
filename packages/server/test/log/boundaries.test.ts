// Where the core and the edge write their lines, and what leaves them when something fails, in the
// edge's test Worker: a real store, the core it is in, and the edge reaching that core through a
// service binding, as a deployment composes them.
import type { Reply } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect, Predicate } from "effect";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import type { Core } from "../../src/core/index.ts";
import { RETRY_AFTER_MS } from "../../src/core/space/alarm.ts";
import { personName, STORE_HEADER } from "../../src/core/space/rpc.ts";
import { RetryLater, rpcOf } from "../../src/edge/index.ts";
import { servingSessions } from "../../src/edge/mcp/cancel.ts";
import { coreCalls } from "../../src/rpc/calls.ts";
import type { Caller } from "../../src/rpc/index.ts";
import type { CoreRpc } from "../../src/rpc/wire.ts";
import { holdWorkspace, releaseWorkspace } from "../core/clock.ts";
import { drain, personStub, workspaceStub } from "../core/stores.ts";
import {
	api,
	BASE,
	core,
	deploy,
	fetchEdge,
	json,
	opened,
	OWNER,
	question,
	reply,
} from "../edge/helpers.ts";
import { GARBLED, MISPLACED } from "../edge/worker.ts";
import type { Person, Space, UnencodablePerson, Unready } from "../edge/worker.ts";
import type { JsonObject } from "../json.ts";
import { rejected, settled } from "../settled.ts";

const METHODS = ["error", "warn", "info", "debug", "log", "trace"] as const;

type Method = (typeof METHODS)[number];

let spies: Record<Method, MockInstance>;

/** Records `console[method]`'s calls, and writes nothing. */
const spy = (method: Method): MockInstance =>
	vi.spyOn(console, method).mockImplementation(() => {});

beforeEach(() => {
	spies = {
		error: spy("error"),
		warn: spy("warn"),
		info: spy("info"),
		debug: spy("debug"),
		log: spy("log"),
		trace: spy("trace"),
	};
});

afterEach(() => {
	vi.restoreAllMocks();
});

/** A line as the console was handed it: the method, and its one argument. */
interface Written {
	readonly method: Method;
	readonly line: JsonObject;
	readonly args: ReadonlyArray<unknown>;
}

/** Every console call, as the method called and what it was handed, by method. */
const written = (): Array<Written> =>
	METHODS.flatMap((method) =>
		spies[method].mock.calls.map((args) => {
			const first: JsonObject | undefined = args[0];

			return { method, args, line: Predicate.isObjectOrArray(first) ? first : {} };
		}),
	);

/** The lines naming `event`. */
const named = (event: string) => written().filter(({ line }) => line["event"] === event);

/** Everything the console was handed, as text, an error's message and stack included. */
const allText = () =>
	JSON.stringify(
		written().map(({ args }) => args),
		// oxlint-disable-next-line anti-slop/no-unknown-parameters -- conflict: JSON.stringify hands its replacer any value, and typed any, as the replacer's signature has it, its return is one no-unsafe-return refuses
		(_key, value: unknown) =>
			value instanceof Error
				? { name: value.name, message: value.message, stack: value.stack }
				: value,
	);

const DAY = 24 * 60 * 60_000;

/** Something only this test wrote, short enough that `JSON.parse` quotes all of it in its error. */
const secret = () => `tulip-${Math.floor(Math.random() * 10_000)}`;

/** An answer in the person's own words, which its store fails on as it reads them (`GARBLED`). */
const garbled = (words: string): Reply => ({
	outcome: "answered",
	version: 1,
	answers: [{ question: "1", selected: [], text: `${GARBLED}${words}` }],
});

const pause = (ms: number) =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

/** Waits until `ready` holds, checking every 50 ms, for up to four seconds: inside a test's five. */
const until = async (ready: () => boolean, what: string) => {
	for (let tried = 0; tried < 80; tried++) {
		if (ready()) {
			return;
		}

		// oxlint-disable-next-line no-await-in-loop -- a poll: each try runs once the one before it has found nothing yet, as waiting on the store's state must
		await pause(50);
	}

	throw new Error(`Never ${what}.`);
};

// A core being made or updated, from the cores port, and from the people port inside an effect.
const later = () => new RetryLater("This workspace's core is being updated. Try again.");

/** A 2025-era client's cancel of its call 3, in its session. */
const cancelling = {
	jsonrpc: "2.0",
	method: "notifications/cancelled",
	params: { requestId: 3 },
};

const serve = async () => new Response(null, { status: 202 });

/** The tests as a caller of a core, through its adapter: a caller of their own, never the edge. */
const TESTS = { service: { name: "loopback-boundaries-test" }, event: "test.core_failed" };

/** What a core answers a call whose store never answered, as its adapter raises it in the caller. */
const UNREACHABLE = {
	remote: true,
	error: { code: "StoreUnreachable", message: "A store didn't answer. The callee logged why." },
};

/**
 * Steers every person's store to fail as it gets ready, as `through` says, with an error quoting
 * `words` that carries `marks`, as the platform marks a failure, while `during` runs.
 */
const unreadyWhile = async <A>(
	words: string,
	marks: Readonly<Record<string, boolean>>,
	during: () => Promise<A>,
	through: Unready = "defect",
): Promise<A> => {
	const any = exports.Person.get(exports.Person.idFromName(personName("default", "owner")));

	const steer = (
		unready: string | undefined,
		unreadyMarks: typeof marks | undefined,
		unreadyThrough: Unready,
	) =>
		runInDurableObject(any, (instance: Person) => {
			instance.recording.unready = unready;
			instance.recording.unreadyMarks = unreadyMarks;
			instance.recording.unreadyThrough = unreadyThrough;
		});

	await steer(words, marks, through);

	try {
		return await during();
	} finally {
		await steer(undefined, undefined, "defect");
	}
};

/**
 * The agents' ends of the waits the tests put in a store, kept for as long as this file runs: an end
 * that nothing holds is collected as garbage sooner or later, which closes the store's end too, and
 * the store then logs a close that no test made.
 */
const agentEnds: Array<WebSocket> = [];

/** An inbox socket's upgrade, as the core hands one to a person's store: its ticket's secret. */
const inboxUpgrade = () =>
	new Request("http://space/events?ticket=secret", { headers: { Upgrade: "websocket" } });

/**
 * A person's store whose alarm is set, for its outbox's change the refusing port left there, and
 * which fails as it gets ready the next time it runs, as `through` says, with an error quoting
 * `words`; `meanwhile` runs inside it first. What its alarm then throws, if anything, and when it's
 * set for after.
 */
const failingAlarm = async (
	words: string,
	meanwhile: (state: DurableObjectState) => void = () => undefined,
	through: Unready = "defect",
) => {
	const person = `unready-${crypto.randomUUID()}`;

	const caller: Caller = {
		space: "default",
		actor: { id: person, name: person },
		role: "member",
		freshUntil: "unbounded",
	};

	const store = exports.Person.get(exports.Person.idFromName(personName("default", person)));

	const steer = (accepting: boolean, unready: string | undefined, unreadyThrough: Unready) =>
		runInDurableObject(store, (instance: Person) => {
			instance.recording.accepting = accepting;
			instance.recording.unready = unready;
			instance.recording.unreadyThrough = unreadyThrough;
		});

	let thrown: unknown;
	let from = 0;
	let to = 0;
	await steer(false, undefined, "defect");

	try {
		// An ask opened leaves its store's outbox a change, which the refusing port leaves there:
		// its alarm runs once, and is set again for the change's next try.
		await core().askQuestion(
			caller,
			{
				questions: [{ question: "Ready?", options: [{ label: "Yes" }, { label: "No" }] }],
				project: "log-test",
			},
			undefined,
			undefined,
			undefined,
		);
		await runDurableObjectAlarm(store);
		await until(() => named("core.ask_events_refused").length > 0, "tried the port");
		// The next time it runs, the store fails as it gets ready.
		await steer(false, words, through);
		await runInDurableObject(store, (_instance: Person, state) => meanwhile(state));
		from = Date.now();
		thrown = await rejected(runDurableObjectAlarm(store));
		to = Date.now();
	} finally {
		await steer(true, undefined, "defect");
	}

	const at = await runInDurableObject(store, (_instance: Person, state) =>
		state.storage.getAlarm(),
	);

	return { thrown, at, from, to };
};

/** Someone in the workspace `space`, as a gate lets them in. */
const member = (space: string, person: string): Caller => ({
	space,
	actor: { id: person, name: person },
	role: "member",
	freshUntil: "unbounded",
});

/**
 * Steers a store to reject every call while `during` runs, with an error quoting `words`, as the
 * platform rejects a call to an object it can't reach, and then to answer again.
 */
const unreachableWhile = async <A>(
	stub: DurableObjectStub<Person> | DurableObjectStub<Space>,
	words: string,
	during: () => Promise<A>,
): Promise<A> => {
	const steer = (unreachable: string | undefined) =>
		runInDurableObject(stub, (instance: Person | Space) => {
			instance.unreachable = unreachable;
		});

	await steer(words);

	try {
		return await during();
	} finally {
		await steer(undefined);
	}
};

/**
 * An ask `owner`'s agent raises in `space`, which they share with the whole workspace, its relay
 * sent, so the workspace's store points everyone in it to the ask.
 */
const sharedBy = async (space: string, owner: string) => {
	const caller = member(space, owner);

	const asked = await core().askQuestion(
		caller,
		{
			questions: [{ question: "Shared?", options: [{ label: "Yes" }, { label: "No" }] }],
			project: "log-test",
		},
		undefined,
		undefined,
		undefined,
	);

	if (asked.outcome !== "started") {
		throw new Error(`The question was ${asked.outcome}.`);
	}

	const set = await core().Asks_setAudience(caller, {
		id: asked.askId,
		owner,
		workspace: true,
		groups: [],
		canDecide: false,
	});

	expect(set.status).toBe(200);
	await drain(personStub(space, owner), "relay");

	return asked.askId;
};

describe("a failure at a boundary", () => {
	it("logs a core defect once, as the core's error, and the edge pages it at once, both naming the core's incident", async () => {
		const askId = await question(`Garbled once? ${crypto.randomUUID()}`);

		const response = await reply(askId, garbled(secret()));

		expect(response.status).toBe(500);
		const body: { readonly message: string } = await response.json();
		expect(body).toEqual({
			code: "server.defect",
			message: expect.stringMatching(/^Something went wrong in Loopback\. Incident \S+\.$/),
		});
		const incident = /Incident (\S+)\.$/.exec(body.message)?.[1];
		const errors = written().filter(({ method }) => method === "error");
		// Two error lines. The core's, where the call died, naming the call, the space it was for and
		// the incident its answer carried; then the edge's, the first alerted Worker to read the answer,
		// which pages at once: the incident the caller quotes, the same call and space, the code, and
		// the core's incident, which leads to the core's line.
		expect(errors).toEqual([
			{
				method: "error",
				args: [expect.anything()],
				line: expect.objectContaining({
					event: "core.call_died",
					message: "A call to the core died",
					"service.name": "loopback-core",
					"exception.type": "SyntaxError",
					"exception.stacktrace": expect.stringMatching(/^SyntaxError\n {4}at /),
					"loopback.call": "Asks_reply",
					"loopback.space.id": "default",
					"loopback.incident.id": expect.any(String),
				}),
			},
			{
				method: "error",
				args: [expect.anything()],
				line: expect.objectContaining({
					message: "A call to the core failed, as the core answered",
					event: "edge.core_failed",
					"error.type": "CallDied",
					"exception.type": "CallFailed",
					"service.name": "loopback-edge",
					"loopback.request.id": incident,
					"loopback.call": "Asks_reply",
					"loopback.space.id": "default",
				}),
			},
		]);
		expect(errors[1]?.line["loopback.incident.id"]).toBe(errors[0]?.line["loopback.incident.id"]);
		// Nothing of what failed: the core's line holds it.
		expect(JSON.stringify(errors[1]?.line)).not.toContain("SyntaxError");
		expect(named("edge.request_died")).toEqual([]);
	});

	it("never takes a client's CF-Ray as the incident id, only one shaped as Cloudflare's", async () => {
		const marker = `planted marker ${secret()}`;

		const failed = async (ray: string) => {
			const askId = await question(`Garbled with a ray? ${crypto.randomUUID()}`);

			const response = await api(`/asks/${askId}/reply?owner=owner`, {
				...json(garbled(secret())),
				headers: { "Content-Type": "application/json", "CF-Ray": ray },
			});

			expect(response.status).toBe(500);
			const body: { readonly message: string } = await response.json();

			return /Incident (.+)\.$/.exec(body.message)?.[1];
		};

		// A ray the client wrote, any words at all, is no id of the edge's: the incident is its own.
		const planted = await failed(marker);
		expect(planted).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
		expect(allText()).not.toContain(marker);
		// One shaped as Cloudflare writes its own is the request's id, on the line and in the answer.
		const ray = "8f1c2d3e4a5b6c7d-LHR";
		expect(await failed(ray)).toBe(ray);
		expect(named("edge.core_failed").map(({ line }) => line["loopback.request.id"])).toEqual([
			planted,
			ray,
		]);
	});

	it("names no workspace on the edge's warning for a call to the core no gate vouched for", async () => {
		// A workspace read from a ticket anyone can type is a stranger's word.
		const stranger = secret();

		const failing = deploy({
			cores: () => ({
				of: () =>
					new Proxy(rpcOf(env.CORE), {
						get: (target, name) => {
							if (name === "fetch") {
								return async () => {
									throw Object.assign(new Error("The core's own failure."), { remote: true });
								};
							}

							// oxlint-disable-next-line anti-slop/no-reflect-get, quality/no-reflect-get -- a Proxy forwards any key its target answers, as an RPC stub answers any; no typed access names them all
							const value: unknown = Reflect.get(target, name);

							return value;
						},
					}),
			}),
		});

		const response = await fetchEdge(
			`${BASE}/events`,
			{
				headers: {
					Upgrade: "websocket",
					"Sec-WebSocket-Protocol": `loopback.v1, loopback.ticket.${stranger}.${"a".repeat(64)}.secret`,
				},
			},
			failing,
		);

		expect(response.status).toBe(500);
		expect(named("edge.core_failed").map(({ method, line }) => [method, line])).toEqual([
			[
				"warn",
				{
					message: "A call to the core failed, which the core logged",
					event: "edge.core_failed",
					"service.name": "loopback-edge",
					"service.version": expect.any(String),
					"loopback.request.id": expect.any(String),
					"loopback.call": "fetch",
				},
			],
		]);
		expect(allText()).not.toContain(stranger);
	});

	it("names a deployment port's own remote failure neutrally, claiming nothing of the core", async () => {
		const words = secret();

		// A people service the deployment reaches over RPC, whose failure comes back marked remote: no
		// call to the core, which has no line for it.
		const failing = deploy({
			people: () => ({
				list: () =>
					Effect.die(
						Object.assign(new Error(`The people service failed: ${words}`), { remote: true }),
					),
			}),
		});

		const response = await api("/people", { edge: failing });

		expect(response.status).toBe(500);
		const body: { readonly message: string } = await response.json();
		const incident = /Incident (\S+)\.$/.exec(body.message)?.[1];
		expect(named("edge.core_failed")).toEqual([]);
		expect(named("edge.remote_failed").map(({ method, line }) => [method, line])).toEqual([
			[
				"warn",
				{
					message: "A call over RPC failed, which the Worker it reached logged",
					event: "edge.remote_failed",
					"service.name": "loopback-edge",
					"service.version": expect.any(String),
					"loopback.request.id": incident,
				},
			],
		]);
		expect(written().filter(({ method }) => method === "error")).toEqual([]);
		expect(allText()).not.toContain(words);
	});

	it("disposes of a core stub through `using`, on the stub itself", async () => {
		// SAFETY: the test project binds CORE_ROUTER to the test Worker's CoreRouter, whose handle on
		// the core serves `whoami` as the core does, the one call this test makes through it.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the router's handle serves one of the core's calls, all the test reaches it for; a handle serving every call would be the core again
		const router = env.CORE_ROUTER as Fetcher & {
			readonly core: () => Promise<CoreRpc & Disposable>;
		};

		// A core a router hands back over RPC: a stub its holder lets go of once done with it.
		const stub = coreCalls(await router.core(), TESTS);
		expect((await stub.Session_whoami(OWNER, {})).status).toBe(200);

		const disposing = () => {
			using held = stub;

			return held;
		};

		expect(disposing).not.toThrow();
		// Let go of, it is let go of: the stub serves nothing more.
		await expect(stub.Session_whoami(OWNER, {})).rejects.toThrow(
			"RPC stub used after being disposed",
		);
	});

	it("never lets user text in a foreign error reach a stored line, an error that leaves the core, or the 500 body", async () => {
		const words = secret();
		// What the store's reading of the words throws quotes them.
		expect(() => {
			const parsed: unknown = JSON.parse(`${GARBLED}${words}`);

			return parsed;
		}).toThrow(words);
		const askId = await question(`Garbled with words? ${crypto.randomUUID()}`);

		// Through the edge, as the inbox replies.
		const response = await reply(askId, garbled(words));
		const body = await response.text();

		// And straight over the binding the edge reaches the core by, read by its adapter: what the
		// core answered, raised in the caller.
		const thrown: unknown = await rejected(
			core().Asks_reply(OWNER, { id: askId, owner: "owner", reply: garbled(words) }),
		);

		expect(response.status).toBe(500);
		expect(body).not.toContain(words);
		assert.instanceOf(thrown, Error);
		// Marked as a failure another Worker logged, which is how the edge knows the core logged it.
		expect(thrown).toMatchObject({ remote: true, error: { code: "CallDied" } });
		const { name, message, stack } = thrown;
		expect(JSON.stringify({ name, message, stack, thrown })).not.toContain(words);
		expect(named("core.call_died")).toHaveLength(2);
		expect(allText()).not.toContain(words);
	});

	it("answers a store result it can't encode as a died call, quoting nothing", async () => {
		const marker = `marker ${secret()}`;

		const store = exports.UnencodablePerson.get(
			exports.UnencodablePerson.idFromName(personName("default", "owner")),
		);

		// Its one operation answers `{ text: marker, n: NaN }`, which JSON can't carry.
		await runInDurableObject(store, (instance: UnencodablePerson) => {
			instance.unencodable.words = marker;
		});

		// SAFETY: the test project binds UNENCODABLE_CORE to that core Worker's Core entrypoint.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a binding the config names by its Worker's name is typed as the plain Fetcher; typing it by the Worker's config would have the test project's config refer to itself
		const unencodable = env.UNENCODABLE_CORE as Service<Core>;
		const deployment = deploy({ cores: () => ({ of: () => rpcOf(env.UNENCODABLE_CORE) }) });

		// Through the edge, as an inbox asks for a ticket onto its own feed.
		const response = await api("/events/tickets?feed=own", { method: "POST", edge: deployment });
		expect(response.status).toBe(500);
		const body: { readonly message: string } = await response.json();
		expect(body).toEqual({
			code: "server.defect",
			message: expect.stringMatching(/^Something went wrong in Loopback\. Incident \S+\.$/),
		});

		// Straight over the binding the edge reaches the core by, naming revision 2: what the core
		// answers, a value, never a throw, its incident the one its line names.
		const thrown = await unencodable.EventTickets_issue(
			{ ...OWNER, rpc: 2 },
			{ feed: "own", until: null },
		);

		expect(thrown).toEqual({
			rpc: 2,
			ok: false,
			error: {
				code: "CallDied",
				message: "The call died. The callee logged why.",
				incident: expect.any(String),
			},
		});

		// And the store's own answer to the core: a call that died, in fixed text.
		const answered = await settled(
			store.call("issueTicket", ["owner"], {
				revision: REVISION,
				reader: { id: "owner", groups: [] },
				store: { space: "default", person: "owner" },
			}),
		);

		expect(JSON.stringify(answered)).toContain('"name":"AnswerUnencodable"');

		// The store logs what it couldn't encode, where it happened, and the core the call that died,
		// for each of the two calls through the core; the store's own call, the third, the store alone.
		const storeLine = {
			method: "error",
			args: [expect.anything()],
			line: expect.objectContaining({
				event: "core.answer_unencodable",
				message: "A store couldn't encode its answer to a call, so the call died",
				"service.name": "loopback-core",
				"exception.type": "SchemaError",
				"loopback.operation": "issueTicket",
			}),
		};

		const coreLine = {
			method: "error",
			args: [expect.anything()],
			line: expect.objectContaining({
				event: "core.call_died",
				"exception.type": "AnswerUnencodable",
				"loopback.call": "EventTickets_issue",
				"loopback.space.id": "default",
			}),
		};

		const edgeLine = {
			method: "error",
			args: [expect.anything()],
			line: expect.objectContaining({ event: "edge.core_failed", "error.type": "CallDied" }),
		};

		expect(written().filter(({ method }) => method === "error")).toEqual([
			storeLine,
			coreLine,
			edgeLine,
			storeLine,
			coreLine,
			storeLine,
		]);
		// The answer names the incident of the core's own line for the call.
		expect(named("core.call_died")[1]?.line["loopback.incident.id"]).toBe(
			thrown.ok ? undefined : thrown.error.incident,
		);
		expect(named("core.store_unreachable")).toEqual([]);
		// Nothing the store answered with reaches a line, the core's answer, the store's answer or the
		// 500's body.
		expect(JSON.stringify(thrown)).not.toContain(marker);
		expect(JSON.stringify(answered)).not.toContain(marker);
		expect(JSON.stringify(body)).not.toContain(marker);
		expect(allText()).not.toContain(marker);
	});

	it("logs RetryLater as a warning, not an error, naming the reason the caller was given", async () => {
		const cores = deploy({
			cores: () => ({
				of: () => {
					throw later();
				},
			}),
		});

		const people = deploy({ people: () => ({ list: () => Effect.die(later()) }) });

		const answers = [await api("/asks", { edge: cores }), await api("/people", { edge: people })];

		expect(answers.map((answer) => answer.status)).toEqual([503, 503]);
		expect(written().filter(({ method }) => method === "error")).toEqual([]);
		expect(
			named("edge.retry_later").map(({ method, line }) => [
				method,
				line["exception.type"],
				line["service.name"],
				Predicate.isString(line["loopback.request.id"]),
				line["loopback.retry.reason"],
			]),
		).toEqual([
			["warn", "RetryLater", "loopback-edge", true, later().message],
			["warn", "RetryLater", "loopback-edge", true, later().message],
		]);
		// The line says why in that field, not that a core is being made or updated, which it may not be.
		expect(named("edge.retry_later").map(({ line }) => line["message"])).toEqual([
			"A request was asked to try again later, for the reason it was given",
			"A request was asked to try again later, for the reason it was given",
		]);
		expect(allText()).not.toContain("exception.stacktrace");
	});

	it("answers a call whose store didn't answer StoreUnreachable, with fixed text, logged once as a warning", async () => {
		const words = secret();
		const person = `unreachable-${crypto.randomUUID()}`;

		const caller: Caller = {
			space: "default",
			actor: { id: person, name: person },
			role: "member",
			freshUntil: "unbounded",
		};

		const store = exports.Person.get(exports.Person.idFromName(personName("default", person)));

		const steer = (unreachable: string | undefined) =>
			runInDurableObject(store, (instance: Person) => {
				instance.unreachable = unreachable;
			});

		let thrown: unknown;
		await steer(words);

		try {
			// Over the binding the edge reaches the core by, as a new core's first calls are made before
			// its stores answer: the platform rejects each call to the store, quoting what it likes.
			thrown = await rejected(core().Asks_read(caller, { id: "ask", owner: person }));
		} finally {
			await steer(undefined);
		}

		assert.instanceOf(thrown, Error);
		// The code a caller tells it by, as hosted's router does, and the code's fixed text: raised by
		// the adapter, in the caller, from the value the core answered.
		expect(thrown).toMatchObject({
			call: "Asks_read",
			error: { code: "StoreUnreachable", message: "A store didn't answer. The callee logged why." },
		});
		const { name, message, stack } = thrown;
		expect(JSON.stringify({ name, message, stack, thrown })).not.toContain(words);
		// Transient, as a new core's first seconds are, and not the operator's to fix: a warning.
		expect(named("core.store_unreachable").map(({ method, line }) => [method, line])).toEqual([
			[
				"warn",
				expect.objectContaining({
					message: "A store didn't answer a call to the core",
					"service.name": "loopback-core",
					"exception.type": "SpaceUnreachable",
					"loopback.call": "Asks_read",
					"loopback.space.id": "default",
				}),
			],
		]);
		expect(written().filter(({ method }) => method === "error")).toEqual([]);
		expect(allText()).not.toContain("exception.stacktrace");
		expect(allText()).not.toContain(words);
	});

	it("answers every call of a core that isn't configured NotConfigured, saying what the setting must be, logged once by the core and paged once by the edge", async () => {
		// A deployment that set its stores' location to no location, which the core's error quotes.
		const misplaced = coreCalls(rpcOf(env.MISPLACED_CORE), TESTS);

		const thrown: unknown = await rejected(misplaced.Session_whoami(OWNER, {}));

		assert.instanceOf(thrown, Error);
		expect(thrown).toMatchObject({
			error: {
				code: "NotConfigured",
				message: expect.stringMatching(/^LOOPBACK_STORE_LOCATION must be unset, empty, or one of /),
			},
		});
		const { name, message, stack } = thrown;
		expect(JSON.stringify({ name, message, stack, thrown })).not.toContain(MISPLACED);

		// Through the edge, it is answered as a setting the deployment lacks, never as a defect.
		const response = await api("/asks", {
			edge: deploy({ cores: () => ({ of: () => rpcOf(env.MISPLACED_CORE) }) }),
		});

		expect(response.status).toBe(500);
		expect(await response.json()).toEqual({
			code: "server.not_configured",
			message: expect.stringMatching(/^LOOPBACK_STORE_LOCATION must be unset, empty, or one of /),
		});
		// One error of the edge's, the adapter's, and no line of its own for the setting after it.
		expect(
			named("edge.core_failed").map(({ method, line }) => [method, line["error.type"]]),
		).toEqual([["error", "NotConfigured"]]);
		expect(named("edge.not_configured")).toEqual([]);
		expect(named("core.not_configured").map(({ method, line }) => [method, line])).toEqual([
			[
				"error",
				{
					message: "The core isn't configured, so no call can run",
					event: "core.not_configured",
					"exception.type": "Error",
					"exception.stacktrace": expect.stringMatching(/^Error\n {4}at /),
					"service.name": "loopback-core",
					"service.version": expect.any(String),
					"loopback.call": "Session_whoami",
					"loopback.space.id": "default",
				},
			],
			[
				"error",
				expect.objectContaining({
					event: "core.not_configured",
					"loopback.call": "Asks_list",
					"loopback.space.id": "default",
				}),
			],
		]);
		expect(allText()).not.toContain(MISPLACED);
	});

	it("answers a call StoreUnreachable while its core's store class isn't bound yet, logged once as a warning", async () => {
		const person = `unbound-${crypto.randomUUID()}`;

		const caller: Caller = {
			space: "default",
			actor: { id: person, name: person },
			role: "member",
			freshUntil: "unbounded",
		};

		// As a new core's readiness is polled: its first call, before its stores' classes are bound.
		const unbound = coreCalls(rpcOf(env.UNBOUND_CORE), TESTS);

		const thrown: unknown = await rejected(unbound.Asks_read(caller, { id: "ask", owner: person }));

		expect(thrown).toBeInstanceOf(Error);
		expect(thrown).toMatchObject(UNREACHABLE);
		expect(named("core.store_unreachable").map(({ method, line }) => [method, line])).toEqual([
			[
				"warn",
				{
					message: "A store didn't answer a call to the core",
					event: "core.store_unreachable",
					"exception.type": "SpaceUnreachable",
					"service.name": "loopback-core",
					"service.version": expect.any(String),
					"loopback.call": "Asks_read",
					"loopback.space.id": "default",
				},
			],
		]);
		expect(written().filter(({ method }) => method === "error")).toEqual([]);
		expect(allText()).not.toContain("exception.stacktrace");
	});

	it("fails a sharee's read as StoreUnreachable, logged once as a warning, when the owner's store never answers the workspace's", async () => {
		const words = secret();
		const space = crypto.randomUUID();
		const askId = await sharedBy(space, "bo");
		const ada = member(space, "ada");

		// Ada reads Bo's ask through the workspace's store, which reaches Bo's store for it, and Bo's
		// never answers: the workspace's store dies of it, and the core is a store away.
		const thrown = await unreachableWhile(personStub(space, "bo"), words, () =>
			rejected(core().Asks_read(ada, { id: askId, owner: "bo" })),
		);

		assert.instanceOf(thrown, Error);
		expect(thrown).toMatchObject(UNREACHABLE);
		const { name, message, stack } = thrown;
		expect(JSON.stringify({ name, message, stack, thrown })).not.toContain(words);
		expect(named("core.store_unreachable").map(({ method, line }) => [method, line])).toEqual([
			[
				"warn",
				{
					message: "A store didn't answer a call to the core",
					event: "core.store_unreachable",
					"exception.type": "SpaceUnreachable",
					"service.name": "loopback-core",
					"service.version": expect.any(String),
					"loopback.call": "Asks_read",
					"loopback.space.id": space,
				},
			],
		]);
		expect(named("core.call_died")).toEqual([]);
		expect(written().filter(({ method }) => method === "error")).toEqual([]);
		expect(allText()).not.toContain(words);
		// It passes: once Bo's store answers, so does the read.
		expect((await core().Asks_read(ada, { id: askId, owner: "bo" })).status).toBe(200);
	});

	it("fails a person's first call as StoreUnreachable when their workspace's store never answers their registration", async () => {
		const words = secret();
		const space = crypto.randomUUID();
		const cy = member(space, "cy");

		// Cy's store learns whose it is from Cy's first call, registering with the workspace's store
		// first, which never answers: Cy's store dies of it, and the core is a store away.
		const thrown = await unreachableWhile(workspaceStub(space), words, () =>
			rejected(core().Asks_read(cy, { id: "ask", owner: "cy" })),
		);

		assert.instanceOf(thrown, Error);
		expect(thrown).toMatchObject(UNREACHABLE);
		expect(named("core.store_unreachable").map(({ method, line }) => [method, line])).toEqual([
			[
				"warn",
				{
					message: "A store didn't answer a call to the core",
					event: "core.store_unreachable",
					"exception.type": "SpaceUnreachable",
					"service.name": "loopback-core",
					"service.version": expect.any(String),
					"loopback.call": "Asks_read",
					"loopback.space.id": space,
				},
			],
		]);
		expect(named("core.call_died")).toEqual([]);
		expect(written().filter(({ method }) => method === "error")).toEqual([]);
		expect(allText()).not.toContain(words);
		// Cy's store learned nothing, so their next call registers it, and runs.
		expect((await core().Asks_read(cy, { id: "ask", owner: "cy" })).status).toBe(404);
	});

	it("still pages a defect that died beside a store that never answered", async () => {
		const words = secret();
		const space = crypto.randomUUID();
		const dee = member(space, "dee");

		const steer = (dying: string | undefined) =>
			runInDurableObject(personStub(space, "dee"), (instance: Person) => {
				instance.dying = dying;
			});

		let thrown: unknown;
		await steer(words);

		try {
			// Dee's store dies twice at once: of a store that never answered, and of a defect beside it.
			thrown = await rejected(core().Asks_read(dee, { id: "ask", owner: "dee" }));
		} finally {
			await steer(undefined);
		}

		assert.instanceOf(thrown, Error);
		expect(thrown).toMatchObject({ error: { code: "CallDied" } });
		expect(named("core.call_died").map(({ method, line }) => [method, line])).toEqual([
			[
				"error",
				expect.objectContaining({
					message: "A call to the core died",
					"exception.type": "SpaceUnreachable",
					"loopback.failures": 2,
					"loopback.call": "Asks_read",
					"loopback.space.id": space,
				}),
			],
		]);
		expect(named("core.store_unreachable")).toEqual([]);
		expect(allText()).not.toContain(words);
	});

	it("leaves an unreachable owner's asks out of a shared page with a warning, not an error", async () => {
		const words = secret();
		const space = crypto.randomUUID();
		const askId = await sharedBy(space, "bo");
		const ada = member(space, "ada");

		// Ada's page reads Bo's shared ask from Bo's store, through the workspace's, and Bo's never
		// answers.
		const listed = await unreachableWhile(
			personStub(space, "bo"),
			words,
			async () => await core().Asks_list(ada, { open: true }),
		);

		expect(listed).toEqual({ status: 200, body: { items: [] } });
		expect(named("core.shared_asks_unreachable").map(({ method, line }) => [method, line])).toEqual(
			[
				[
					"warn",
					{
						message:
							"A person's store didn't answer for a page, so it leaves their shared asks out",
						event: "core.shared_asks_unreachable",
						"exception.type": "SpaceUnreachable",
						"service.name": "loopback-core",
						"service.version": expect.any(String),
						"loopback.owner.id": "bo",
						"loopback.reader.id": "ada",
					},
				],
			],
		);
		expect(named("core.shared_asks_unreadable")).toEqual([]);
		expect(written().filter(({ method }) => method === "error")).toEqual([]);
		expect(allText()).not.toContain(words);
		// It passes: once Bo's store answers, the page lists Bo's ask again.
		const again = await core().Asks_list(ada, { open: true });
		expect(again.status === 200 && again.body.items.map((ask) => ask.id)).toEqual([askId]);
	});

	it("logs a cancel the core couldn't be told of as a warning, with what failed only when the edge was first to see it", async () => {
		const words = secret();

		// The core's own failure, sent back over RPC, which it logged; and the edge's own.
		const fromTheCore = Object.assign(new Error(words), { remote: true });
		const atTheEdge = new TypeError(words);

		for (const [requestId, failure] of [
			["request-1", fromTheCore],
			["request-2", atTheEdge],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- the test's calls are made one after another, each once the one before it has answered: made together, they would interleave in the store, and a failure would no longer stop the ones after it
			const answered = await servingSessions(
				cancelling,
				{
					session: "session-1",
					requestId,
					cancel: async () => {
						throw failure;
					},
				},
				serve,
			);

			expect(answered.status).toBe(202);
		}

		expect(named("edge.cancel_not_passed").map(({ method, line }) => [method, line])).toEqual([
			[
				"warn",
				{
					message: "A cancelled MCP call couldn't be passed on to the core, so it goes on waiting",
					event: "edge.cancel_not_passed",
					"service.name": "loopback-edge",
					"service.version": expect.any(String),
					"loopback.request.id": "request-1",
				},
			],
			[
				"warn",
				{
					message: "A cancelled MCP call couldn't be passed on to the core, so it goes on waiting",
					event: "edge.cancel_not_passed",
					"exception.type": "TypeError",
					"service.name": "loopback-edge",
					"service.version": expect.any(String),
					"loopback.request.id": "request-2",
				},
			],
		]);
		expect(allText()).not.toContain(words);
	});

	it("answers a socket a store couldn't open with a 500 that says nothing of why, logged once", async () => {
		const words = secret();
		const store = exports.Person.get(exports.Person.idFromName(personName("default", "owner")));
		// A wait whose store header the store reads with `JSON.parse`, which quotes it as it fails.
		expect(() => {
			const parsed: unknown = JSON.parse(`${GARBLED}${words}`);

			return parsed;
		}).toThrow(words);

		const response = await store.fetch(
			new Request("http://space/wait/ask/1", {
				headers: { Upgrade: "websocket", [STORE_HEADER]: `${GARBLED}${words}` },
			}),
		);

		expect(response.status).toBe(500);
		const body = await response.text();
		expect(JSON.parse(body)).toEqual({
			code: "server.defect",
			message: "The store couldn't open the socket.",
		});
		expect(named("core.socket_failed").map(({ method, line }) => [method, line])).toEqual([
			[
				"error",
				expect.objectContaining({
					message: "A store couldn't open a socket",
					"service.name": "loopback-core",
					"exception.type": "SyntaxError",
				}),
			],
		]);
		expect(`${body}${allText()}`).not.toContain(words);
	});

	it.each([
		["reset", { durableObjectReset: true }],
		["marked retryable", { retryable: true }],
	])(
		"answers a socket its store was %s opening with a 503 asking for a retry, as a warning",
		async (_what, marks) => {
			const words = secret();

			const store = exports.Person.get(
				exports.Person.idFromName(personName("default", `reset-${crypto.randomUUID()}`)),
			);

			const response = await unreadyWhile(words, marks, () => store.fetch(inboxUpgrade()));

			expect(response.status).toBe(503);
			expect(response.headers.get("Retry-After")).toBe("1");
			const body = await response.text();
			expect(body).toBe("This store was reset. Try again.");
			expect(named("core.socket_reset").map(({ method, line }) => [method, line])).toEqual([
				[
					"warn",
					{
						message: "A store was reset as it opened a socket, so it's asked again",
						event: "core.socket_reset",
						"exception.type": "Error",
						"service.name": "loopback-core",
						"service.version": expect.any(String),
					},
				],
			]);
			expect(written().filter(({ method }) => method === "error")).toEqual([]);
			expect(`${body}${allText()}`).not.toContain(words);
		},
	);

	it.each([
		["reset", { durableObjectReset: true }],
		["marked retryable", { retryable: true }],
	])(
		"answers a socket whose store's SQL was %s with a 503 asking for a retry, as a warning",
		async (_what, marks) => {
			const words = secret();

			const store = exports.Person.get(
				exports.Person.idFromName(personName("default", `sql-reset-${crypto.randomUUID()}`)),
			);

			// The store's storage throws the marked error as it reads whose store it is, which SQLite on
			// a Durable Object hands back wrapped in a `SqlError`, the marks two levels down.
			const response = await unreadyWhile(words, marks, () => store.fetch(inboxUpgrade()), "sql");

			expect(response.status).toBe(503);
			expect(response.headers.get("Retry-After")).toBe("1");
			const body = await response.text();
			expect(body).toBe("This store was reset. Try again.");
			expect(named("core.socket_reset").map(({ method, line }) => [method, line])).toEqual([
				[
					"warn",
					{
						message: "A store was reset as it opened a socket, so it's asked again",
						event: "core.socket_reset",
						"exception.type": "StorageFailed",
						"service.name": "loopback-core",
						"service.version": expect.any(String),
					},
				],
			]);
			expect(written().filter(({ method }) => method === "error")).toEqual([]);
			expect(`${body}${allText()}`).not.toContain(words);
		},
	);

	it("writes every failure of a socket that failed twice, as loopback.failures", async () => {
		const words = secret();

		const store = exports.Person.get(
			exports.Person.idFromName(personName("default", `twice-${crypto.randomUUID()}`)),
		);

		// An error quoting the words first, and the reset beside it: the reset is no Cause's first.
		const response = await unreadyWhile(
			words,
			{ durableObjectReset: true },
			() => store.fetch(inboxUpgrade()),
			"twice",
		);

		expect(named("core.socket_reset").map(({ method, line }) => [method, line])).toEqual([
			[
				"warn",
				{
					message: "A store was reset as it opened a socket, so it's asked again",
					event: "core.socket_reset",
					"exception.type": "Error",
					"loopback.failures": 2,
					"service.name": "loopback-core",
					"service.version": expect.any(String),
				},
			],
		]);
		expect(written().filter(({ method }) => method === "error")).toEqual([]);
		expect(response.status).toBe(503);
		expect(allText()).not.toContain(words);
	});

	it("doesn't log a socket interrupted by its store's erasure as an error", async () => {
		const person = `erased-${crypto.randomUUID()}`;
		const store = exports.Person.get(exports.Person.idFromName(personName("default", person)));

		const issued = await core().EventTickets_issue(member("default", person), {
			feed: "own",
			until: null,
		});

		if (issued.status !== 201) {
			throw new Error(`No ticket: ${JSON.stringify(issued.body)}`);
		}

		// The store reads only its ticket's secret, after the ref the core reads it by.
		const spent = issued.body.ticket.slice(issued.body.ticket.indexOf(".") + 1);

		// The store is erased as the socket's accept asks whether to refuse its person, the erasure
		// interrupting the accept as it disposes of the runtime it ran in.
		await runInDurableObject(store, (instance: Person) => {
			instance.erasesOnAccept = true;
		});

		const response = await store.fetch(
			new Request(`http://space/events?ticket=${encodeURIComponent(spent)}`, {
				headers: { Upgrade: "websocket" },
			}),
		);

		expect(named("core.socket_failed")).toEqual([]);
		expect(named("core.socket_reset")).toEqual([]);
		expect(written().filter(({ method }) => method === "error")).toEqual([]);
		// Tried again, it reaches the store as its erasure left it.
		expect(response.status).toBe(503);
		expect(response.headers.get("Retry-After")).toBe("1");
		expect(await response.text()).toBe("This store was erased as it opened the socket. Try again.");
	});

	it("logs a wait's close that failed once, with its event, and throws nothing past the handler", async () => {
		const words = secret();

		const store = exports.Person.get(
			exports.Person.idFromName(personName("default", `closing-${crypto.randomUUID()}`)),
		);

		// A wait's socket the store holds closes, and the store fails as it gets ready to say so.
		const thrown = await unreadyWhile(words, {}, () =>
			rejected(
				runInDurableObject(store, (instance: Person, state) => {
					const { 0: agent, 1: server } = new WebSocketPair();
					agentEnds.push(agent);
					state.acceptWebSocket(server, ["wait:ask"]);
					server.serializeAttachment({ kind: "wait", askId: "ask" });

					return instance.webSocketClose(server, 1000, "The agent stopped waiting.");
				}),
			),
		);

		expect(thrown).toBeUndefined();
		expect(named("core.socket_close_failed").map(({ method, line }) => [method, line])).toEqual([
			[
				"error",
				expect.objectContaining({
					message: "A store couldn't tell its inboxes that an agent's wait closed",
					"service.name": "loopback-core",
					"exception.type": "Error",
				}),
			],
		]);
		expect(written()).toHaveLength(1);
		expect(allText()).not.toContain(words);
	});

	it("answers a socket its overloaded store refused with a 500, as an error, whatever else it's marked", async () => {
		const words = secret();

		const store = exports.Person.get(
			exports.Person.idFromName(personName("default", `overloaded-${crypto.randomUUID()}`)),
		);

		const response = await unreadyWhile(words, { retryable: true, overloaded: true }, () =>
			store.fetch(inboxUpgrade()),
		);

		expect(response.status).toBe(500);
		expect(named("core.socket_reset")).toEqual([]);
		expect(named("core.socket_failed").map(({ method }) => method)).toEqual(["error"]);
		expect(allText()).not.toContain(words);
	});

	it("answers a socket whose core died opening it 500 server.defect, naming the incident the core's line names, which the edge pages", async () => {
		const issued = await api("/events/tickets?feed=own", { method: "POST" });
		expect(issued.status).toBe(201);
		const { ticket }: { readonly ticket: string } = await issued.json();
		const store = exports.Person.get(exports.Person.idFromName(personName("default", "owner")));

		const arm = (armed: boolean) =>
			runInDurableObject(store, (instance: Person) => {
				instance.dyingIds.armed = armed;
				instance.dyingIds.asked = 0;
			});

		// The upgrade, through an edge in front of the core whose people's binding dies mid-call.
		await arm(true);

		const response = await fetchEdge(
			`${BASE}/events`,
			{
				headers: {
					Upgrade: "websocket",
					"Sec-WebSocket-Protocol": `loopback.v1, loopback.ticket.${ticket}`,
				},
			},
			deploy({ cores: () => ({ of: () => rpcOf(env.DYING_SOCKETS_CORE) }) }),
		);

		await arm(false);

		expect(response.status).toBe(500);
		const body: { readonly message: string } = await response.json();
		expect(body).toEqual({
			code: "server.defect",
			message: expect.stringMatching(/^Something went wrong in Loopback\. Incident \S+\.$/),
		});
		const incident = /Incident (\S+)\.$/.exec(body.message)?.[1];
		expect(incident).toEqual(expect.any(String));

		// The core's line, where the call died, names the incident its answer carries; the edge's
		// adapter, the first alerted Worker to read the answer, pages it naming the same.
		expect(
			named("core.call_died").map(({ method, line }) => [
				method,
				line["loopback.call"],
				line["loopback.incident.id"],
			]),
		).toEqual([["error", "fetch", incident]]);
		expect(
			named("edge.core_failed").map(({ method, line }) => [
				method,
				line["loopback.call"],
				line["error.type"],
				line["loopback.incident.id"],
			]),
		).toEqual([["error", "fetch", "CallDied", incident]]);
	});

	it("hands an inbox the 503 of a store reset as it opened, through the edge", async () => {
		const words = secret();
		const issued = await api("/events/tickets?feed=own", { method: "POST" });
		expect(issued.status).toBe(201);
		const { ticket }: { readonly ticket: string } = await issued.json();

		const response = await unreadyWhile(words, { durableObjectReset: true }, () =>
			fetchEdge(`${BASE}/events`, {
				headers: {
					Upgrade: "websocket",
					"Sec-WebSocket-Protocol": `loopback.v1, loopback.ticket.${ticket}`,
				},
			}),
		);

		expect(response.status).toBe(503);
		expect(response.headers.get("Retry-After")).toBe("1");
		expect(named("core.socket_reset").map(({ method }) => method)).toEqual(["warn"]);
		expect(written().filter(({ method }) => method === "error")).toEqual([]);
		expect(allText()).not.toContain(words);
	});

	it("logs a store's alarm that failed once, and sets it again ten seconds on rather than throwing", async () => {
		const words = secret();

		const { thrown, at, from, to } = await failingAlarm(words);

		expect(named("core.alarm_failed").map(({ method, line }) => [method, line])).toEqual([
			[
				"error",
				expect.objectContaining({
					message: "A store's alarm failed, and is tried again",
					"service.name": "loopback-core",
					"exception.type": "Error",
					"exception.stacktrace": expect.stringMatching(/^Error\n {4}at /),
				}),
			],
		]);
		// Nothing for the runtime to record as an uncaught exception, nor to give up on after a few tries.
		expect(thrown).toBeUndefined();
		expect(at).toBeGreaterThanOrEqual(from + RETRY_AFTER_MS);
		expect(at).toBeLessThanOrEqual(to + RETRY_AFTER_MS);
		expect(allText()).not.toContain(words);
	});

	it("hands the runtime only fixed text for an alarm that failed and can't be set again", async () => {
		const words = secret();

		// Its storage refuses the alarm too, with an error quoting the words.
		const { thrown } = await failingAlarm(words, (state) => {
			Object.assign(state.storage, {
				setAlarm: async () => {
					throw new Error(`No alarm for ${words}`);
				},
			});
		});

		// One line, which holds why the alarm couldn't be set again first, beside the failure that ran it.
		expect(named("core.alarm_failed").map(({ method, line }) => [method, line])).toEqual([
			[
				"error",
				expect.objectContaining({
					message: "A store's alarm failed, and is tried again",
					"exception.type": "StorageFailed",
					"exception.stacktrace": expect.stringMatching(
						/^StorageFailed: A store's storage failed\.\n[^]*\[cause\]: Error\n +at [^\n]*boundaries\.test\.ts/,
					),
					"loopback.failures": 2,
				}),
			],
		]);
		// The runtime is handed fixed text alone: no cause, which it may report too.
		expect(thrown).toMatchObject({
			name: "AlarmFailed",
			message: "A store's alarm failed. The store logged why.",
		});
		expect(thrown).not.toHaveProperty("cause");
		// SAFETY: what the runtime is handed for a failed alarm is the store's AlarmFailed, an Error.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what the alarm threw is read for an error's fields: checking it is one would add a refusal the test doesn't make today
		const { name, message, stack } = thrown as Error;
		expect(JSON.stringify({ name, message, stack })).not.toContain(words);
		expect(allText()).not.toContain(words);
	});

	it("writes every failure of a store's alarm that failed twice, as loopback.failures", async () => {
		const words = secret();

		// It fails as it gets ready, of an error quoting the words and another beside it.
		const { thrown } = await failingAlarm(words, undefined, "twice");

		expect(named("core.alarm_failed").map(({ method, line }) => [method, line])).toEqual([
			[
				"error",
				expect.objectContaining({
					message: "A store's alarm failed, and is tried again",
					"exception.type": "Error",
					"loopback.failures": 2,
				}),
			],
		]);
		expect(thrown).toBeUndefined();
		expect(allText()).not.toContain(words);
	});

	it("logs nothing of a store's alarm its erasure interrupted, and sets none on the store it emptied", async () => {
		const space = crypto.randomUUID();
		const store = exports.Person.get(exports.Person.idFromName(personName(space, "ada")));
		// Held a day ahead, the alarm the ask sets is a day out, and runs only when the test runs it.
		const held = Date.now() + DAY;
		holdWorkspace(space, held);

		try {
			await core().askQuestion(
				member(space, "ada"),
				{
					questions: [{ question: "Erased?", options: [{ label: "Yes" }, { label: "No" }] }],
					project: "log-test",
				},
				undefined,
				undefined,
				undefined,
			);
			await runInDurableObject(store, (instance: Person) => {
				instance.holdAlarm();
			});

			const alarmed = runDurableObjectAlarm(store);
			await runInDurableObject(store, (instance: Person) => instance.alarmHeld);
			// Erased while a job of its alarm is under way, which the erasure interrupts as it disposes
			// of the runtime the alarm runs in.
			await store.erase();
			await runInDurableObject(store, (instance: Person) => {
				instance.letAlarmGo();
			});

			expect(await alarmed).toBe(true);
			expect(named("core.alarm_failed")).toEqual([]);
			expect(written().filter(({ method }) => method === "error")).toEqual([]);
			// The store is empty, so nothing is left for an alarm to do, where one that failed is set again.
			expect(
				await runInDurableObject(store, async (_instance: Person, state) => ({
					asks: state.storage.sql.exec("SELECT count(*) AS n FROM asks").one().n,
					alarm: await state.storage.getAlarm(),
				})),
			).toEqual({ asks: 0, alarm: null });
		} finally {
			releaseWorkspace(space);
		}
	});

	it("logs from an alarm with service.name and no request", async () => {
		const person = `alarmed-${crypto.randomUUID()}`;

		const caller: Caller = {
			space: "default",
			actor: { id: person, name: person },
			role: "member",
			freshUntil: "unbounded",
		};

		const store = exports.Person.get(exports.Person.idFromName(personName("default", person)));

		const accepting = (now: boolean) =>
			runInDurableObject(store, (instance: Person) => {
				instance.recording.accepting = now;
			});

		await accepting(false);

		try {
			// An ask opened in the person's store leaves a change in its outbox, which only its alarm
			// hands to the ask-events port, here refusing it.
			const opening = await core().askQuestion(
				caller,
				{
					questions: [
						{ question: "Which colour?", options: [{ label: "Red" }, { label: "Blue" }] },
					],
					project: "log-test",
				},
				undefined,
				undefined,
				undefined,
			);

			expect(opening.outcome).toBe("started");
			await runDurableObjectAlarm(store);
			await until(() => named("core.ask_events_refused").length > 0, "logged the refused batch");
		} finally {
			await accepting(true);
		}

		const [refused] = named("core.ask_events_refused");
		expect(refused?.method).toBe("warn");
		expect(refused?.line).toMatchObject({
			message: "The ask-events port didn't take a batch, so it's tried again",
			"service.name": "loopback-core",
			"exception.type": "AskEventsUnavailable",
			"loopback.changes": 1,
			"loopback.attempt": 1,
		});
		expect(refused?.line).not.toHaveProperty(["loopback.request.id"]);
	});

	it("logs the attention port's refusal from an alarm with service.name and no request", async () => {
		const person = `hinted-${crypto.randomUUID()}`;

		const caller: Caller = {
			space: "default",
			actor: { id: person, name: person },
			role: "member",
			freshUntil: "unbounded",
		};

		const store = exports.Person.get(exports.Person.idFromName(personName("default", person)));

		const hinting = (now: boolean) =>
			runInDurableObject(store, (instance: Person) => {
				instance.recording.hinting = now;
			});

		await hinting(false);

		try {
			// An ask opened in the person's store makes them due for the attention port, which only its
			// alarm hands them to, here refusing them.
			const opening = await core().askQuestion(
				caller,
				{
					questions: [
						{ question: "Which shade?", options: [{ label: "Light" }, { label: "Dark" }] },
					],
					project: "log-test",
				},
				undefined,
				undefined,
				undefined,
			);

			expect(opening.outcome).toBe("started");
			await runDurableObjectAlarm(store);
			await until(() => named("core.attention_refused").length > 0, "logged the refused batch");
		} finally {
			await hinting(true);
		}

		const [refused] = named("core.attention_refused");
		expect(refused?.method).toBe("warn");
		expect(refused?.line).toMatchObject({
			message: "The attention port didn't take a batch, so it's tried again",
			"service.name": "loopback-core",
			"exception.type": "AttentionUnavailable",
			"loopback.people": 1,
			"loopback.attempt": 1,
		});
		expect(refused?.line).not.toHaveProperty(["loopback.request.id"]);
	});

	it("writes no line through console.log anywhere in the server", async () => {
		// A whole ask: the agent asks over HTTP and waits, the person replies, and the agent hears it.
		const text = `All the way round? ${crypto.randomUUID()}`;

		const asking = api("/agent/questions", {
			...json({ questions: [{ question: text }], project: "log-test" }, "PUT"),
		});

		const ask = await opened(
			(each) => each.kind === "question" && each.prompt.questions[0]?.question === text,
		);

		const replied = await reply(ask.id, {
			outcome: "answered",
			version: 1,
			answers: [{ question: "1", selected: [], text: "All the way." }],
		});

		const asked = await asking;
		// And a call that dies in the core, and one the edge asks to retry.
		const died = await reply(await question(`And dies? ${crypto.randomUUID()}`), garbled(secret()));

		const retried = await api("/people", {
			edge: deploy({
				people: () => ({ list: () => Effect.die(new RetryLater("A core is being made.")) }),
			}),
		});

		expect([replied.status, asked.status, died.status, retried.status]).toEqual([
			200, 200, 500, 503,
		]);
		expect(named("core.call_died")).toHaveLength(1);
		expect(named("edge.retry_later")).toHaveLength(1);
		expect(spies.log).not.toHaveBeenCalled();
		expect(spies.trace).not.toHaveBeenCalled();

		for (const { args, line } of written()) {
			expect(args).toHaveLength(1);
			expect(line).not.toHaveProperty(["level"]);
			expect(line["service.name"]).toBeTypeOf("string");
		}
	});
});
