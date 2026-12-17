---- MODULE JointConfig ----
\* Bounded Raft joint-consensus configuration-change model.
\*
\* The single-configuration models (JointConsensusElection, LogReplication)
\* assume a fixed voter set. This model adds a single-server membership change
\* under the Raft dissertation's joint-consensus rule: a leader appends a
\* "joint" configuration entry (C_old,new), commits it only when a majority of
\* BOTH voter sets holds the entry, and only then appends a "new" configuration
\* entry (C_new) committed by a majority of the new set alone. A server's
\* effective configuration is the latest configuration entry in its own log, so
\* configuration changes take effect when appended, not when committed.
\*
\* Bounds: terms are 0..MaxTerm with the first election producing term 1, so
\* MaxTerm = 2 leaves room for a second election in a higher term; logs hold at
\* most MaxLog entries; Values is a single symbol because conflicting entries
\* still differ by term and kind. To keep TLC's state graph small at these
\* bounds, voting is modelled as a single per-term voter set for the highest
\* term present (votes from earlier terms cannot elect a leader that has fallen
\* behind), while every voter still passes the §5.4.1 up-to-date check and no
\* node votes twice in a term.
\*
\* Reference: Raft dissertation §4.3 (joint consensus), §5.3, §5.4.

EXTENDS Integers, FiniteSets, Sequences, TLC

CONSTANTS
  Nodes,
  OldVoters,
  NewVoters,
  MaxTerm,
  MaxLog,
  Values

Term == 1..MaxTerm

Majority(S) == Cardinality(S) \div 2 + 1

Kind == {"normal", "joint", "new"}

Entry == [term: Term, kind: Kind, value: Values \cup {"cfg"}]

\* The configuration in effect at index k of log l: the latest configuration
\* entry at or before k, or "old" when the prefix holds none.
RECURSIVE ConfigKindAt(_, _)
ConfigKindAt(l, k) ==
  IF k = 0 THEN "old"
  ELSE IF l[k].kind = "normal" THEN ConfigKindAt(l, k - 1)
  ELSE l[k].kind

\* Index of the latest configuration entry at or before k (0 when absent).
RECURSIVE LastConfigIndexAt(_, _)
LastConfigIndexAt(l, k) ==
  IF k = 0 THEN 0
  ELSE IF l[k].kind # "normal" THEN k
  ELSE LastConfigIndexAt(l, k - 1)

\* A quorum under the given configuration kind. Joint consensus requires a
\* majority of the old set AND a majority of the new set.
Quorum(kind, S) ==
  CASE kind = "old" ->
         Cardinality(S \cap OldVoters) >= Majority(OldVoters)
    [] kind = "joint" ->
         Cardinality(S \cap OldVoters) >= Majority(OldVoters)
         /\ Cardinality(S \cap NewVoters) >= Majority(NewVoters)
    [] kind = "new" ->
         Cardinality(S \cap NewVoters) >= Majority(NewVoters)

LastTerm(l) == IF Len(l) = 0 THEN 0 ELSE l[Len(l)].term

UpToDate(candidateLog, voterLog) ==
  \/ LastTerm(candidateLog) > LastTerm(voterLog)
  \/ (LastTerm(candidateLog) = LastTerm(voterLog)
      /\ Len(candidateLog) >= Len(voterLog))

VARIABLES
  serverState,
  currentTerm,
  log,
  commitIndex,
  voters

vars == <<serverState, currentTerm, log, commitIndex, voters>>

MaxCurrentTerm == CHOOSE t \in {currentTerm[m] : m \in Nodes} :
  \A m \in Nodes : currentTerm[m] <= t

Init ==
  /\ serverState = [n \in Nodes |-> "follower"]
  /\ currentTerm = [n \in Nodes |-> 0]
  /\ log = [n \in Nodes |-> << >>]
  /\ commitIndex = [n \in Nodes |-> 0]
  /\ voters = {}

BecomeFollower ==
  \E n \in Nodes, t \in (0..MaxTerm) :
    /\ t > currentTerm[n]
    /\ \E sender \in Nodes :
         sender # n /\ currentTerm[sender] = t
    /\ serverState' = [m \in Nodes |-> IF m = n THEN "follower" ELSE serverState[m]]
    /\ currentTerm' = [m \in Nodes |-> IF m = n THEN t ELSE currentTerm[m]]
    /\ UNCHANGED <<log, commitIndex, voters>>

RequestVote ==
  \E n \in Nodes :
    /\ serverState[n] \in {"follower", "candidate"}
    /\ currentTerm[n] < MaxTerm
    /\ serverState' = [m \in Nodes |-> IF m = n THEN "candidate" ELSE serverState[m]]
    /\ currentTerm' = [m \in Nodes |-> IF m = n THEN currentTerm[n] + 1 ELSE currentTerm[m]]
    /\ voters' = IF currentTerm[n] + 1 > MaxCurrentTerm THEN {} ELSE voters
    /\ UNCHANGED <<log, commitIndex>>

