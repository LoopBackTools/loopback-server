import { foldWord, searchLines, searchWords, splitWords } from "@loopbacktools/contract";
import type { Searchable } from "@loopbacktools/contract";

/**
 * Search, as docs/agent-tools.md ("Recall") sets it out: nothing is written for it. A search reads
 * the asks newest first, by when each last changed, and keeps those whose words hold any of the
 * query's, matched as whole words, case and accents aside, never stemmed and never ranked.
 */

/**
 * How many asks one search reads at most, newest first, before it stops and says where: 20,000 asks
 * of 3 KB read in about 110 ms on a local store, 60,000 rows (see the store design's results).
 */
export const SEARCH_READS_AT_MOST = 20_000;

/**
 * The words a search looks for, folded as the contract folds them (`foldWord`), split as it splits
 * them (`splitWords`),
 * at anything that isn't a letter, a number or a mark that combines with one: so `orange,overall`,
 * `NEAR(orange)` and `plan.ts:42` look for each word they hold, and never for a phrase. Text with no
 * words at all looks for nothing, `undefined`, which lists the newest asks instead; text that holds
 * only punctuation looks for no word, which matches nothing.
 */
export const searchTerms = (text: string): ReadonlySet<string> | undefined => {
	if (text.trim() === "") {
		return undefined;
	}

	return new Set(splitWords(text).map(foldWord));
};

/**
 * Whether an ask holds any of the words, as the contract reads what it shows and every turn of its
 * thread (`searchWords`), markup aside: the same reading a front end marks a search's hits with. One
 * of a kind this code can't read holds none.
 */
export const findsAny = (terms: ReadonlySet<string>, ask: Searchable): boolean =>
	terms.size > 0 &&
	searchLines(searchWords(ask)).some((line) =>
		splitWords(line).some((word) => terms.has(foldWord(word))),
	);
