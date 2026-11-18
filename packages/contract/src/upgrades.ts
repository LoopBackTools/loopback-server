/**
 * Messages older revisions of the contract wrote, as the latest revision reads them: what a space
 * stored then, and what older code still sends, an inbox page loaded before a deploy or a Worker
 * still on older code. Each upgrade takes a message as revision `revision` wrote it and answers it
 * as the latest revision has it, ready to be decoded. Anything it doesn't recognise it leaves as it
 * is, so a message that was never valid still fails to decode. See docs/versioned-messages.md and
 * docs/agent-tools.md, "Revision 4 and what's stored".
 *
 * Revision 4 asks several questions at once: a question's single `question`, `options` and
 * `multiple` become `questions[0]`, and an answer's `selected` and `text` become the answer to it,
 * question "1", on the ask's first version. What the agent said in its turn, its `answer`, is its
 * `message`. A review's verdict names the version it is on, its first, and says what it says in a
 * `comment`: an approval's `note`, or a request for changes' `feedback`. A review revises no other:
 * its next round is its own next version, so its `revises` is gone.
 */

type Fields = Readonly<Record<string, unknown>>;

const isFields = (value: unknown): value is Fields =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The revision that asks several questions at once, and answers each. */
const SEVERAL_QUESTIONS = 4;

/** Whether a question's prompt or opening is as revisions 1 to 3 wrote it: one question, not nested. */
const holdsOneQuestion = (written: Fields): boolean =>
	typeof written["question"] === "string" && !("questions" in written);

/** A question's prompt or opening input, its one question moved into `questions`. */
const severalQuestions = (written: Fields): Fields => {
	const { question, options, multiple, ...rest } = written;
	return {
		questions: [
			{
				question,
				...(Array.isArray(options) && options.length > 0 ? { options } : {}),
				...(multiple === true ? { multiSelect: true } : {}),
			},
		],
		...rest,
	};
};

/** The revision whose verdicts on a review name its version, and say their words in `comment`. */
const ROUNDS = 4;

/**
 * A verdict on a review from before revision 4, on the review's first version, its words moved from
 * `field` into `comment`. One that already names a version is left as it was.
 */
const verdictOnFirst = (verdict: Fields, field: "note" | "feedback"): Fields => {
	if ("version" in verdict) return verdict;
	const { [field]: words, ...rest } = verdict;
	return { ...rest, version: 1, ...(words === undefined ? {} : { comment: words }) };
};

/**
 * A reply the person gave, as revision `revision` wrote it. An answer from before revision 4 is to
 * the one question its ask held, named "1", on the ask's first version; an approval's note and a
 * request for changes' feedback are comments, on the review's first version. Every other reply is
 * left as it was.
 */
export const upgradeReply = (reply: unknown, revision: number): unknown => {
	if (!isFields(reply)) return reply;
	if (revision < ROUNDS && reply["outcome"] === "approved") return verdictOnFirst(reply, "note");
	if (revision < ROUNDS && reply["outcome"] === "changes_requested") {
		return verdictOnFirst(reply, "feedback");
	}
	if (revision >= SEVERAL_QUESTIONS || reply["outcome"] !== "answered") return reply;
	if (!Array.isArray(reply["selected"])) return reply;
	// Anything else it holds stays where it was, for the reader to refuse as it would have.
	const { selected, text, ...rest } = reply;
	return {
		...rest,
		version: 1,
		answers: [{ question: "1", selected, ...(text === undefined ? {} : { text }) }],
	};
};

/** The revision that names what the agent said in its turn `message`. */
const AGENT_MESSAGES = 4;

/**
 * A turn of an ask's thread, as revision `revision` wrote it: a reply in it is upgraded, and the
 * agent's `answer` from before revision 4 is its `message`.
 */
export const upgradeEntry = (entry: unknown, revision: number): unknown => {
	if (!isFields(entry)) return entry;
	if (entry["author"] === "human" && "reply" in entry) {
		return { ...entry, reply: upgradeReply(entry["reply"], revision) };
	}
	if (entry["author"] === "agent" && revision < AGENT_MESSAGES && "answer" in entry) {
		const { answer, ...rest } = entry;
		return { ...rest, message: answer };
	}
	return entry;
};

/**
 * An ask as revision `revision` wrote it: a space's stored row with its prompt parsed, or the ask as
 * a message, thread and all. An ask from before versions is at its first, and a review from before
 * rounds revises no other.
 *
 * A stored ask's revision is the newest any of it was written at, its thread included, so a question
 * opened at revision 3 and answered since is stamped 4 while its prompt is still the one revision 3
 * wrote. A question's prompt is therefore upgraded by its shape, which says which revision wrote it:
 * one that holds a single `question` and no `questions` is from before revision 4, whatever the stamp.
 */
export const upgradeAsk = (ask: unknown, revision: number): unknown => {
	if (!isFields(ask)) return ask;
	const { prompt, thread } = ask;
	const oneQuestion = ask["kind"] === "question" && isFields(prompt) && holdsOneQuestion(prompt);
	const { revises: _, ...unrevised } = ask;
	return {
		...(revision < ROUNDS && ask["kind"] === "review" ? unrevised : ask),
		...(oneQuestion ? { prompt: severalQuestions(prompt) } : {}),
		...(revision < SEVERAL_QUESTIONS && !("version" in ask) ? { version: 1 } : {}),
		...(Array.isArray(thread)
			? { thread: thread.map((entry) => upgradeEntry(entry, revision)) }
			: {}),
	};
};

/**
 * What an agent opened a question with, as revision `revision` wrote it: its one question becomes
 * `questions[0]`, beside its context and project.
 */
export const upgradeQuestionInput = (input: unknown, revision: number): unknown =>
	revision < SEVERAL_QUESTIONS && isFields(input) && holdsOneQuestion(input)
		? severalQuestions(input)
		: input;
