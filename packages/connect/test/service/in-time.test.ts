import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConnect } from "../../src/edge/index.ts";
import type { Limit } from "../../src/edge/index.ts";
import { API_PATH } from "../../src/contract/index.ts";
import type { Problem } from "../../src/contract/index.ts";
import { newDevice } from "../devices/device.ts";
import { signCall } from "../devices/request.ts";
import { passFor } from "./passes.ts";
import { refusal } from "./service.ts";

const STORE = exports.ConnectStore.idFromName("a store that keeps its callers waiting");

/** Connect before one store, which opens a WebSocket only once it is let. */
const beforeStore = (limit: Limit = () => Effect.succeed(true)) => {
	const opened = Promise.withResolvers<Response>();
	const fetch = vi.fn<() => Promise<Response>>(async () => opened.promise);
	const { 0: client, 1: server } = new WebSocketPair();
	const closed = Promise.withResolvers<number>();
	server.accept();
	server.addEventListener("close", ({ code }) => {
		closed.resolve(code);
	});

	const connect = createConnect({
		store: () => ({
			idFromName: (name) => exports.ConnectStore.idFromName(name),
			idFromString: (id) => exports.ConnectStore.idFromString(id),
			// Whatever is asked of the store, so that nothing reaches it unseen.
			get: () => ({ fetch, register: fetch, waiting: fetch }),
		}),
		callers: () => () =>
			Effect.succeed({
				person: "ada",
				signIn: "a sign-in of hers",
				expiresAt: Infinity,
				may: "everything",
			}),
		limit: () => limit,
	});

	const context = createExecutionContext();

	return {
		fetch,
		context,
		call: async (request: Request) => connect.fetch(request, env, context),
		/** The code the store's own end is closed with. */
		closed: closed.promise,
		open: () => {
			opened.resolve(new Response(null, { status: 101, webSocket: client }));
		},
		/** Opens a Mac's connection. */
		dial: async () => {
			const mac = await newDevice("mac", "Study Mac");

			const { url, headers } = await signCall(
				"https://loopback.test",
				mac,
				`/stores/${STORE.toString()}/live`,
				{ pass: await passFor(STORE.toString(), mac) },
			);

			return connect.fetch(
				new Request(url, { headers: { ...headers, Upgrade: "websocket" } }),
				env,
				context,
			);
		},
	};
};

/** Waits for `check` without touching the fake clock, which `vi.waitFor` moves on at each try. */
const comes = async (check: () => boolean): Promise<void> => {
	for (let tries = 0; tries < 2000 && !check(); tries += 1) {
		// oxlint-disable-next-line no-await-in-loop -- each try waits for the last
		await scheduler.wait(1);
	}

	expect(check()).toBe(true);
};

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
	vi.useRealTimers();
});

describe("a Mac's connection, where what it waits for doesn't answer", () => {
	it.each(["its store", "the limiter"])(
		"is refused 5 seconds on, in our own words: %s",
		async (silent) => {
			const limiter = vi.fn<Limit>(() =>
				silent === "the limiter" ? Effect.never : Effect.succeed(true),
			);

			const { dial, fetch } = beforeStore(limiter);
			const refused = vi.fn<(response: Response) => void>();
			const asked = dial().then(refused);
			await comes(() => (silent === "the limiter" ? limiter : fetch).mock.calls.length > 0);

			await vi.advanceTimersByTimeAsync(4999);
			expect(refused).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			await asked;

			const response = refused.mock.lastCall?.[0] ?? new Response();
			expect(response.headers.get("Retry-After")).toBe("2");
			expect(await refusal(response)).toBe("503 retry_later");
		},
	);

	it("is hung up on if its store opens it after all, or the store would take the Mac for connected", async () => {
		const { dial, open, closed, fetch, context } = beforeStore();
		const waitUntil = vi.spyOn(context, "waitUntil");
		const asked = dial();
		await comes(() => fetch.mock.calls.length === 1);
		await vi.advanceTimersByTimeAsync(5000);
		expect(await refusal(await asked)).toBe("503 retry_later");

		// Once it has answered, a Worker goes on only with what it was told to wait for. Nothing here ends
		// with its request, so a hang-up nobody waited for would look as good.
		expect(waitUntil).toHaveBeenCalledTimes(1);
		open();
		await waitOnExecutionContext(context);
		expect(await closed).toBe(1001);
	});

	it("is handed over where its store opens it in time, and left open", async () => {
		const { dial, open } = beforeStore();
		open();
		const { status, webSocket } = await dial();

		expect(status).toBe(101);
		webSocket?.accept();
		expect(webSocket?.readyState).toBe(WebSocket.OPEN);
		webSocket?.close();
	});
});

