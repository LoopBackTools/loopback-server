// Pairing two devices, and what a Mac then takes from them. The devices are written from the contract
// alone (test/devices), so where they agree with the service and the shared values, two readings do.
import { describe, expect, it } from "vitest";
import vectors from "../../vectors/connect-v1.json";
import { Between } from "../devices/between.ts";
import type { Tamper } from "../devices/between.ts";
import { machineOf, newDevice, statementOf } from "../devices/device.ts";
import {
	approvalOf,
	entryOf,
	Keeper,
	macAtHome,
	macWithPhone,
	newPhone,
	nextTry,
	pair,
	reallyHome,
	restarted,
	soon,
	targetOf,
} from "../devices/household.ts";
import { ALG, b64u, fields, newKey } from "../devices/keys.ts";
import type { Key } from "../devices/keys.ts";
import { Mac } from "../devices/mac.ts";
import { typeBoth } from "../devices/pairing.ts";
import type { Target } from "../devices/pairing.ts";
import { Phone, signGrant } from "../devices/phone.ts";
import {
	approveBytes,
	commitOf,
	entryField,
	grantBytes,
	idOf,
	idsOf,
	keptBytes,
	macsBytes,
	nodeIdOf,
	onBytes,
	printOf,
	proofBytes,
	readSquareCode,
	removedBytes,
	seenBytes,
	shownName,
	signedByEach,
	sixDigits,
	squareCode,
	statementField,
	statementFault,
	threeDigits,
	transcriptOf,
	verified,
} from "../devices/signed.ts";
import type { Both, Entry, Told } from "../devices/signed.ts";
import { answerTo, until } from "./service.ts";

const hexOf = (bytes: Uint8Array) =>
	Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

// A JSON import widens the contract's words to strings.
// SAFETY: each value is compared with the bytes beside it, so one of another kind goes red.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
const both = vectors.pairing as Both;

// SAFETY: as above.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
const entries = vectors.list.entries as ReadonlyArray<{
	readonly entry: Entry;
	readonly bytes: string;
}>;

const { pairing, list } = vectors;

// SAFETY: as above.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
const bothOfKept = vectors.kept as Both;

const named = (ids: ReadonlyArray<string>) =>
	entries.map(({ entry }) => entry).filter(({ entry }) => ids.includes(entry));

describe("what a device works out alone is what the shared values say", () => {
	it("for keys, ids and fields", async () => {
		for (const { values, bytes } of vectors.fields) {
			expect(hexOf(fields(...values.map((value) => value ?? undefined)))).toBe(bytes);
		}

		for (const { public: key, id } of [
			vectors.keys.mac.machine,
			vectors.keys.phone.person,
			vectors.keys.other.approval,
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await idOf(key)).toBe(id);
		}
	});

	it("for both statements and commitments, the digits and the transcript", async () => {
		expect(hexOf(statementField(both.holder.statement))).toBe(pairing.holder.bytes);
		expect(hexOf(statementField(both.joiner.statement))).toBe(pairing.joiner.bytes);
		expect(await commitOf(both.holder)).toBe(pairing.holder.commit);
		expect(await commitOf(both.joiner)).toBe(pairing.joiner.commit);
		expect(await sixDigits(both)).toBe(pairing.digits);
		expect(await threeDigits(both)).toBe(pairing.digitsBack);
		expect(b64u(await transcriptOf(both))).toBe(pairing.transcript);
		expect(squareCode({ window: pairing.window, commit: await commitOf(both.holder) })).toBe(
			pairing.scan,
		);
	});

	it("for both proofs, the approval and the Macs, with every signature good", async () => {
		const transcript = await transcriptOf(both);

		for (const side of ["holder", "joiner"] as const) {
			const bytes = proofBytes(side, transcript);

			expect(hexOf(bytes)).toBe(pairing[side].proof.bytes);
			expect(
				// oxlint-disable-next-line no-await-in-loop -- one after another
				await signedByEach(both[side].statement.keys, pairing[side].proof.signatures, bytes),
			).toBe(true);
		}

		const { mac, number, agents, signature } = pairing.approve;
		const approve = approveBytes(transcript, mac, number, agents);
		const { approval } = both.holder.statement.keys;

		expect(hexOf(approve)).toBe(pairing.approve.bytes);
		expect(await verified(approval, signature, approve)).toBe(true);

		const macs = macsBytes(transcript, pairing.macs.macs);

		expect(hexOf(macs)).toBe(pairing.macs.bytes);
		expect(await verified(approval, pairing.macs.signature, macs)).toBe(true);
	});

	it("for the Macs that a Mac's agents may reach, which nothing else signed by its person stands for", async () => {
		const { transcript, number, service, store, macs, bytes, signature, refused } = vectors.kept;
		const worked = await transcriptOf(bothOfKept);
		const signed = keptBytes(worked, number, service, store, macs);
		const { person, approval } = bothOfKept.joiner.statement.keys;

		expect(b64u(worked)).toBe(transcript);
		expect(hexOf(signed)).toBe(bytes);
		expect(await verified(person, signature, signed)).toBe(true);
		expect(refused).toHaveLength(8);

		for (const { about, by, bytes: own, signature: theirs } of refused) {
			const ownBytes = Uint8Array.from(own.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
			const key = by === "person" ? person : approval;
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await verified(key, theirs, ownBytes), about).toBe(true);
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await verified(person, theirs, signed), about).toBe(false);
		}
	});

	it("for entries, the print of every version, `seen` and `removed`", async () => {
		for (const { entry, bytes } of entries) {
			expect(hexOf(entryField(entry))).toBe(bytes);
		}

		let last = "";

		for (const { number, salt, listed, shutOut, print } of list.versions) {
			// oxlint-disable-next-line no-await-in-loop -- each print is over the last
			last = await printOf(last, salt, number, named(listed), named(shutOut));
			expect(last).toBe(print);
		}

		const { machine } = vectors.keys.mac;
		const { removed } = vectors;

		expect(
			await verified(machine.public, list.seen.sig, seenBytes(list.seen.number, list.seen.print)),
		).toBe(true);

		for (const [about, said] of Object.entries(removed)) {
			const bytes = removedBytes(said, said.out, said.seen);
			expect(hexOf(bytes), about).toBe(said.bytes);
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await verified(machine.public, said.signature, bytes), about).toBe(true);
			// Each is a true answer of that Mac's, and none is one to what the first was asked.
			const asFirst = removedBytes(removed.device, said.out, said.seen);
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await verified(machine.public, said.signature, asFirst), about).toBe(
				about === "device",
			);
		}
	});

	it("for a grant by a device on the list, and for one by the Mac's own app", async () => {
		const { grant, grantByThisMac } = list;
		const { mac: own, phone } = vectors.keys;

		for (const [{ mac, number, entry, approverName, bytes, signature }, { approval }] of [
			[grant, phone],
			[grantByThisMac, own],
		] as const) {
			// SAFETY: as for `entries`.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
			const signed = grantBytes(mac, number, entry as Entry, approverName);

			expect(hexOf(signed)).toBe(bytes);
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await verified(approval.public, signature, signed)).toBe(true);
		}
	});

	it.each(["empty", "any"] as const)(
		"for turning Connect on, over a list that is `%s`",
		async (held) => {
			const { mac, number, service, store, list: said, bytes, signature } = vectors.on[held];
			const signed = onBytes(mac, number, service, store, held);

			expect(said).toBe(held);
			expect(hexOf(signed)).toBe(bytes);
			expect(await verified(vectors.keys.mac.approval.public, signature, signed)).toBe(true);
		},
	);

	it("for each Mac's node id", async () => {
		expect(vectors.nodes).toHaveLength(2);

		for (const { id, node } of vectors.nodes) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await nodeIdOf(id)).toBe(node);
		}
	});
});

