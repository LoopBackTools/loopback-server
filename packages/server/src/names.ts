/**
 * The rule a display name is held to: the JWT gate drops a name that breaks it, and names the
 * caller by their id (`jwtGate`), the token gate refuses at deploy a person `LOOPBACK_TOKENS` names
 * by one (`readTokens`), and a login that imports it can refuse such a name as it is saved, so no
 * one keeps a name the gate won't show. It imports nothing, so it costs a login nothing more.
 */

/** The most code points a display name may hold. */
export const NAME_MAX = 100;

/**
 * What no display name may hold: a control character (Cc), or a character that shows nothing
 * (Default_Ignorable_Code_Point), among them the zero-width spaces, the soft hyphen, the Hangul
 * fillers, tag characters and every bidi control, which would show the rest of the name reordered,
 * so that "Ada" then "admin" reversed reads as someone else. Four that shape what a name shows are
 * kept: the zero-width joiner (U+200D), which joins an emoji sequence, as a woman and a laptop into
 * a technologist; the zero-width non-joiner (U+200C), which keeps letters of a Persian or Indic
 * word from joining; and the selectors of text and emoji style (U+FE0E, U+FE0F).
 */
const UNSHOWN = /(?!\u200C|\u200D|\uFE0E|\uFE0F)[\p{Cc}\p{Default_Ignorable_Code_Point}]/u;

/**
 * What is left of a name once whitespace, the four invisibles it keeps and every character that
 * draws a blank without being default-ignorable (so `UNSHOWN` lets it in) are taken out: the
 * Braille blank (U+2800), an empty cell; the ideographic half fill space (U+303F); the Khitan small
 * script filler (U+16FE4) and the Tifinagh consonant joiner (U+2D7F), marks with no glyph; the
 * musical null notehead (U+1D159); the interlinear annotation anchor, separator and terminator
 * (U+FFF9 to U+FFFB); the Egyptian hieroglyph format controls (U+13430 to U+1343F); the Egyptian
 * hieroglyph mirror mark (U+13440) and damage modifiers (U+13447 to U+13455), combining marks that
 * draw only on a sign before them; and the Egyptian hieroglyph full and half blanks (U+13441,
 * U+13442), which the Unicode Standard says are rendered as whitespace. Found in Unicode's data as every character that is
 * not White_Space, Default_Ignorable_Code_Point or a control, and has no glyph of its own. Inside a
 * name with something visible they stay, as the joiners do. The Hangul fillers (U+115F, U+1160,
 * U+3164, U+FFA0) are default-ignorable, so `UNSHOWN` already refuses them.
 */
const NOTHING_SHOWN =
	/^(?:\s|\u200C|\u200D|\uFE0E|\uFE0F|\u2800|\u303F|\u{16FE4}|\u2D7F|\u{1D159}|[\uFFF9-\uFFFB]|[\u{13430}-\u{1343F}\u{13441}\u{13442}]|\u{13440}|[\u{13447}-\u{13455}])*$/u;

/** Why a display name can't be shown. */
export type NameProblem = "blank" | "tooLong" | "unshown";

/**
 * Why the gate won't show a display name, or `undefined` when it will: `"unshown"` when it holds a
 * character no name may (`UNSHOWN`), `"tooLong"` when it holds more than `NAME_MAX` code points, or
 * `"blank"` when nothing visible is left of it once whitespace, the four invisibles it keeps and
 * the characters that draw a blank (`NOTHING_SHOWN`) are taken out, so a name of joiners or of
 * Braille blanks alone is blank. When several hold, the first of those is named. The gate keeps a
 * name exactly when this is `undefined`, and a login can refuse one it names as it is saved.
 */
export const nameProblem = (name: string): NameProblem | undefined => {
	if (UNSHOWN.test(name)) {
		return "unshown";
	}

	if (Array.from(name).length > NAME_MAX) {
		return "tooLong";
	}

	return NOTHING_SHOWN.test(name) ? "blank" : undefined;
};
