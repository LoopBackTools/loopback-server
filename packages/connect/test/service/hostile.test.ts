// A service that lies, against devices that are honest. After each thing it does, the Mac's list is
// byte for byte what it was, and the phone keeps no Mac but one that was really named to it.
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import type { ApprovedMac, PairingMessage, Statement } from "../../src/contract/index.ts";
import { ToMac } from "../../src/contract/schema.ts";
import { madeId } from "../devices/between.ts";
import type { Tampering, TamperedWindow } from "../devices/between.ts";
import { machineOf, newDevice, signEach, statementOf } from "../devices/device.ts";
import type { Device } from "../devices/device.ts";
import {
	entryOf,
	macAtHome,
	macWithPhone,
	newPhone,
	pair,
	reallyHome,
	restarted,
	targetOf,
	soon,
} from "../devices/household.ts";
import { ALG, b64u, newKey, randomBytes } from "../devices/keys.ts";
import { Mac } from "../devices/mac.ts";
import { typeBoth } from "../devices/pairing.ts";
import type { Approval, Holding, Joining, Target } from "../devices/pairing.ts";
import { Phone } from "../devices/phone.ts";
import {
	approveBytes,
	commitOf,
	macsBytes,
	proofBytes,
	readSquareCode,
	seenBytes,
	squareCode,
	threeDigits,
	transcriptOf,
} from "../devices/signed.ts";
import type { Both, Entry, Revealed } from "../devices/signed.ts";
import { ProtectedStorage } from "../devices/stored.ts";

type Home = Awaited<ReturnType<typeof macAtHome>>;

/** Opens a window on the Mac, with the service doing as `tampering` says, and has the phone join it. */
const opened = async (
	{ between, mac }: Home,
	phone: Phone,
	tampering: Tampering,
	scans = false,
) => {
	between.tampering = tampering;
	const holding = await mac.hold();

	const joining = scans
		? await phone.scan((await holding.code()) ?? "")
		: await phone.join(holding.window);

	if (joining === undefined) {
		throw new Error("The code wasn't read.");
	}

	return { holding, joining, window: between.window(holding.window) };
};

/** A person who types what each screen shows, until the window's time is up if it stands still. */
const typed = async (holding: Holding, joining: Joining, window: TamperedWindow) => {
	const done = typeBoth(holding, joining);

	for (let before = -1, still = 0; still < 10;) {
		const said = window.sent.holder.length + window.sent.joiner.length;

		still = said === before ? still + 1 : 0;
		before = said;

		// oxlint-disable-next-line no-await-in-loop -- looks again a moment later
		const ended = await Promise.race([
			done.then(() => true),
			new Promise<false>((resolve) => {
				setTimeout(() => {
					resolve(false);
				}, 20);
			}),
		]);

		if (ended) {
			return done;
		}
	}

	window.end(4003);

	return done;
};

interface Attempted {
	readonly scans?: boolean;

	/** Who is being added, where it isn't a phone like any other. */
	readonly joiner?: Device;
}

/** A whole attempt, after which the Mac's item is compared with what it was. */
const attempt = async (tampering: Tampering, { scans = false, joiner }: Attempted = {}) => {
	const home = await macAtHome();

	const phone =
		joiner === undefined
			? await newPhone(home.between, home.time)
			: new Phone(joiner, home.between, home.time);

	const before = home.mac.storage.copy();
	const { holding, joining, window } = await opened(home, phone, tampering, scans);
	const { held, joined } = await typed(holding, joining, window);

	return {
		...home,
		phone,
		held,
		joined,
		window,
		unchanged: home.mac.storage.copy() === before,
		kept: phone.macs.all,
	};
};

const nothing = { unchanged: true, kept: [] };

const random = () => b64u(randomBytes(16));

const only = (window: TamperedWindow, side: "holder" | "joiner") =>
	window.sent[side].map(({ type }) => type);

/** What each side revealed to whoever is in the middle. */
interface Known {
	mac?: Revealed;
	phone?: Revealed;
}

/**
 * Somebody inside the service, with keys of their own, who is the joiner to the Mac and the holder to
 * the phone.
 */