describe("two honest devices, through the real service", () => {
	it("pair with digits typed both ways: the phone is on the Mac's list, and keeps the Mac", async () => {
		const { service, time, mac } = await reallyHome();
		const phone = await newPhone(service, time);
		const holding = await mac.hold();
		const joining = await phone.join(holding.window);
		const six = (await joining.shows) ?? "";

		expect(six).toMatch(/^[0-9]{6}$/);
		expect(await holding.asks).toBe(true);
		holding.type(six);
		const three = (await holding.shows) ?? "";

		expect(three).toMatch(/^[0-9]{3}$/);
		expect(await joining.asks).toBe(true);
		expect(phone.macs.all).toEqual([]);
		joining.type(three);

		expect(await joining.done).toEqual({ kept: true });
		expect(await holding.done).toMatchObject({ kept: true, answers: ["added"] });
		expect(mac.listed).toMatchObject([
			{
				id: phone.device.id,
				kind: "phone",
				name: "Phone",
				keys: await idsOf(statementOf(phone.device, "joiner").keys),
				approvedBy: "this-mac",
				agents: "no",
				agentsBy: "this-mac",
			},
		]);
		expect(phone.macs.all).toEqual([
			{ id: mac.id, alg: ALG, name: "Study Mac", store: service.store },
		]);
	});

	it("pair by scanning: no three digits are shown or asked for", async () => {
		const { service, time, mac } = await reallyHome();
		const phone = await newPhone(service, time);
		const holding = await mac.hold();
		const joining = await phone.scan((await holding.code()) ?? "");

		expect(await holding.asks).toBe(true);
		holding.type((await joining?.shows) ?? "");

		expect(await holding.shows).toBeUndefined();
		expect(await joining?.done).toEqual({ kept: true });
		expect(await joining?.asks).toBe(false);
		expect((await holding.done).kept).toBe(true);
		expect(await holding.code()).toBeUndefined();
		expect(mac.listed).toHaveLength(1);
		expect(phone.macs.get(mac.id)).toMatchObject({ id: mac.id, alg: ALG });
	});

	it("may both be Macs, and the holder isn't put on the joiner's list", async () => {
		const { service, time, mac, shelf } = await reallyHome();
		const work = new Mac({ device: await newDevice("mac", "Work Mac"), service, time, shelf });
		await pair(mac, work, [mac]);

		expect(mac.listed).toMatchObject([{ id: work.id, kind: "mac", name: "Work Mac" }]);
		expect(work.macs.all).toMatchObject([{ id: mac.id, alg: ALG }]);
		expect(work.listed).toEqual([]);
	});

	it("are both shut out by one removal, when one approved the other", async () => {
		const { ada, service, time, mac } = await reallyHome();
		const phone = await newPhone(service, time);
		const tablet = await newPhone(service, time, "Tablet");
		await Promise.all([ada.register(phone.device), ada.register(tablet.device)]);
		await pair(mac, phone, [mac]);
		await pair(phone, tablet, [await targetOf(phone, mac)]);
		const open = await tablet.reach(mac);

		expect(mac.listed).toHaveLength(2);
		await ada.remove({ device: phone.device.id });
		await until(async () => (await ada.devices()).removals[0]?.finished !== undefined);

		const [removal] = (await ada.devices()).removals;

		expect((await answerTo(ada, removal?.id)).out).toEqual([
			{ id: phone.device.id, name: "Phone" },
			{ id: tablet.device.id, name: "Tablet" },
		]);
		expect(mac.listed).toEqual([]);
		expect("visit" in open && open.visit.isOpen()).toBe(false);
		expect(await tablet.reach(mac)).toEqual({ why: "not listed" });
		expect(await phone.reach(mac)).toEqual({ why: "not listed" });
	});
});

