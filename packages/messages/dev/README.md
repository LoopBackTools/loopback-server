# The development edge

The server's edge with Messages mounted on it, behind the token gate, in front of Messages' core, in
one Worker (`worker.ts`, `edge.ts`, `cloudflare.config.ts`). It holds no inbox core yet, so the
inbox's tools are listed beside Messages' and their calls answer that it isn't configured for them.
Local runs and the end-to-end tests serve it with Vite (`vite.config.ts`). It never ships, and no
one uses it as a deployment.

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

- its two SQLite Durable Object namespaces, `Board` and `Directory`;
- two secrets, both made by the deploy and set from code. `LOOPBACK_TOKENS` lets in two people,
  `a` and `b`, each with an inbox's and an agents' token of 32 random bytes in hex. `MESSAGES_KEY`
  is base64 of 32 random bytes. The key is kept nowhere else, so what the boards hold dies with the
  Worker;
- the plan's two-minute name lease. `MESSAGES_NAME_LEASE_MS`, which the end-to-end tests set, is
  left out even if it is in your environment.

The committed config keeps its own name. The deploy builds under the throwaway's name with the
Cloudflare plugin's config customizer, which also points the Worker's binding to its own core at
that name.

**On your machine** it writes `loopback-messages-live-check/` in the OS temp folder, readable by you
alone. It holds:

- `state.json`: the account, the Worker, its URL, both people's tokens, and its namespaces;
- `a/mcp.json` and `b/mcp.json`: each session's MCP config;
- `secrets.json`: there only while `cf deploy` runs.

The build goes in `dev/.cloudflare/output`, which is git-ignored, and is deleted once it has been
uploaded. The deploy prints no token and no key.

**What it runs:**

1. A Vite build of the Worker, in-process.
2. `cf deploy --prebuilt --secrets-file <secrets.json>` in `dev/`. Under `--dry-run` it runs
   `cf deploy --prebuilt --dry-run`, with throwaway secrets of its own, and stops.
3. To read the account back: `cf workers secrets list --worker <name>` and
   `cf durable-objects namespaces list`.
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
  only the throwaway's `<url>/mcp`, the edge's MCP server, with its person's agents' token;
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
   its Durable Object namespaces, with every board in them. The Worker binds itself to reach its
   core, and that binding mustn't stop the delete. If the delete fails, for instance because the
   Worker was never made, the teardown says so and goes on to the check.
3. For up to a minute it lists the scripts named like the Worker (`cf workers scripts search`) and
   every Durable Object namespace, until nothing of the Worker is listed. A namespace counts as the
   Worker's if it lists as its, or has the id of one it held: one its delete left behind may list
   without a Worker.
4. Once nothing is left, it deletes the state and the MCP configs, and their folders if nothing
   else is in them. A folder holding something it didn't write, such as a saved stream, stays.

If anything is still listed after the minute, it names what is left, keeps the state, and exits 1.
Run it again.