const middle = async () => {
	const [asHolder, asJoiner] = await Promise.all([
		newDevice("mac", "Study Mac"),
		newDevice("phone", "Phone"),
	]);

	const holder: Revealed = { statement: statementOf(asHolder, "holder"), random: random() };
	const joiner: Revealed = { statement: statementOf(asJoiner, "joiner"), random: random() };
	const known: Known = {};

	/** What the Mac takes for both sides, and what the phone does. */
	const toMac = (): Both => ({ holder: known.mac ?? holder, joiner });
	const toPhone = (): Both => ({ holder, joiner: known.phone ?? joiner });

	/** An `approved` as good as its own keys can make it. */
	const approved = async (named?: ReadonlyArray<ApprovedMac>): Promise<PairingMessage> => {
		const transcript = await transcriptOf(toPhone());
		const own = { id: asHolder.id, alg: ALG, name: asHolder.name };
		const macs = [...(named ?? [own])];

		return {
			type: "approved",
			signatures: await signEach(asHolder, proofBytes("holder", transcript)),
			macs,
			signature: await asHolder.approval.sign(macsBytes(transcript, macs)),
		};
	};

	const tampering: Tampering = {
		holder: async (message) => {
			if (message.type === "commit") {
				return [{ type: "commit", commit: await commitOf(holder) }];
			}

			if (message.type === "reveal") {
				known.mac = message;

				return [
					{ type: "reveal", statement: statementOf(asHolder, "holder"), random: holder.random },
				];
			}

			return [];
		},
		joiner: async (message) => {
			if (message.type === "commit") {
				return [{ type: "commit", commit: await commitOf(joiner) }];
			}

			if (message.type === "reveal") {
				known.phone = message;

				return [
					{ type: "reveal", statement: statementOf(asJoiner, "joiner"), random: joiner.random },
				];
			}

			return message.type === "proof"
				? [
						{
							...message,
							signatures: await signEach(
								asJoiner,
								proofBytes("joiner", await transcriptOf(toMac())),
							),
						},
					]
				: [];
		},
	};

	return { tampering, approved, toPhone, asHolder, asJoiner };
};

/** Changes a side's statement as it is revealed. */
const changing =
	(change: (statement: Statement) => Statement) =>
	(message: PairingMessage): ReadonlyArray<PairingMessage> => [
		message.type === "reveal" ? { ...message, statement: change(message.statement) } : message,
	];

/** A Mac's statement, with the roles of two of its keys changed over. */
const swapped = (statement: Statement): Statement => {
	const { alg, person, approval, machine } = statement.keys;

	return {
		...statement,
		keys: {
			alg,
			person: approval,
			approval: person,
			...(machine !== undefined && { machine }),
		},
	};
};

