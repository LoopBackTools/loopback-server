import type {
	Ask,
	BriefingAsk,
	Entry,
	QuestionAsk,
	Reply,
	ReviewAsk,
} from "@loopbacktools/contract";
import { describe, expect, it } from "vitest";
import frozen from "../../../contract/revisions/4.examples.json" with { type: "json" };
import { describeReply, noReplyYet, shorten } from "../../src/core/replies.ts";

/**
 * What an agent is told when the person replies: one header line, only what is new, and one `Next:`
 * line when a move is owed, as docs/agent-tools.md ("What the agent sees") gives them.
 */

const AT = "2026-11-18T09:00:00.000Z";

const common = {
	status: "closed",
	version: 1,
	waiting: false,
	project: "loopback",
	createdAt: AT,
	updatedAt: AT,
} as const;

const human = (reply: Reply): Entry => ({ author: "human", reply, at: AT });

const question = (thread: readonly Entry[], text = "Q"): QuestionAsk => ({
	kind: "question",
	id: "q81mzdab",
	prompt: { questions: [{ question: text, options: [{ label: "D1" }, { label: "SQLite" }] }] },
	thread: [...thread],
	...common,
});

const review = (thread: readonly Entry[], title = "T"): ReviewAsk => ({
	kind: "review",
	id: "k3f9q2ab",
	prompt: { title, content: [{ type: "markdown", text: "Loopback 0.1 is out." }] },
	thread: [...thread],
	...common,
});

const briefing = (thread: readonly Entry[]): BriefingAsk => ({
	kind: "briefing",
	id: "b7d2x4ab",
	prompt: {
		title: "Storage",
		sections: [
			{
				points: [
					{ id: "1", title: "Sessions move to D1" },
					{ id: "2", title: "R2 keeps images" },
				],
			},
		],
	},
	thread: [...thread],
	...common,
});

/** The reply at the end of an ask's thread, described. */
const last = (ask: Ask) => describeReply(ask, ask.thread.length);

describe("shorten", () => {
	it("keeps a quote of 80 characters whole", () => {
		const quote = "a".repeat(80);
		expect(shorten(quote, 80, 40, 30)).toBe(quote);
	});

	it("cuts a quote of 81 characters to its first 40 and last 30 around an ellipsis", () => {
		const quote = `${"h".repeat(40)}${"m".repeat(11)}${"t".repeat(30)}`;
		expect(quote).toHaveLength(81);
		expect(shorten(quote, 80, 40, 30)).toBe(`${"h".repeat(40)}…${"t".repeat(30)}`);
	});

	it("counts and cuts on code points, so a quote of emoji never splits a surrogate pair", () => {
		const fifty = "😀".repeat(50);
		// Fifty characters, though a hundred UTF-16 units.
		expect(shorten(fifty, 80, 40, 30)).toBe(fifty);
		expect(shorten(fifty, 45, 20, 10)).toBe(`${"😀".repeat(20)}…${"😀".repeat(10)}`);
		for (const [max, head, tail] of [
			[45, 20, 10],
			[49, 21, 27],
			[1, 1, 0],
			[3, 0, 1],
		] as const) {
			const cut = shorten(fifty, max, head, tail);
			expect(cut.isWellFormed(), `${max}, ${head}, ${tail}`).toBe(true);
			expect(Array.from(cut)).toHaveLength(head + 1 + tail);
		}
	});
});

