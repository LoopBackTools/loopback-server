import type { Question } from "./generated/requests.gen.ts";

/**
 * How an answer, and a reply to the agent, names the question at `index` of an ask: by its header,
 * or by its number, counting from 1, when it has none. An answer names its question by this, so the
 * server and every frontend name a question the same way.
 */
export const questionKey = (question: Pick<Question, "header">, index: number): string =>
	question.header ?? String(index + 1);