describe("a service in the middle of a pairing", () => {
	it("that swaps both statements for its own is found out by the six digits", async () => {
		const { tampering } = await middle();
		const { held, joined, ...after } = await attempt(tampering);

		expect(held).toMatchObject({ kept: false, why: "the six digits", answers: [] });
		expect(joined.kept).toBe(false);
		expect(after).toMatchObject(nothing);
	});

	it("that makes up an `approved` when the Mac refused gets nothing kept without the three digits", async () => {
		const { tampering, approved, toPhone } = await middle();
		const home = await macAtHome();
		const phone = await newPhone(home.between, home.time);
		const before = home.mac.storage.copy();

		const { holding, joining, window } = await opened(home, phone, {
			...tampering,
			// Neither the Mac's refusal nor its leaving reaches the phone.
			hidesLeaving: true,
			joiner: async (message) =>
				message.type === "refused" ? [] : (tampering.joiner?.(message) ?? []),
		});

		const six = (await joining.shows) ?? "";
		await window.tell("joiner", await approved());

		expect(await joining.asks).toBe(true);
		expect(phone.macs.all).toEqual([]);
		expect(await holding.asks).toBe(true);
		holding.type(six);
		expect((await holding.done).why).toBe("the six digits");
		expect(await holding.shows).toBeUndefined();

		// The Mac shows no three digits, so all that is left is to guess them, once.
		const right = await threeDigits(toPhone());
		const guess = right === "000" ? "001" : "000";

		expect(joining.type(guess)).toBe(true);
		expect(joining.type(right)).toBe(false);
		expect(await joining.done).toEqual({ kept: false, why: "the three digits" });
		expect(phone.macs.all).toEqual([]);
		expect(only(window, "joiner").at(-1)).toBe("refused");
		expect(home.mac.storage.copy()).toBe(before);
	});

	it("that names Macs which can't be is refused before any digits are asked for", async () => {
		const made = await Promise.all(
			Array.from({ length: 17 }, async (_, n): Promise<ApprovedMac> => {
				const { id } = await newKey();

				return { id, alg: ALG, name: `Mac ${n}` };
			}),
		);

		const [one] = made;

		if (one === undefined) {
			throw new Error("None were made.");
		}

		const named: ReadonlyArray<(phone: Phone) => ReadonlyArray<ApprovedMac>> = [
			() => [],
			() => made,
			() => [one, one],
			({ device }) => [{ ...one, id: device.person.id }],
			({ device }) => [one, { ...one, id: device.approval.id }],
		];

		for (const macs of named) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const { tampering, approved } = await middle();
			// oxlint-disable-next-line no-await-in-loop -- as above
			const home = await macAtHome();
			// oxlint-disable-next-line no-await-in-loop -- as above
			const phone = await newPhone(home.between, home.time);
			// oxlint-disable-next-line no-await-in-loop -- as above
			const { joining, window } = await opened(home, phone, tampering);
			// oxlint-disable-next-line no-await-in-loop -- as above
			await joining.shows;
			// oxlint-disable-next-line no-await-in-loop -- as above
			await window.tell("joiner", await approved(macs(phone)));

			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await soon(joining.done)).toEqual({ kept: false, why: "a Mac that can't be" });
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await joining.asks).toBe(false);
			expect(phone.macs.all).toEqual([]);
		}
	});

	it("that swaps the Mac's two keys is found out, committed to or not", async () => {
		const { joined, ...after } = await attempt({ holder: changing(swapped) });

		expect(joined.why).toBe("not what it committed to");
		expect(after).toMatchObject(nothing);

		// It can't commit to them without the Mac's random bytes, so it opens with bytes of its own.
		const home = await macAtHome();
		const phone = await newPhone(home.between, home.time);
		const before = home.mac.storage.copy();
		const statement = swapped(statementOf(home.mac.device, "holder"));
		const bytes = random();

		const { holding, joining, window } = await opened(home, phone, {
			holder: async (message) => {
				if (message.type === "commit") {
					return [{ type: "commit", commit: await commitOf({ statement, random: bytes }) }];
				}

				return message.type === "reveal"
					? [{ type: "reveal", statement: swapped(message.statement), random: bytes }]
					: [message];
			},
		});

		const { held } = await typed(holding, joining, window);

		expect(held).toMatchObject({ why: "its proof", answers: [] });
		expect([home.mac.storage.copy() === before, phone.macs.all]).toEqual([true, []]);
	});

	it.each([
		["phone", "mac"],
		["mac", "phone"],
	] as const)("that shows a %s as a %s is found out by its commitment", async (kind, shown) => {
		const joiner = await newDevice(kind, "Somebody");

		const { held, ...after } = await attempt(
			{ joiner: changing((statement) => ({ ...statement, kind: shown })) },
			{ joiner },
		);

		expect(held.why).toBe("not what it committed to");
		expect(after).toMatchObject(nothing);
	});

	it.each(["holder", "joiner"] as const)(
		"that opens the %s's commitment to its own statement is found out before any digits",
		async (side) => {
			const { asHolder, asJoiner } = await middle();
			const own = statementOf(side === "holder" ? asHolder : asJoiner, side);
			const { held, joined, ...after } = await attempt({ [side]: changing(() => own) });

			expect((side === "holder" ? joined : held).why).toBe("not what it committed to");
			expect(held.answers).toEqual([]);
			expect(after).toMatchObject(nothing);
		},
	);

	it.each(["holder", "joiner"] as const)(
		"that reveals for the %s before it has committed gets nothing revealed",
		async (side) => {
			const { asHolder, asJoiner } = await middle();
			const statement = statementOf(side === "holder" ? asHolder : asJoiner, side);
			const other = side === "holder" ? "joiner" : "holder";

			const { held, joined, window, ...after } = await attempt({
				[side]: (message: PairingMessage) =>
					message.type === "commit"
						? [{ type: "reveal", statement, random: random() }, message]
						: [message],
			});

			expect((side === "holder" ? joined : held).why).toBe("out of turn");
			expect(only(window, other)).toEqual(["commit"]);
			expect(after).toMatchObject(nothing);
		},
	);

	it("that changes the new device's proof, or sends it late, gets no digits taken before it is good", async () => {
		const stranger = await newKey();
		const wrong = await stranger.sign(randomBytes(8));

		for (const role of ["person", "approval"] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const { held, ...after } = await attempt({
				joiner: (message) =>
					message.type === "proof"
						? [{ ...message, signatures: { ...message.signatures, [role]: wrong } }]
						: [message],
			});

			expect(held).toMatchObject({ why: "its proof", answers: [] });
			expect(after).toMatchObject(nothing);
		}

		// Left out, whatever is typed is passed over.
		const late: Array<PairingMessage> = [];
		const home = await macAtHome();
		const phone = await newPhone(home.between, home.time);
		const before = home.mac.storage.copy();

		const { holding, joining, window } = await opened(home, phone, {
			joiner: (message) => {
				if (message.type === "proof") {
					late.push(message);

					return [];
				}

				return [message];
			},
		});

		const six = (await joining.shows) ?? "";

		expect(holding.type(six)).toBe(false);
		expect(home.mac.storage.copy()).toBe(before);

		expect(late).toHaveLength(1);
		await Promise.all(late.map(async (message) => window.tell("holder", message)));
		expect(await holding.asks).toBe(true);
		expect(home.mac.storage.copy()).toBe(before);
	});

	it("gets one try: the right digits after wrong ones aren't taken", async () => {
		const home = await macAtHome();
		const phone = await newPhone(home.between, home.time);
		const before = home.mac.storage.copy();
		const { holding, joining } = await opened(home, phone, {});
		const six = (await joining.shows) ?? "";
		await holding.asks;

		expect(holding.type(six === "000000" ? "000001" : "000000")).toBe(true);
		expect(holding.type(six)).toBe(false);
		expect((await holding.done).why).toBe("the six digits");
		expect((await joining.done).kept).toBe(false);
		expect(home.mac.storage.copy()).toBe(before);
	});

	describe.each(["holder", "joiner"] as const)("that plays with what the %s says", (side) => {
		const types =
			side === "holder"
				? (["commit", "reveal"] as const)
				: (["commit", "reveal", "proof"] as const);

		it.each(types)("repeats its `%s`", async (type) => {
			const after = await attempt({
				[side]: (message: PairingMessage) =>
					message.type === type ? [message, message] : [message],
			});

			expect(after).toMatchObject(nothing);
		});

		it.each(types)("drops its `%s`", async (type) => {
			const after = await attempt({
				[side]: (message: PairingMessage) => (message.type === type ? [] : [message]),
			});

			expect(after).toMatchObject(nothing);
		});

		it.each(types)("holds its `%s` back until after the next", async (type) => {
			const back: Array<PairingMessage> = [];

			const after = await attempt({
				[side]: (message: PairingMessage) => {
					if (message.type === type) {
						back.push(message);

						return [];
					}

					return [message, ...back.splice(0)];
				},
			});

			expect(after).toMatchObject(nothing);
		});
	});

	it("that repeats, drops or changes `approved` gets nothing kept, and nobody else listed", async () => {
		const stranger = await newDevice("mac", "Study Mac");

		const changed = async (message: PairingMessage): Promise<ReadonlyArray<PairingMessage>> => {
			if (message.type !== "approved") {
				return [message];
			}

			const [mac] = message.macs;

			return mac === undefined ? [] : [{ ...message, macs: [{ ...mac, id: stranger.id }] }];
		};

		const alike = async (message: PairingMessage): Promise<ReadonlyArray<PairingMessage>> =>
			message.type === "approved"
				? [
						{
							...message,
							macs: [{ id: stranger.id, alg: ALG, name: "Study Mac" }],
						},
					]
				: [message];

		for (const [holder, why] of [
			[
				(message: PairingMessage) => (message.type === "approved" ? [message, message] : [message]),
				"out of turn",
			],
			[
				(message: PairingMessage) => (message.type === "approved" ? [] : [message]),
				"closed with 4003",
			],
			[changed, "the holder's word for the Macs"],
			[alike, "the holder's word for the Macs"],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const { joined, held, mac, phone, kept } = await attempt({ holder });

			expect(joined).toEqual({ kept: false, why });
			expect(kept).toEqual([]);
			// The person typed the right six digits, so the Mac has the phone, and offers to remove it.
			expect(held).toMatchObject({ kept: false, added: [{ id: mac.id }] });
			expect(mac.listed.map(({ id }) => id)).toEqual([phone.device.id]);
		}
	});

	it.each(["person", "approval", "machine"] as const)(
		"that changes the %s key's part of the Mac's proof gets nothing kept",
		async (role) => {
			const wrong = await (await newKey()).sign(randomBytes(8));

			const { joined, kept, mac, phone } = await attempt({
				holder: (message) =>
					message.type === "approved"
						? [{ ...message, signatures: { ...message.signatures, [role]: wrong } }]
						: [message],
			});

			expect(joined).toEqual({ kept: false, why: "the holder's proof" });
			expect(kept).toEqual([]);
			expect(mac.listed.map(({ id }) => id)).toEqual([phone.device.id]);
		},
	);

	it("that says `kept` early is out of turn", async () => {
		const home = await macAtHome();
		const phone = await newPhone(home.between, home.time);
		const before = home.mac.storage.copy();
		const { holding, joining, window } = await opened(home, phone, {});
		await holding.asks;
		await window.tell("holder", { type: "kept" });

		expect((await holding.done).why).toBe("out of turn");
		expect((await joining.done).kept).toBe(false);
		expect(home.mac.storage.copy()).toBe(before);
	});
});