describe("a device on a Mac's list", () => {
	it("can add another to it, through the Mac's door", async () => {
		const { between, time, mac, phone } = await macWithPhone();
		const tablet = await newPhone(between, time, "Tablet");
		const { held, joined } = await pair(phone, tablet, [await targetOf(phone, mac)]);

		expect([held.kept, joined.kept]).toEqual([true, true]);
		expect(entryOf(mac, tablet.device)).toMatchObject({
			approvedBy: entryOf(mac, phone.device).entry,
			agentsBy: entryOf(mac, phone.device).entry,
		});
		expect(tablet.macs.all).toMatchObject([{ id: mac.id, alg: ALG }]);
	});

	it("can't be approved again, and the Mac is named in `approved` all the same", async () => {
		const { mac, phone } = await macWithPhone();
		const before = mac.storage.copy();
		const { held, joined } = await pair(mac, phone, [mac]);

		expect(held.answers).toEqual([{ already: "no" }]);
		expect(held.differs).toEqual([]);
		expect(joined.kept).toBe(true);
		expect(mac.storage.copy()).toBe(before);

		// Approved anew for more, it is still what the Mac has that the holder says.
		const holding = await mac.hold([mac], "read");
		const again = await typeBoth(holding, await phone.join(holding.window));

		expect(again.held.differs).toMatchObject([{ target: { id: mac.id }, agents: "no" }]);
		expect(mac.storage.copy()).toBe(before);
	});

	it("may be on a Mac that gave no answer, which isn't in `approved`, and pairing again settles it", async () => {
		const { between, time, mac } = await macAtHome();
		const phone = await newPhone(between, time);
		const other = await macAtHome("Work Mac");

		/** The other Mac, whose answer is lost. */
		const unheard: Target = {
			id: other.mac.id,
			name: other.mac.name,
			alg: other.mac.alg,
			number: async () => other.mac.number(),
			approve: async () => undefined,
		};

		const { held, joined } = await pair(mac, phone, [mac, unheard]);

		expect(joined.kept).toBe(true);
		expect(held.added.map(({ id }) => id)).toEqual([mac.id]);
		expect(held.unsure.map(({ id }) => id)).toEqual([other.mac.id]);
		expect(phone.macs.all.map(({ id }) => id)).toEqual([mac.id]);

		const only = await pair(mac, phone, [unheard]);

		expect(only.held).toMatchObject({ kept: false, added: [], unsure: [{ id: other.mac.id }] });
		expect(only.joined).toEqual({ kept: false, why: "refused" });
	});

	it("is asked of no further Mac once the window has ended", async () => {
		const { between, time, mac } = await macAtHome();
		const phone = await newPhone(between, time);
		const asked: Array<string> = [];
		const holds = Promise.withResolvers<string>();

		const targets = ["first", "second"].map((id): Target => ({
			id,
			name: id,
			alg: mac.alg,
			number: async () => mac.freshNumber(),
			approve: async () => {
				asked.push(id);

				return holds.promise;
			},
		}));

		const holding = await mac.hold(targets);
		const joining = await phone.join(holding.window);
		const six = (await joining.shows) ?? "";
		await holding.asks;
		holding.type(six);
		await until(async () => asked.length === 1);
		between.window(holding.window).end(4003);
		holds.resolve("added");

		expect(await holding.done).toMatchObject({
			kept: false,
			why: "closed with 4003",
			added: [{ id: "first" }],
		});
		expect(asked).toEqual(["first"]);
	});

	it("has to be removed first when its keys differ", async () => {
		const { between, time, mac, phone } = await macWithPhone();
		const before = mac.storage.copy();
		const changed = new Phone({ ...phone.device, approval: await newKey() }, between, time);

		expect((await pair(mac, changed, [mac])).held.answers).toEqual(["other keys"]);
		expect(mac.storage.copy()).toBe(before);
	});

	it("goes with everything it approved, so two that approve each other are both gone", async () => {
		const { between, time, mac, phone } = await macWithPhone();
		const tablet = await newPhone(between, time, "Tablet");
		await pair(phone, tablet, [await targetOf(phone, mac)]);
		const back = await pair(tablet, phone, [await targetOf(tablet, mac)]);

		expect(back.held.answers).toEqual([{ already: "no" }]);
		expect(mac.listed).toHaveLength(2);

		const { entry } = entryOf(mac, tablet.device);
		await mac.remove(entryOf(mac, phone.device).entry);

		expect(mac.listed).toEqual([]);
		// The one removed isn't kept, only what went with it.
		expect(mac.shutOut).toMatchObject([{ entry, name: "Tablet" }]);
	});

	it("no longer counts for what it allowed another's agents, once it is gone", async () => {
		const { between, time, mac, phone } = await macWithPhone();
		const tablet = await newPhone(between, time, "Tablet");
		await pair(mac, tablet, [mac]);

		const raised: Entry = {
			...entryOf(mac, tablet.device),
			agents: "read",
			agentsBy: entryOf(mac, phone.device).entry,
		};

		const number = mac.freshNumber();

		expect(
			await mac.grant(raised, number, await signGrant(phone.device, mac.id, number, raised, "")),
		).toBe("raised");
		await mac.remove(entryOf(mac, phone.device).entry);
		expect(entryOf(mac, tablet.device)).toMatchObject({ agents: "no" });
	});

	it("has at most 32 connections open", async () => {
		const { mac, phone } = await macWithPhone();

		for (let n = 0; n < 32; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await phone.reach(mac)).toHaveProperty("visit");
		}

		expect(await phone.reach(mac)).toEqual({ why: "32 connections" });
	});

	it("never gets in with its approval key", async () => {
		const { mac, phone } = await macWithPhone();

		expect(await mac.knock(phone.device.approval.public)).toEqual({ why: "closed" });
		expect(await mac.knock(phone.device.person.public)).toHaveProperty("seen");
	});
});