\* A candidate wins when a quorum under the configuration its own log carries
\* grants it a vote: every voter is in the highest term present, has not voted
\* in this term yet, and has a log no more up to date than the candidate's.
\* The elected candidate's voters advance to its term and any lower-term
\* leader among them steps down.
BecomeLeader ==
  \E n \in Nodes, Q \in SUBSET Nodes :
    /\ serverState[n] = "candidate"
    /\ n \in Q
    /\ Quorum(ConfigKindAt(log[n], Len(log[n])), Q)
    /\ \A m \in Q :
         currentTerm[m] <= currentTerm[n]
         /\ UpToDate(log[n], log[m])
    /\ currentTerm[n] = MaxCurrentTerm
    /\ \A m \in Q : m \notin voters
    /\ serverState' = [m \in Nodes |->
         IF m = n THEN "leader"
         ELSE IF m \in Q /\ currentTerm[m] < currentTerm[n] THEN "follower"
         ELSE serverState[m]]
    /\ currentTerm' = [m \in Nodes |->
         IF m \in Q /\ currentTerm[m] < currentTerm[n] THEN currentTerm[n] ELSE currentTerm[m]]
    /\ voters' = voters \cup Q
    /\ UNCHANGED <<log, commitIndex>>

AppendNormal ==
  \E n \in Nodes, v \in Values :
    /\ serverState[n] = "leader"
    /\ Len(log[n]) < MaxLog
    /\ log' = [m \in Nodes |-> IF m = n
                 THEN Append(log[n], [term |-> currentTerm[n], kind |-> "normal", value |-> v])
                 ELSE log[m]]
    /\ UNCHANGED <<serverState, currentTerm, commitIndex, voters>>

\* Enter the joint configuration from the old one. Only a single change is
\* modelled, so a "joint" entry may only follow an old-configuration prefix.
AppendJoint ==
  \E n \in Nodes :
    /\ serverState[n] = "leader"
    /\ Len(log[n]) < MaxLog
    /\ ConfigKindAt(log[n], Len(log[n])) = "old"
    /\ log' = [m \in Nodes |-> IF m = n
                 THEN Append(log[n], [term |-> currentTerm[n], kind |-> "joint", value |-> "cfg"])
                 ELSE log[m]]
    /\ UNCHANGED <<serverState, currentTerm, commitIndex, voters>>

\* Leave the joint configuration for the new one only after the joint entry is
\* committed, as required by Raft §4.3.
AppendNew ==
  \E n \in Nodes :
    /\ serverState[n] = "leader"
    /\ Len(log[n]) < MaxLog
    /\ ConfigKindAt(log[n], Len(log[n])) = "joint"
    /\ commitIndex[n] >= LastConfigIndexAt(log[n], Len(log[n]))
    /\ commitIndex[n] >= 1
    /\ log' = [m \in Nodes |-> IF m = n
                 THEN Append(log[n], [term |-> currentTerm[n], kind |-> "new", value |-> "cfg"])
                 ELSE log[m]]
    /\ UNCHANGED <<serverState, currentTerm, commitIndex, voters>>

\* One-entry AppendEntries with prefix term matching; a follower accepts only
\* at or above its own commit index so committed entries are never truncated,
\* and an identical entry is never truncated just because it was resent.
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
    /\ UNCHANGED <<voters>>

\* A leader commits entry k only from its own term, replicated on a quorum
\* under the configuration in effect at index k — dual majority for entries
\* covered by the joint configuration.
AdvanceCommit ==
  \E n \in Nodes, k \in 1..MaxLog :
    /\ serverState[n] = "leader"
    /\ commitIndex[n] < k
    /\ Len(log[n]) >= k
    /\ log[n][k].term = currentTerm[n]
    /\ Quorum(ConfigKindAt(log[n], k),
              {m \in Nodes : Len(log[m]) >= k /\ log[m][k] = log[n][k]})
    /\ commitIndex' = [m \in Nodes |-> IF m = n THEN k ELSE commitIndex[m]]
    /\ UNCHANGED <<serverState, currentTerm, log, voters>>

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

\* A leader only owes completeness for entries committed up to its own term:
\* a stale leader from an earlier term may still hold the title until it hears
\* from the newer term.
LeaderCompleteness ==
  \A n \in Nodes, i \in Nodes, k \in 1..MaxLog :
    (serverState[n] = "leader" /\ commitIndex[i] >= k
     /\ currentTerm[n] >= log[i][k].term)
    => (Len(log[n]) >= k /\ log[n][k] = log[i][k])

\* A committed "new" configuration entry is always preceded by a committed
\* "joint" entry on the same node, i.e. the transition never skips the joint
\* phase.
ConfigChangeSafety ==
  \A n \in Nodes, k \in 1..MaxLog :
    (commitIndex[n] >= k /\ Len(log[n]) >= k /\ log[n][k].kind = "new")
    => \E j \in 1..k - 1 :
         Len(log[n]) >= j /\ log[n][j].kind = "joint"

Safety ==
  /\ ElectionSafety
  /\ LogMatching
  /\ StateMachineSafety
  /\ LeaderCompleteness
  /\ ConfigChangeSafety

Next ==
  \/ BecomeFollower
  \/ RequestVote
  \/ BecomeLeader
  \/ AppendNormal
  \/ AppendJoint
  \/ AppendNew
  \/ AppendEntries
  \/ AdvanceCommit

Spec == Init /\ [][Next]_vars
====
