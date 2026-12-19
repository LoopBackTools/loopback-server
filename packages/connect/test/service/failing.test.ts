/**
 * What a Mac hears as something of ours fails outright. An answer of 5xx without our own code in its
 * headers would count as silence, by which a Mac may open its door to the devices on its old list.
 */
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect } from "effect";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createConnect } from "../../src/edge/index.ts";
import type { ConnectOptions } from "../../src/edge/index.ts";
import { newDevice } from "../devices/device.ts";
import { signCall } from "../devices/request.ts";
import { passFor } from "./passes.ts";
import { refusal } from "./service.ts";

const STORE = exports.ConnectStore.idFromName("a store behind a part that fails").toString();

type Options = ConnectOptions<typeof env>;

/** The stores, each answering a connection as `fetch` does. */
const storesWith =
	(fetch: () => Promise<Response>): Options["store"] =>
	() => ({
		idFromName: (name) => exports.ConnectStore.idFromName(name),
		idFromString: (id) => exports.ConnectStore.idFromString(id),
		get: () => ({ fetch }),
	});

const WORKING: Options = {
	store: storesWith(async () => {
		throw new Error("it can't be reached");
	}),
	callers: () => () => Effect.die(new Error("no person calls here")),
	limit: () => () => Effect.succeed(true),
};

const fails = (): never => {
	throw new Error("it can't be made");
};

beforeEach(() => {
	vi.spyOn(console, "error").mockImplementation(() => undefined);
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("a Mac's call, while something of ours fails", () => {
	it.each<[string, Partial<Options>]>([
		["the stores can't be had", { store: fails }],
		["who calls can't be set up", { callers: fails }],
		["the limit can't be set up", { limit: fails }],
		["the limit fails with an error", { limit: () => () => Effect.die(new Error("it broke")) }],
		["the limit fails with no error", { limit: () => () => Effect.die("it broke") }],
		["its store can't be reached", {}],
		[
			"its store fails with no error",
			{
				store: storesWith(async () => {
					// Not everything that is thrown is an error.
					throw "it broke";
				}),
			},
		],
		[
			"its store answers a page of somebody else's",
			{ store: storesWith(async () => new Response("<h1>500</h1>", { status: 500 })) },
		],
		[
			"its store opens nothing",
			{ store: storesWith(async () => new Response(null, { status: 200 })) },
		],
	])("is refused with our own code in its headers: %s", async (_, broken) => {
		const connect = createConnect({ ...WORKING, ...broken });
		const mac = await newDevice("mac", "Study Mac");
		const context = createExecutionContext();

		for (const [path, upgrade] of [
			["live", true],
			["macs", false],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one call after the other
			const { url, headers } = await signCall(
				"https://loopback.test",
				mac,
				`/stores/${STORE}/${path}`,
				// oxlint-disable-next-line no-await-in-loop -- as above
				{ pass: await passFor(STORE, mac) },
			);

			// oxlint-disable-next-line no-await-in-loop -- as above
			const response = await connect.fetch(
				new Request(url, { headers: { ...headers, ...(upgrade && { Upgrade: "websocket" }) } }),
				env,
				context,
			);

			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await refusal(response), path).toMatch(/^(?:500 server\.defect|503 retry_later)$/);
		}

		await waitOnExecutionContext(context);
	});
});
