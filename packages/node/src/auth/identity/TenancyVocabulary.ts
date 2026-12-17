/**
 * The tenancy primitive: a host-supplied resource vocabulary, a closed condition
 * language, binding masks and the check order.
 *
 * The primitive hardcodes no resource type, operation or host name. A host calls
 * `defineTenancyVocabulary({ resourceTypes })` once and passes the resulting
 * vocabulary to validation and access checks. The condition language (thirteen
 * operators, node budget 64, depth 8), binding masks, deny precedence, tenant-state
 * check, derived operation naming and every error code are owned here and are the
 * same for every host.
 *
 * The standard table exported by `StandardTenancy.ts` is a compatibility view of
 * one host's vocabulary; it is data, not part of this module.
 *
 * Opt-in primitive: pure data and functions, no I/O, no runtime dependency.
 */

import {
  CONDITION_OPERATORS,
  MAX_CONDITION_CHILDREN,
  MAX_CONDITION_DEPTH,
  MAX_CONDITION_LIST,
  MAX_CONDITION_NODES,
  evaluateConditionTree,
  type Condition,
  type ConditionOperator,
} from './ConditionLanguage.js';

export { CONDITION_OPERATORS } from './ConditionLanguage.js';
export type { Condition, ConditionOperator } from './ConditionLanguage.js';

export type AttributeDomain = 'string' | 'boolean' | readonly string[];

export interface ResourceTypeSchema {
  /** Verbs declared for the type; namespaced operations are derived from them. */
  readonly operations: readonly string[];
  readonly attributes: Readonly<Record<string, AttributeDomain>>;
}

export interface ConditionEnvironment {
  role?: Readonly<Record<string, unknown>>;
  resource?: Readonly<Record<string, unknown>>;
  context?: Readonly<Record<string, unknown>>;
}

export interface BindingSelector {
  type: string;
  resource?: Condition;
  role?: Condition;
}

export interface BindingMask {
  property: string;
  unless?: Condition;
}

export interface TenancyBinding {
  selector: BindingSelector;
  effect: 'allow' | 'deny';
  mask?: readonly BindingMask[];
}

export type StandardCheckCode = 'E_TENANT_SUSPENDED' | 'E_NOT_GRANTED' | 'E_CONDITION_UNMET' | 'E_EXPLICIT_DENY';

export interface StandardCheckInput {
  tenant: { status: 'active' | 'suspended' };
  operation: string;
  role: { operations: readonly string[]; attributes: Readonly<Record<string, unknown>> } | null;
  resource: { type: string; id: string; attributes: Readonly<Record<string, unknown>> } | null;
  bindings: readonly TenancyBinding[];
  context?: Readonly<Record<string, unknown>>;
}

export interface StandardCheckResult {
  allowed: boolean;
  code?: StandardCheckCode;
  checks: { masked: string[] };
}

export type TenancyVocabularyErrorCode =
  | 'E_RESOURCE_TYPE_UNKNOWN'
  | 'E_OPERATION_UNKNOWN'
  | 'E_ATTRIBUTE_UNKNOWN'
  | 'E_ATTRIBUTE_ENUM'
  | 'E_CONDITION_INVALID'
  | 'E_VOCABULARY_INVALID';

export class TenancyVocabularyError extends Error {
  readonly code: TenancyVocabularyErrorCode;
  readonly detail: string;

  constructor(code: TenancyVocabularyErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'TenancyVocabularyError';
    this.code = code;
    this.detail = detail;
  }
}

function refuse(code: TenancyVocabularyErrorCode, detail: string): never {
  throw new TenancyVocabularyError(code, detail);
}

/** Shared attributes carried by every attributed resource type. */
export const SHARED_ATTRIBUTES: Readonly<Record<string, AttributeDomain>> = Object.freeze({
  classification: Object.freeze(['public', 'internal', 'confidential', 'restricted']),
  region: Object.freeze(['cn', 'eu', 'us']),
});

export const ROLE_ATTRIBUTES: Readonly<Record<string, AttributeDomain>> = Object.freeze({
  clearance: Object.freeze(['public', 'internal', 'confidential', 'restricted']),
  region: Object.freeze(['cn', 'eu', 'us']),
  duty: 'string' as const,
});

/** The input a host supplies to build a closed tenancy vocabulary. */
export interface TenancyVocabularyInput {
  readonly resourceTypes: Readonly<Record<string, ResourceTypeSchema>>;
}

/** A closed vocabulary: host-supplied resource types and their derived operations. */
export interface TenancyVocabulary {
  readonly resourceTypes: Readonly<Record<string, ResourceTypeSchema>>;
  /** Every `${type}:${operation}` derived from the type table, frozen. */
  readonly operations: readonly string[];
}

