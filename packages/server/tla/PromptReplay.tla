---- MODULE PromptReplay ----
\* One tool call's permission prompt, in one session, over two of the main agent's turns. The plugin's
\* calls ask the server, the person decides in the inbox, the server hands the decision over, and the
\* turn's end (Stop) closes what is left. Any request may be lost, late, or sent again at any moment, as
\* /exit sends a call again after a silent drop. Stop is sent once without waiting for it (the mod's
\* `void endTurn`), so it may be lost, or reach the server after the next turn has begun.
\*
\* What it follows, in packages/server/src/core: `permission` and `terminal` (space/hooks.ts), `takeReply`
\* and `markDelivered` (space/operations.ts), `replyTo` (agent.ts), and the store's `findRetry`,
\* `findAnswered`, `findPrompted`, `decidedFor`, `voidReplies` and `endPrompts` (space/store.ts). Each
\* operator below names what it follows. Left out: PreToolUse and its hand-back, plans, questions asked
\* back, pauses, the hour's expiry, the reattach window, and subagents.
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    Callers,     \* each makes the same tool call: a try of the mod's prompt, or a settings hook's call
    TurnOf,      \* the turn each caller calls in: 1 or 2
    IdOf,        \* the promptId each caller names, or "none"
    Decisions,   \* what the person may answer: {"allow"}, or {"allow", "deny"}
    Named,       \* the edge names each call (`Wait.call`), so a turn's end voids a reply one took lately
    MaxSends,    \* requests one caller puts on the wire, repeats included
    MaxAsks,     \* prompts the store may hold, to keep the model finite
    \* The designs to try. The core as it is: Refuse = "known", TurnIds = FALSE, CheckVoid = TRUE,
    \* Forget = "spent". Before 0.8.1: Refuse = "no", CheckVoid = FALSE, Forget = "none".
    Refuse,      \* a call the server refuses after a Stop: "no" (none); "known" (one naming an id it had
                 \* seen before a Stop came); "turn" (one naming a turn a Stop named); "all" (any naming an
                 \* id, once a Stop came)
    TurnIds,     \* the mod names its turn in each call and in Stop, and Stop ends that turn's prompts
                 \* alone; a settings hook's call can't name one
    CheckVoid,   \* `markDelivered` refuses a reply a turn's end voided
    Forget       \* what `endPrompts` leaves of the prompt a decision was handed to: "none" (`prompt_id`
                 \* null, as a call naming none took it) or "spent" (a mark no call names)

NoTurn == 0
\* The turn a caller names, or NoTurn.
TidOf(c) == IF TurnIds /\ IdOf[c] # "none" THEN TurnOf[c] ELSE NoTurn

VARIABLES
    asks,      \* the store's prompts, oldest first
    calls,     \* the waits the server holds: [c, a, got]
    wire,      \* per caller: its requests on the wire
    sent,      \* per caller: the requests it has sent
    client,    \* per caller: "idle", "waiting", "ran" or "gone"
    turn,      \* the agent's turn: 1, 2, or 3 once both have ended
    stops,     \* the turns whose Stop is on the wire
    ended,     \* the turns whose Stop the server has had
    seen,      \* the promptIds the server has had a call name
    spentIds,  \* the promptIds it had seen when a Stop came ("known")
    ranOn,     \* per prompt: the callers that ran on its Allow
    late,      \* a call was handed an Allow a turn's end had voided
    stale,     \* a call ran on an Allow given before its own turn began
    wrongEnd,  \* a Stop closed a later turn's prompt, or voided its reply
    wrongNo    \* the server refused a call whose turn was still on, and whose caller still waited

vars == <<asks, calls, wire, sent, client, turn, stops, ended, seen, spentIds, ranOn, late, stale,
          wrongEnd, wrongNo>>

\* A prompt. `turn` is the turn of the call that opened it, which the server knows only as `tid`.
\* `said` is the person's decision, or "-"; `given` the agent's turn when they gave it. `taken` and `to`
\* are `delivered_at` and `prompt_id`; `void` is `voided_at`; `old`, ten minutes since the decision;
\* `fresh`, taken within the take-back window (30 s).
NewAsk(k, c) == [key |-> k, turn |-> TurnOf[c], tid |-> TidOf(c), open |-> TRUE, said |-> "-",
                 given |-> 0, taken |-> FALSE, to |-> "-", void |-> FALSE, old |-> FALSE,
                 fresh |-> FALSE]

