import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConnect } from "../../src/edge/index.ts";
import type { Limit } from "../../src/edge/index.ts";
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
			get: () => ({ fetch }),
		}),
		callers: () => () => Effect.die("no person calls here"),
		limit: () => limit,
	});

	const context = createExecutionContext();

	return {
		fetch,
		context,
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