function freezeSchema(
  verbs: readonly string[],
  attributes: Readonly<Record<string, AttributeDomain>>,
): ResourceTypeSchema {
  return Object.freeze({
    operations: Object.freeze([...verbs]),
    attributes: Object.freeze({ ...attributes }),
  });
}

function validateRow(typeName: string, row: ResourceTypeSchema): ResourceTypeSchema {
  if (typeName.length === 0 || typeName.includes(':')) {
    refuse('E_VOCABULARY_INVALID', `resource type name ${typeName} must be non-empty and carry no colon`);
  }
  if (row === null || typeof row !== 'object' || Array.isArray(row)) {
    refuse('E_VOCABULARY_INVALID', `resource type ${typeName} must be an object`);
  }
  if (!Array.isArray(row.operations) || row.operations.length === 0) {
    refuse('E_VOCABULARY_INVALID', `resource type ${typeName} must declare at least one operation`);
  }
  const verbs = new Set<string>();
  for (const verb of row.operations) {
    if (typeof verb !== 'string' || verb.length === 0 || verb.includes(':')) {
      refuse('E_VOCABULARY_INVALID', `resource type ${typeName} has an invalid operation name`);
    }
    if (verbs.has(verb)) {
      refuse('E_VOCABULARY_INVALID', `resource type ${typeName} repeats operation ${verb}`);
    }
    verbs.add(verb);
  }
  if (row.attributes === null || typeof row.attributes !== 'object' || Array.isArray(row.attributes)) {
    refuse('E_VOCABULARY_INVALID', `resource type ${typeName} attributes must be an object`);
  }
  for (const [attr, domain] of Object.entries(row.attributes)) {
    if (attr.length === 0) {
      refuse('E_VOCABULARY_INVALID', `resource type ${typeName} has an empty attribute name`);
    }
    if (domain === 'string' || domain === 'boolean') continue;
    if (
      !Array.isArray(domain) ||
      domain.length === 0 ||
      !domain.every((entry) => typeof entry === 'string' && entry.length > 0)
    ) {
      refuse(
        'E_VOCABULARY_INVALID',
        `resource attribute ${typeName}.${attr} must be string, boolean or a non-empty enum`,
      );
    }
    if (new Set(domain).size !== domain.length) {
      refuse('E_VOCABULARY_INVALID', `resource attribute ${typeName}.${attr} repeats an enum value`);
    }
  }
  return freezeSchema(row.operations, row.attributes);
}

/**
 * Build the closed vocabulary a host's tenancy configuration uses.
 *
 * The table is validated and frozen once; every validation and access function
 * accepts the returned object. No host name, resource type or operation is
 * introduced by the primitive.
 */
export function defineTenancyVocabulary(input: TenancyVocabularyInput): TenancyVocabulary {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    refuse('E_VOCABULARY_INVALID', 'tenancy vocabulary input must be an object');
  }
  const raw = input.resourceTypes;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    refuse('E_VOCABULARY_INVALID', 'tenancy vocabulary resourceTypes must be an object');
  }
  const resourceTypes: Record<string, ResourceTypeSchema> = {};
  for (const [typeName, row] of Object.entries(raw)) {
    resourceTypes[typeName] = validateRow(typeName, row);
  }
  const operations: string[] = [];
  for (const [typeName, row] of Object.entries(resourceTypes)) {
    for (const verb of row.operations) operations.push(`${typeName}:${verb}`);
  }
  return Object.freeze({
    resourceTypes: Object.freeze(resourceTypes),
    operations: Object.freeze(operations),
  });
}

function schemaOf(vocabulary: TenancyVocabulary, type: string): ResourceTypeSchema | undefined {
  return (vocabulary.resourceTypes as Readonly<Record<string, ResourceTypeSchema>>)[type];
}

function domainOf(row: ResourceTypeSchema, attr: string): AttributeDomain | undefined {
  return row.attributes[attr] ?? SHARED_ATTRIBUTES[attr];
}

/**
 * Validate a resource record's attributes against the type's own schema plus
 * the two shared attributes. An unknown type is `E_RESOURCE_TYPE_UNKNOWN`, an
 * unknown attribute `E_ATTRIBUTE_UNKNOWN`, and an out-of-domain enum value
 * `E_ATTRIBUTE_ENUM`.
 */
