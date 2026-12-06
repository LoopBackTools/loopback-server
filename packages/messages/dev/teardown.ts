/**
 * Tears down a throwaway deploy of the development edge (./deploy.ts), and checks nothing of it is
 * left:
 *
 *     node dev/teardown.ts --account <id> [--name messages-dev-<8 hex>]
 *
 * run from packages/messages, with `cf` signed in to the account. It refuses to run without
 * `--account`, and deletes no Worker but a throwaway's. It works however far the deploy got, the
 * Worker made but its secrets not set, or nothing made at all. Step by step:
 *
 * 1. Takes the Worker's name from `--name`, or else from the state the deploy left in the OS temp
 *    folder, which must be for the same account. A state it can't read stops it, unless `--name`
 *    names the Worker: then it says so, leaves the state where it is, and goes on by the name.
 * 2. Refuses a name that isn't a throwaway's, `messages-dev-<8 hex>`, whichever gave it: a state is
 *    a file in the temp folder, which something other than the deploy could have written.
 * 3. Reads the namespaces the Worker holds before it is deleted: those the account lists as its, with
 *    those the deploy recorded in the state, which keeps them all, so a run after this one knows them
 *    too.
 * 4. `cf workers delete <name> --force --delete-with-references`: deletes the Worker with its
 *    versions and its Durable Object namespaces, and every store in them, the inbox's and the
 *    boards. The Worker binds itself, to reach its two cores, and those bindings mustn't stop the
 *    delete. Then its bucket, named as it is, which the deploy made for the inbox's core: R2 deletes
 *    only an empty bucket, and a session may have uploaded a file, so one the account lists is
 *    emptied first, with a `prefixDelete` job of the empty prefix,
 *    `cf r2 buckets jobs create <name> --job-type prefixDelete --prefix "" --force`, read with
 *    `cf r2 buckets jobs get` until it is done (`emptyBucket`); then
 *    `cf r2 buckets delete <name> --force` deletes it. A delete that fails, as one of a Worker or a
 *    bucket never made does, is reported, and the check decides; a bucket it can't empty stops it,
 *    keeping the state.
 * 5. Lists the account until nothing of the Worker is left, for at most a minute: the scripts and
 *    the R2 buckets named like it (`cf workers scripts search`, `cf r2 buckets list`) and every
 *    Durable Object namespace (`cf durable-objects namespaces list`). A namespace is the Worker's if
 *    it lists as its, or has the id of one it held: one its delete left behind may list without a
 *    script. Should anything stay, it names it, keeps the state, and exits 1.
 * 6. Once nothing is left, deletes the files the deploy wrote, the state and the MCP configs, with
 *    their folders if nothing else is in them, and says what it left.
 */
import { existsSync, readdirSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
	askedOf,
	bucketsNamed,
	cfEnvironment,
	cfShown,
	emptyBucket,
	gone,
	isStopped,
	keep,
	LIVE_CHECK,
	namespacesHeld,
	namespacesIn,
	pause,
	remainsIn,
	remainsLine,
	say,
	STATE,
	stateIn,
	Stopped,
	workerOf,
	WRITTEN,
} from "./throwaway.ts";
import type { Asked, State } from "./throwaway.ts";

/** How long the account has to stop listing the Worker once it is deleted. */
const GONE_WITHIN_MS = 60_000;

/** How long between two looks at the account. */
const LOOK_EVERY_MS = 5000;

/** The deploy's state, if there is one. A state that can't be read stops the teardown. */
const stateOf = (asked: Asked): State | undefined => {
	const { state, unread } = stateIn(
		existsSync(STATE) ? readFileSync(STATE, "utf8") : undefined,
		asked,
	);

	if (unread !== undefined) {
		say(unread);
	}

	return state;
};

/**
 * Deletes what the deploy wrote in the OS temp folder: the state, the MCP configs, and the secrets
 * file should a deploy have died with it there; then each folder it made, if nothing else is in it.
 */
const forget = () => {
	for (const file of WRITTEN) {
		rmSync(join(LIVE_CHECK, file), { force: true });
	}

	const left = [join(LIVE_CHECK, "a"), join(LIVE_CHECK, "b"), LIVE_CHECK].filter((folder) => {
		if (!existsSync(folder)) {
			return false;
		}

		if (readdirSync(folder).length > 0) {
			return true;
		}

		rmdirSync(folder);

		return false;
	});

	say(
		left.length === 0
			? `Deleted ${LIVE_CHECK}.`
			: `Deleted the files the deploy wrote; left ${left.join(" and ")}, which hold files it didn't.`,
	);
};

const teardown = async (asked: Asked) => {
	const state = stateOf(asked);
	const { name, own } = workerOf(asked, state);
	const env = cfEnvironment(process.env, asked.account);

	if (state !== undefined && own === undefined) {
		say(`The state at ${STATE} is for ${state.worker}, not ${name}: it stays.`);
	}

	const held = namespacesHeld(name, own?.namespaces ?? [], await namespacesIn(env));

	if (own !== undefined) {
		keep({ ...own, namespaces: held });
	}

	say(
		`Deleting ${name} from account ${asked.account}${held.length === 0 ? "" : `, with its namespaces ${held.map((namespace) => `${namespace.class} (${namespace.id})`).join(", ")}`}.`,
	);

	const deleted = await cfShown(
		["workers", "delete", name, "--force", "--delete-with-references"],
		env,
	);

	if (deleted.status !== 0) {
		say(
			`\`cf workers delete\` failed (exit ${deleted.status}); the account says below whether anything is left.`,
		);
	}

	if ((await bucketsNamed(name, env)).some((bucket) => bucket.name === name)) {
		say(`Emptying its R2 bucket, ${name}, which R2 deletes only once it is empty.`);
		say(`Emptied it, with the job ${(await emptyBucket(name, env)).id}.`);
	}

	say(`Deleting its R2 bucket, ${name}.`);

	const dropped = await cfShown(["r2", "buckets", "delete", name, "--force"], env);

	if (dropped.status !== 0) {
		say(
			`\`cf r2 buckets delete\` failed (exit ${dropped.status}); the account says below whether it is left.`,
		);
	}

	const until = Date.now() + GONE_WITHIN_MS;

	for (;;) {
		// oxlint-disable-next-line no-await-in-loop -- the account is looked at again only after its last answer and a pause
		const remains = await remainsIn(name, held, env);

		if (gone(remains)) {
			say(
				`Gone: account ${asked.account} lists no Worker ${name}, no R2 bucket ${name}, and no Durable Object namespace of it.`,
			);

			break;
		}

		if (Date.now() > until) {
			throw new Stopped({
				message: `After ${GONE_WITHIN_MS / 1000} s, account ${asked.account} still lists ${remainsLine(name, remains)}. The state stays; run the teardown again.`,
			});
		}

		// oxlint-disable-next-line no-await-in-loop -- the account is looked at again only after a pause
		await pause(LOOK_EVERY_MS);
	}

	if (own !== undefined) {
		forget();
	}
};

const asking = askedOf(process.argv.slice(2), "teardown");

if ("help" in asking) {
	say(asking.help);
} else if ("refused" in asking) {
	say(asking.refused);
	process.exitCode = 2;
} else {
	try {
		await teardown(asking);
	} catch (error) {
		if (!isStopped(error)) {
			throw error;
		}

		say(error.message);
		process.exitCode = 1;
	}
}
