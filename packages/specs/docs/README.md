# db-specs

Type-only contract layer. Every declaration is a `type` or `interface`; there are no imports, no runtime values and no implementation dependencies.

Consumers re-export these declarations through their own `src/specs.ts`.

## The contract an implementation is held to

| Declaration           | What it says                                                                                                                                                                                                                                            |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ContractId`          | The branded **name** of a contract, e.g. `db-node.host` — never a name and a version: the version is `contractVersion`, and a second copy of it in the id makes every compatibility level look like two different contracts. A plain string is not one. |
| `CompatibilityLevel`  | `exact`, `backward`, `forward` or `none` — a closed set, so "compatible-ish" is not a value.                                                                                                                                                            |
| `ContractScope`       | `process` or `shared`: whether the claim holds in one process or across a cluster.                                                                                                                                                                      |
| `ContractDecl`        | What a package publishes in its manifest: the id, the contract's own semver version, the compatibility level, the scope, the owner, and — deliberately — what it does _not_ implement.                                                                  |
| `CapabilityDecl`      | One capability with its owner, its version and the state of its conformance run.                                                                                                                                                                        |
| `ImplementationState` | `DISCOVERED`, `VERIFIED`, `ACTIVE`, `QUARANTINED`, `RETIRED`, `REJECTED`. `QUARANTINED` is loaded, visible and refused.                                                                                                                                 |
| `PrioritySource`      | `host-policy`, `config` or `declared-clamped` — where the number that ranked an implementation came from.                                                                                                                                               |
| `DecisionReason`      | The key that decided an adjudication, or the code that refused it: `E_TIE_BROKEN`, `E_CONTRACT_MISMATCH`, `E_NO_IMPLEMENTATION`.                                                                                                                        |
| `DecisionCandidate`   | One implementation as the adjudicator sees it, including the epoch it was discovered at.                                                                                                                                                                |
| `Decision`            | The chosen implementation (or `null`), the sorted candidates, the reason, the degraded flag and a deterministic `decisionId`.                                                                                                                           |
| `FailClosedPolicy`    | Six literal values that say what the host does when the evidence is missing. Changing one is a breaking change, not a configuration.                                                                                                                    |

`ContractDecl.contractVersion` is the version of the _contract_, not of the package that implements it; the two are separate fields because a patch release of a package usually implements the same contract. Only the host adjudicator (`@agentix-e/db-node/contract`) compares either, and rule 13 of `check-gates` refuses a comparison anywhere else.

`ContractDecl.notImplemented` exists so a package can state what it is not: an implementation that honours the Trino client protocol and does not implement the plugin SPI says so in its manifest, where a release check can read it, instead of in a paragraph a reader has to find.
