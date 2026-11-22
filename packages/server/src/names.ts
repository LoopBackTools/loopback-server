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

/** What is left of a name once whitespace and the four invisibles it keeps are taken out. */
const NOTHING_SHOWN = /^(?:\s|\u200C|\u200D|\uFE0E|\uFE0F)*$/u;

/** Why a display name can't be shown. */
export type NameProblem = "blank" | "tooLong" | "unshown";

/**
 * Why the gate won't show a display name, or `undefined` when it will: `"unshown"` when it holds a
 * character no name may (`UNSHOWN`), `"tooLong"` when it holds more than `NAME_MAX` code points, or
 * `"blank"` when nothing visible is left of it once whitespace and the four invisibles it keeps are
 * taken out, so a name of joiners alone is blank. When several hold, the first of those is named.
 * The gate keeps a name exactly when this is `undefined`, and a login can refuse one it names as it
 * is saved.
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