describe("an approval", () => {
	it("is good for 2 minutes, asleep or not, and once", async () => {
		const { between, time, mac } = await macAtHome();
		const phone = await newPhone(between, time);
		const before = mac.storage.copy();
		const late = await approvalOf(mac, phone, mac, mac.freshNumber());
		time.sleep(120_001);

		expect(await mac.approve(late)).toBe("its number");

		const spent = await approvalOf(mac, phone, mac, mac.freshNumber());

		expect(await mac.approve({ ...spent, agents: "read" })).toBe("its signature");
		expect(await mac.approve(spent)).toBe("its number");
		expect(await mac.approve(await approvalOf(mac, phone, mac, b64u(new Uint8Array(32))))).toBe(
			"its number",
		);
		expect(mac.storage.copy()).toBe(before);

		const inTime = await approvalOf(mac, phone, mac, mac.freshNumber());
		time.pass(120_000);

		expect(await mac.approve(inTime)).toBe("added");
	});

	it("is refused from a device that isn't on the list, or with keys its entry hasn't", async () => {
		const { between, time, mac, phone } = await macWithPhone();
		const before = mac.storage.copy();
		const stranger = await newPhone(between, time, "Stranger");
		const tablet = await newPhone(between, time, "Tablet");

		expect(await mac.approve(await approvalOf(stranger, tablet, mac, mac.freshNumber()))).toBe(
			"its approver",
		);

		const changed = new Phone({ ...phone.device, approval: await newKey() }, between, time);

		expect(await mac.approve(await approvalOf(changed, tablet, mac, mac.freshNumber()))).toBe(
			"its approver's keys",
		);

		// Its statement is the true one, and only the signature is another key's.
		const good = await approvalOf(phone, tablet, mac, mac.freshNumber());

		const signature = await stranger.device.approval.sign(
			approveBytes(await transcriptOf(good.both), mac.id, good.number, "no"),
		);

		expect(await mac.approve({ ...good, signature })).toBe("its signature");
		expect(mac.storage.copy()).toBe(before);
	});

	it("is refused when its approver is removed as it reaches the Mac, with any number given out before", async () => {
		const { between, time, mac, phone } = await macWithPhone();
		const tablet = await newPhone(between, time, "Tablet");
		const approval = await approvalOf(phone, tablet, mac, mac.freshNumber());
		const approving = mac.approve(approval);
		await mac.remove(entryOf(mac, phone.device).entry);

		expect(await approving).toBe("its number");
		expect(mac.listed).toEqual([]);
	});

	it("is refused once the list has 64 entries", async () => {
		const { between, time, mac, phone } = await macWithPhone();
		const item = mac.storage.read();
		const one = entryOf(mac, phone.device);

		if (item === undefined) {
			throw new Error("Nothing is stored.");
		}

		const others = await Promise.all(
			Array.from({ length: 63 }, async (_, n): Promise<Entry> => {
				const device = await newDevice("phone", `Phone ${n}`);
				const keys = await idsOf(statementOf(device, "device").keys);

				return { ...one, entry: crypto.randomUUID(), id: device.id, name: device.name, keys };
			}),
		);

		mac.storage.write(item.stamp, { ...item, listed: [one, ...others] });
		const tablet = await newPhone(between, time, "Tablet");

		expect(await mac.approve(await approvalOf(mac, tablet, mac, mac.freshNumber()))).toBe(
			"the list is full",
		);
	});
});

/** A Mac as `GET /macs` gives it. */
const macOf = (id: string, registeredAt = "2026-12-19T10:00:00.000Z") => ({ id, registeredAt });

/** A Mac that may reach another, as pairing left it. */
const withAnother = async () => {
	const home = await macAtHome();
	const other = await newDevice("mac", "Work Mac");

	home.mac.macs.keep(
		[
			{
				id: other.id,
				name: other.name,
				alg: ALG,
			},
		],
		home.between.store,
	);

	return { ...home, other };
};

