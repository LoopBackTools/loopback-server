# The core's models

Models of the core's designs where the order of events decides the outcome, written in TLA+ and checked
by [everystate](https://github.com/mattzcarey/everystate), a TLA+ model checker that runs as
WebAssembly. The checker tries every order of a model's steps, within its bounds, and either finds
every promise kept in every state or prints the shortest way to break one.

A model is not the code. It follows the code by hand, and each of its operators names the function it
follows. A model that drifts from the code proves nothing about it, so a change to the code it follows
is a change to the model too.

## Running them

```sh
pnpm test:tla
```

About ten seconds. They run on Node, apart from the core's tests, in a CI job that doesn't decide
the gate. To run them on another build of the checker, such as a newer release before it is pinned:

```sh
EVERYSTATE=/path/to/everystate/wasm/everystate.mjs pnpm test:tla
```

## Files

| File                    | What it is                                                                      |
| ----------------------- | ------------------------------------------------------------------------------- |
| `PromptReplay.tla`      | A permission prompt's tool call over two of the main agent's turns              |
| `check.ts`              | Runs the model for a set of callers, promises and a design, and says what broke |
| `prompt-replay.test.ts` | What the model finds, for today's server and for each design it tries           |

Each test says either that every promise it names is kept, or which one breaks and by which steps. Each
promise kept is also shown broken, by the same run on a design or a model that lacks what keeps it, so
no check passes for want of a way to fail.

## PromptReplay

Callers make the same tool call: the mod's prompt, which names a `promptId`, or a settings hook's
call, which names none. The person decides in the inbox. Any request may be lost, late or sent again,
as `/exit` sends a call again after a silent drop. The mod sends Stop once without waiting for it, so
Stop may be lost, or reach the server after the next turn has begun.

| Promise          | Meaning                                                                |
| ---------------- | ---------------------------------------------------------------------- |
| `OneAllowOneRun` | One Allow runs one call                                                |
| `NoLeftoverAsk`  | Once the server has a turn's Stop, none of that turn's prompts is open |
| `NotAskedTwice`  | While its turn goes on, a prompt is asked once                         |
| `NothingLate`    | A decision a turn's end voided is handed to no call                    |
| `NoStaleRun`     | No call runs on an Allow the person gave before its own turn began     |
| `NoWrongEnd`     | A turn's Stop leaves a later turn's prompts as they were               |
| `NoWrongRefusal` | No call is refused while its turn is on and it waits                   |

What it finds on the core as it is:

| Found                                                                                            | Steps |
| ------------------------------------------------------------------------------------------------ | ----- |
| One call runs on an Allow, nothing voided is handed over, and a prompt is asked once in its turn | kept  |
| The same, over two turns, however late the last turn's Stop                                      | kept  |
| Two settings hooks' calls run on one Allow, as before prompt ids                                 | 9     |
| A call that first reaches the server after its turn's Stop leaves a prompt open                  | 4     |
| A late Stop closes the next turn's prompt, and its next try is refused as over                   | 4, 6  |
| A late Stop lets the next turn's settings hook call run on the last turn's Allow                 | 8     |

The last three are one gap: the server has no turn's id, so it can't tell a late call or a late Stop
from the next turn's.

Before 0.8.1, without the fixes the model checks, it also found a late repeat of a call leaving a
prompt open (as `/exit` sends one), an Allow a turn's end voided handed to a call anyway, and a
settings hook's call running on the Allow its prompt took when a late Stop came between.

The designs it tries, by the model's constants (the core's as it is first):

| Design                                                   | Constant       | Found                                                                                         |
| -------------------------------------------------------- | -------------- | --------------------------------------------------------------------------------------------- |
| Refuse a try of a prompt whose turn has ended            | `Refuse known` | Covers a late repeat, not a first arrival; refuses the next turn's prompt when Stop is late   |
| `markDelivered` refuses a voided reply                   | `CheckVoid`    | Nothing voided is handed over                                                                 |
| A prompt's decision is no call's once its turn has ended | `Forget spent` | One Allow runs one call, however late Stop                                                    |
| Refuse any id once a Stop has come                       | `Refuse all`   | Refuses the next turn's prompts                                                               |
| The mod names its turn in its calls and in Stop          | `TurnIds`      | Every promise kept for the mod's prompts; not for a settings hook's call, which names no turn |

## Bounds

A check is exhaustive within its bounds: at most two or three requests per caller, two or three
prompts in the store, and up to three callers. Some kept promises are checked in the suite at smaller
bounds than they were checked at once, to keep it short:

| Promise, run                                                    | Suite          | Checked once                                  |
| --------------------------------------------------------------- | -------------- | --------------------------------------------- |
| `OneAllowOneRun`, two prompts, or a prompt and a hook, one turn | 1 request each | 2 each, 2 prompts: 467,369 and 828,725 states |
| `OneAllowOneRun`, `Forget` spent, a prompt and a hook, turn 2   | 1 request each | 2 each, 3 prompts: 5,094,595 states           |

## The checker

everystate is pinned to an exact version, as a development dependency, so it never ships. 0.4.0 is
the newest release two weeks old, which the dependency-age rule allows. It gives wrong answers on set
filters over products, function sets, record sets and `SUBSET` whose test reads the state, fixed in
0.4.2; the model has none. 0.4.6 gives the same results. A failing check is worth reading; a passing one
is not yet proof. Compare a changed model's results with TLC's until the checker has a record:
PromptReplay hasn't been run on TLC yet.

Left out of PromptReplay: PreToolUse and its hand-back, plans, questions asked back, pauses, the
hour's expiry, the reattach window and subagents.
