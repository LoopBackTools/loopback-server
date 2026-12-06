import { describe, expect, it } from "vitest";
import {
	MAX_ADDRESSEES,
	MAX_AGENT_NAME,
	MAX_BOARD_NAME,
	MAX_LABEL_KEY,
	MAX_LABEL_VALUE,
	MAX_LABELS,
	LABEL_KEY_PATTERN,
	MAX_POST_BYTES,
	NAME_PATTERN,
} from "../../src/domain/limits.ts";

describe("Messages' limits", () => {
	it("are the spec's: 16 KB a post, 16 names, 32 labels of 64-character keys and 256-character values, 64-character boards", () => {
		expect(MAX_POST_BYTES).toBe(16_384);
		expect(MAX_ADDRESSEES).toBe(16);
		expect(MAX_LABELS).toBe(32);
		expect(MAX_LABEL_KEY).toBe(64);
		expect(MAX_LABEL_VALUE).toBe(256);
		expect(MAX_BOARD_NAME).toBe(64);
	});

	it("hold board and agent names to one rule, as long as the limit and no longer", () => {
		expect(MAX_AGENT_NAME).toBe(MAX_BOARD_NAME);
		expect(NAME_PATTERN.test("a".repeat(MAX_BOARD_NAME))).toBe(true);
		expect(NAME_PATTERN.test("a".repeat(MAX_BOARD_NAME + 1))).toBe(false);
	});

	it("pin the character set: lowercase letters, digits and inner hyphens only", () => {
		for (const refused of ["Ab", "a_b", "-a", "a-"]) {
			expect(NAME_PATTERN.test(refused), refused).toBe(false);
		}

		expect(NAME_PATTERN.test("a--b")).toBe(true);
	});

	it("hold a label's key to lowercase letters, digits and . _ / -, 64 characters at most", () => {
		for (const accepted of ["a", "a.b/c-d", "a_b", "0x", "a".repeat(64)]) {
			expect(LABEL_KEY_PATTERN.test(accepted), accepted).toBe(true);
		}

		for (const refused of ["A", ".a", "-a", "_a", "a b", "a=b", "a".repeat(65), ""]) {
			expect(LABEL_KEY_PATTERN.test(refused), refused).toBe(false);
		}
	});
});