describe("a binary frame in a window", () => {
	it.each(["holder", "joiner"] as const)("ends it when the %s is sent one", async (side) => {
		const { between, time, mac } = await macAtHome();
		const phone = await newPhone(between, time);
		const holding = await mac.hold();
		const joining = await phone.join(holding.window);
		await joining.shows;
		await between.window(holding.window).tellBinary(side);

		expect(await (side === "holder" ? holding : joining).done).toMatchObject({
			kept: false,
			why: "out of turn",
		});
		expect(await soon(holding.done)).toMatchObject({ kept: false, added: [] });
		expect(await soon(joining.done)).toMatchObject({ kept: false });
		expect(mac.listed).toEqual([]);
	});

	it("ends it for both sides at the real service", async () => {
		const { ada, mac } = await reallyHome();
		const holding = await mac.hold();
		const { webSocket } = await ada.join(holding.window);
		const closed = Promise.withResolvers<number>();
		webSocket?.addEventListener("close", ({ code }) => {
			closed.resolve(code);
		});
		webSocket?.accept();
		webSocket?.send(new Uint8Array([1]));

		expect(await soon(closed.promise)).toBe(4005);
		expect(await soon(holding.done)).toMatchObject({ kept: false, why: "closed with 4002" });
	});
});

describe("a scanned code", () => {
	it("whose `commit` isn't the holder's, even in its last byte, has the phone leave and keep nothing", async () => {
		const { between, time, mac } = await macAtHome();
		const before = mac.storage.copy();

		for (const at of [0, 31]) {
			// oxlint-disable-next-line no-await-in-loop -- each in a window of its own
			const holding = await mac.hold();
			// oxlint-disable-next-line no-await-in-loop -- as above
			const scan = readSquareCode((await holding.code()) ?? "");

			if (scan === undefined) {
				throw new Error("The Mac's own code can't be read.");
			}

			const commit = Uint8Array.from(
				atob(scan.commit.replaceAll("-", "+").replaceAll("_", "/")),
				(c) => c.charCodeAt(0),
			);

			commit[at] = (commit[at] ?? 0) ^ 1;
			// oxlint-disable-next-line no-await-in-loop -- as above
			const phone = await newPhone(between, time);
			// oxlint-disable-next-line no-await-in-loop -- as above
			const joining = await phone.scan(squareCode({ ...scan, commit: b64u(commit) }));

			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await soon((async () => joining?.done)())).toEqual({
				kept: false,
				why: "not the holder whose screen was scanned",
			});
			expect(only(between.window(holding.window), "joiner")).toEqual(["commit"]);
			expect(phone.macs.all).toEqual([]);
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect((await holding.done).answers).toEqual([]);
		}

		expect(mac.storage.copy()).toBe(before);
	});

	it("isn't got round by a service that holds the window itself", async () => {
		const { tampering } = await middle();
		const { joined, window, ...after } = await attempt(tampering, { scans: true });

		expect(joined.why).toBe("not the holder whose screen was scanned");
		expect(only(window, "joiner")).toEqual(["commit"]);
		expect(after).toMatchObject(nothing);
	});

	it("that isn't in exactly the written form joins no window", async () => {
		const { between, time, mac } = await macAtHome();
		const phone = await newPhone(between, time);
		const holding = await mac.hold();
		const code = (await holding.code()) ?? "";

		for (const wrong of [`${code}\n`, ` ${code}`, `${code}=`, code.replace("/1 ", "/1  "), ""]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await phone.scan(wrong)).toBeUndefined();
		}

		expect(only(between.window(holding.window), "joiner")).toEqual([]);
	});

	it.each([true, false])(
		"with `proof` changed to say otherwise, where the phone scanned: %s, lists nobody but the phone",
		async (scans) => {
			const { held, joined, mac, phone, kept } = await attempt(
				{
					joiner: (message) =>
						message.type === "proof" ? [{ ...message, scanned: !message.scanned }] : [message],
				},
				{ scans },
			);

			// Whoever scanned is sure of the Mac whatever is said of it. Whoever didn't still needs the digits,
			// which the Mac doesn't show, so it keeps nothing and the Mac offers to remove it.
			expect(joined.kept).toBe(scans);
			expect(kept.map(({ id }) => id)).toEqual(scans ? [mac.id] : []);
			expect(mac.listed.map(({ id }) => id)).toEqual([phone.device.id]);
			expect(held.added.map(({ id }) => id)).toEqual([mac.id]);

			await mac.remove(entryOf(mac, phone.device).entry);
			expect([mac.listed, mac.shutOut]).toEqual([[], []]);
		},
	);
});

