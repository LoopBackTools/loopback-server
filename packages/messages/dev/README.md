# The development edge

A deployment of Loopback with Messages in it, in one Worker (`worker.ts`, `edge.ts`,
`cloudflare.config.ts`): the server's edge behind the token gate, with Messages mounted on it, in
front of the inbox's core and Messages' core. The edge reaches each core through a service binding
to the Worker's own entrypoint, `CORE` to `Core` and `MESSAGES_CORE` to `MessagesCore`, as a
self-hosted edge binds its core, so the inbox's tools answer from the inbox's core and Messages'
from the boards. It is a composition root, as a deployment's Worker is: it alone in the package
imports the server's core (`scripts/architecture.test.ts`). Local runs and the end-to-end tests
serve it with Vite (`vite.config.ts`). It never ships, and no one uses it as a deployment.

The rest of this folder deploys it to a Cloudflare account as a throwaway Worker, for the live
check with two agent sessions, and tears it down again: `deploy.ts`, `teardown.ts`, and what they
share, `throwaway.ts`.

## A throwaway deploy

`cf` must be signed in to the account (`pnpm exec cf auth login`, or `CLOUDFLARE_API_TOKEN` set),
and the account must have a workers.dev subdomain. From `packages/messages`:

```sh
node dev/deploy.ts --account <id> --dry-run   # builds and checks it, uploads nothing
node dev/deploy.ts --account <id>
```

Both scripts refuse to run without `--account`, and touch that account and no other. The deploy
also refuses while a file an earlier deploy wrote is still there, its state above all: tear that
one down first. Anything else an earlier check left in the folder, such as saved streams, it keeps,
and it writes nowhere others can open: a folder of the check's that lets others in stops it.

**In the account** it creates one Worker, `messages-dev-<8 random hex>`, served on workers.dev, with:

- its five SQLite Durable Object namespaces: the inbox core's `Space`, `Person` and `Room`, and
  Messages' `Board` and `Directory`;
- an R2 bucket for the inbox core's files, named as the Worker is, which `cf deploy` creates;
- two secrets, both made by the deploy and set from code. `LOOPBACK_TOKENS` lets in two people,
  `a` and `b`, each with an inbox's and an agents' token of 32 random bytes in hex. `MESSAGES_KEY`
  is base64 of 32 random bytes. The key is kept nowhere else, so what the boards hold dies with the
  Worker;
- the plan's two-minute name lease. `MESSAGES_NAME_LEASE_MS`, which the end-to-end tests set, is
  left out even if it is in your environment.

The committed config keeps its own name. The deploy builds under the throwaway's name with the
Cloudflare plugin's config customizer, which also points the Worker's bindings to its own two cores
at that name and names its bucket for it. It checks the build before anything reaches the account.

**On your machine** it writes `loopback-messages-live-check/` in the OS temp folder, readable by you
alone. It holds:

- `state.json`: the account, the Worker, its URL, both people's tokens, and its namespaces;
- `a/mcp.json` and `b/mcp.json`: each session's MCP config;
- `secrets.json`: there only while `cf deploy` runs.

The build goes in `dev/.cloudflare/output`, which is git-ignored, and is deleted once it has been
uploaded. The deploy prints no token and no key.

**What it runs:**

1. A Vite build of the Worker, in-process.
2. `cf deploy --prebuilt --secrets-file <secrets.json>` in `dev/`, which creates the bucket first.
   Under `--dry-run` it runs `cf deploy --prebuilt --dry-run`, with throwaway secrets of its own, and
   stops.
3. To read the account back: `cf workers secrets list --worker <name>`,
   `cf r2 buckets list --name-contains <name>` and `cf durable-objects namespaces list`, which must
   list a namespace for each store the build exports.
4. Then it asks the Worker three things: its own 404 at `/`, each agents' token let in at
   `/messages/v1/boards`, and no token refused there.

If any step fails once the state is written, it says so, and the teardown deletes whatever the
deploy made.

## The live check

The check runs two Claude Code sessions against the throwaway, A and B, each in its own folder of
the deploy's temp folder and its own terminal, as the check that passed on 2026-12-06 ran them. The
scripts never start a session, never read or write a Claude Code config, and never answer a trust
prompt: the deploy prints both commands, with the paths and the prompts filled in.

Each session:

- starts in its folder, with `CLAUDECODE` unset;
- moves its MCP tasks to the background, where a task's completion starts a new turn
  (`CLAUDE_AUTO_BACKGROUND_TASKS=1`);
