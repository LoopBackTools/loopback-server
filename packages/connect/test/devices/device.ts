import type { Kind, Registration, Side, Statement } from "../../src/contract/index.ts";
import { ALG, fields, newKey } from "./keys.ts";
import type { Key } from "./keys.ts";

/** A device of a person's, with its own keys, as the contract says one is. */
export interface Device {
	readonly kind: Kind;
	readonly name: string;
	readonly id: string;
	readonly person: Key;
	readonly approval: Key;
	readonly machine: Key | undefined;
}

export const newDevice = async (kind: Kind, name: string): Promise<Device> => {
	const [person, approval, machine] = await Promise.all([
		newKey(),
		newKey(),
		kind === "mac" ? newKey() : undefined,
	]);

	return { kind, name, id: (machine ?? person).id, person, approval, machine };
};

/** A Mac's machine key. */
export const machineOf = (device: Pick<Device, "machine">): Key => {
	if (device.machine === undefined) {
		throw new Error("Only a Mac has a machine key.");
	}

	return device.machine;
};

export const statementOf = (device: Device, side: Side): Statement => ({
	side,
	id: device.id,
	kind: device.kind,
	name: device.name,
	keys: {
		alg: ALG,
		person: device.person.public,
		approval: device.approval.public,
		...(device.machine && { machine: device.machine.public }),
	},
});

export const statementBytes = (device: Device, side: Side) =>
	fields(
		"loopback-connect/statement/1",
		side,
		device.id,
		device.kind,
		device.name,
		ALG,
		device.machine?.bytes,
		device.person.bytes,
		device.approval.bytes,
	);

/** One signature from each of a device's keys, over the same bytes. */
export const signEach = async (device: Device, bytes: Uint8Array<ArrayBuffer>) => {
	const [person, approval, machine] = await Promise.all([
		device.person.sign(bytes),
		device.approval.sign(bytes),
		device.machine?.sign(bytes),
	]);

	return { person, approval, ...(machine !== undefined && { machine }) };
};

/** What a device registers itself with, in the store at `store`. */
export const registrationOf = async (
	device: Device,
	store: string,
	side: Side = "device",
): Promise<Registration> => ({
	statement: statementOf(device, side),
	signatures: await signEach(
		device,
		fields("loopback-connect/register/1", store, statementBytes(device, side)),
	),
});