/** A Mac whose every approval is kept, as somebody who reads them on their way would have them. */
const recording = (mac: Mac) => {
	const approvals: Array<Approval> = [];

	const target: Target = {
		id: mac.id,
		name: mac.name,
		alg: mac.alg,
		number: async () => mac.number(),
		approve: async (approval) => {
			approvals.push(approval);

			return mac.approve(approval);
		},
	};

	return { approvals, target };
};

describe("an approval somebody has kept", () => {
	it("does nothing when it is sent again after the device was removed", async () => {
		const { between, time, mac } = await macAtHome();
		const phone = await newPhone(between, time);
		const { approvals, target } = recording(mac);
		await pair(mac, phone, [target]);
		const [approval] = approvals;

		if (approval === undefined) {
			throw new Error("Nothing was approved.");
		}

		await mac.remove(entryOf(mac, phone.device).entry);
		const before = mac.storage.copy();

		expect(await mac.approve(approval)).toBe("its number");
		expect(await mac.approve({ ...approval, number: mac.freshNumber() })).toBe("its signature");
		expect(mac.storage.copy()).toBe(before);
	});

	it("does nothing on another Mac, though both have whoever signed it on their lists", async () => {
		const one = await macWithPhone();
		const { phone } = one;
		const other = await macAtHome("Work Mac");
		// The same phone, through the other Mac's service.
		await pair(other.mac, new Phone(phone.device, other.between, other.time), [other.mac]);
		const tablet = await newPhone(one.between, one.time, "Tablet");
		const { approvals, target } = recording(one.mac);
		const number = other.mac.freshNumber();
		// The other Mac's number, handed over as this one's.
		await pair(phone, tablet, [{ ...target, number: async () => number }]);
		const [approval] = approvals;

		if (approval === undefined) {
			throw new Error("Nothing was approved.");
		}

		const before = other.mac.storage.copy();

		expect(await other.mac.approve(approval)).toBe("its signature");
		expect(other.mac.storage.copy()).toBe(before);
		expect(one.mac.listed).toHaveLength(1);
	});

	it("is refused with the new device's proof changed, or its statement", async () => {
		const { between, time, mac } = await macAtHome();
		const phone = await newPhone(between, time);
		const before = mac.storage.copy();
		const { asJoiner } = await middle();
		const stranger = await newKey();

		const both: Both = {
			holder: { statement: statementOf(mac.device, "holder"), random: random() },
			joiner: { statement: statementOf(phone.device, "joiner"), random: random() },
		};

		const transcript = await transcriptOf(both);
		const proof = await signEach(phone.device, proofBytes("joiner", transcript));

		const approve = async (changes: Partial<Approval>) => {
			const number = mac.freshNumber();
			const over = await transcriptOf(changes.both ?? both);
			const signature = await mac.device.approval.sign(approveBytes(over, mac.id, number, "no"));

			return mac.approve({ both, proof, agents: "no", number, signature, ...changes });
		};

		expect(
			await approve({ proof: { ...proof, approval: await stranger.sign(randomBytes(8)) } }),
		).toBe("the new device's proof");
		expect(
			await approve({ proof: await signEach(phone.device, proofBytes("holder", transcript)) }),
		).toBe("the new device's proof");
		expect(
			await approve({
				both: { ...both, joiner: { ...both.joiner, statement: statementOf(asJoiner, "joiner") } },
			}),
		).toBe("the new device's proof");
		expect(mac.storage.copy()).toBe(before);
		expect(await approve({})).toBe("added");
	});
});

