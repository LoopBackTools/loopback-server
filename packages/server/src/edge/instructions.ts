/**
 * What an MCP server tells agents about Loopback when they connect, and what `/llms.txt` repeats:
 * only what spans the tools. What Loopback is, how a reply arrives, that every move after it is
 * `update_ask`, the rule for `project`, and that a `>` quote is a message with Copy. When to use each tool is said once, in its own
 * description. It sits in the cached prefix of every agent's prompt, so it holds nothing that varies
 * (`test/edge/instructions.r4.txt` is it as reviewed). Published for a deployment that checks what
 * its agents are told, or tells them the same elsewhere.
 */
export const INSTRUCTIONS = `Loopback is the inbox where the person you work for answers their agents, across all their projects. Its tools put what you need from them in front of them.

Their reply comes back to you when they give it, which may be minutes later. Where your client runs background tasks, a tool that brings a reply answers at once with a task, and the reply is its result: carry on with other work meanwhile. Otherwise the call waits for the reply.

Each ask is one thread: whatever their reply asks of you, your move on it is update_ask, and so is revising something you already sent, such as an update's progress line: send_update starts a new thread.

In the markdown the person reads from you, a question's context, an action's steps, an update's body and your message, put a message they should pass on in a \`>\` quote: the inbox gives it a Copy button.

Every ask names its project: the name of the folder your repository is checked out in, the main checkout's even from a worktree (the folder holding \`git rev-parse --git-common-dir\`), or of the working directory outside a repository. Use the same name every time.`;
