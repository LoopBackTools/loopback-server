/** The real service, as the test devices reach it: every call crosses the Worker's own `fetch`. */
import { Predicate } from "effect";
import type { OtherMacs, Registered } from "../../src/contract/index.ts";
import type { Person } from "../service/service.ts";
import { fetchIt, signed } from "../service/service.ts";
import type { Called, Heard, Line, Service } from "./lines.ts";

/** A device's end of a real WebSocket. */
const lineOver = (socket: WebSocket): Line => {
	const came: Array<Heard> = [];
	let taker: ((heard: Heard) => void) | undefined;

	const hear = (heard: Heard) => {
		if (taker === undefined) {
			came.push(heard);
		} else {
			const take = taker;
			taker = undefined;
			take(heard);
		}
	};

	socket.addEventListener("message", ({ data }) => {
		hear(Predicate.isString(data) ? { said: data } : { binary: true });
	});
	socket.addEventListener("close", ({ code, reason }) => {
		hear({ closed: code, reason });
	});
	socket.accept();

	return {
		say: (text) => {
			socket.send(text);
		},
		next: async () => {
			const first = came.shift();

			if (first !== undefined) {
				return first;
			}

			const { promise, resolve } = Promise.withResolvers<Heard>();
			taker = resolve;

			return promise;
		},
		close: (code = 1000) => {
			socket.close(code);
			hear({ closed: code });
		},
	};
};

/** What a call came to, if it opened no connection or did. */
export const calledBy = (response: Response): Called => {
	if (response.webSocket !== null) {
		return { line: lineOver(response.webSocket) };
	}

	// From the headers and never the body, which a client may not be given. What stands in front of the
	// service refuses with neither.
	const { status, headers } = response;
	const refusal = headers.get("Loopback-Connect-Refusal");

	return {
		status,
		// One that is there and says nothing is still the service's own.
		code: refusal === "" ? "unreadable" : (refusal ?? ""),
		now: headers.get("Loopback-Connect-Now") ?? undefined,
	};
};

export const through = (person: Person): Service => ({
	address: "https://app.loopback.tools",
	store: person.store,
	register: async (registration) => {
		const response = await person.ask("POST", "/devices", registration);

		if (!response.ok) {
			return calledBy(response);
		}

		const { pass }: Registered = await response.json();

		return { done: true, pass };
	},
	live: async (mac, at, nonce, pass) =>
		calledBy(
			await fetchIt(
				await signed(mac, `/stores/${person.store}/live`, { upgrade: true, at, nonce, pass }),
			),
		),
	macs: async (mac, at, pass) => {
		const response = await fetchIt(await signed(mac, `/stores/${person.store}/macs`, { at, pass }));

		if (!response.ok) {
			return calledBy(response);
		}

		const { macs }: OtherMacs = await response.json();

		return { macs: macs.map(({ id, registeredAt }) => ({ id, registeredAt })) };
	},
	openWindow: async (holder) => person.openWindow(holder),
	joinWindow: async (window, seat) => calledBy(await person.join(window, seat)),
	remove: async (device) => {
		await person.remove({ device });
	},
	devices: async () => {
		const response = await person.ask("GET", "/devices");

		if (!response.ok) {
			return undefined;
		}

		return (await person.devices()).devices;
	},
});
