---- MODULE CommitLiveness ----
\* Bounded Raft commit liveness under a stable leader and fair scheduling.
\*
\* The safety models (JointConsensus, JointConsensusElection, LogReplication,
\* JointConfig) answer "can two leaders or two committed values exist?". None of
\* them answers the progress question a deployment actually asks: once a leader
\* appends an entry, does a quorum eventually replicate it and does the leader
\* eventually commit it? The bounded safety models deliberately stop at MaxTerm
\* and do not assert liveness; this model removes elections and terms, fixes the
\* leader, and bounds the log to one entry so TLC can exhaustively check the
\* temporal property.
\*
\* Fairness is the standard Raft environment assumption: the leader and every
\* live follower keep running, so replication and commit actions cannot be
\* starved forever. Under WF_vars(Next), a leader that has appended an entry
\* reaches a committed entry in every fair behaviour. This is a real liveness
\* property, not a safety invariant: TLC checks it with `PROPERTY` and rejects
\* the model by name if any fair cycle avoids the commit.

EXTENDS Integers, FiniteSets, TLC

CONSTANTS
  Nodes,
  Quorum

VARIABLES
  leader,
  logLen,     \* [node -> 0 | 1], one entry in the bounded log
  committed

vars == <<leader, logLen, committed>>

Init ==
  /\ leader = CHOOSE n \in Nodes : TRUE
  /\ logLen = [n \in Nodes |-> 0]
  /\ committed = FALSE

\* The leader appends one entry at its own term. No log exists beyond it.
Append ==
  /\ logLen[leader] = 0
  /\ logLen' = [logLen EXCEPT ![leader] = 1]
  /\ UNCHANGED <<leader, committed>>

\* A follower copies the leader's one-entry log, at most once.
Replicate(n) ==
  /\ n # leader
  /\ logLen[leader] = 1
  /\ logLen[n] = 0
  /\ logLen' = [logLen EXCEPT ![n] = 1]
  /\ UNCHANGED <<leader, committed>>

\* The leader commits when a majority holds the entry.
Commit ==
  /\ ~committed
  /\ logLen[leader] = 1
  /\ Cardinality({n \in Nodes : logLen[n] = 1}) >= Quorum
  /\ committed' = TRUE
  /\ UNCHANGED <<leader, logLen>>

Next ==
  \/ Append
  \/ \E n \in Nodes : Replicate(n)
  \/ Commit

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

Appended == logLen[leader] = 1
Committed == committed

\* Liveness: after the append, a quorum's replication eventually commits it.
Liveness == (Appended) ~> (Committed)

====
