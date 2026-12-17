/**
 * The legacy host vocabulary for the tenancy seam.
 *
 * These eleven rows are one host's policy data, supplied as a vocabulary to the
 * generic primitive. They live in this compatibility module so the primitive
 * itself (and `StandardTenancy.ts`) contains no host-named resource literal; a
 * host defines its own table with `defineTenancyVocabulary` and passes it in.
 */

import { defineTenancyVocabulary, type ResourceTypeSchema, type TenancyVocabulary } from './TenancyVocabulary.js';

export type StandardResourceType =
  | 'novadb.table'
  | 'novadb.extension.ontology'
  | 'novadb.extension.llm'
  | 'novadb.extension.embedding'
  | 'novadb.ontology.document'
  | 'novadb.ontology.projection'
  | 'novadb.ontology.grounding'
  | 'novadb.ontology.binding'
  | 'novadb.ai.provider'
  | 'novadb.virtualization.catalog'
  | 'novadb.virtualization.connector';

function schema(
  verbs: readonly string[],
  attributes: Readonly<Record<string, ResourceTypeSchema['attributes'][string]>>,
): ResourceTypeSchema {
  return Object.freeze({
    operations: Object.freeze([...verbs]),
    attributes: Object.freeze({ ...attributes }),
  });
}

/**
 * The eleven legacy host rows, pinned as the compatibility default.
 *
 * The first nine are the original standard table; the last two are what the
 * virtualization extension adds to it.
 */
export const STANDARD_RESOURCE_TYPES: Readonly<Record<StandardResourceType, ResourceTypeSchema>> = Object.freeze({
  'novadb.table': schema(['read', 'write', 'aggregate', 'export'], { pii: 'boolean' }),
  'novadb.extension.ontology': schema(['read', 'invoke'], { domain: 'string' }),
  'novadb.extension.llm': schema(['invoke'], { provider: 'string' }),
  'novadb.extension.embedding': schema(['invoke'], { modality: ['text', 'image'] }),
  'novadb.ontology.document': schema(['read', 'propose', 'approve', 'publish'], { domain: 'string' }),
  'novadb.ontology.projection': schema(['read', 'query', 'entail', 'validate'], {
    face: ['query', 'grounding', 'reasoning'],
  }),
  'novadb.ontology.grounding': schema(['read', 'ground', 'resolve'], { vocabulary: 'string' }),
  'novadb.ontology.binding': schema(['read', 'propose', 'approve', 'publish'], { table: 'string' }),
  'novadb.ai.provider': schema(['invoke', 'read'], { capability: ['llm', 'embedding'] }),
  'novadb.virtualization.catalog': schema(['read', 'query'], {
    catalog: 'string',
    kind: 'string',
    workspace: 'string',
  }),
  'novadb.virtualization.connector': schema(['read', 'configure', 'invoke'], {
    catalog: 'string',
    kind: 'string',
  }),
});

/** The compatibility vocabulary built from the legacy host rows. */
export const LEGACY_HOST_VOCABULARY: TenancyVocabulary = defineTenancyVocabulary({
  resourceTypes: STANDARD_RESOURCE_TYPES,
});

/** The legacy derived operation table. */
export const STANDARD_OPERATIONS: readonly string[] = LEGACY_HOST_VOCABULARY.operations;
