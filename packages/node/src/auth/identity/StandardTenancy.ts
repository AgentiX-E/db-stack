/**
 * Compatibility surface for the tenancy primitive (issues #17, #20, #23).
 *
 * The primitive lives in `TenancyVocabulary.ts` and owns no host name. This module
 * re-exports it with the legacy host vocabulary wired as the default parameter,
 * so every existing caller keeps byte-identical results and every exported name
 * stays available. New code should call `defineTenancyVocabulary` with its own
 * resource table and pass the vocabulary explicitly.
 */

import {
  checkTenancyAccessWith,
  validateBindingWith,
  validateConditionWith,
  validateResourceAttributesWith,
  validateRoleOperationsWith,
  type Condition,
  type TenancyBinding,
  type TenancyVocabulary,
  type StandardCheckInput,
  type StandardCheckResult,
} from './TenancyVocabulary.js';
import {
  LEGACY_HOST_VOCABULARY,
  STANDARD_OPERATIONS as LEGACY_OPERATIONS,
  STANDARD_RESOURCE_TYPES as LEGACY_RESOURCE_TYPES,
  type StandardResourceType,
} from './LegacyHostVocabulary.js';

export {
  CONDITION_OPERATORS,
  ROLE_ATTRIBUTES,
  SHARED_ATTRIBUTES,
  TenancyVocabularyError,
  defineTenancyVocabulary,
  evaluateCondition,
} from './TenancyVocabulary.js';
export type {
  AttributeDomain,
  BindingMask,
  BindingSelector,
  Condition,
  ConditionEnvironment,
  ConditionOperator,
  ResourceTypeSchema,
  StandardCheckCode,
  StandardCheckInput,
  StandardCheckResult,
  TenancyBinding,
  TenancyVocabulary,
  TenancyVocabularyErrorCode,
  TenancyVocabularyInput,
} from './TenancyVocabulary.js';

/** Legacy host resource rows, kept for existing callers and tests. */
export const STANDARD_RESOURCE_TYPES = LEGACY_RESOURCE_TYPES;

/** Legacy derived operation table, kept for existing callers and tests. */
export const STANDARD_OPERATIONS: readonly string[] = LEGACY_OPERATIONS;

/** The legacy host vocabulary those exports are built from. */
export const STANDARD_VOCABULARY: TenancyVocabulary = LEGACY_HOST_VOCABULARY;

export type { StandardResourceType };

/** Validate resource attributes against a vocabulary (default: the legacy host table). */
export function validateResourceAttributes(
  type: string,
  attributes: Readonly<Record<string, unknown>> = {},
  vocabulary: TenancyVocabulary = LEGACY_HOST_VOCABULARY,
): void {
  validateResourceAttributesWith(vocabulary, type, attributes);
}

/** Validate role operations against a vocabulary's derived operations. */
export function validateRoleOperations(
  operations: readonly string[],
  vocabulary: TenancyVocabulary = LEGACY_HOST_VOCABULARY,
): void {
  validateRoleOperationsWith(vocabulary, operations);
}

/** Validate a condition against a vocabulary's resource type. */
export function validateCondition(
  condition: Condition | null | undefined,
  resourceType: string,
  vocabulary: TenancyVocabulary = LEGACY_HOST_VOCABULARY,
): void {
  validateConditionWith(vocabulary, condition, resourceType);
}

/** Validate a binding against a vocabulary. */
export function validateBinding(binding: TenancyBinding, vocabulary: TenancyVocabulary = LEGACY_HOST_VOCABULARY): void {
  validateBindingWith(vocabulary, binding);
}

/** Check tenancy access against a vocabulary. */
export function checkTenancyAccess(
  input: StandardCheckInput,
  vocabulary: TenancyVocabulary = LEGACY_HOST_VOCABULARY,
): StandardCheckResult {
  return checkTenancyAccessWith(vocabulary, input);
}
