import { evictDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { moveOn } from "./clock.ts";
import { failingAt, listen, newPerson, nextDealtWith, refusal } from "./service.ts";

/** Ada, with a Mac that has opened a window. */
const opened = async () => {
	const ada = newPerson();
	const mac = await ada.add("mac", "Study Mac");
	const window = await ada.openWindow(mac);

	return { ada, mac, window };
};

/** Both sides of an open window. */
const paired = async () => {
	const { ada, mac, window } = await opened();
	const holder = listen(await ada.join(window.id, window.seat));
	const joiner = listen(await ada.join(window.id));

	return { ada, mac, window, holder, joiner };
};

describe("a pairing window", () => {
	it("passes on what each side sends, exactly as it came, even what isn't JSON", async () => {
		const { holder, joiner } = await paired();
		const text = ' {"type" : "commit"}\n not json \u{1F511}';
		holder.socket.send(text);
		expect(await joiner.next()).toBe(text);
		joiner.socket.send("back");
		expect(await holder.next()).toBe("back");
	});

	it("passes on the last thing a side says before it leaves, and then closes", async () => {
		const { holder, joiner } = await paired();
		joiner.socket.send("the last word");
		joiner.socket.close(1000);

		expect(await holder.next()).toBe("the last word");
		expect(await holder.closed).toBe(4002);
	});

	it("is over where a side leaves at the moment the store closes it, as its message couldn't be passed on", async () => {
		const { ada, holder, joiner } = await paired();

		const failed = await failingAt(ada, 1, async () => {
			const { dealtWith } = await nextDealtWith(ada);
			joiner.socket.send("a message");
			joiner.socket.close(1000);
			await dealtWith;
		});

		expect(await holder.closed).toBe(4002);
		expect(failed).toContain("FROM windows");
		expect((await ada.devices()).windows).toEqual([]);
	});

	it("keeps the first message for a side that hasn't come yet", async () => {
		const { ada, window } = await opened();
		const holder = listen(await ada.join(window.id, window.seat));
		holder.socket.send("first");
		// So the message is there before the joiner is.
		await expect
			.poll(async () => JSON.stringify(await ada.everything()))
			.toContain('"waiting":"first"');
		await evictDurableObject(ada.stub());
		const joiner = listen(await ada.join(window.id));

		expect(await joiner.next()).toBe("first");
		expect(JSON.stringify(await ada.everything())).not.toContain("first");
		holder.socket.send("second");
		expect(await joiner.next()).toBe("second");
	});

	it("is listed while it is open, with whether somebody joined, and never its seat", async () => {
		const { ada, mac, window } = await opened();

		expect((await ada.devices()).windows).toEqual([
			{ id: window.id, holder: mac.id, closesAt: window.closesAt, joined: false },
		]);
		await ada.join(window.id);
		expect((await ada.devices()).windows[0]?.joined).toBe(true);
		expect(JSON.stringify(await ada.everything())).not.toContain(window.seat);
	});

	it("takes one joiner and one holder, and the holder only with the seat", async () => {
		const { ada, window } = await paired();

		expect(await refusal(await ada.join(window.id))).toBe("409 window.closed");
		expect(await refusal(await ada.join(window.id, window.seat))).toBe("409 window.closed");

		const another = await opened();

		expect(await refusal(await another.ada.join(another.window.id, "0".repeat(64)))).toBe(
			"409 window.closed",
		);
		expect((await another.ada.join(another.window.id, another.window.seat)).status).toBe(101);
	});

	it.each(["holder", "joiner"] as const)(
		"closes for both with 4002 when the %s leaves, and can't be used again",
		async (who) => {
			const { ada, window, holder, joiner } = await paired();
			const [leaves, stays] = who === "holder" ? [holder, joiner] : [joiner, holder];
			leaves.socket.close(1000);

			expect(await stays.closed).toBe(4002);
			expect(await refusal(await ada.join(window.id))).toBe("404 not_found");
			expect(await refusal(await ada.join(window.id, window.seat))).toBe("404 not_found");
		},
	);

	it("closes for both at a fifth message, one over 65,536 bytes, or one that isn't text", async () => {
		const most = "\u00e9".repeat(32_768);

		for (const break_ of [
			(socket: WebSocket) => {
				for (const n of [1, 2, 3, 4, 5]) {
					socket.send(String(n));
				}
			},
			(socket: WebSocket) => {
				socket.send(`${most}a`);
			},
			(socket: WebSocket) => {
				socket.send(new Uint8Array([1]));
			},
		]) {
			// oxlint-disable-next-line no-await-in-loop -- each in a window of its own
			const { holder, joiner } = await paired();
			holder.socket.send(most);
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await joiner.next()).toBe(most);
			break_(joiner.socket);
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect([await joiner.closed, await holder.closed]).toEqual([4005, 4002]);
		}
	});

	it("closes by itself after 5 minutes, with 4003, though the store has slept", async () => {
		const { ada, window, holder, joiner } = await paired();

		expect(Date.parse(window.closesAt) - Date.now()).toBeGreaterThan(295_000);
		await evictDurableObject(ada.stub());
		moveOn(ada.store, 301_000);
		expect((await ada.devices()).windows).toEqual([]);
		expect(await ada.alarm()).toBe(true);
		expect([await holder.closed, await joiner.closed]).toEqual([4003, 4003]);
		expect(await refusal(await ada.join(window.id))).toBe("404 not_found");
	});

	it("passes nothing on once its time is up, though the alarm is late", async () => {
		const { ada, holder, joiner } = await paired();
		moveOn(ada.store, 301_000);
		holder.socket.send("late");

		expect([await holder.closed, await joiner.closed]).toEqual([4003, 4003]);
		expect(joiner.heard).toEqual([]);
	});

	it("takes nobody once its time is up, though the alarm is late", async () => {
		const { ada, window } = await opened();
		moveOn(ada.store, 301_000);

		expect(await refusal(await ada.join(window.id))).toBe("409 window.closed");
		expect(await refusal(await ada.join(window.id, window.seat))).toBe("409 window.closed");
	});

	it("is one of at most 10, of a device the person has, and theirs alone", async () => {
		const { ada, mac, window } = await opened();
		const bo = newPerson();
		await bo.add("mac", "Bo's Mac");

		expect(await refusal(await bo.join(window.id))).toBe("404 not_found");

		for (let n = 1; n < 10; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect((await ada.ask("POST", "/windows", { holder: mac.id })).status).toBe(200);
		}

		expect(await refusal(await ada.ask("POST", "/windows", { holder: mac.id }))).toBe(
			"409 windows.full",
		);
	});

	it("closes when the device that opened it is removed", async () => {
		const { ada, mac, holder } = await paired();
		await ada.remove({ device: mac.id });

		expect(await holder.closed).toBe(4002);
	});

	it("leaves nothing that passed through it in the store or the log", async () => {
		const lines: Array<string> = [];

		const spies = (["debug", "info", "log", "warn", "error"] as const).map((level) =>
			vi.spyOn(console, level).mockImplementation((...line) => {
				lines.push(JSON.stringify(line));
			}),
		);

		const { ada, window, holder, joiner } = await paired();
		const secrets = ["zebra-one", "zebra-two", "zebra-three"];
		holder.socket.send(secrets[0] ?? "");
		await joiner.next();
		joiner.socket.send(secrets[1] ?? "");
		await holder.next();
		// One that can't be taken is the likeliest to be logged.
		joiner.socket.send((secrets[2] ?? "").repeat(10_000));
		await holder.closed;

		const kept = JSON.stringify(await ada.everything()) + lines.join("\n");

		for (const spy of spies) {
			spy.mockRestore();
		}

		for (const secret of [...secrets, window.seat]) {
			expect(kept).not.toContain(secret);
		}
	});
});
