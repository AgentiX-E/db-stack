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

export interface ExtensionDescriptor {
  readonly name: string;
  readonly version: string;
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
