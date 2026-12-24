---
"@agentix-e/db-cluster": patch
---

Raft: a candidate whose election timer fires now steps down to follower at its current term and restarts pre-vote, instead of starting a new election directly. This stops a candidate with a stale log from raising the term on every timeout and preventing the cluster from electing a leader.
