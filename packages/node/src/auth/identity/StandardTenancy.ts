/**
 * C-85 — the standard resource-type table, the closed condition language and
 * binding masks (issue #17).
 *
 * NovaDB's tenancy model keeps one definition of the standard resource types
 * across every tenant. The third projection (ontology) and the unified AI
 * extension add five rows to that table and one optional `mask[]` field to a
 * binding. The rows carry verbs; the namespaced operation table is derived from
 * them so a role definition cannot name a verb the table does not define.
 *
 * A binding's selector and its optional mask `unless` conditions use the same
 * closed, total, bounded condition language. Masked properties are reported in
 * the check result under `checks.masked`, never silently dropped; a missing
 * reference evaluates false, so a mask stays on (fail-closed). Deny wins over a
 * matching allow, and tenant state is read at check time.
 *
 * Opt-in primitive: pure data and functions, no I/O, no runtime dependency.
 */

export type AttributeDomain = 'string' | 'boolean' | readonly string[];

export interface ResourceTypeSchema {
  /** Verbs declared for the type; namespaced operations are derived from them. */
  readonly operations: readonly string[];
  readonly attributes: Readonly<Record<string, AttributeDomain>>;
}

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

export type ConditionOperator =
  'eq' | 'ne' | 'in' | 'nin' | 'exists' | 'prefix' | 'lt' | 'lte' | 'gt' | 'gte' | 'all' | 'any' | 'not';

export type Condition = Readonly<Record<string, unknown>>;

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
  | 'E_CONDITION_INVALID';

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

function schema(verbs: readonly string[], attributes: Readonly<Record<string, AttributeDomain>>): ResourceTypeSchema {
  return Object.freeze({
    operations: Object.freeze([...verbs]),
    attributes: Object.freeze({ ...attributes }),
  });
}

/**
 * Standard resource types. The first block is the base tenancy table; the
 * second block is what the third projection and the unified AI extension add to
 * the same table — same shape, same shared attributes, same validation.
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
  // The virtualization extension's two tenant-scoped resources (issue #20):
  // a federated catalog and a data-source connector registered for it. `read`
  // and `query` are distinct verbs on purpose so metadata discovery can be
  // granted without row access.
  'novadb.virtualization.catalog': schema(['read', 'query'], {
    catalog: 'string' as const,
    kind: 'string' as const,
    workspace: 'string' as const,
  }),
  'novadb.virtualization.connector': schema(['read', 'configure', 'invoke'], {
    catalog: 'string' as const,
    kind: 'string' as const,
  }),
});

function deriveOperations(): readonly string[] {
  const operations: string[] = [];
  for (const [type, row] of Object.entries(STANDARD_RESOURCE_TYPES)) {
    for (const verb of row.operations) operations.push(`${type}:${verb}`);
  }
  return Object.freeze(operations);
}

/** The standard operation table, namespaced and derived from the type table. */
export const STANDARD_OPERATIONS: readonly string[] = deriveOperations();

export const CONDITION_OPERATORS: readonly ConditionOperator[] = Object.freeze([
  'eq',
  'ne',
  'in',
  'nin',
  'exists',
  'prefix',
  'lt',
  'lte',
  'gt',
  'gte',
  'all',
  'any',
  'not',
]);

const MAX_NODES = 64;
const MAX_DEPTH = 8;
const MAX_CHILDREN = 16;
const MAX_LIST = 64;
const REF = /^(role|resource|context)\.[A-Za-z_][A-Za-z0-9_]*$/;
const LIST_OPERATORS = new Set<string>(['in', 'nin']);
const COMPARISON_OPERATORS = new Set<string>(['lt', 'lte', 'gt', 'gte']);