Init == /\ asks = <<>>
        /\ calls = {}
        /\ wire = [c \in Callers |-> 0]
        /\ sent = [c \in Callers |-> 0]
        /\ client = [c \in Callers |-> "idle"]
        /\ turn = 1
        /\ stops = {}
        /\ ended = {}
        /\ seen = {}
        /\ spentIds = {}
        /\ ranOn = <<>>
        /\ late = FALSE
        /\ stale = FALSE
        /\ wrongEnd = FALSE
        /\ wrongNo = FALSE

Untaken(a) == a.said # "-" /\ ~a.taken /\ ~a.void

\* ---- The agent's side ----

\* The plugin calls, in the call's own turn: a first try, or the mod's next try after a wait ran out.
Ask(c) == /\ client[c] \in {"idle", "waiting"} /\ turn = TurnOf[c] /\ sent[c] < MaxSends
          /\ client' = [client EXCEPT ![c] = "waiting"]
          /\ wire' = [wire EXCEPT ![c] = @ + 1] /\ sent' = [sent EXCEPT ![c] = @ + 1]
          /\ UNCHANGED <<asks, calls, turn, stops, ended, seen, spentIds, ranOn, late, stale, wrongEnd, wrongNo>>

\* The network, or the client's library, sends a request again, at any moment: after its turn too.
Repeat(c) == /\ sent[c] > 0 /\ sent[c] < MaxSends
             /\ wire' = [wire EXCEPT ![c] = @ + 1] /\ sent' = [sent EXCEPT ![c] = @ + 1]
             /\ UNCHANGED <<asks, calls, client, turn, stops, ended, seen, spentIds, ranOn, late, stale, wrongEnd, wrongNo>>

\* The turn ends: Claude Code's own prompt decided whatever was still waiting, and the mod sends Stop.
EndTurn == /\ turn \in {1, 2}
           /\ turn' = turn + 1
           /\ client' = [c \in Callers |-> IF TurnOf[c] = turn /\ client[c] # "ran" THEN "gone" ELSE client[c]]
           /\ stops' = stops \cup {turn}
           /\ UNCHANGED <<asks, calls, wire, sent, ended, seen, spentIds, ranOn, late, stale, wrongEnd, wrongNo>>

LoseStop(t) == /\ t \in stops /\ stops' = stops \ {t}
               /\ UNCHANGED <<asks, calls, wire, sent, client, turn, ended, seen, spentIds, ranOn, late, stale, wrongEnd, wrongNo>>

\* ---- The server: `permission`, one step ----

Newest(S) == CHOOSE i \in S : \A j \in S : j <= i
\* `findRetry`: open, or closed on a decision no call took.
Own(k) == {i \in DOMAIN asks : asks[i].key = k /\ (asks[i].open \/ Untaken(asks[i]))}
\* `answeredFor`: closed on a decision handed to this prompt, voided by nothing, within ten minutes.
Answered(k) == {i \in DOMAIN asks : asks[i].key = k /\ ~asks[i].open /\ asks[i].said # "-"
                                    /\ asks[i].to = k /\ ~asks[i].void /\ ~asks[i].old}