export function validateResourceAttributesWith(
  vocabulary: TenancyVocabulary,
  type: string,
  attributes: Readonly<Record<string, unknown>> = {},
): void {
  const row = schemaOf(vocabulary, type);
  if (row === undefined) {
    refuse('E_RESOURCE_TYPE_UNKNOWN', `resource type ${type} is not in the standard table`);
  }
  for (const [attr, value] of Object.entries(attributes)) {
    const domain = domainOf(row, attr);
    if (domain === undefined) {
      refuse('E_ATTRIBUTE_UNKNOWN', `resource attribute ${attr}`);
    }
    if (Array.isArray(domain) && !domain.includes(value as string)) {
      refuse('E_ATTRIBUTE_ENUM', `${attr}=${String(value)} is outside its domain`);
    }
  }
}

/**
 * Validate a role definition's operation list against the derived operation
 * table. An unknown verb is refused when the role is defined, not at check
 * time, as `E_OPERATION_UNKNOWN`.
 */
export function validateRoleOperationsWith(vocabulary: TenancyVocabulary, operations: readonly string[]): void {
  for (const operation of operations) {
    if (!vocabulary.operations.includes(operation)) {
      refuse('E_OPERATION_UNKNOWN', `operation ${operation} is not in the standard operation table`);
    }
  }
}

const REF = /^(role|resource|context)\.[A-Za-z_][A-Za-z0-9_]*$/;

function checkRef(ref: unknown, row: ResourceTypeSchema): void {
  if (typeof ref !== 'string') {
    refuse('E_CONDITION_INVALID', `reference ${String(ref)} must be namespaced`);
  }
  if (!REF.test(ref)) {
    refuse('E_CONDITION_INVALID', `reference ${ref} must be namespaced`);
  }
  const parts = ref.split('.');
  const scope = parts[0]!;
  const attr = parts[1]!;
  if (scope === 'resource') {
    if (domainOf(row, attr) === undefined) {
      refuse('E_ATTRIBUTE_UNKNOWN', `resource attribute ${attr}`);
    }
    return;
  }
  if (scope === 'role' && ROLE_ATTRIBUTES[attr] === undefined) {
    refuse('E_ATTRIBUTE_UNKNOWN', `role attribute ${attr}`);
  }
}

function validateNode(condition: unknown, row: ResourceTypeSchema, depth: number, counter: { nodes: number }): void {
  counter.nodes += 1;
  if (counter.nodes > MAX_CONDITION_NODES) {
    refuse('E_CONDITION_INVALID', 'condition exceeds the node budget');
  }
  if (depth > MAX_CONDITION_DEPTH) {
    refuse('E_CONDITION_INVALID', 'condition exceeds the nesting budget');
  }
  if (condition === null || condition === undefined) return;
  if (typeof condition !== 'object' || Array.isArray(condition)) {
    refuse('E_CONDITION_INVALID', 'condition must be an object');
  }
  const entries = Object.entries(condition as Record<string, unknown>);
  if (entries.length !== 1) {
    refuse('E_CONDITION_INVALID', 'condition carries exactly one operator');
  }
  const operator = entries[0]![0];
  const argument = entries[0]![1];
  if (!CONDITION_OPERATORS.includes(operator as ConditionOperator)) {
    refuse('E_CONDITION_INVALID', `operator ${operator}`);
  }
  if (operator === 'all' || operator === 'any') {
    if (!Array.isArray(argument) || argument.length < 1 || argument.length > MAX_CONDITION_CHILDREN) {
      refuse('E_CONDITION_INVALID', `${operator} takes one to sixteen conditions`);
    }
    for (const child of argument) validateNode(child, row, depth + 1, counter);
    return;
  }
  if (operator === 'not') {
    validateNode(argument, row, depth + 1, counter);
    return;
  }
  if (operator === 'exists') {
    checkRef(argument, row);
    return;
  }
  if (!Array.isArray(argument) || argument.length !== 2) {
    refuse('E_CONDITION_INVALID', `${operator} takes [reference, value]`);
  }
  const [ref, value] = argument;
  checkRef(ref, row);
  if (
    (operator === 'in' || operator === 'nin') &&
    (!Array.isArray(value) || value.length < 1 || value.length > MAX_CONDITION_LIST)
  ) {
    refuse('E_CONDITION_INVALID', `${operator} takes a list of one to sixty-four scalars`);
  }
  if (['lt', 'lte', 'gt', 'gte'].includes(operator) && typeof value !== 'number') {
    refuse('E_CONDITION_INVALID', `${operator} takes a number`);
  }
  if (operator === 'prefix' && typeof value !== 'string') {
    refuse('E_CONDITION_INVALID', 'prefix takes a string');
  }
}

/**
 * Validate a condition against a resource type's schema. The language is
 * closed (thirteen operators, three reference namespaces), bounded (at most 64
 * nodes, nesting depth 8) and rejects an unknown resource or role attribute as
 * `E_ATTRIBUTE_UNKNOWN` and an unknown operator, shape or reference as
 * `E_CONDITION_INVALID`.
 */
