/**
 * RFC 4648's base32 alphabet, lowercased: letters, then the digits 2 to 7, which leave out the 0 and
 * 1 that read as O and l.
 */
const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/**
 * A new id for an ask or an upload: 40 random bits as eight characters of lowercase base32. Every
 * reply an agent reads and every move it makes repeats an ask's id, so it is short, where a UUID is
 * 36 characters. Ids are unique within the store that holds them, which draws another on the rare
 * collision: at a million asks in one store, a new id meets a taken one about once in a million.
 */
export const newId = (): string => {
	let id = "";
	// Five bytes are forty bits: eight characters of five bits each, with none left over to pad.
	let bits = 0;
	let held = 0;

	for (const byte of crypto.getRandomValues(new Uint8Array(5))) {
		bits = (bits << 8) | byte;
		held += 8;

		while (held >= 5) {
			held -= 5;
			id += ALPHABET[(bits >>> held) & 31];
		}

		bits &= (1 << held) - 1;
	}

	return id;
};

/**
 * A new group's id: ten characters of lowercase base32, each from five bits of a random byte, 50
 * bits in all. Unique within the workspace's store, which draws another on the rare collision.
 */
export const newGroupId = (): string =>
	Array.from(crypto.getRandomValues(new Uint8Array(10)), (byte) => ALPHABET[byte & 31]).join("");