describe("an agent's call to another Mac", () => {
	it("isn't made where the service refuses this Mac's pass for it, which changes nothing at its door", async () => {
		const { mac, between, other } = await withAnother();
		const before = [mac.door, mac.refused, mac.storage.copy()];
		between.answerMacs = () => ({ status: 401, code: "pass.invalid" });

		expect(await mac.callFor(other.id)).toHaveProperty("why");
		expect(between.macsAsked).toBe(1);
		expect([mac.door, mac.refused, mac.storage.copy()]).toEqual(before);
	});

	it("isn't made until the service has said which Macs there are", async () => {
		const { mac, between, other, time } = await withAnother();
		between.answerMacs = () => ({ status: 503, code: "" });

		expect(await mac.callFor(other.id)).toEqual({
			why: "the service hasn't said which Macs there are",
		});
		time.pass(60_000);
		between.answerMacs = () => ({ macs: [macOf(other.id)] });
		expect(await mac.callFor(other.id)).toHaveProperty("isOpen");

		// What a daemon was told is gone when it stops.
		between.answerMacs = () => ({ silent: true });
		expect(await restarted(mac).callFor(other.id)).toHaveProperty("why");
	});

	it("isn't made to one that the last good answer left out, or that isn't this account's", async () => {
		const { mac, between, other } = await withAnother();
		const elsewhere = await newDevice("mac", "Another account's");
		mac.macs.keep([{ id: elsewhere.id, name: elsewhere.name, alg: ALG }], "another store");
		between.answerMacs = () => ({ macs: [macOf(elsewhere.id)] });

		expect(await mac.callFor(other.id)).toEqual({ why: "that Mac is gone" });
		expect(await mac.callFor(elsewhere.id)).toEqual({ why: "not a Mac of this account" });
	});

	it("asks again when the answer is over 5 minutes old, and at most once a minute", async () => {
		const { mac, between, other, time } = await withAnother();
		between.answerMacs = () => ({ macs: [macOf(other.id)] });
		const closing = await mac.callFor(other.id);

		if ("close" in closing) {
			closing.close();
		}

		time.sleep(300_000);
		await mac.callFor(other.id);
		expect(between.macsAsked).toBe(1);

		// The last good answer stands while the service can't be asked.
		time.sleep(1);
		between.answerMacs = () => ({ status: 429, code: "rate.limited" });
		expect(await mac.callFor(other.id)).toHaveProperty("isOpen");
		expect(await mac.callFor(other.id)).toHaveProperty("isOpen");
		expect(between.macsAsked).toBe(2);
		time.sleep(60_000);
		between.answerMacs = () => ({ macs: [] });
		expect(await mac.callFor(other.id)).toEqual({ why: "that Mac is gone" });
		expect(between.macsAsked).toBe(3);
	});

	it("ends when an answer leaves that Mac out, which is asked every 5 minutes meanwhile", async () => {
		const { mac, between, other, time } = await withAnother();
		between.answerMacs = () => ({ macs: [macOf(other.id)] });
		const call = await mac.callFor(other.id);
		const isOpen = () => "isOpen" in call && call.isOpen();
		time.pass(300_000);
		await until(async () => between.macsAsked === 2);
		expect(isOpen()).toBe(true);
		between.answerMacs = () => ({ macs: [] });
		await until(async () => time.isDue(300_000));
		time.pass(300_000);
		await until(async () => between.macsAsked === 3);
		await expect.poll(isOpen).toBe(false);
	});

	it("ends, and no other is made, once that Mac was registered at another time", async () => {
		const { mac, between, other, time } = await withAnother();
		between.answerMacs = () => ({ macs: [macOf(other.id)] });
		const call = await mac.callFor(other.id);
		expect("isOpen" in call && call.isOpen()).toBe(true);

		// It was removed in between, which nobody who asks only afterwards sees.
		between.answerMacs = () => ({ macs: [macOf(other.id, "2026-12-19T11:00:00.000Z")] });
		time.sleep(300_001);
		expect(await mac.callFor(other.id)).toEqual({ why: "that Mac is gone" });
		expect("isOpen" in call && call.isOpen()).toBe(false);
		time.sleep(300_001);
		expect(await mac.callFor(other.id)).toEqual({ why: "that Mac is gone" });

		// Pairing anew keeps it without a time, so it takes the one it has now.
		mac.macs.keep([{ id: other.id, name: other.name, alg: ALG }], between.store);
		time.sleep(300_001);
		expect(await mac.callFor(other.id)).toHaveProperty("isOpen");
	});

	it("ends at once when an order removes that Mac", async () => {
		const { mac, between, other, wire } = await withAnother();
		between.answerMacs = () => ({ macs: [macOf(other.id)] });
		const call = await mac.callFor(other.id);
		const order = crypto.randomUUID().replaceAll("-", "");
		await wire.give({
			said: JSON.stringify({ type: "removal", order, ask: order, device: other.id }),
		});
		expect("isOpen" in call && call.isOpen()).toBe(false);
		expect(await mac.callFor(other.id)).toHaveProperty("why");
	});

	it("has nothing left to go by once this Mac has moved", async () => {
		const { mac, between, other, keeper } = await withAnother();
		between.answerMacs = () => ({ macs: [macOf(other.id)] });
		const call = await mac.callFor(other.id);
		const next = new Between();
		const moving = mac.turnOn(next);
		await keeper.serve(await between.call());
		await new Keeper().serve(await next.call());
		await moving;

		expect("isOpen" in call && call.isOpen()).toBe(false);
		expect(await mac.callFor(other.id)).toEqual({ why: "not a Mac of this account" });

		// Kept under the new store, it is still the new one's answer that counts.
		mac.macs.keep([{ id: other.id, name: other.name, alg: ALG }], next.store);
		expect(await mac.callFor(other.id)).toEqual({ why: "that Mac is gone" });
	});

	it("stands for 24 hours on the last good answer, whatever else is said, asleep or not", async () => {
		for (const said of [
			{ silent: true },
			{ status: 429, code: "rate.limited" },
			{ status: 503, code: "retry_later" },
			{ status: 408, code: "request.timeout" },
			{ status: 400, code: "keys.unknown" },
			{ status: 401, code: "pass.invalid" },
			{ status: 403, code: "" },
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const { mac, between, other, time } = await withAnother();
			between.answerMacs = () => ({ macs: [macOf(other.id)] });
			// oxlint-disable-next-line no-await-in-loop -- as above
			const call = await mac.callFor(other.id);
			const isOpen = () => "isOpen" in call && call.isOpen();
			between.answerMacs = () => said;
			time.sleep(24 * 3_600_000 - 1);
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await mac.callFor(other.id), JSON.stringify(said)).toHaveProperty("isOpen");
			expect([isOpen(), between.macsAsked]).toEqual([true, 2]);
			time.sleep(1);
			expect(isOpen(), JSON.stringify(said)).toBe(false);
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await mac.callFor(other.id)).toEqual({
				why: "the service hasn't said which Macs there are",
			});
		}
	});

	it("ends at once when any call says that this Mac was removed, or Connect is turned off", async () => {
		const ways = {
			"its connection closes": async ({ wire }: Awaited<ReturnType<typeof withAnother>>) => {
				await wire.give({ closed: 4006 });
			},
			"its next connection is refused": async ({
				wire,
				between,
				time,
			}: Awaited<ReturnType<typeof withAnother>>) => {
				await wire.give({ closed: 1006 });
				await nextTry(time);
				(await soon(between.call())).refuse(401, "mac.unknown");
			},
			"it's turned off": async ({ mac }: Awaited<ReturnType<typeof withAnother>>) => {
				await mac.turnOff();
			},
		};

		for (const [about, end] of Object.entries(ways)) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const home = await withAnother();
			const { mac, between, other } = home;
			between.answerMacs = () => ({ macs: [macOf(other.id)] });
			// oxlint-disable-next-line no-await-in-loop -- as above
			const call = await mac.callFor(other.id);
			const isOpen = () => "isOpen" in call && call.isOpen();
			expect(isOpen(), about).toBe(true);
			between.answerMacs = () => ({ silent: true });
			// oxlint-disable-next-line no-await-in-loop -- as above
			await end(home);
			// oxlint-disable-next-line no-await-in-loop -- as above
			await expect.poll(isOpen, { message: about }).toBe(false);
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await mac.callFor(other.id), about).toHaveProperty("why");
		}
	});

	it("closes this Mac's own door where the answer is that it isn't known", async () => {
		const { mac, between, other } = await withAnother();
		between.answerMacs = () => ({ status: 401, code: "mac.unknown" });

		expect(await mac.callFor(other.id)).toHaveProperty("why");
		expect([mac.door, mac.refused]).toEqual(["closed", true]);
	});

	it("is made by what the real service says, and not once that Mac was removed", async () => {
		const { ada, mac, time } = await reallyHome();
		const other = await ada.add("mac", "Work Mac");
		mac.macs.keep([{ id: other.id, name: other.name, alg: ALG }], ada.store);
		const call = await mac.callFor(other.id);

		expect("isOpen" in call && call.isOpen()).toBe(true);
		await ada.remove({ device: other.id });
		time.sleep(300_001);
		expect(await mac.callFor(other.id)).toEqual({ why: "not a Mac of this account" });
		expect("isOpen" in call && call.isOpen()).toBe(false);
	});
});