\* `findPrompted`: what a call naming no prompt joins, when there is exactly one.
Prompted == {i \in DOMAIN asks : asks[i].key # "none" /\ (asks[i].open \/ Untaken(asks[i]))}
Found(k) == IF Own(k) # {} THEN Own(k)
            ELSE IF k = "none" THEN (IF Cardinality(Prompted) = 1 THEN Prompted ELSE {})
            ELSE Answered(k)

Refused(c) == \/ Refuse = "known" /\ IdOf[c] \in spentIds
              \/ Refuse = "turn" /\ TidOf(c) \in ended
              \/ Refuse = "all" /\ IdOf[c] # "none" /\ ended # {}

Join(c, i) == calls' = calls \cup {[c |-> c, a |-> i, got |-> FALSE]}

Arrive(c) ==
    LET k == IdOf[c]
        f == Found(k)
    IN /\ wire[c] > 0 /\ wire' = [wire EXCEPT ![c] = @ - 1]
       /\ seen' = IF k = "none" THEN seen ELSE seen \cup {k}
       /\ IF Refused(c)
          THEN /\ wrongNo' = (wrongNo \/ (client[c] = "waiting" /\ turn = TurnOf[c]))
               /\ UNCHANGED <<asks, calls, ranOn>>
          \* Rejoin what it found, unless that is a decision no call took, ten minutes old
          \* (`decidedLongAgo`): that is voided, and the call asked afresh.
          ELSE /\ IF f # {} /\ ~(Untaken(asks[Newest(f)]) /\ asks[Newest(f)].old)
                  THEN Join(c, Newest(f)) /\ UNCHANGED <<asks, ranOn>>
                  ELSE /\ Len(asks) < MaxAsks
                       /\ asks' = Append(IF f = {} THEN asks ELSE [asks EXCEPT ![Newest(f)].void = TRUE],
                                         NewAsk(k, c))
                       /\ ranOn' = Append(ranOn, {})
                       /\ Join(c, Len(asks) + 1)
               /\ UNCHANGED wrongNo
       /\ UNCHANGED <<sent, client, turn, stops, ended, spentIds, late, stale, wrongEnd>>

\* ---- The person, and the clock ----

Decide(i, d) == /\ asks[i].open
                /\ asks' = [asks EXCEPT ![i].open = FALSE, ![i].said = d, ![i].given = turn]
                /\ UNCHANGED <<calls, wire, sent, client, turn, stops, ended, seen, spentIds, ranOn, late, stale, wrongEnd, wrongNo>>
TenMinutes(i) == /\ asks[i].said # "-" /\ ~asks[i].old /\ asks' = [asks EXCEPT ![i].old = TRUE]
                 /\ UNCHANGED <<calls, wire, sent, client, turn, stops, ended, seen, spentIds, ranOn, late, stale, wrongEnd, wrongNo>>
ThirtySeconds(i) == /\ asks[i].fresh /\ asks' = [asks EXCEPT ![i].fresh = FALSE]
                    /\ UNCHANGED <<calls, wire, sent, client, turn, stops, ended, seen, spentIds, ranOn, late, stale, wrongEnd, wrongNo>>

\* ---- The server hands the decision over (`replyTo`) ----

\* `takeReply`: the decision no call took, or else the one handed over last; never a voided one.
Take(w) == /\ ~w.got /\ asks[w.a].said # "-" /\ ~asks[w.a].void
           /\ calls' = (calls \ {w}) \cup {[w EXCEPT !.got = TRUE]}
           /\ UNCHANGED <<asks, wire, sent, client, turn, stops, ended, seen, spentIds, ranOn, late, stale, wrongEnd, wrongNo>>

