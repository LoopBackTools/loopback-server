import { foldWord, searchLines, searchWords, splitWords } from "@loopbacktools/contract";
import type { Searchable } from "@loopbacktools/contract";

/**
 * Search, as docs/agent-tools.md ("Recall") sets it out: nothing is written for it. A search reads
 * the asks newest first, by when each last changed, and keeps those whose words hold every one of
 * the query's, matched as whole words, case and accents aside, never stemmed and never ranked.
 */

/**
 * How many asks one search reads at most, newest first, before it stops and says where. Reading
 * 20,000 asks of 2.7 KB with a turn each, matching none, took about 0.3 s and read 120,000 rows on a
 * local store (measured 2026-11-26), as most are passed by on their stored text (`mayHoldAll`).
 */
export const SEARCH_READS_AT_MOST = 20_000;

/**
 * How many asks one search decodes at most, those whose stored text may hold its words
 * (`mayHoldAll`), before it stops and says where, as at `SEARCH_READS_AT_MOST`: words common in what
 * asks store but not in what they say would otherwise decode every ask read, about 10 s for 20,000
 * (measured locally, 2.7 KB each).
 */
export const SEARCH_DECODES_AT_MOST = 1000;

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
 * Whether an ask holds every one of the words, as the contract reads what it shows and every turn of
 * its thread (`searchWords`), markup aside: the same reading a front end marks a search's hits with.
 * One of a kind this code can't read holds none. No words, none found.
 */
export const findsAll = (terms: ReadonlySet<string>, ask: Searchable): boolean => {
	if (terms.size === 0) {
		return false;
	}

	const missing = new Set(terms);

	for (const line of searchLines(searchWords(ask))) {
		for (const word of splitWords(line)) {
			missing.delete(foldWord(word));

			if (missing.size === 0) {
				return true;
			}
		}
	}

	return false;
};

/**
 * A test of whether an ask's stored text, its prompt's JSON and its thread's, may hold every one of
 * the words: each, folded, as a whole word of the text folded the same way, its JSON escapes (`\n`,
 * `\"`, `\u0041`) and keys read as gaps between words. Every word a search finds an ask by
 * is one of that text's (`findsAll`), so an ask it answers false of can't match, and is never
 * decoded. One whose text holds an `&` may spell a word with a markdown entity, which only decoding
 * reads, so it may hold anything. Text that is all ASCII is folded by its case alone.
 */
export const mayHoldAll = (terms: ReadonlySet<string>): ((text: string) => boolean) => {
	const patterns = [...terms].map(
		(term) =>
			[
				term,
				new RegExp(
					`(?<![\\p{L}\\p{N}\\p{M}])${term.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`)}(?![\\p{L}\\p{N}\\p{M}])`,
					"u",
				),
			] as const,
	);

	return (text) => {
		if (text.includes("&")) {
			return true;
		}

		// oxlint-disable-next-line no-control-regex -- the ASCII range, by its code points
		const ascii = !/[^\u0000-\u007f]/u.test(text);

		// Text that is all ASCII holds a word only where its lower case does: the quick way out.
		if (ascii) {
			const lower = text.toLowerCase();

			if (!patterns.every(([term]) => lower.includes(term))) {
				return false;
			}
		}

		// Its escapes and its keys are no one's words.
		const spaced = text
			.replaceAll(/\\(?:u[\dA-Fa-f]{4}|.)/gu, " ")
			.replaceAll(/"[A-Za-z_]+":/gu, " ");

		const folded = ascii ? spaced.toLowerCase() : foldWord(spaced);

		// Part of the text first, which is quick; then a whole word of it.
		return patterns.every(([term, word]) => folded.includes(term) && word.test(folded));
	};
};
