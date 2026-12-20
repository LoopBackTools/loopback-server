import { Schema } from "effect";
import { expect, inject, it } from "vitest";
import { API_PATH } from "../../src/contract/index.ts";
import type { Seen } from "../../src/contract/index.ts";
import { Devices, Registered, WindowOpened } from "../../src/contract/schema.ts";
import { machineOf, newDevice, registrationOf } from "../devices/device.ts";
import type { Device } from "../devices/device.ts";
import { b64u, fields, fromB64u, randomBytes } from "../devices/keys.ts";
import { signCall } from "../devices/request.ts";

const readDevices = Schema.decodeUnknownSync(Devices);
const readRegistered = Schema.decodeUnknownSync(Registered);
const readWindow = Schema.decodeUnknownSync(WindowOpened);

const origin = inject("origin");
const { cy } = inject("people");
const mine = { Authorization: `Bearer ${cy.inbox}`, "Content-Type": "application/json" };

type Body = Awaited<ReturnType<typeof registrationOf>> | { readonly holder: string };

const ask = async (method: string, path: string, body?: Body) =>
	fetch(`${origin}${API_PATH}${path}`, {
		method,
		headers: mine,
		...(body !== undefined && { body: JSON.stringify(body) }),
	});

/** A real WebSocket, with all it was sent and the code it was closed with. */
const open = async (url: string, headers: Readonly<Record<string, string>>) => {
	const socket = new WebSocket(url.replace(/^http/, "ws"), { headers });
	const heard: Array<string> = [];
	const closed = Promise.withResolvers<number>();
	const opened = Promise.withResolvers<void>();
	socket.addEventListener("open", () => {
		opened.resolve();
	});
	socket.addEventListener("error", () => {
		opened.reject(new Error("The WebSocket wasn't opened."));
	});
	socket.addEventListener("message", ({ data }) => {
		heard.push(String(data));
	});
	socket.addEventListener("close", ({ code }) => {
		closed.resolve(code);
	});
	await opened.promise;

	return { socket, heard, closed: closed.promise };
};

const registered = async (kind: Device["kind"], name: string) => {
	const device = await newDevice(kind, name);
	const { store } = readDevices(await (await ask("GET", "/devices")).json());
	const response = await ask("POST", "/devices", await registrationOf(device, store));
	expect(response.status).toBe(200);

	return { device, store, pass: readRegistered(await response.json()).pass };
};

it("keeps what a Mac says as it hangs up", async () => {
	const { device, store, pass } = await registered("mac", "Study Mac");

	const live = async () => {
		const { url, headers } = await signCall(origin, device, `/stores/${store}/live`, { pass });

		return open(url, headers);
	};

	const print = b64u(randomBytes(32));

	const seen: Seen = {
		number: 1,
		print,
		sig: await machineOf(device).sign(fields("loopback-connect/seen/1", "1", fromB64u(print))),
	};

	const { socket, heard } = await live();
	await expect.poll(() => heard).toEqual(['{"type":"seen","waiting":[]}']);
	socket.send(JSON.stringify({ type: "state", doing: "awake", version: "1", seen }));
	socket.close();

	// The service holds what was said last: the first thing it tells the Mac next time.
	await expect
		.poll(async () => {
			const next = await live();
			await expect.poll(() => next.heard.length).toBeGreaterThan(0);
			next.socket.close();

			const first: unknown = JSON.parse(next.heard[0] ?? "");

			return first;
		})
		.toEqual({ type: "seen", seen, waiting: [] });
});

it("passes on what one side of a pairing window says as it hangs up", async () => {
	const { device } = await registered("phone", "iPhone");

	const { id, seat } = readWindow(
		await (await ask("POST", "/windows", { holder: device.id })).json(),
	);

	const url = `${origin}${API_PATH}/windows/${id}/live`;
	const holder = await open(url, { ...mine, "Loopback-Connect-Seat-Token": seat });
	const joiner = await open(url, mine);
	joiner.socket.send("the last word");
	joiner.socket.close();

	expect(await holder.closed).toBe(4002);
	expect(holder.heard).toEqual(["the last word"]);
});
