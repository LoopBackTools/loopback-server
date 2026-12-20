/**
 * How often the platform may try a call to a store again by itself, which is said as the stub is made. What
 * we try again ourselves it must leave alone, or each of our tries would be up to five.
 */
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";
import { createConnect } from "../../src/edge/index.ts";
import type { Stores } from "../../src/edge/index.ts";
import { endSignIn, eraseFrom, liftStop, stopAccount } from "../../src/store/index.ts";
import { newDevice } from "../devices/device.ts";
import { signCall } from "../devices/request.ts";
import { passFor } from "./passes.ts";

const STORE = exports.ConnectStore.idFromName("a store that can't be reached").toString();

const unreachable = async () => {
	throw new Error("it can't be reached");
};

/** Stores that can't be reached, keeping what each stub was made with. */
const stores = () => {
	const made: Array<Parameters<Stores["get"]>[1]> = [];

	const namespace: Stores = {
		idFromName: (name) => exports.ConnectStore.idFromName(name),
		idFromString: (id) => exports.ConnectStore.idFromString(id),
		get: (_id, options) => {
			made.push(options);

			return {
				fetch: unreachable,
				devices: unreachable,
				removal: unreachable,
				macs: unreachable,
				erase: unreachable,
				endSignIn: unreachable,
				stop: unreachable,
				lift: unreachable,
			};
		},
	};

	return { made, namespace };
};

/** What the stubs were made with as one call was answered. */
const madeFor = async (request: Request) => {
	const { made, namespace } = stores();

	const connect = createConnect({
		store: () => namespace,
		callers: () => () =>
			Effect.succeed({
				person: "Ada",
				may: "everything",
				signIn: "a sign-in",
				expiresAt: Infinity,
			}),
	});

	const context = createExecutionContext();
	const { status } = await connect.fetch(request, env, context);
	await waitOnExecutionContext(context);

	return { status, made };
};

/** A Mac's call, signed. */
const fromMac = async (path: string, more: Readonly<Record<string, string>> = {}) => {
	const mac = await newDevice("mac", "Study Mac");

	const { url, headers } = await signCall(
		"https://loopback.test",
		mac,
		`/stores/${STORE}/${path}`,
		{ pass: await passFor(STORE, mac) },
	);

	return new Request(url, { headers: { ...headers, ...more } });
};

describe("how often the platform may try a call again", () => {
	it("is never, where we try again ourselves", async () => {
		expect(await madeFor(new Request("https://loopback.test/connect/v1/devices"))).toEqual({
			status: 503,
			made: [{ retry: { maxRetries: 0 } }],
		});

		const removal = `https://loopback.test/connect/v1/removals/${"0".repeat(32)}`;

		expect(await madeFor(new Request(removal))).toEqual({
			status: 503,
			made: [{ retry: { maxRetries: 0 } }],
		});

		const ours = [
			(to: Stores) => eraseFrom(to, "Ada", { goodForSeconds: 300 }, env),
			(to: Stores) => endSignIn(to, "Ada", { signIn: "a sign-in", goodForSeconds: 300 }, env),
			(to: Stores) => stopAccount(to, { store: STORE, saidAt: 1 }, env),
			(to: Stores) => liftStop(to, { store: STORE, saidAt: 1 }, env),
		];

		const each = await Promise.all(
			ours.map(async (ask) => {
				const { made, namespace } = stores();
				const ended = await Effect.runPromiseExit(ask(namespace));

				return { failed: Exit.isFailure(ended), made };
			}),
		);

		expect(each).toEqual(ours.map(() => ({ failed: true, made: [{ retry: { maxRetries: 0 } }] })));
	});

	it("is as the platform has it, where we ask once only: a call that arrived is never run again", async () => {
		expect(await madeFor(await fromMac("macs"))).toEqual({ status: 503, made: [undefined] });
	});

	it("is once within 2 seconds for a Mac's connection, as the Mac is answered after 5", async () => {
		expect(await madeFor(await fromMac("live", { Upgrade: "websocket" }))).toEqual({
			status: 503,
			made: [{ retry: { maxRetries: 1, timeoutMs: 2000 } }],
		});
	});
});