\* After `stillThere(true)`, `markDelivered`: "spent" when another prompt took it (`decidedFor`, where a
\* call naming none is a `prompt_id` of null). `arrives` is whether the answer reaches the client.
Mark(w, arrives) ==
    LET a == asks[w.a]
        k == IdOf[w.c]
        runs == arrives /\ client[w.c] = "waiting" /\ a.said = "allow"
    IN /\ w.got /\ calls' = calls \ {w}
       /\ IF (a.taken /\ a.to # k) \/ (CheckVoid /\ a.void)
          THEN UNCHANGED <<asks, client, ranOn, late, stale>>
          ELSE /\ asks' = IF a.taken THEN asks
                          ELSE [asks EXCEPT ![w.a].taken = TRUE, ![w.a].to = k, ![w.a].fresh = Named]
               /\ late' = (late \/ (a.void /\ ~a.taken))
               /\ IF runs
                  THEN /\ client' = [client EXCEPT ![w.c] = "ran"]
                       /\ ranOn' = [ranOn EXCEPT ![w.a] = @ \cup {w.c}]
                       /\ stale' = (stale \/ a.given < TurnOf[w.c])
                  ELSE UNCHANGED <<client, ranOn, stale>>
       /\ UNCHANGED <<wire, sent, turn, stops, ended, seen, spentIds, wrongEnd, wrongNo>>

Drop(w) == /\ calls' = calls \ {w}
           /\ UNCHANGED <<asks, wire, sent, client, turn, stops, ended, seen, spentIds, ranOn, late, stale, wrongEnd, wrongNo>>

\* ---- The server has Stop: `terminal` ----

\* Today it ends every prompt of the session's main agent, whichever turn it was of. With turn ids it
\* ends those of the turn Stop names, and those of calls that named none, which no turn can be told by.
Hits(t, i) == ~TurnIds \/ asks[i].tid \in {t, NoTurn}

\* Each prompt it ends closes (`closeVoiding`), a decision on it no call took is voided (`voidReplies`),
\* and so is one a named call took within the take-back window; and whose prompt took a decision is
\* forgotten (`endPrompts`).
Ended(a) == [a EXCEPT !.open = FALSE,
                      !.void = @ \/ ~a.taken \/ (Named /\ a.fresh),
                      !.to = IF a.taken THEN Forget ELSE @]

StopArrives(t) ==
    /\ t \in stops
    /\ stops' = stops \ {t}
    /\ ended' = ended \cup {t}
    /\ spentIds' = spentIds \cup seen
    /\ asks' = [i \in DOMAIN asks |-> IF Hits(t, i) THEN Ended(asks[i]) ELSE asks[i]]
    /\ wrongEnd' = (wrongEnd \/ \E i \in DOMAIN asks :
                       Hits(t, i) /\ asks[i].turn > t /\ (asks[i].open \/ Untaken(asks[i])))
    /\ UNCHANGED <<calls, wire, sent, client, turn, seen, ranOn, late, stale, wrongNo>>

\* Each kind of step under a name of its own, which a broken promise's steps are told by.
PersonDecides == \E i \in DOMAIN asks, d \in Decisions : Decide(i, d)
TenMinutesPass == \E i \in DOMAIN asks : TenMinutes(i)
ThirtySecondsPass == Named /\ \E i \in DOMAIN asks : ThirtySeconds(i)
ServerTakes == \E w \in calls : Take(w)
ServerHands == \E w \in calls : Mark(w, TRUE)
AnswerLost == \E w \in calls : Mark(w, FALSE)
WaitEnds == \E w \in calls : Drop(w)
StopReaches == \E t \in stops : StopArrives(t)
StopLost == \E t \in stops : LoseStop(t)

Next == \/ \E c \in Callers : Ask(c) \/ Repeat(c) \/ Arrive(c)
        \/ PersonDecides \/ TenMinutesPass \/ ThirtySecondsPass
        \/ ServerTakes \/ ServerHands \/ AnswerLost \/ WaitEnds
        \/ EndTurn \/ StopReaches \/ StopLost

Spec == Init /\ [][Next]_vars

\* ---- The promises ----

\* One Allow runs one call.
OneAllowOneRun == \A i \in DOMAIN ranOn : Cardinality(ranOn[i]) <= 1
\* Once the server has a turn's Stop, none of that turn's prompts is open, waiting on no one.
NoLeftoverAsk == \A i \in DOMAIN asks : asks[i].open => asks[i].turn \notin ended
\* While its turn goes on, a prompt is asked once: the same id again is handed the decision, unless it
\* is ten minutes old, or a call naming none took it first (a known gap, docs/agent-tools.md).
NotAskedTwice == \A i, j \in DOMAIN asks :
                    (i < j /\ asks[i].key = asks[j].key /\ asks[i].key # "none"
                       /\ turn = asks[i].turn /\ asks[i].turn \notin ended)
                    => (asks[i].old \/ asks[i].to = "none")
\* A decision a turn's end voided is handed to no call.
NothingLate == ~late
\* No call runs on an Allow the person gave before its own turn began.
NoStaleRun == ~stale
\* A turn's Stop leaves a later turn's prompts as they were.
NoWrongEnd == ~wrongEnd
\* No call is refused while its turn is on and it waits.
NoWrongRefusal == ~wrongNo
\* Must break: proves a call can run at all.
NobodyRuns == \A i \in DOMAIN ranOn : ranOn[i] = {}
====
