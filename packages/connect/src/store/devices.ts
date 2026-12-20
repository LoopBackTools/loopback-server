import { Clock, Effect } from "effect";
import type {
	Device,
	Kind,
	MacDoing,
	MacState,
	OtherMacs,
	Registered,
	Registration,
	Way,
} from "../contract/index.ts";
import { FLAG_UNSET, verify } from "../domain/keys.ts";
import { DAY, LEAVING_MAX, MACS_A_DAY, MACS_MAX, OTHERS_MAX } from "../domain/limits.ts";
import type { May } from "../domain/may.ts";
import { refuse, refuseFor } from "../domain/refusals.ts";
import { readStatement, registering } from "../domain/statement.ts";
import type { Stated } from "../domain/statement.ts";
import { EVENTS } from "../log/index.ts";
import type { BySignIn, Listed, Registrar } from "./calls.ts";
import { stillGood } from "./ended.ts";
import { presenceOf } from "./presence.ts";
import { removalsListed } from "./removals.ts";
import { Sockets } from "./sockets.ts";
import { stillTheirs } from "./macs.ts";
import { change, query } from "./storage.ts";
import { windowsListed } from "./windows.ts";

/** The person's devices: registering one, and the list. */

interface DeviceRow {
	readonly id: string;
	readonly kind: Kind;
	readonly name: string;
	readonly alg: string;
	readonly registeredAt: number;
	readonly leaving: number;
	readonly signIn: string;
	readonly person: string;
	readonly approval: string;
	readonly machine: string | null;
	readonly way: Way | null;
	readonly address: string | null;
	readonly version: string | null;
	readonly doing: MacDoing | null;
	readonly saidAt: number | null;
	readonly heardAt: number | null;
}

const iso = (at: number) => new Date(at).toISOString();

const roles = (device: Stated) =>
	(["person", "approval", "machine"] as const).flatMap((role) => {
		const key = device.keys[role];

		return key === undefined ? [] : [{ role, key }];
	});

/** Whether each of a device's keys signed `over`, and nothing else did. */
const signedByEach = (
	device: Stated,
	signatures: Registration["signatures"],
	over: Uint8Array<ArrayBuffer>,
) =>
	(signatures.machine === undefined) !== (device.keys.machine === undefined)
		? Effect.succeed(false)
		: Effect.map(
				Effect.forEach(roles(device), ({ role, key }) => verify(key, signatures[role] ?? "", over)),
				(each) => each.every(Boolean),
			);

/** Every device, with its keys, and what a Mac last said. */
const rows = () => query<DeviceRow>`
	SELECT d.id, d.kind, d.name, d.alg, d.registered_at AS registeredAt, d.leaving, d.sign_in AS signIn,
		p.text AS person, a.text AS approval, m.text AS machine,
		s.way, s.address, s.version, s.doing, s.said_at AS saidAt, s.heard_at AS heardAt
	FROM devices d
	JOIN keys p ON p.device = d.id AND p.role = 'person'
	JOIN keys a ON a.device = d.id AND a.role = 'approval'
	LEFT JOIN keys m ON m.device = d.id AND m.role = 'machine'
	LEFT JOIN macs s ON s.device = d.id
	ORDER BY d.registered_at, d.id
`;

/**
 * Reads a registration for the store at `store`: a statement that holds, signed by each of the device's
 * own keys for this store. It asks nothing of the store, so one that is refused leaves nothing there.
 */
export const checked = (store: string, { statement, signatures }: Registration) =>
	Effect.gen(function* () {
		const device = yield* readStatement(statement, "device").pipe(
			Effect.catchTags({
				StatementInvalid: ({ message }) => Effect.fail(refuse("request.invalid", message)),
				CannotCheck: () =>
					Effect.logError(FLAG_UNSET).pipe(
						Effect.annotateLogs({ event: EVENTS.notConfigured }),
						Effect.andThen(Effect.fail(refuse("server.not_configured", FLAG_UNSET))),
					),
			}),
		);

		return (yield* signedByEach(device, signatures, registering(store, device)))
			? device
			: yield* refuse("signature.invalid");
	});

/** Forgets what is counted no more: the Macs registered a day ago. */
export const forgetOldMacs = (now: number) => query`DELETE FROM macs_new WHERE at <= ${now - DAY}`;

/**
 * Counts one more Mac registered by a sign-in, which is refused where that had its day's worth already. It
 * is counted by sign-in, as somebody with a stolen phone could otherwise use up what the person needs to
 * add a Mac of their own. One that is registered again is still the one Mac, with the one pass.
 */
const countMac = (signIn: string, mac: string, now: number) =>
	Effect.gen(function* () {
		yield* forgetOldMacs(now);

		const others = yield* query<{ readonly at: number }>`
			SELECT at FROM macs_new WHERE sign_in = ${signIn} AND mac <> ${mac} ORDER BY at
		`;

		const [first] = others;

		if (first !== undefined && others.length >= MACS_A_DAY) {
			return yield* refuseFor("rate.limited", (first.at + DAY - now) / 1000);
		}

		yield* query`
			INSERT INTO macs_new (sign_in, mac, at) VALUES (${signIn}, ${mac}, ${now})
			ON CONFLICT (sign_in, mac) DO UPDATE SET at = excluded.at
		`;

		return undefined;
	});

