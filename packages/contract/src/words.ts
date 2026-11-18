/** Whether something the person or the agent wrote says anything: text that is more than whitespace. */
export const hasWords = (text: string | undefined): boolean =>
	text !== undefined && text.trim() !== "";