describe("describeReply", () => {
	it("says a question was answered, with the choice and their words", () => {
		const ask = question([
			human({
				outcome: "answered",
				version: 1,
				answers: [{ question: "1", selected: ["D1"], text: "Keep it simple" }],
			}),
		]);
		expect(last(ask)).toBe(
			'Answered: question "Q" (q81mzdab).\nQuestion 1: "D1". They wrote: "Keep it simple"',
		);
	});

	it("says a question was answered in their own words alone", () => {
		const ask = question([
			human({
				outcome: "answered",
				version: 1,
				answers: [{ question: "1", selected: [], text: "Neither" }],
			}),
		]);
		expect(last(ask)).toBe('Answered: question "Q" (q81mzdab).\nQuestion 1. They wrote: "Neither"');
	});

	it("says a review was approved, in round 1, with nothing else when there is no note", () => {
		expect(last(review([human({ outcome: "approved" })]))).toBe(
			'Approved: review "T" (k3f9q2ab), round 1.',
		);
	});

	it("passes on an approval's note as their comment", () => {
		expect(last(review([human({ outcome: "approved", note: "Ship it" })]))).toBe(
			'Approved: review "T" (k3f9q2ab), round 1.\nComment: Ship it',
		);
	});

	it("says changes were requested, and that the next round is owed", () => {
		expect(
			last(review([human({ outcome: "changes_requested", feedback: "Warmer, please." })])),
		).toBe(
			[
				'Changes requested: review "T" (k3f9q2ab), round 1.',
				"Comment: Warmer, please.",
				'Next: request_review (revises "k3f9q2ab") with the next round.',
			].join("\n"),
		);
	});

	it("says the person asked back, and that an answer is owed in update_ask", () => {
		expect(last(question([human({ outcome: "follow_up", question: "Why?" })]))).toBe(
			[
				'They asked back on question "Q" (q81mzdab): Why?',
				'Next: update_ask (askId "q81mzdab") with your answer in message. You can change the options in the same call.',
			].join("\n"),
		);
		expect(last(review([human({ outcome: "follow_up", question: "Why?" })]))).toBe(
			[
				'They asked back on review "T" (k3f9q2ab): Why?',
				'Next: update_ask (askId "k3f9q2ab") with your answer in message. You can change the content in the same call.',
			].join("\n"),
		);
	});

	it("says a question was dismissed, and to carry on", () => {
		expect(last(question([human({ outcome: "dismissed" })]))).toBe(
			'Dismissed: question "Q" (q81mzdab). Carry on with your best judgement, or ask differently.',
		);
	});

	it("says a review was dismissed the same way", () => {
		expect(last(review([human({ outcome: "dismissed" })]))).toBe(
			'Dismissed: review "T" (k3f9q2ab). Carry on with your best judgement, or ask differently.',
		);
	});

	it("names each point of a briefing the person replied on, and the points owed an answer", () => {
		const ask = briefing([
			human({
				outcome: "responded",
				points: [
					{ point: "1", resolved: true },
					{ point: "2", text: "Which bucket?" },
				],
			}),
		]);
		expect(last(ask)).toBe(
			[
				'Replied: briefing "Storage" (b7d2x4ab).',
				'Point 1 "Sessions move to D1": resolved',
				'Point 2 "R2 keeps images": Which bucket?',
				'Next: answer_briefing (askId "b7d2x4ab") with an answer on point 2.',
			].join("\n"),
		);
	});

	it("says a briefing is resolved once the person resolves every point, with their last words", () => {
		const ask = briefing([
			human({
				outcome: "responded",
				points: [
					{ point: "1", resolved: true },
					{ point: "2", text: "Fine by me", resolved: true },
				],
			}),
		]);
		expect(last(ask)).toBe(
			[
				'Resolved: briefing "Storage" (b7d2x4ab).',
				'Point 1 "Sessions move to D1": resolved',
				'Point 2 "R2 keeps images" (resolved): Fine by me',
			].join("\n"),
		);
	});

	it("reads a reply as the ask stood when it landed, whatever came after", () => {
		const asked = human({ outcome: "follow_up", question: "Why?" });
		const then = describeReply(question([asked]), 1);
		const later = question([
			asked,
			{ author: "agent", message: "Because.", at: AT },
			human({
				outcome: "answered",
				version: 1,
				answers: [{ question: "1", selected: ["SQLite"] }],
			}),
		]);
		expect(describeReply(later, 1)).toBe(then);
		expect(describeReply(later, 3)).toBe(
			'Answered: question "Q" (q81mzdab).\nQuestion 1: "SQLite"',
		);
	});

	it("reads a reply at the version it landed on, though the agent changed the ask since", () => {
		const asked = human({ outcome: "follow_up", question: "Why?" });
		const before = question([asked], "Which store?");
		// The agent answered, and changed the question: its move keeps version 1, which it replaced.
		const changed: QuestionAsk = {
			...question(
				[
					asked,
					{
						author: "agent",
						message: "Because D1 is new.",
						replaced: { kind: "question", version: 1, prompt: before.prompt },
						at: AT,
					},
					human({
						outcome: "answered",
						version: 2,
						answers: [{ question: "1", selected: ["D1"] }],
					}),
				],
				"Which store, now D1 is out?",
			),
			version: 2,
		};
		expect(describeReply(changed, 1)).toBe(describeReply(before, 1));
		expect(describeReply(changed, 1)).toContain('question "Which store?"');
		expect(describeReply(changed, 3)).toBe(
			'Answered: question "Which store, now D1 is out?" (q81mzdab).\nQuestion 1: "D1"',
		);
	});

	it("tells an agent whose wait ended in its own close that it closed it", () => {
		const ask = question([{ author: "agent", closed: "Overtaken.", at: AT }]);
		expect(describeReply(ask, 1)).toBe("You closed it.");
	});

	it("names an ask of several questions by their headers, and each answer by its question's", () => {
		const ask: QuestionAsk = {
			...question([
				human({
					outcome: "answered",
					version: 1,
					answers: [
						{ question: "3", selected: [], text: "None" },
						{ question: "Region", selected: ["eu-west", "us-east"] },
						{ question: "Database", selected: ["SQLite"], text: "Smaller" },
					],
					comment: "Thanks.",
				}),
			]),
			prompt: {
				questions: [
					{
						question: "Which database?",
						header: "Database",
						options: [{ label: "Postgres" }, { label: "SQLite" }],
						recommended: "Postgres",
					},
					{
						question: "Which regions?",
						header: "Region",
						options: [{ label: "eu-west" }, { label: "us-east" }],
						multiSelect: true,
						recommended: "us-east",
					},
					{ question: "Anything else?" },
				],
			},
		};
		expect(last(ask)).toBe(
			[
				'Answered: question "Database and Region" (q81mzdab).',
				'Database: "SQLite". They wrote: "Smaller"',
				'Region: "eu-west", "us-east" (your recommendation)',
				'Question 3. They wrote: "None"',
				"Comment: Thanks.",
			].join("\n"),
		);
	});

	it("says of the frozen revision 4 answer what its example says", () => {
		const [ask] = frozen.Ask as unknown as QuestionAsk[];
		const [reply] = frozen.AgentReply;
		if (ask === undefined || reply === undefined) throw new Error("No frozen example.");
		expect(describeReply(ask, 1)).toBe(reply.message);
	});

	it("says of the frozen revision 4 review, changed and then closed, what its examples say", () => {
		const [, review] = frozen.Ask as unknown as [QuestionAsk, ReviewAsk];
		const [, askedBack, , closed] = frozen.AgentReply;
		if (askedBack === undefined || closed === undefined) throw new Error("No frozen example.");
		expect(describeReply(review, 1)).toBe(askedBack.message);
		expect(describeReply(review, 3)).toBe(closed.message);
	});

	it("titles a question ask by its headers as a list, leaving out a question with none", () => {
		const titled = (...headers: (string | undefined)[]) => {
			const ask: QuestionAsk = {
				...question([human({ outcome: "dismissed" })]),
				prompt: {
					questions: headers.map((header, index) => ({
						question: `Question ${index + 1}?`,
						...(header === undefined ? {} : { header }),
					})),
				},
			};
			return last(ask).split("\n")[0]?.split(" (q81mzdab)")[0];
		};
		expect(titled("Database")).toBe('Dismissed: question "Database"');
		expect(titled("Database", undefined, "Region", "Cache")).toBe(
			'Dismissed: question "Database, Region and Cache"',
		);
		expect(titled(undefined, undefined)).toBe('Dismissed: question "Question 1?"');
		// Six headers of twelve characters run past 80, and are shortened as any title is.
		const six = [
			"Sessionstore",
			"Regionsfirst",
			"Cachelayerab",
			"Queuesbacked",
			"Bucketimages",
			"Secretsvault",
		];
		const listed = `${six.slice(0, -1).join(", ")} and Secretsvault`;
		expect(Array.from(listed).length).toBeGreaterThan(80);
		expect(titled(...six)).toBe(`Dismissed: question "${shorten(listed, 80, 40, 30)}"`);
	});

	it("names an ask by its title on one line, shortened as a quote is", () => {
		const long = `Which of these ${"very ".repeat(20)}long options\nshould we take?`;
		const header = last(question([human({ outcome: "dismissed" })], long)).split("\n")[0] ?? "";
		const title = shorten(long.replace(/\s+/g, " "), 80, 40, 30);
		expect(header).toBe(
			`Dismissed: question "${title}" (q81mzdab). Carry on with your best judgement, or ask differently.`,
		);
		expect(Array.from(title)).toHaveLength(71);
	});

	it("refuses an entry that is not the person's reply", () => {
		const ask = question([{ author: "agent", message: "Because.", at: AT }]);
		expect(() => describeReply(ask, 1)).toThrow();
		expect(() => describeReply(ask, 2)).toThrow();
	});
});

describe("noReplyYet", () => {
	it("names the ask, and says to call the same tool again to keep waiting", () => {
		expect(noReplyYet("ask_question", question([]))).toBe(
			[
				'No reply yet: question "Q" (q81mzdab).',
				"Next: ask_question again with the same arguments, to keep waiting. It rejoins this ask.",
			].join("\n"),
		);
	});
});