describe("a device that lies about itself", () => {
	it("with one key in two roles is refused", async () => {
		const device = await newDevice("phone", "Phone");

		const { held, ...after } = await attempt(
			{},
			{ joiner: { ...device, approval: device.person } },
		);

		expect(held.why).toBe("its statement: a key with two roles");
		expect(after).toMatchObject(nothing);
	});

	it("with a key of the Mac's own gets no proof made for it by that Mac", async () => {
		const { mac } = await macAtHome();
		const other = await newDevice("mac", "Other");

		const both: Both = {
			holder: { statement: statementOf(other, "holder"), random: random() },
			joiner: { statement: statementOf(other, "joiner"), random: random() },
		};

		await expect(mac.self.prove("joiner", both)).rejects.toThrow("aren't this Mac's keys");
	});
});

describe("what the service says of the person's devices", () => {
	it("never adds a Mac to those a device may reach, nor changes one", async () => {
		const { between, mac, phone } = await macWithPhone();
		const { id, name, kind } = statementOf(mac.device, "device");
		const registeredAt = "2026-12-19T10:00:00.000Z";
		const stranger = statementOf(await newDevice("mac", "Stranger"), "device");
		const before = phone.macs.get(mac.id);

		between.listed = [
			{ id, name: `${name}?`, kind, alg: "ML-DSA-99", registeredAt, leaving: false },
			{ id: stranger.id, name: "S", kind, alg: ALG, registeredAt, leaving: false },
		];
		await phone.refresh();

		expect(phone.macs.all).toMatchObject([{ id, alg: before?.alg, name: before?.name }]);
		expect(await phone.reach(mac)).toHaveProperty("visit");
	});
});