describe("a statement", () => {
	it("is refused unless every rule holds", async () => {
		const [mac, phone, reader, stranger] = await Promise.all([
			newDevice("mac", "Mac"),
			newDevice("phone", "Phone"),
			newDevice("mac", "Reader"),
			newKey(),
		]);

		const good = statementOf(phone, "joiner");
		const ofMac = statementOf(mac, "joiner");
		const own = statementOf(reader, "holder").keys;
		const short = good.keys.approval.slice(0, -4);
		const faultOf = async (statement: Told) => statementFault(statement, "joiner", own, []);

		expect(await faultOf(good)).toBeUndefined();
		expect(await faultOf(ofMac)).toBeUndefined();

		for (const [fault, statement] of [
			["its side", { ...good, side: "holder" }],
			["its id", { ...good, id: stranger.id }],
			["its id", { ...ofMac, id: mac.person.id }],
			["how many keys it has", { ...good, kind: "mac" }],
			["how many keys it has", { ...ofMac, kind: "phone" }],
			["a key with two roles", { ...good, keys: { ...good.keys, approval: good.keys.person } }],
			["a key that isn't one", { ...good, keys: { ...good.keys, approval: short } }],
			["keys.unknown", { ...good, keys: { ...good.keys, alg: "ML-DSA-99" } }],
			["keys.unknown", { ...ofMac, keys: { alg: "ML-DSA-99", person: "a", approval: "b" } }],
			["a key of ours", { ...good, keys: { ...good.keys, approval: own.person } }],
			["its name", { ...good, name: "" }],
			["its name", { ...good, name: "\u{1F511}".repeat(65) }],
			["its name", { ...good, name: "\u{D83D}" }],
			["its name", { ...good, name: "Two\nlines" }],
			["its name", { ...good, name: "Next\u0085" }],
			["its name", { ...good, name: "Two\u2028lines" }],
			["its name", { ...good, name: "Two\u2029parts" }],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await faultOf(statement), fault).toBe(fault);
		}

		// Counted as it came, so an accent written apart is one more.
		expect(await faultOf({ ...good, name: "e\u0301".repeat(32) })).toBeUndefined();
		expect(await faultOf({ ...good, name: `${"e\u0301".repeat(32)}e` })).toBe("its name");

		const { approval } = await idsOf(good.keys);

		for (const known of [
			{ id: mac.id, role: "approval", key: approval },
			{ id: phone.id, role: "person", key: approval },
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await statementFault(good, "joiner", own, [known])).toBe("a key another has");
		}
	});

	it("is kept under its name just as it came", async () => {
		const { between, time, mac } = await macAtHome();
		const name = "Zoe\u0301's iPhone";
		await pair(mac, await newPhone(between, time, name), [mac]);
		const [entry] = mac.listed;
		expect(entry?.name).toBe(name);

		// What is signed of it has those very bytes too, and not the ones another way to write it has.
		const bytes = hexOf(new TextEncoder().encode(name));
		expect(entry && hexOf(entryField(entry))).toContain(bytes);
	});

	it("has its name shown with a mark for what draws nothing or turns text round", () => {
		expect(shownName("Zoe\u0301\u200B\u202EMac")).toBe("Zo\u00E9\u{FFFD}\u{FFFD}Mac");
	});
});

/** Has a side reveal keys of a later kind, as a newer app would. */
const newer: Tamper = (message) => [
	message.type === "reveal"
		? {
				...message,
				statement: {
					...message.statement,
					keys: { alg: "ML-DSA-99", person: "a", approval: "!" },
				},
			}
		: message,
];

