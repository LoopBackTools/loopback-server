import { searchLines, searchWords, splitWords } from "@loopbacktools/contract";
import type { Searchable } from "@loopbacktools/contract";

/**
 * Search, as docs/agent-tools.md ("Recall") sets it out: one row per ask in a contentless FTS5 table,
 * holding the words of what the ask shows and of every turn of its thread, and a query read as words.
 */

/**
 * A search's words as an FTS5 query that looks for any of them. Words are split as the contract
 * splits them (`splitWords`), where the index's `unicode61` tokenizer splits them, at anything that
 * isn't a letter, a number or a mark that combines with one, so `orange,overall`, `NEAR(orange)` and
 * `plan.ts:42` look for each word they hold, as the index holds them, and never for a phrase. Each is
 * quoted, so a word `OR`, `NEAR` or `AND` is a word, not syntax, and joined by ` OR `. Ranked by
 * bm25, an ask matching more of the words, and rarer ones, comes first, so a question asked in plain
 * words ("what did they decide about billing") finds the asks closest to it. No words at all is the empty query, which lists the newest asks instead; text
 * that holds only punctuation is the empty phrase, `""`, which matches nothing.
 */
export const ftsQuery = (text: string): string => {
	const words = splitWords(text);

	if (words.length === 0) {
		return text.trim() === "" ? "" : '""';
	}

	// A word holds no quote, nor anything else FTS5 reads as syntax inside one.
	return words.map((word) => `"${word}"`).join(" OR ");
};

/**
 * The words an ask is found by, one line for each part, as the contract reads them (`searchWords`):
 * what it shows now, and every turn of its thread, each read as it shows, markup aside. The index
 * holds exactly these, so a front end marks the words a search found with the same reading.
 */
export const indexedText = (ask: Searchable): string => searchLines(searchWords(ask)).join("\n");
