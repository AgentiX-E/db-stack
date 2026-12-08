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
}

export interface ExtensionDescriptor {
  readonly name: string;
  readonly version: string;
  /** The package's own declarations, mirrored from `novadb` in its manifest. */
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
