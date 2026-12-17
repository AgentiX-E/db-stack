/**
 * Type-only projection of the chapter 4 contract table. No imports, no values,
 * no implementation dependencies: this package is the leaf of the graph.
 */

export type ResourceId = string & { readonly __brand: "ResourceId" };
export type SlotId = string & { readonly __brand: "SlotId" };
export type Lsn = string & { readonly __brand: "Lsn" };
export type Generation = string & { readonly __brand: "Generation" };
export type Epoch = string & { readonly __brand: "Epoch" };
export type Digest = string & { readonly __brand: "Digest" };
export type OpaqueBytes = string & { readonly __brand: "OpaqueBytes" };
export type FencingToken = string & { readonly __brand: "FencingToken" };
export type OpaquePayload = string & { readonly __brand: "OpaquePayload" };

export interface EngineSPI {
  readonly name: string;
  apply(context: ApplyContext): Promise<void>;
  snapshot(): Promise<SnapshotEnvelope>;
}

export interface ApplyContext {
  readonly group: GroupPosition;
  readonly payload: OpaquePayload;
  readonly watermark: Watermark;
}

export interface SnapshotEnvelope {
  readonly digest: Digest;
  readonly generation: Generation;
  readonly bytes: OpaqueBytes;
}

export interface ControlEvent {
  readonly id: ResourceId;
  readonly epoch: Epoch;
  readonly kind: string;
}

export interface SlotClaim {
  readonly slot: SlotId;
  readonly token: FencingToken;
}

/**
 * What a package that others depend on may declare about itself.
 *
 * `moduleScopeState` names the exports whose behaviour depends on state held in the
 * module's own scope. Two copies of the package are a legal install — two consumers
 * may declare disjoint ranges and the installer nests the second — and two copies are
 * two module scopes, so importing one of these exports is how a deployment ends up
 * with two pools, two loggers, or two maps, and one number that is wrong.
 *
 * `singleton` says the package's identity must be process-unique. It is the stronger
 * claim: not "this export reads module state" but "there must be exactly one of this
 * object in the process". Registries and the shared store are the cases here.
 *
 * The declaration is data, not enforcement. The enforcement is a repository gate
 * (`scripts/check-gates.mjs`, rule 10) that refuses an import of a declared export
 * from another workspace package.
 */
export interface SharedPackageContract {
  readonly moduleScopeState?: readonly string[];
  readonly singleton?: boolean;
  /** What this package implements, read by the gate before anything runs. */
  readonly contract?: ContractDecl;
  /**
   * True for a package that ships nothing but declarations.
   *
   * The field exists so rule 12 can ask "does every package that ships code
   * declare the contract it implements" without having to guess from a build
   * artefact — a type-only package that declared a contract would be describing
   * behaviour it does not have.
   */
  readonly typeOnly?: boolean;
}

export interface ExtensionDescriptor {
  readonly name: string;
  readonly version: string;
  /** The package's own declarations, mirrored from the neutral `stack` block in its manifest. */
  readonly stack?: SharedPackageContract;
  /** Legacy alias for `stack`, mirrored from the `novadb` block where a manifest still carries it. */
  readonly novadb?: SharedPackageContract;
}

export interface ConfigPatch {
  readonly path: string;
  readonly value: OpaquePayload;
}

export interface GroupPosition {
  readonly group: ResourceId;
  readonly lsn: Lsn;
}

export interface Watermark {
  readonly lsn: Lsn;
  readonly epoch: Epoch;
}

export interface ContractIds {
  readonly resource: ResourceId;
  readonly slot: SlotId;
}

/**
 * The contract identity a package publishes in its own manifest.
 *
 * `contractVersion` is the version of the *contract*, not of the package that
 * implements it: a package may ship a patch release that implements the same
 * contract, and a package may implement a new contract without a new name. The two
 * versions are separate fields for that reason, and the only code allowed to
 * compare either of them is the host adjudicator (`scripts/check-gates.mjs`,
 * rule 13).
 *
 * The id is a **name** (`db-node.host`), not a name and a version: a version inside the
 * id is a second source of truth for `contractVersion`, and a comparison that has to
 * strip a suffix is a comparison with two answers. `scripts/check-gates.mjs` rule 12
 * refuses an id containing `@` or whitespace for that reason.
 *
 * `scope` is the same distinction `ExtensionStorePort.scope` makes for the store:
 * a claim that holds inside one process is not a claim that holds across a
 * cluster, and a host that aggregates per-process answers has to be able to say
 * which one it is holding.
 */