/**
 * Registers a device whose registration was checked, in the store at `store`, for its person. Only ever
 * adds. The one it would replace is one the person has removed.
 */
export const register = Effect.fn("Connect.register")(function* (
	store: string,
	by: Registrar,
	device: Stated,
) {
	yield* change(
		Effect.gen(function* () {
			yield* stillGood(by);
			const { person, signIn } = by;
			const now = yield* Clock.currentTimeMillis;
			const every = yield* rows();
			const held = every.find(({ id }) => id === device.id);
			const keys = roles(device);

			const same =
				held !== undefined &&
				held.kind === device.kind &&
				held.name === device.name &&
				held.alg === device.keys.alg &&
				keys.every(({ role, key }) => held[role] === key.text);

			if (same && held.leaving === 0) {
				yield* query`
					UPDATE devices SET sign_in = ${signIn} WHERE id = ${device.id}
				`;

				return;
			}

			if (held !== undefined && held.leaving === 0) {
				return yield* refuse("device.exists");
			}

			const ids = new Set(keys.map(({ key }) => key.id));

			const elsewhere = yield* query<{ readonly id: string }>`
				SELECT id FROM keys WHERE device <> ${device.id}
			`;

			if (elsewhere.some(({ id }) => ids.has(id))) {
				return yield* refuse("device.exists");
			}

			const staying = every.filter(({ leaving }) => leaving === 0);
			const macs = staying.filter(({ kind }) => kind === "mac").length;
			const full = device.kind === "mac" ? macs >= MACS_MAX : staying.length - macs >= OTHERS_MAX;

			if (full) {
				return yield* refuse("devices.full");
			}

			if (every.length - staying.length >= LEAVING_MAX) {
				return yield* refuse("devices.leaving");
			}

			if (device.kind === "mac") {
				yield* countMac(signIn, device.id, now);
			}

			yield* query`INSERT INTO person (one, id) VALUES (1, ${person}) ON CONFLICT DO NOTHING`;
			yield* query`
				INSERT INTO devices (id, kind, name, alg, registered_at, sign_in)
				VALUES (${device.id}, ${device.kind}, ${device.name}, ${device.keys.alg}, ${now}, ${signIn})
				ON CONFLICT (id) DO UPDATE SET
					kind = excluded.kind, name = excluded.name, alg = excluded.alg, registered_at = excluded.registered_at, leaving = 0,
					sign_in = excluded.sign_in
			`;
			yield* query`DELETE FROM keys WHERE device = ${device.id}`;

			for (const { role, key } of keys) {
				yield* query`
					INSERT INTO keys (id, device, role, text)
					VALUES (${key.id}, ${device.id}, ${role}, ${key.text})
				`;
			}

			if (device.kind === "mac") {
				yield* query`INSERT INTO macs (device) VALUES (${device.id}) ON CONFLICT DO NOTHING`;
			}
		}),
	);

	return { store, id: device.id } satisfies Registered;
});

/** Where a Mac is and whether it can be reached, when it was last heard from at `heardAt`. */
const reached = (row: DeviceRow, heardAt: number | null, now: number) => ({
	presence: presenceOf({ ...row, heardAt }, now),
	...(heardAt !== null && { lastSeen: iso(heardAt) }),
	...(row.address !== null && { address: row.address }),
});

const macOf = (row: DeviceRow, heardAt: number | null, may: May, now: number): MacState => {
	const { address, ...rest } = reached(row, heardAt, now);

	return {
		...rest,
		...(row.version !== null && { version: row.version }),
		...(row.way !== null && { way: row.way }),
		// The web has no use for it, as only a device that was paired can reach a Mac.
		...(may === "everything" && address !== undefined && { address }),
	};
};

/** Where the person's other Macs are, for `mac`, which asks. */
export const otherMacs = Effect.fn("Connect.macs")(function* (mac: string) {
	yield* stillTheirs(mac);
	const now = yield* Clock.currentTimeMillis;
	const sockets = yield* Sockets;

	const macs = (yield* rows())
		.filter(({ id, kind, leaving }) => kind === "mac" && leaving === 0 && id !== mac)
		.map((row) => ({
			id: row.id,
			registeredAt: iso(row.registeredAt),
			...reached(row, sockets.heard(row.id, row.heardAt), now),
		}));

	return { macs } satisfies OtherMacs;
});

/** The person's devices, and all that is under way between them, as this sign-in, that `may`, sees them. */
export const listed = Effect.fn("Connect.devices")(function* (
	store: string,
	by: BySignIn,
	may: May,
) {
	yield* stillGood(by);
	const now = yield* Clock.currentTimeMillis;
	const sockets = yield* Sockets;

	const every = yield* rows();

	const devices = every.map((row): Device => {
		const heardAt = sockets.heard(row.id, row.heardAt);

		return {
			id: row.id,
			kind: row.kind,
			name: row.name,
			alg: row.alg,
			registeredAt: iso(row.registeredAt),
			leaving: row.leaving !== 0,
			signIn: row.signIn,
			...(row.kind === "mac" && { mac: macOf(row, heardAt, may, now) }),
		};
	});

	const answer: Listed = {
		store,
		devices,
		windows: yield* windowsListed(),
		removals: yield* removalsListed(),
		machines: Object.fromEntries(
			every.flatMap(({ id, machine }) =>
				may === "everything" && machine !== null ? [[id, machine]] : [],
			),
		),
	};

	return answer;
});
