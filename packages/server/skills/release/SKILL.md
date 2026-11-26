---
name: release
description: Release to production with the person's go through Loopback. Show what goes out and the deploy plan checked against it, and deploy only once they approve.
---

# Release with the person's go

Nothing deploys until the person has seen what goes out and how the deploy plan was checked against it, and has approved both in Loopback.

## 1. What goes out

Work from what's live, read from the deployment itself (its version, or the commit it was built from), to what you'll deploy. Write one line per change in plain words, not commit titles, and add anything someone must do or know afterwards: migrations, settings, clients to update.

## 2. The plan

Run the project's deploy in its planning mode: a plan, a dry run or a diff, as its runbook, README or deploy scripts say. Never deploy just to see what would happen.

## 3. The check

Before you read the plan, write down what it should show, given step 1. Then read the plan against that, line by line. If it shows any of these, stop and ask the person with `ask_question`, quoting the plan, and don't explain it away:

- anything created, replaced or deleted that step 1 doesn't account for;
- any data migration;
- any change to secrets or settings you didn't expect.

## 4. The go

Send `request_review` with your project, showing:

- what goes out, from step 1;
- the check: what the plan should show, what it does show, and whether each line matches;
- the exact command you'll run, and how you'll check it's live.

Their approval is the go for that command on that plan. If they ask for changes, send the next round with `update_ask`. If anything changes after the go, such as a new commit or a plan that differs when run again, the go no longer holds, so send a new round.

## 5. Deploy, and check it's live

Run the command. If your client's permission check stops it, that is its decision: never retry it on the strength of the go, and never work around it. Then check the real thing: the live version is the one you deployed, and the project's own checks pass against it.

## 6. Say how it went

Send `send_update` with what went out, the versions read back, and what was checked and what wasn't. Report a failure plainly, with its output, and ask with `ask_question` before rolling back, unless the project's runbook says to roll back at once.