describe("an old `seen` in place of the last", () => {
	it("changes nothing, and doesn't hide an old list from a device that has the last", async () => {
		const home = await macAtHome();
		const { between, time, mac, keeper } = home;
		const old = keeper.held;
		const phone = await newPhone(between, time);
		await pair(mac, phone, [mac]);
		const stored = mac.storage.copy();
		const tablet = await newPhone(between, time, "Tablet");
		await pair(mac, tablet, [mac]);
		await phone.reach(mac);
		const last = phone.macs.seenOf(mac.id);
		const before = mac.storage.copy();

		const again = restarted(mac);
		const starting = again.start();
		keeper.held = old;
		await keeper.serve(await between.call());
		await starting;

		expect(mac.storage.copy()).toBe(before);
		expect(again.door).toBe("open");

		// The list from before the tablet, with a service that says no more than that.
		again.storage.putBack(stored);
		const restored = restarted(again);
		const back = restored.start();
		keeper.held = old;
		await keeper.serve(await between.call());
		await back;

		expect(restored.listed).toHaveLength(1);
		expect(await restored.knock(phone.device.person.public, last)).toEqual({ why: "closed" });
		expect([restored.on, restored.listed]).toEqual([false, []]);
	});
});

// --- everything the service can say ----------------------------------------------------------------

const pick = <One>(values: ReadonlyArray<One>): One => {
	const one = values[Math.floor(Math.random() * values.length)];

	if (one === undefined) {
		throw new Error("Nothing to pick from.");
	}

	return one;
};

/** Whether an entry is one that was there, with no more allowed to its agents than then. */
const wasThere = (one: Entry, before: ReadonlyArray<Entry>) =>
	before.some(
		(old) =>
			JSON.stringify(old) === JSON.stringify(one) ||
			JSON.stringify({ ...old, agents: "no", agentsBy: "this-mac" }) === JSON.stringify(one),
	);

/** The parts below, and how many messages each makes up, so that none is long on a busy machine. */
const PARTS = [1, 2, 3, 4, 5, 6, 7, 8];
const IN_A_PART = 1250;