- reads and writes stream-json (`-p --input-format stream-json --output-format stream-json
  --verbose`);
- loads the MCP config in its folder and no other (`--strict-mcp-config --mcp-config`), which names
  only the throwaway's `<url>/mcp`, the edge's MCP server, which serves the inbox's tools and
  Messages', with its person's agents' token;
- loads project and local settings alone (`--setting-sources project,local`), so no user setting,
  hook or plugin runs in it;
- may call the Messages tools without asking (`--allowedTools mcp__messages`);
- runs on `--model sonnet`, pinned to the model the check that passed ran on;
- is given its prompt as one line on its input, which stays open for 15 minutes after, so A can
  start the turn its wait's completion brings; and
- saves its stream to `stream.jsonl` in its folder, and its errors to `stream.err`, which the next
  deploy keeps.

1. Session A:

   ```sh
   cd '<temp>/loopback-messages-live-check/a' && { printf '%s\n' '{"type":"user","message":{"role":"user","content":"Claim the name reviewer on board live-check, then wait for messages."}}'; sleep 900; } | env -u CLAUDECODE CLAUDE_AUTO_BACKGROUND_TASKS=1 claude -p --input-format stream-json --output-format stream-json --verbose --strict-mcp-config --mcp-config '<temp>/loopback-messages-live-check/a/mcp.json' --setting-sources project,local --allowedTools mcp__messages --model sonnet > stream.jsonl 2> stream.err
   ```

2. Once A's stream shows it called `wait_for_messages` and its turn ended, session B, in `b/`, whose
   MCP config has person `b`'s agents' token:

   ```sh
   cd '<temp>/loopback-messages-live-check/b' && { printf '%s\n' '{"type":"user","message":{"role":"user","content":"Claim the name author on board live-check and send reviewer a direct message saying hello."}}'; sleep 900; } | env -u CLAUDECODE CLAUDE_AUTO_BACKGROUND_TASKS=1 claude -p --input-format stream-json --output-format stream-json --verbose --strict-mcp-config --mcp-config '<temp>/loopback-messages-live-check/b/mcp.json' --setting-sources project,local --allowedTools mcp__messages --model sonnet > stream.jsonl 2> stream.err
   ```

3. Expected: A starts a new turn with no input to it, and its stream shows B's message, framed.

4. Each session ends 15 minutes after it started. Its stream stays in its folder. If a session ends
   sooner, its input still holds the terminal until then: Ctrl-C ends it.

Each session runs on the shell's own Claude Code login, and writes its transcript where that login keeps
transcripts, as any session does.

## Tear it down

As soon as the check is done:

```sh
node dev/teardown.ts --account <id>
```

It reads the Worker's name from the state. Pass `--name messages-dev-<8 hex>` to name it yourself,
for instance from another machine. It deletes no Worker but a throwaway's, whether `--name` or the
state names it, and works however far the deploy got. Step by step:

1. It reads which Durable Object namespaces the Worker holds (`cf durable-objects namespaces list`):
   those listed as its, with those the deploy recorded in the state, and keeps them all in the state.
2. `cf workers delete <name> --force --delete-with-references` deletes the Worker, its versions, and
   its Durable Object namespaces, with every store in them, the inbox's and the boards. The Worker
   binds itself to reach its two cores, and those bindings mustn't stop the delete. Then its
   bucket: R2 deletes only an empty bucket, and a session may have uploaded a file, so a bucket the
   account lists is emptied first, with the job `cf` documents for it,
   `cf r2 buckets jobs create <name> --job-type prefixDelete --prefix "" --force`, which it reads
   with `cf r2 buckets jobs get` every 5 seconds, for up to 5 minutes, until it is done. Then
   `cf r2 buckets delete <name> --force` deletes it. If a delete fails, for instance because the
   Worker was never made, the teardown says so and goes on to the check; a job that fails, or isn't
   done in time, stops it, keeping the state.
3. For up to a minute it lists the scripts and the R2 buckets named like the Worker
   (`cf workers scripts search`, `cf r2 buckets list`) and every Durable Object namespace, until
   nothing of the Worker is listed. A namespace counts as the Worker's if it lists as its, or has
   the id of one it held: one its delete left behind may list without a Worker.
4. Once nothing is left, it deletes the state and the MCP configs, and their folders if nothing
   else is in them. A folder holding something it didn't write, such as a saved stream, stays.

If anything is still listed after the minute, it names what is left, keeps the state, and exits 1.
Run it again.