export function validateConditionWith(
  vocabulary: TenancyVocabulary,
  condition: Condition | null | undefined,
  resourceType: string,
): void {
  const row = schemaOf(vocabulary, resourceType);
  if (row === undefined) {
    refuse('E_RESOURCE_TYPE_UNKNOWN', `resource type ${resourceType} is not in the standard table`);
  }
  validateNode(condition, row, 0, { nodes: 0 });
}

function readRef(ref: string, env: ConditionEnvironment): unknown {
  const parts = ref.split('.');
  const scope = parts[0]!;
  const attr = parts[1]!;
  const bag = scope === 'role' ? env.role : scope === 'resource' ? env.resource : env.context;
  if (bag === undefined) return undefined;
  return bag[attr];
}

/**
 * Closed, total, bounded condition evaluation: a missing attribute, a value of
 * the wrong type or a numeric comparison on a string all evaluate to false.
 */
export function evaluateCondition(condition: Condition | null | undefined, env: ConditionEnvironment): boolean {
  return evaluateConditionTree(
    condition,
    (value) => REF.test(value),
    (reference) => readRef(reference, env),
  );
}

function validateSelector(vocabulary: TenancyVocabulary, selector: BindingSelector): void {
  validateConditionWith(vocabulary, selector.resource ?? null, selector.type);
  validateConditionWith(vocabulary, selector.role ?? null, selector.type);
}

/**
 * Validate a binding record at definition time: its selector type is in the
 * vocabulary, its selector conditions and every mask `unless` condition are
 * valid for that type, and each mask names a non-empty property.
 */
export function validateBindingWith(vocabulary: TenancyVocabulary, binding: TenancyBinding): void {
  validateSelector(vocabulary, binding.selector);
  for (const mask of binding.mask ?? []) {
    if (typeof mask.property !== 'string' || mask.property.length === 0) {
      refuse('E_CONDITION_INVALID', 'mask property must be a non-empty string');
    }
    validateConditionWith(vocabulary, mask.unless ?? null, binding.selector.type);
  }
}

/**
 * Check a request against the bindings that apply to the role. Tenant state is
 * read on every call; deny wins over a matching allow (after the deny's own
 * conditions hold); the first matching allow carries the mask, whose
 * properties are reported under `checks.masked`.
 */
export function checkTenancyAccessWith(vocabulary: TenancyVocabulary, input: StandardCheckInput): StandardCheckResult {
  if (input.tenant.status !== 'active') {
    return { allowed: false, code: 'E_TENANT_SUSPENDED', checks: { masked: [] } };
  }
  if (input.role === null) {
    return { allowed: false, code: 'E_NOT_GRANTED', checks: { masked: [] } };
  }
  if (input.resource === null) {
    return { allowed: false, code: 'E_NOT_GRANTED', checks: { masked: [] } };
  }
  const role = input.role;
  const resource = input.resource;
  if (!role.operations.includes(input.operation)) {
    return { allowed: false, code: 'E_NOT_GRANTED', checks: { masked: [] } };
  }
  if (schemaOf(vocabulary, resource.type) === undefined) {
    // An unknown resource type has no bindings in this vocabulary; default deny.
    return { allowed: false, code: 'E_NOT_GRANTED', checks: { masked: [] } };
  }
  const env: ConditionEnvironment = {
    role: role.attributes,
    resource: resource.attributes,
    context: input.context ?? {},
  };
  let conditionFailed = false;
  let allow: TenancyBinding | null = null;
  for (const binding of input.bindings) {
    if (binding.selector.type !== resource.type) continue;
    if (!evaluateCondition(binding.selector.resource ?? null, env)) {
      conditionFailed = true;
      continue;
    }
    if (!evaluateCondition(binding.selector.role ?? null, env)) {
      conditionFailed = true;
      continue;
    }
    if (binding.effect === 'deny') {
      return { allowed: false, code: 'E_EXPLICIT_DENY', checks: { masked: [] } };
    }
    if (allow === null) allow = binding;
  }
  if (allow === null) {
    return {
      allowed: false,
      code: conditionFailed ? 'E_CONDITION_UNMET' : 'E_NOT_GRANTED',
      checks: { masked: [] },
    };
  }
  const masked: string[] = [];
  if (allow.mask !== undefined) {
    for (const mask of allow.mask) {
      if (!evaluateCondition(mask.unless ?? null, env)) masked.push(mask.property);
    }
  }
  return { allowed: true, checks: { masked } };
}