describe("keys of a kind a device doesn't know", () => {
	it("end a pairing, and both sides say that one has to be updated", async () => {
		for (const [side, whys] of [
			["joiner", ["keys.unknown", "it doesn't know our keys"]],
			["holder", ["it doesn't know our keys", "keys.unknown"]],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			const { between, time, mac } = await macAtHome();
			// oxlint-disable-next-line no-await-in-loop -- as above
			const phone = await newPhone(between, time);
			between.tampering = { [side]: newer };
			// oxlint-disable-next-line no-await-in-loop -- as above
			const { held, joined } = await pair(mac, phone, [mac]);

			expect([held.why, joined.why]).toEqual(whys);
			expect([held.kept, joined.kept]).toEqual([false, false]);
			expect([mac.listed, phone.macs.all]).toEqual([[], []]);
		}
	});

	it("leave a list good: that device is let in by nobody, the others are, and it can be removed", async () => {
		const { between, time, mac, phone } = await macWithPhone();
		const tablet = await newPhone(between, time, "Tablet");
		await pair(mac, tablet, [mac]);
		const item = mac.storage.read();

		if (item === undefined) {
			throw new Error("Nothing is stored.");
		}

		const { entry } = entryOf(mac, tablet.device);

		mac.storage.write(item.stamp, {
			...item,
			listed: item.listed.map((one) =>
				one.entry === entry ? { ...one, keys: { ...one.keys, alg: "ML-DSA-99" } } : one,
			),
		});

		expect(await mac.knock(tablet.device.person.public)).toEqual({ why: "closed" });
		expect(await phone.reach(mac)).toHaveProperty("visit");
		await mac.remove(entry);
		expect(mac.listed.map(({ id }) => id)).toEqual([phone.device.id]);
	});
});

describe("a square code", () => {
	it("is refused unless it is exactly the written form", () => {
		const { scan, window } = pairing;
		const { commit } = pairing.holder;

		expect(readSquareCode(scan)).toEqual({ window, commit });

		for (const wrong of [
			"",
			`${scan} `,
			` ${scan}`,
			`${scan}\n`,
			`${scan}=`,
			scan.replace(" ", "  "),
			scan.replaceAll(" ", "\t"),
			scan.replace("scan/1", "scan/2"),
			scan.replace("loopback", "Loopback"),
			scan.replace(window, window.toUpperCase()),
			scan.replace(window, window.slice(1)),
			scan.replace(commit, commit.slice(1)),
			// The same 32 bytes to a lax reader: only its unused last bits differ.
			`${scan.slice(0, -1)}d`,
			`https://app.loopback.tools/?${scan}`,
			`${scan} more`,
		]) {
			expect(readSquareCode(wrong), wrong).toBeUndefined();
		}
	});
});

describe("a window", () => {
	it("is one of at most 5 a device opens in an hour", async () => {
		const { time, mac } = await macAtHome();

		for (let n = 0; n < 5; n += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await mac.hold();
		}

		await expect(mac.hold()).rejects.toThrow("5 windows");
		time.sleep(3_600_000);
		await expect(mac.hold()).resolves.toHaveProperty("window");
	});

	it("adds a device to at most 16 Macs, whose longest names all fit in one message", async () => {
		const { between, time, mac } = await macAtHome();
		const phone = await newPhone(between, time);

		const targets = await Promise.all(
			Array.from({ length: 17 }, async (): Promise<Target> => {
				const { id } = await newKey();

				return {
					id,
					alg: ALG,
					name: "\u{1F5A5}".repeat(64),
					number: async () => mac.freshNumber(),
					approve: async () => "added",
				};
			}),
		);

		await expect(mac.hold(targets)).rejects.toThrow("At most 16");
		const { joined } = await pair(mac, phone, targets.slice(1));

		expect(joined).toEqual({ kept: true });
		expect(phone.macs.all).toHaveLength(16);
	});
});

/** A Mac with a phone, and a tablet the phone approved. */
const family = async () => {
	const home = await macWithPhone();
	const tablet = await newPhone(home.between, home.time, "Tablet");
	await pair(home.phone, tablet, [await targetOf(home.phone, home.mac)]);

	return { ...home, tablet };
};

const granted = async (mac: Mac, by: Phone | Mac, entry: Entry, approver: string) => {
	const number = mac.freshNumber();

	return mac.grant(entry, number, await signGrant(by.device, mac.id, number, entry, approver));
};

/** The tablet's entry once the phone is removed, as this Mac would let it back in. */
const shutOutOf = async (mac: Mac, phone: Phone) => {
	await mac.remove(entryOf(mac, phone.device).entry);
	const [shut] = mac.shutOut;

	if (shut === undefined) {
		throw new Error("Nothing was shut out.");
	}

	return { shut, back: { ...shut, approvedBy: "this-mac", agentsBy: "this-mac" } };
};

describe("a grant", () => {
	it("raises what a device's agents may do, and is refused if anything else in it differs", async () => {
		const { mac, phone, tablet } = await family();
		const held = entryOf(mac, tablet.device);
		const by = entryOf(mac, phone.device).entry;
		const raised: Entry = { ...held, agents: "read", agentsBy: by };
		const before = mac.storage.copy();

		for (const wrong of [
			{ ...raised, name: "Other" },
			{ ...raised, approvedBy: "this-mac" },
			{ ...raised, approvedAt: "2026-12-19T10:00:00.000Z" },
			{ ...raised, keys: { ...raised.keys, approval: (await newKey()).id } },
			{ ...raised, kind: "mac" as const },
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await granted(mac, phone, wrong, "Phone")).toBe("something else in it changed");
		}

		expect(await granted(mac, phone, raised, "Somebody")).toBe("its signature");
		expect(await granted(mac, tablet, raised, "Phone")).toBe("its approver");
		expect(await granted(mac, phone, { ...held, agentsBy: by }, "Phone")).toBe("nothing to raise");
		expect(mac.storage.copy()).toBe(before);
		expect(await granted(mac, phone, raised, "Phone")).toBe("raised");
		expect(entryOf(mac, tablet.device)).toEqual(raised);
	});

	it("is used once", async () => {
		const { mac, tablet } = await family();
		const raised: Entry = { ...entryOf(mac, tablet.device), agents: "list", agentsBy: "this-mac" };
		const number = mac.freshNumber();
		const signature = await signGrant(mac.device, mac.id, number, raised, "Phone");

		expect(await mac.grant(raised, number, signature)).toBe("raised");
		await mac.lower(raised.entry, "no");
		expect(await mac.grant(raised, number, signature)).toBe("its number");
	});

	it("is refused by any other key of the device it names, and from one that was shut out", async () => {
		const { between, time, mac, phone, tablet } = await family();
		const work = await newDevice("mac", "Work Mac");
		await pair(mac, new Phone(work, between, time), [mac]);
		const before = mac.storage.copy();
		const held = entryOf(mac, tablet.device);

		/** The same grant, good but for which of the device's keys signed it. */
		const signedBy = async (key: Key, entry: Entry) => {
			const number = mac.freshNumber();
			const signature = await key.sign(grantBytes(mac.id, number, entry, "Phone"));

			return mac.grant(entry, number, { alg: ALG, approval: key.public, signature });
		};

		for (const [device, key] of [
			[work, machineOf(work)],
			[work, work.person],
			[phone.device, phone.device.person],
			[phone.device, work.approval],
		] as const) {
			const raised: Entry = { ...held, agents: "read", agentsBy: entryOf(mac, device).entry };
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await signedBy(key, raised)).toBe("its approver");
		}

		const own: Entry = { ...held, agents: "read", agentsBy: "this-mac" };
		expect(await signedBy(machineOf(mac.device), own)).toBe("its approver");
		expect(await signedBy(mac.device.person, own)).toBe("its approver");
		expect(mac.storage.copy()).toBe(before);

		const raised: Entry = { ...held, agents: "read", agentsBy: entryOf(mac, work).entry };
		expect(await signedBy(work.approval, raised)).toBe("raised");

		// The tablet, shut out with the phone, for itself.
		const { shut } = await shutOutOf(mac, phone);
		const itself: Entry = { ...shut, approvedBy: shut.entry, agentsBy: shut.entry };
		expect(await signedBy(tablet.device.approval, itself)).toBe("its approver");
	});

	it("lets back in a device that was shut out with another, now approved by whoever signed", async () => {
		const { mac, phone, tablet } = await family();
		const { shut, back } = await shutOutOf(mac, phone);

		for (const [entry, approver, answer] of [
			[{ ...back, agents: "read" }, "Phone", "something else in it changed"],
			[{ ...back, approvedBy: shut.approvedBy }, "Phone", "something else in it changed"],
			[back, "", "its signature"],
			[{ ...back, agentsBy: shut.approvedBy }, "Phone", "its approver"],
			[back, "Phone", "let back in"],
		] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one after another
			expect(await granted(mac, mac, entry, approver)).toBe(answer);
		}

		expect(entryOf(mac, tablet.device)).toEqual(back);
		expect(mac.shutOut).toEqual([]);
	});

	it("is refused to one whose id, or a key of whose, is on the list by then", async () => {
		const { between, time, mac, phone, tablet } = await family();
		const { back } = await shutOutOf(mac, phone);
		await pair(mac, tablet, [mac]);

		expect(await granted(mac, mac, back, "Phone")).toBe("it is on the list by now");

		// Another device, with one key of the tablet's.
		await mac.remove(entryOf(mac, tablet.device).entry);
		const twin = { ...(await newDevice("phone", "Twin")), approval: tablet.device.approval };
		await pair(mac, new Phone(twin, between, time), [mac]);

		expect(mac.listed).toHaveLength(1);
		expect(await granted(mac, mac, back, "Phone")).toBe("it is on the list by now");
	});

	it("isn't needed to lower it, which leaves whoever set it named", async () => {
		const { mac, phone, tablet } = await family();
		const by = entryOf(mac, phone.device).entry;
		const raised: Entry = { ...entryOf(mac, tablet.device), agents: "read", agentsBy: by };
		await granted(mac, phone, raised, "Phone");

		expect(await mac.lower(raised.entry, "list")).toBe("lowered");
		expect(entryOf(mac, tablet.device)).toEqual({ ...raised, agents: "list" });
		expect(await mac.lower(raised.entry, "read")).toBe("nothing to lower");
	});
});