describe("a call whose body doesn't end", () => {
	const JSON_TEXT = JSON.stringify({ id: "0".repeat(32) });

	const callOf = {
		"a Mac's": async (body: ReadableStream) => {
			const mac = await newDevice("mac", "Study Mac");
			const store = STORE.toString();

			const { url, headers } = await signCall(
				"https://loopback.test",
				mac,
				`/stores/${store}/waiting`,
				{ method: "POST", body: JSON_TEXT, pass: await passFor(store, mac) },
			);

			return new Request(url, { method: "POST", headers, body });
		},
		"a person's": async (body: ReadableStream) =>
			new Request(`https://loopback.test${API_PATH}/devices`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body,
			}),
	};

	it.each([
		["its signature isn't good", true, "401 signature.invalid", 0],
		["its key has called too often", false, "429 rate.limited", 1],
	] as const)(
		"is asked for none of it, where a Mac's is refused before: %s",
		async (why, allowed, refused, counts) => {
			const limiter = vi.fn<Limit>(() => Effect.succeed(allowed));
			const { call, fetch } = beforeStore(limiter);
			const asked = vi.fn<() => void>();
			// One that keeps nothing ready: it is asked for bytes only as somebody reads it.
			const body = new ReadableStream<Uint8Array>({ pull: asked }, { highWaterMark: 0 });
			const request = await callOf["a Mac's"](body);

			if (why === "its signature isn't good") {
				request.headers.set("Content-Digest", `sha-256=:${btoa("another body's")}:`);
			}

			expect(await refusal(await call(request))).toBe(refused);
			expect(asked).not.toHaveBeenCalled();
			expect(limiter).toHaveBeenCalledTimes(counts);
			expect(fetch).not.toHaveBeenCalled();
		},
	);

	it("is counted before any of it is read, also where it turns out to be another than was signed", async () => {
		const counted = vi.fn<(when: string) => void>();
		const { call, fetch } = beforeStore(() => Effect.sync(() => (counted("the key"), true)));

		const body = new ReadableStream<Uint8Array>(
			{
				pull: (controller) => {
					counted("the body");
					controller.enqueue(new TextEncoder().encode(JSON_TEXT.replace("0", "1")));
					controller.close();
				},
			},
			{ highWaterMark: 0 },
		);

		expect(await refusal(await call(await callOf["a Mac's"](body)))).toBe("401 signature.invalid");
		expect(counted.mock.calls.flat()).toEqual(["the key", "the body"]);
		expect(fetch).not.toHaveBeenCalled();
	});

	it.each(["a Mac's", "a person's"] as const)(
		"is refused 30 seconds on, however steadily it arrives, and never reaches the store: %s",
		async (whose) => {
			const { call, fetch } = beforeStore();
			const dropped = vi.fn<() => void>();
			let feed: ReadableStreamDefaultController<Uint8Array> | undefined;

			const body = new ReadableStream<Uint8Array>({
				start: (controller) => {
					feed = controller;
				},
				cancel: dropped,
			});

			const answered = vi.fn<(response: Response) => void>();
			void call(await callOf[whose](body)).then(answered);

			for (const byte of new TextEncoder().encode(JSON_TEXT).slice(0, 6)) {
				feed?.enqueue(new Uint8Array([byte]));
				// oxlint-disable-next-line no-await-in-loop -- a byte, and then five seconds
				await scheduler.wait(5);
				expect(answered).not.toHaveBeenCalled();
				// oxlint-disable-next-line no-await-in-loop -- as above
				await vi.advanceTimersByTimeAsync(5000);
			}

			await comes(() => answered.mock.calls.length === 1);
			expect(await refusal(answered.mock.lastCall?.[0] ?? new Response())).toBe(
				"408 request.timeout",
			);
			expect(dropped).toHaveBeenCalledOnce();
			expect(fetch).not.toHaveBeenCalled();
		},
	);

	it.each(["a Mac's", "a person's"] as const)(
		"is refused as broken off where it ends before all of it came, and never reaches the store: %s",
		async (whose) => {
			const { call, fetch } = beforeStore();

			const body = new ReadableStream<Uint8Array>({
				start: (controller) => {
					controller.enqueue(new TextEncoder().encode(JSON_TEXT).slice(0, 6));
					controller.error(new Error("The client left."));
				},
			});

			const answer = await call(await callOf[whose](body));
			const told: Problem = await answer.clone().json();

			expect(await refusal(answer)).toBe("400 request.invalid");
			expect(told.message).toBe("The body was broken off.");
			expect(fetch).not.toHaveBeenCalled();
		},
	);
});
