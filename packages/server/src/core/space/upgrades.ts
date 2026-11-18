import { upgradeQuestionInput, upgradeReply } from "@loopbacktools/contract";

/**
 * A space operation's arguments, as a Worker on revision `revision` passed them, upgraded to this
 * revision before they are read: the question it opens, or the reply it records. For a while after a
 * deploy a Worker still on older code can call a space already on newer code, which carries on. Code
 * from before callers named their revision is revision 1. Stored rows are upgraded where the store
 * reads them. See docs/versioned-messages.md, "Worker → space".
 */
export const upgradeArguments = (
	method: string,
	args: readonly unknown[],
	revision: number,
): readonly unknown[] => {
	switch (method) {
		case "open": {
			const [request, ...rest] = args;
			const question =
				typeof request === "object" &&
				request !== null &&
				"kind" in request &&
				request.kind === "question" &&
				"input" in request;
			if (!question) return args;
			const input = upgradeQuestionInput(request.input, revision);
			return input === request.input ? args : [{ ...request, input }, ...rest];
		}
		case "reply": {
			const [askId, reply, ...rest] = args;
			return [askId, upgradeReply(reply, revision), ...rest];
		}
		default:
			return args;
	}
};
