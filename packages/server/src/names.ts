/**
 * The rule a display name is held to: the JWT gate drops a name that breaks it, and names the
 * caller by their id (`jwtGate`), and a login that imports it can refuse such a name as it is
 * saved, so no one keeps a name the gate won't show. It imports nothing, so it costs a login
 * nothing more.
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

/** Whether a display name holds a character no name may (`UNSHOWN`). */
export const holdsUnshown = (name: string): boolean => UNSHOWN.test(name);