describe("what a device keeps of a Mac", () => {
	it("is forgotten once the Mac is gone from a good answer of the store it came from", async () => {
		const { between, time, mac, phone } = await macWithPhone();
		const other = (await macAtHome()).between;
		const { id, name, kind } = statementOf(mac.device, "device");
		const registeredAt = "2026-12-19T10:00:00.000Z";
		const listed = { id, name, kind, alg: ALG, registeredAt, leaving: false };

		// No good answer, then one that has it, then another account's store that hasn't.
		await phone.refresh();
		between.listed = [listed];
		await phone.refresh();
		other.listed = [];
		await phone.refresh(other);
		expect(phone.macs.all).toHaveLength(1);

		between.listed = [{ ...listed, leaving: true }];
		await phone.refresh();
		expect(phone.macs.all).toEqual([]);

		const tablet = await newPhone(between, time, "Tablet");
		await pair(mac, tablet, [mac]);
		expect(tablet.macs.all).toHaveLength(1);
		between.listed = [];
		await tablet.refresh();
		expect(tablet.macs.all).toEqual([]);
	});

	it("takes its open connections to that Mac with it, though the Mac itself keeps them", async () => {
		const { between, mac, phone } = await macWithPhone();
		const { id, name, kind } = statementOf(mac.device, "device");
		const registeredAt = "2026-12-19T10:00:00.000Z";
		const listed = { id, name, kind, alg: ALG, registeredAt, leaving: false };

		for (const gone of [
			[],
			[{ ...listed, leaving: true }],
			[{ ...listed, registeredAt: "2026-12-19T11:00:00.000Z" }],
		]) {
			between.listed = [listed];
			// oxlint-disable-next-line no-await-in-loop -- one after another
			await phone.refresh();
			// oxlint-disable-next-line no-await-in-loop -- as above
			const open = await phone.reach(mac);

			if ("why" in open) {
				throw new Error(open.why);
			}

			const { visit } = open;
			expect(visit.isOpen()).toBe(true);
			between.listed = gone;
			// oxlint-disable-next-line no-await-in-loop -- as above
			await phone.refresh();
			expect([mac.door, visit.isOpen()]).toEqual(["open", false]);
			// oxlint-disable-next-line no-await-in-loop -- as above
			expect(await visit.ask(async () => "what was typed")).toBe("that Mac is gone");

			// Added anew, it's another connection that is open, and never the one from before.
			phone.macs.keep([{ id, name, alg: ALG }], between.store);
			expect(visit.isOpen()).toBe(false);
		}
	});

	it("drops an older `seen` of the Mac's when they pair again", async () => {
		const { mac, phone } = await macWithPhone();
		await phone.reach(mac);
		expect(phone.macs.seenOf(mac.id)).toBeDefined();
		await pair(mac, phone, [mac]);
		expect(phone.macs.seenOf(mac.id)).toBeUndefined();
	});
});