function schemaOf(type: string): ResourceTypeSchema | undefined {
  return (STANDARD_RESOURCE_TYPES as Readonly<Record<string, ResourceTypeSchema>>)[type];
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
export function validateResourceAttributes(type: string, attributes: Readonly<Record<string, unknown>> = {}): void {
  const row = schemaOf(type);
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
export function validateRoleOperations(operations: readonly string[]): void {
  for (const operation of operations) {
    if (!STANDARD_OPERATIONS.includes(operation)) {
      refuse('E_OPERATION_UNKNOWN', `operation ${operation} is not in the standard operation table`);
    }
  }
}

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
  if (counter.nodes > MAX_NODES) {
    refuse('E_CONDITION_INVALID', 'condition exceeds the node budget');
  }
  if (depth > MAX_DEPTH) {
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
    if (!Array.isArray(argument) || argument.length < 1 || argument.length > MAX_CHILDREN) {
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
  if (LIST_OPERATORS.has(operator) && (!Array.isArray(value) || value.length < 1 || value.length > MAX_LIST)) {
    refuse('E_CONDITION_INVALID', `${operator} takes a list of one to sixty-four scalars`);
  }
  if (COMPARISON_OPERATORS.has(operator) && typeof value !== 'number') {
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
export function validateCondition(condition: Condition | null | undefined, resourceType: string): void {
  const row = schemaOf(resourceType);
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
  if (condition === null || condition === undefined) return true;
  const operator = Object.keys(condition)[0] ?? '';
  const argument = condition[operator];
  const scalar = (operand: unknown): unknown =>
    typeof operand === 'string' && REF.test(operand) ? readRef(operand, env) : operand;
  switch (operator) {
    case 'all':
      return (argument as Condition[]).every((child) => evaluateCondition(child, env));
    case 'any':
      return (argument as Condition[]).some((child) => evaluateCondition(child, env));
    case 'not':
      return !evaluateCondition(argument as Condition, env);
    case 'exists':
      return readRef(argument as string, env) !== undefined;
    case 'eq': {
      const [ref, value] = argument as [string, unknown];
      return readRef(ref, env) === scalar(value);
    }
    case 'ne': {
      const [ref, value] = argument as [string, unknown];
      const actual = readRef(ref, env);
      return actual !== undefined && actual !== scalar(value);
    }
    case 'in': {
      const [ref, list] = argument as [string, unknown[]];
      const actual = readRef(ref, env);
      return actual !== undefined && list.includes(scalar(actual));
    }
    case 'nin': {
      const [ref, list] = argument as [string, unknown[]];
      const actual = readRef(ref, env);
      return actual !== undefined && !list.includes(actual);
    }
    case 'prefix': {
      const [ref, prefix] = argument as [string, string];
      const actual = readRef(ref, env);
      return typeof actual === 'string' && actual.startsWith(prefix);
    }
    case 'lt':
    case 'lte':
    case 'gt':
    case 'gte': {
      const [ref, rawRight] = argument as [string, unknown];
      const left = readRef(ref, env);
      const right = scalar(rawRight);
      if (typeof left !== 'number' || typeof right !== 'number') return false;
      if (operator === 'lt') return left < right;
      if (operator === 'lte') return left <= right;
      if (operator === 'gt') return left > right;
      return left >= right;
    }
    default:
      return false;
  }
}

function validateSelector(selector: BindingSelector): void {
  // Both calls validate the selector type first, so one check here would be a
  // second answer to the same question. Keeping one owner of the refusal is what
  // makes `E_RESOURCE_TYPE_UNKNOWN` name its type in one place.
  validateCondition(selector.resource ?? null, selector.type);
  validateCondition(selector.role ?? null, selector.type);
}

/**
 * Validate a binding record at definition time: its selector type is in the
 * standard table, its selector conditions and every mask `unless` condition are
 * valid for that type, and each mask names a non-empty property.
 */
export function validateBinding(binding: TenancyBinding): void {
  validateSelector(binding.selector);
  for (const mask of binding.mask ?? []) {
    if (typeof mask.property !== 'string' || mask.property.length === 0) {
      refuse('E_CONDITION_INVALID', 'mask property must be a non-empty string');
    }
    validateCondition(mask.unless ?? null, binding.selector.type);
  }
}

/**
 * Check a request against the bindings that apply to the role. Tenant state is
 * read on every call; deny wins over a matching allow (after the deny's own
 * conditions hold); the first matching allow carries the mask, whose
 * properties are reported under `checks.masked`.
 */
export function checkTenancyAccess(input: StandardCheckInput): StandardCheckResult {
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
