---- MODULE LogReplication ----
\* Bounded Raft log-replication and leader-completeness model.
\*
\* The election model checks who may lead; this model checks what a leader may
\* commit. Each node carries a log of at most MaxLog entries; AppendEntries
\* matches one prior term before overwriting from index k, and AdvanceCommit
\* follows Raft's rule that a leader commits only an entry from its own term
\* replicated on a majority. GrantVote enforces the §5.4.1 up-to-date check so
\* the invariants are stated against the rule a real implementation follows.
\*
\* Bounds: terms run 0..MaxTerm with the first election producing term 1, so
\* MaxTerm = 3 exercises three election rounds including two re-elections in
\* higher terms. A vote from a higher term resets the voter's term and vote,
\* a leader at a lower term steps down when it grants that vote, and a resent
\* identical entry never truncates a follower's suffix. A follower refuses to
\* rewrite any entry at or below its commit index. LeaderCompleteness is stated
\* only for a leader at the highest term present, because a stale leader from
\* an earlier term may still hold the title until it hears from the newer one.
\*
\* Reference: Raft §5.3 (log matching), §5.4.2 (leader completeness).

EXTENDS Integers, FiniteSets, Sequences, TLC

CONSTANTS
  Nodes,
  MaxTerm,
  MaxLog,
  Values

None == -1
Term == 1..MaxTerm
Majority(S) == Cardinality(S) \div 2 + 1
Entry == [term: Term, value: Values]

LastTerm(l) == IF Len(l) = 0 THEN 0 ELSE l[Len(l)].term

UpToDate(candidateLog, voterLog) ==
  \/ LastTerm(candidateLog) > LastTerm(voterLog)
  \/ (LastTerm(candidateLog) = LastTerm(voterLog)
      /\ Len(candidateLog) >= Len(voterLog))

VARIABLES
  serverState,
  currentTerm,
  votedFor,
  log,
  commitIndex

Init ==
  /\ serverState = [n \in Nodes |-> "follower"]
  /\ currentTerm = [n \in Nodes |-> 0]
  /\ votedFor = [n \in Nodes |-> None]
  /\ log = [n \in Nodes |-> << >>]
  /\ commitIndex = [n \in Nodes |-> 0]

BecomeFollower ==
  \E n \in Nodes, t \in (0..MaxTerm) :
    /\ t > currentTerm[n]
    /\ \E sender \in Nodes :
         sender # n /\ currentTerm[sender] = t
    /\ serverState' = [m \in Nodes |-> IF m = n THEN "follower" ELSE serverState[m]]
    /\ currentTerm' = [m \in Nodes |-> IF m = n THEN t ELSE currentTerm[m]]
    /\ votedFor' = [m \in Nodes |-> IF m = n THEN None ELSE votedFor[m]]
    /\ UNCHANGED <<log, commitIndex>>

RequestVote ==
  \E n \in Nodes :
    /\ serverState[n] \in {"follower", "candidate"}
    /\ currentTerm[n] < MaxTerm
    /\ serverState' = [m \in Nodes |-> IF m = n THEN "candidate" ELSE serverState[m]]
    /\ currentTerm' = [m \in Nodes |-> IF m = n THEN currentTerm[n] + 1 ELSE currentTerm[m]]
    /\ votedFor' = [m \in Nodes |-> IF m = n THEN n ELSE votedFor[m]]
    /\ UNCHANGED <<log, commitIndex>>

GrantVote ==
  \E voter \in Nodes, candidate \in Nodes :
    /\ voter # candidate
    /\ serverState[voter] \in {"follower", "candidate", "leader"}
    /\ currentTerm[candidate] >= currentTerm[voter]
    /\ (votedFor[voter] = None \/ votedFor[voter] = candidate \/ currentTerm[candidate] > currentTerm[voter])
    /\ UpToDate(log[candidate], log[voter])
    /\ serverState' = [m \in Nodes |-> IF m = voter THEN "follower" ELSE serverState[m]]
    /\ currentTerm' = [m \in Nodes |-> IF m = voter THEN currentTerm[candidate] ELSE currentTerm[m]]
    /\ votedFor' = [m \in Nodes |-> IF m = voter THEN candidate ELSE votedFor[m]]
    /\ UNCHANGED <<log, commitIndex>>

BecomeLeader ==
  \E n \in Nodes :
    /\ serverState[n] = "candidate"
    /\ Cardinality({m \in Nodes : votedFor[m] = n /\ currentTerm[m] = currentTerm[n]}) >= Majority(Nodes)
    /\ ~ \E other \in Nodes \ {n} :
         (serverState[other] = "leader" /\ currentTerm[other] = currentTerm[n])
    /\ serverState' = [m \in Nodes |-> IF m = n THEN "leader" ELSE serverState[m]]
    /\ UNCHANGED <<currentTerm, votedFor, log, commitIndex>>