// 10,000 messages of the contract's in all, filled with whatever could matter.
describe("nothing the service can say", () => {
	it.each(PARTS)("adds to a list, whatever its messages hold: part %i", async () => {
		const { between, time, keeper, mac, phone } = await macWithPhone();
		const tablet = await newPhone(between, time, "Tablet");
		const guest = await newPhone(between, time, "Guest");
		const stranger = await newDevice("mac", "Stranger");
		const first = keeper.held;
		// From its first accepted call on: before it, a Mac started again has no pass, and makes no call.
		const fresh = new ProtectedStorage(mac.storage.written.find((one) => one.includes('"passes"')));
		// The list: a phone, a tablet it approved, and a guest shut out with a device that is gone.
		const gone = await newPhone(between, time, "Gone");
		await pair(mac, gone, [mac]);
		await pair(gone, guest, [await targetOf(gone, mac)]);
		await mac.remove(entryOf(mac, gone.device).entry);
		await pair(phone, tablet, [await targetOf(phone, mac)]);

		const stored = mac.storage.copy();
		const item = mac.storage.read();

		if (item === undefined || first === undefined || keeper.held === undefined) {
			throw new Error("Nothing is stored.");
		}

		expect([mac.listed.length, mac.shutOut.length]).toEqual([2, 1]);

		const devices = [mac.device, phone.device, tablet.device, guest.device, gone.device, stranger];
		const own = machineOf(mac.device);

		const signed = async (number: number, print: string, by = own) => ({
			number,
			print,
			sig: await by.sign(seenBytes(number, print)),
		});

		const seens = [
			first,
			keeper.held,
			{ ...keeper.held, number: keeper.held.number + 1 },
			{ ...keeper.held, print: first.print },
			await signed(item.number, item.print, machineOf(stranger)),
			await signed(item.number + 5, b64u(randomBytes(32))),
			await signed(1, b64u(randomBytes(32))),
			await signed(0, item.print),
			...(await Promise.all(item.past.map(async (print, n) => signed(n + 1, print)))),
		];

		const orders = Array.from({ length: 4 }, madeId);

		const pool: ReadonlyArray<string | number | boolean | object> = [
			"seen",
			"removal",
			"tunnel",
			...orders,
			[],
			orders.slice(0, 1),
			orders.slice(1, 3),
			[orders[0], orders[0]],
			[madeId()],
			between.store,
			mac.freshNumber(),
			item.stamp,
			item.print,
			...item.past,
			...[...mac.listed, ...mac.shutOut].map(({ entry }) => entry),
			crypto.randomUUID(),
			...devices.flatMap(({ id, person, approval, machine }) => [
				id,
				person.public,
				approval.public,
				...(machine === undefined ? [] : [machine.public]),
			]),
			...seens.map(({ sig }) => sig),
			...seens,
			"this-mac",
			"read",
			"",
			0,
			1,
			2,
			item.number,
			2 ** 31 - 1,
			true,
			false,
		];

		// Each message of the contract's, with every value of these its schema takes for each field. One the
		// contract gains later is made too, and goes red here if nothing above fits a field of it.
		const kinds = ToMac.members.flatMap((member) => {
			if (!("fields" in member)) {
				return [];
			}

			const filled = Object.entries(member.fields).map(([name, field]) => {
				const takes = Schema.is(field);
				const values = pool.filter((value) => takes(value));

				expect(values, name).not.toEqual([]);

				return { name, values };
			});

			const fits = Schema.is(member);

			return [
				filled.map(({ name, values }) => {
					const others = filled.filter((one) => one.name !== name);
					const left = Object.fromEntries(others.map((one) => [one.name, one.values[0]]));

					return { name, values, optional: fits(left) };
				}),
			];
		});

		expect(kinds.length).toBeGreaterThanOrEqual(3);

		/** Things the contract hasn't, which a Mac is to pass over. */
		const extras = [
			{ listed: mac.listed },
			{ approved: true, agents: "read" },
			{ statement: statementOf(stranger, "joiner") },
			{ type: "approve", both: {}, agents: "read" },
			{ type: "grant", entry: mac.shutOut[0] },
			{ type: "list", listed: [], shutOut: [] },
		];

		const makeUp = () => {
			const made = Object.fromEntries(
				pick(kinds).flatMap(({ name, values, optional }) =>
					optional && Math.random() < 0.3 ? [] : [[name, pick(values)]],
				),
			);

			return Math.random() < 0.1 ? { ...made, ...pick(extras) } : made;
		};

		const decode = Schema.decodeUnknownSync(ToMac);
		const strangers: Array<object> = [];
		const counted = { messages: 0, shorter: 0, cleared: 0, off: 0 };

		while (counted.messages < IN_A_PART && strangers.length === 0) {
			// Now and then a Mac that has just registered, with nobody on its list yet.
			const start = Math.random() < 0.1 ? fresh.copy() : stored;
			const storage = new ProtectedStorage(start);
			const one = new Mac({ ...mac.setup, storage });
			const before = one.listed;
			void one.start();

			// A daemon makes its first call after a second.
			time.pass(1000);
			// oxlint-disable-next-line no-await-in-loop -- one Mac after another
			const wire = (await between.call()).take();

			// Mostly it starts as an honest service does, so that what follows is listened to.
			const opening =
				Math.random() < 0.8
					? [
							{
								type: "seen",
								...(start === stored && { seen: seens[1] }),
								waiting: pick([[], orders.slice(0, 1), orders.slice(0, 2), [madeId()]]),
							},
						]
					: [];

			for (const message of [...opening, ...Array.from({ length: 12 }, makeUp)]) {
				if (wire.over) {
					break;
				}

				decode(message);
				// oxlint-disable-next-line no-await-in-loop -- one message after another
				await wire.give({ said: JSON.stringify(message) });
				counted.messages += 1;

				const added = one.listed.filter((entry) => !wasThere(entry, before));

				if (added.length > 0) {
					strangers.push({ message, added });
				}
			}

			counted.shorter += one.listed.length < before.length && one.listed.length > 0 ? 1 : 0;
			counted.cleared += one.listed.length === 0 && before.length > 0 ? 1 : 0;
			counted.off += one.on ? 0 : 1;
			one.stop();
		}

		expect(strangers).toEqual([]);

		// They were taken, and not merely passed over: the service can take access away.
		expect(counted.messages).toBeGreaterThanOrEqual(IN_A_PART);
		expect(Math.min(counted.shorter, counted.cleared, counted.off)).toBeGreaterThan(0);
	});
});
