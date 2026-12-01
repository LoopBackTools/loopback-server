---
name: release
description: Get the person's go through Loopback before a production release, and tell them how it went. Use when you are about to deploy and the project or person wants their approval first.
---

# Release with the person's go

Follow the project's own release process. Loopback adds the go and the report.

## The go

Before you run the deploy, send `request_review` with your project, showing what goes out (one plain line per change, plus anything someone must do afterwards), what the deploy plan or dry run shows if the project has one, and the exact command you'll run.

Their approval is the go for that command. If they ask for changes, send the next round with `update_ask`. If what goes out changes after the go, send a new round. A permission check that stops the command is a separate decision: the go doesn't override it.

## After

Send `send_update` with what went out and how you checked it's live. Report a failure plainly, with its output.