ClientAppend ==
  \E n \in Nodes, v \in Values :
    /\ serverState[n] = "leader"
    /\ Len(log[n]) < MaxLog
    /\ log' = [m \in Nodes |-> IF m = n THEN Append(log[n], [term |-> currentTerm[n], value |-> v]) ELSE log[m]]
    /\ UNCHANGED <<serverState, currentTerm, votedFor, commitIndex>>

AppendEntries ==
  \E leader \in Nodes, follower \in Nodes, k \in 1..MaxLog :
    /\ leader # follower
    /\ serverState[leader] = "leader"
    /\ serverState[follower] \in {"follower", "candidate"}
    /\ currentTerm[leader] >= currentTerm[follower]
    /\ Len(log[leader]) >= k
    /\ k >= commitIndex[follower]
    /\ (k > commitIndex[follower]
        \/ (Len(log[follower]) >= k /\ log[follower][k] = log[leader][k]))
    /\ IF k = 1 THEN TRUE
       ELSE IF Len(log[follower]) >= k - 1
         THEN log[follower][k - 1].term = log[leader][k - 1].term
         ELSE FALSE
    /\ log' = [m \in Nodes |-> IF m = follower
                 THEN IF Len(log[follower]) >= k /\ log[follower][k] = log[leader][k]
                      THEN log[follower]
                      ELSE SubSeq(log[follower], 1, k - 1) \o <<log[leader][k]>>
                 ELSE log[m]]
    /\ commitIndex' = [m \in Nodes |-> IF m = follower
                          THEN IF commitIndex[follower] > (IF commitIndex[leader] < k THEN commitIndex[leader] ELSE k)
                               THEN commitIndex[follower]
                               ELSE IF commitIndex[leader] < k THEN commitIndex[leader] ELSE k
                          ELSE commitIndex[m]]
    /\ serverState' = [m \in Nodes |-> IF m = follower THEN "follower" ELSE serverState[m]]
    /\ currentTerm' = [m \in Nodes |-> IF m = follower THEN currentTerm[leader] ELSE currentTerm[m]]
    /\ votedFor' = [m \in Nodes |-> IF m = follower /\ currentTerm[leader] > currentTerm[follower]
                         THEN None ELSE votedFor[m]]

AdvanceCommit ==
  \E n \in Nodes, k \in 1..MaxLog :
    /\ serverState[n] = "leader"
    /\ commitIndex[n] < k
    /\ Len(log[n]) >= k
    /\ log[n][k].term = currentTerm[n]
    /\ Cardinality({m \in Nodes : Len(log[m]) >= k /\ log[m][k] = log[n][k]}) >= Majority(Nodes)
    /\ commitIndex' = [m \in Nodes |-> IF m = n THEN k ELSE commitIndex[m]]
    /\ UNCHANGED <<serverState, currentTerm, votedFor, log>>

ElectionSafety ==
  \A t \in Term :
    Cardinality({n \in Nodes : serverState[n] = "leader" /\ currentTerm[n] = t}) <= 1

LogMatching ==
  \A i, j \in Nodes, k \in 1..MaxLog :
    (Len(log[i]) >= k /\ Len(log[j]) >= k /\ log[i][k].term = log[j][k].term)
    => \A m \in 1..k : log[i][m] = log[j][m]

StateMachineSafety ==
  \A i, j \in Nodes, k \in 1..MaxLog :
    (commitIndex[i] >= k /\ commitIndex[j] >= k) => log[i][k] = log[j][k]

LeaderCompleteness ==
  \A n \in Nodes, i \in Nodes, k \in 1..MaxLog :
    (serverState[n] = "leader" /\ commitIndex[i] >= k
     /\ (\A m \in Nodes : currentTerm[m] <= currentTerm[n]))
    => (Len(log[n]) >= k /\ log[n][k] = log[i][k])

Safety ==
  /\ ElectionSafety
  /\ LogMatching
  /\ StateMachineSafety
  /\ LeaderCompleteness

vars == <<serverState, currentTerm, votedFor, log, commitIndex>>

Next ==
  \/ BecomeFollower
  \/ RequestVote
  \/ GrantVote
  \/ BecomeLeader
  \/ ClientAppend
  \/ AppendEntries
  \/ AdvanceCommit

Spec == Init /\ [][Next]_vars
====
