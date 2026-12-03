import type { Question, QuestionAnswer, TerminalAnsweredInput } from "./generated/schemas.gen.ts";
import { hasWords } from "./words.ts";

/**
 * How an answer, and a reply to the agent, names the question at `index` of an ask: by its header,
 * or by its number, counting from 1, when it has none. An answer names its question by this, so the
 * server and every frontend name a question the same way.
 */
export const questionKey = (question: Pick<Question, "header">, index: number): string =>
	question.header ?? String(index + 1);

/**
 * Why answers don't fit the questions they answer, or null when they do: every question is answered
 * once, by its key, with a choice or some text, its choices among those it offers, each once, and
 * only one unless it takes several. Questions are named to the person by their number, as the inbox
 * shows them. The server refuses answers that don't fit with this, and an inbox can check before it
 * sends them.
 */
export const answersProblem = (
	questions: ReadonlyArray<Question>,
	answers: ReadonlyArray<QuestionAnswer>,
): string | null => {
	const keys = questions.map(questionKey);
	const given = new Map<number, QuestionAnswer>();

	for (const answer of answers) {
		const index = keys.indexOf(answer.question);

		if (index === -1) {
			return `This thread has no question "${answer.question}".`;
		}

		if (given.has(index)) {
			return `Question ${index + 1} is answered more than once.`;
		}

		given.set(index, answer);
	}

	for (const [index, question] of questions.entries()) {
		const number = index + 1;
		const answer = given.get(index);
		const selected = answer?.selected ?? [];

		if (selected.length === 0 && !hasWords(answer?.text)) {
			return `Question ${number} needs a choice or some text.`;
		}

		const offered = new Set((question.options ?? []).map((option) => option.label));
		const unknown = selected.filter((label) => !offered.has(label));

		if (unknown.length > 0) {
			return `Not among question ${number}'s choices: ${unknown.map((l) => `"${l}"`).join(", ")}.`;
		}

		if (new Set(selected).size !== selected.length) {
			return `Question ${number} has a choice selected more than once.`;
		}

		if (question.multiSelect !== true && selected.length > 1) {
			return `Question ${number} takes one choice.`;
		}
	}

	return null;
};

/**
 * Why what the plugin's hooks say the terminal answered doesn't fit its event, if it doesn't: a plan
 * names its plan; the main agent's turn names no agent and no plan; a subagent's turn names no plan;
 * a prompt names its prompt's id and no plan; and only a prompt names a prompt's id. A subagent's
 * turn naming no agent fits, and closes nothing. The server refuses what doesn't fit with this, and a
 * hook's own check can hold its calls to it.
 */
export const terminalProblem = (answered: TerminalAnsweredInput): string | undefined => {
	if (answered.event !== "prompt" && answered.promptId !== undefined) {
		return 'Only a "prompt" names a promptId.';
	}

	switch (answered.event) {
		case "plan":
			return answered.plan === undefined ? 'A "plan" names the plan that went ahead.' : undefined;
		case "turn":
			return answered.agent !== undefined || answered.plan !== undefined
				? `A "turn" is the main agent's: it names no agent and no plan. A subagent's is "subagent_turn".`
				: undefined;
		case "subagent_turn":
			return answered.plan === undefined ? undefined : 'A "subagent_turn" names no plan.';
		case "prompt":
			return answered.promptId === undefined || answered.plan !== undefined
				? 'A "prompt" names the promptId of the prompt Claude Code\'s own prompt answered, and no plan.'
				: undefined;
	}
};
