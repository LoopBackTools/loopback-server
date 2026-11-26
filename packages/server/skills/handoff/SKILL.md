---
name: handoff
description: Hand this session off to a fresh context of itself when its context is long or the person asks. Write a hand-off, ask the person through Loopback to clear the session, and carry on when their reply wakes it.
---

# Hand off to yourself across /clear

A long context costs more and decides worse. At the next clean point, hand off: the person clears this session, and it carries on from what you wrote. A Loopback action brings it back, because its reply survives the clear and wakes the fresh context.

## 1. Get to a clean point

Finish or stop what you started. Commit, or note what isn't committed. Stop background work you own, or name it in the hand-off.

## 2. Write the hand-off

Write it to a file where the project keeps its working notes, or to `HANDOFF.md` in the working directory if it keeps none. The fresh session knows only this file, so it holds:

- the goal, and the rules that bind, the person's and the project's;
- where things are: branches, worktrees, commits, anything still running;
- what's done, with the commands and results that show it;
- what's next, starting with the first concrete step;
- every Loopback thread this session still has open, by id, and what to do with its reply, since replies reach the fresh session and it won't know them otherwise;
- who else is working with you, and how to reach them.

## 3. Ask to be cleared

Call `request_action` with your project, and:

- **title:** `Clear me, then I read <path> and carry on`, within 80 characters, so the reply shows it whole. Use a shorter path if it doesn't fit.
- **steps:** run `/clear` in this session's terminal, naming the session so they can find it, then mark this done. Say why in a line: the context is long, and nothing is lost.
- **blocking:** nothing; it only brings you back after the clear.

It runs in the background as a task. Don't wait on it, poll it or cancel it.

## 4. Stop

End your turn and do nothing more, since the clear drops anything that isn't in the file.

## If its reply reaches you here

If this conversation is still here when the reply comes, they marked it done without clearing: open a new one the same way. If they couldn't, do what their words say. If they dismissed it, carry on here.