export type ContractId = string & { readonly __brand: "ContractId" };
export type CompatibilityLevel = "exact" | "backward" | "forward" | "none";
export type ContractScope = "process" | "shared";

/**
 * The state an implementation is in, in the order it earns them.
 *
 * `QUARANTINED` is not a failure of the host: an implementation whose capabilities
 * have not passed their conformance suite is loaded, visible and refused, which is
 * how an operator can ask why it is not serving without reading a log.
 */
export type ImplementationState =
  "DISCOVERED" | "VERIFIED" | "ACTIVE" | "QUARANTINED" | "RETIRED" | "REJECTED";

/** Where an implementation's effective priority came from. */
export type PrioritySource = "host-policy" | "config" | "declared-clamped";

/**
 * The key that decided an adjudication.
 *
 * `only-candidate` exists so that "it won because nothing else ran" is not
 * reported as `effectivePriority`: a single candidate never proved it outranks
 * anything, and a decision trace that says otherwise is a small lie an operator
 * will one day act on.
 */
export type DecisionReason =
  | "effectivePriority"
  | "configEpoch"
  | "globalEpoch"
  | "implId"
  | "only-candidate"
  | "E_TIE_BROKEN"
  | "E_CONTRACT_MISMATCH"
  | "E_NO_IMPLEMENTATION"
  | "E_DUPLICATE_IMPL_ID";

export interface ContractDecl {
  readonly contractId: ContractId;
  readonly contractVersion: string;
  readonly compatibilityLevel: CompatibilityLevel;
  readonly scope: ContractScope;
  /** The package that owns the contract; never the consumer that merely calls it. */
  readonly ownedBy: string;
  readonly requiredCapabilities?: readonly string[];
  /** Contracts this implementation explicitly does not honour, e.g. `trino.plugin.spi`. */
  readonly notImplemented?: readonly string[];
  /** True when the host supplied the declaration because the manifest named none. */
  readonly legacyDescriptor?: boolean;
}

export interface CapabilityDecl {
  /** `owner.scope.name@version` — the owner and version are part of the identity. */
  readonly id: string;
  readonly owner: string;
  readonly version: string;
  readonly tck: "PASSED" | "FAILED" | "DECLARED_UNVERIFIED";
  readonly evidenceRef?: string;
}

export interface DecisionCandidate {
  readonly implId: string;
  readonly effectivePriority: number;
  readonly prioritySource: PrioritySource;
  readonly configEpoch: number;
  readonly globalEpoch: number;
  readonly contractVersion: string;
  readonly contractEpoch: number;
}

export interface Decision {
  /** Deterministic: the same inputs produce this string on every process, forever. */
  readonly decisionId: string;
  readonly catalog: string;
  readonly contractId: ContractId;
  readonly contractEpoch: number;
  /** Sorted, so a trace of the same decision is byte-identical on two hosts. */
  readonly candidates: readonly DecisionCandidate[];
  readonly selected: string | null;
  readonly reason: DecisionReason;
  /** True when the winner was admitted below the priority it declared. */
  readonly degraded: boolean;
}

/**
 * What the host does when the evidence is missing. Every value is a literal, so
 * changing one is a contract break rather than a configuration choice.
 */
export interface FailClosedPolicy {
  readonly onMissingManifest: "REJECTED";
  readonly onUnknownDeclaration: "REJECTED";
  readonly onContractMismatch: "E_CONTRACT_MISMATCH";
  readonly onTie: "E_TIE_BROKEN";
  readonly onTckUnverified: "QUARANTINED";
  readonly onMissingWatermark: "REJECTED";
}
