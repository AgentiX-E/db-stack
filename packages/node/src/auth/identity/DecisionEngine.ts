/**
 * C-73 / C-81 — universal decision engine and capability bits (blueprint §4.6,
 * H.14/H.15).
 *
 * Requests carry opaque subject/resource/action/context; nothing is enumerated
 * or coupled to a database. A compiled policy set yields a decision with an
 * obligation set and a content digest. The PEP fails closed for Indeterminate;
 * a decision plan is frozen and carries NO host handle (no SQL, driver or
 * connection); a declared-but-unavailable capability is named via
 * E_CAPABILITY_GAP, never silently degraded.
 *
 * Opt-in primitive: host-injected, zero runtime dependency, no I/O.
 */

import { createHash } from 'node:crypto';

import {
  CONDITION_OPERATORS,
  MAX_CONDITION_CHILDREN,
  MAX_CONDITION_DEPTH,
  MAX_CONDITION_LIST,
  MAX_CONDITION_NODES,
  evaluateConditionTree,
  type Condition,
} from './ConditionLanguage.js';

export type Effect = 'permit' | 'deny' | 'indeterminate';

export interface AttributeMatch {
  id?: string;
  type?: string;
  tenant?: string;
}

/** Named refusals raised when a policy rule's subject condition is compiled. */
export type DecisionConditionErrorCode =
  | 'E_CONDITION_OPERATOR_UNKNOWN'
  | 'E_CONDITION_REFERENCE_UNKNOWN'
  | 'E_CONDITION_SHAPE_INVALID'
  | 'E_CONDITION_BUDGET'
  | 'E_CONDITION_DEPTH';

export class DecisionConditionError extends Error {
  readonly code: DecisionConditionErrorCode;
  readonly detail: string;

  constructor(code: DecisionConditionErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'DecisionConditionError';
    this.code = code;
    this.detail = detail;
  }
}

export interface PolicyRule {
  effect: Effect;
  subjectMatch: AttributeMatch;
  actionMatch: string;
  /**
   * Optional condition over the request subject and context, evaluated with the
   * closed language shared with the tenancy bindings (thirteen operators, node
   * budget 64, depth 8). References are `subject.<claim>`, `subject.groups`,
   * `subject.roles`, `subject.tenant` and `context.<key>`. A rule without a
   * condition matches exactly as before.
   */
  subjectCondition?: Condition;
}

export interface PolicySet {
  id: string;
  rules: PolicyRule[];
}

export interface CompiledPolicySet {
  id: string;
  tree: ReadonlyArray<PolicyRule>;
  algos: readonly string[];
}

export interface DecisionRequest {
  subject: {
    type: string;
    id: string;
    groups: string[];
    /** Optional top-level roles list; a projected subject supplies it. */
    roles?: string[];
    attributes: Record<string, unknown>;
    tenant?: string;
  };
  resource: { type: string; id: string; attributes: Record<string, unknown> };
  action: string;
  context: Record<string, unknown>;
}

export interface Decision {
  decision: Effect;
  obligations: readonly string[];
  advice: readonly string[];
  policyId: string;
  requestDigest: string;
}

export interface PepVerdict {
  allow: boolean;
  reason?: 'E_INDETERMINATE_DENY' | 'E_POLICY_DENY' | 'E_NO_POLICY';
  missing: readonly string[];
}

/** The eight capability bits a host may declare (C-73 / H.14). */
export const HOST_CAPABILITIES = [
  'read',
  'write',
  'traverse',
  'validate',
  'mask',
  'obligation',
  'revealIf',
  'budget',
] as const;

export type HostCapability = (typeof HOST_CAPABILITIES)[number];

export interface DecisionPlan {
  readonly decision: Effect;
  readonly digest: string;
  readonly obligations: readonly string[];
  readonly policyId: string;
  readonly mask?: readonly string[];
}

export interface PlanOptions {
  requiredCapabilities: HostCapability[];
  available: HostCapability[];
}

function digestOf(value: unknown): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
}

const SUBJECT_REF = /^subject\.[A-Za-z_][A-Za-z0-9_]*$/;
const CONTEXT_REF = /^context\.[A-Za-z_][A-Za-z0-9_]*$/;

function isSubjectReference(value: string): boolean {
  return SUBJECT_REF.test(value) || CONTEXT_REF.test(value);
}

function resolveReference(reference: string, request: DecisionRequest): unknown {
  const dot = reference.indexOf('.');
  const scope = reference.slice(0, dot);
  const key = reference.slice(dot + 1);
  if (scope === 'context') return request.context[key];
  if (key === 'groups') return request.subject.groups;
  if (key === 'roles') return request.subject.roles ?? request.subject.attributes['roles'];
  if (key === 'tenant') return request.subject.tenant;
  return request.subject.attributes[key];
}

function isJsonLiteral(value: unknown): boolean {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    Array.isArray(value) ||
    (typeof value === 'object' && value !== null)
  );
}

function isScalarLiteral(value: unknown): boolean {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function refuseCondition(code: DecisionConditionErrorCode, detail: string): never {
  throw new DecisionConditionError(code, detail);
}

function validateConditionNode(condition: unknown, depth: number, counter: { nodes: number }): void {
  counter.nodes += 1;
  if (counter.nodes > MAX_CONDITION_NODES) {
    refuseCondition('E_CONDITION_BUDGET', `subject condition exceeds the node budget of ${MAX_CONDITION_NODES}`);
  }
  if (depth > MAX_CONDITION_DEPTH) {
    refuseCondition('E_CONDITION_DEPTH', `subject condition exceeds the nesting depth of ${MAX_CONDITION_DEPTH}`);
  }
  if (condition === null || condition === undefined) {
    refuseCondition('E_CONDITION_SHAPE_INVALID', 'subject condition node must be an object');
  }
  if (typeof condition !== 'object' || Array.isArray(condition)) {
    refuseCondition('E_CONDITION_SHAPE_INVALID', 'subject condition node must be an object');
  }
  const entries = Object.entries(condition as Record<string, unknown>);
  if (entries.length !== 1) {
    refuseCondition('E_CONDITION_SHAPE_INVALID', 'subject condition node carries exactly one operator');
  }
  const operator = entries[0]![0];
  const argument = entries[0]![1];
  if (!CONDITION_OPERATORS.includes(operator as (typeof CONDITION_OPERATORS)[number])) {
    refuseCondition('E_CONDITION_OPERATOR_UNKNOWN', `unknown subject condition operator ${operator}`);
  }
  if (operator === 'all' || operator === 'any') {
    if (!Array.isArray(argument) || argument.length < 1 || argument.length > MAX_CONDITION_CHILDREN) {
      refuseCondition('E_CONDITION_SHAPE_INVALID', `${operator} takes one to ${MAX_CONDITION_CHILDREN} conditions`);
    }
    for (const child of argument) validateConditionNode(child, depth + 1, counter);
    return;
  }
  if (operator === 'not') {
    validateConditionNode(argument, depth + 1, counter);
    return;
  }
  if (operator === 'exists') {
    if (typeof argument !== 'string') {
      refuseCondition('E_CONDITION_SHAPE_INVALID', 'exists takes a reference');
    }
    if (!isSubjectReference(argument)) {
      refuseCondition('E_CONDITION_REFERENCE_UNKNOWN', `unknown subject condition reference ${argument}`);
    }
    return;
  }
  if (!Array.isArray(argument) || argument.length !== 2) {
    refuseCondition('E_CONDITION_SHAPE_INVALID', `${operator} takes [reference, value]`);
  }
  const [reference, value] = argument;
  if (typeof reference !== 'string') {
    refuseCondition('E_CONDITION_SHAPE_INVALID', `${operator} takes a reference as its first operand`);
  }
  if (!isSubjectReference(reference)) {
    refuseCondition('E_CONDITION_REFERENCE_UNKNOWN', `unknown subject condition reference ${reference}`);
  }
  if (operator === 'in' || operator === 'nin') {
    if (
      !Array.isArray(value) ||
      value.length < 1 ||
      value.length > MAX_CONDITION_LIST ||
      !value.every((entry) => isScalarLiteral(entry))
    ) {
      refuseCondition(
        'E_CONDITION_SHAPE_INVALID',
        `${operator} takes a list of one to ${MAX_CONDITION_LIST} scalar values`,
      );
    }
    return;
  }
  if (operator === 'lt' || operator === 'lte' || operator === 'gt' || operator === 'gte') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      refuseCondition('E_CONDITION_SHAPE_INVALID', `${operator} takes a finite number`);
    }
    return;
  }
  if (operator === 'prefix') {
    if (typeof value !== 'string') {
      refuseCondition('E_CONDITION_SHAPE_INVALID', 'prefix takes a string');
    }
    return;
  }
  if (!isJsonLiteral(value)) {
    refuseCondition('E_CONDITION_SHAPE_INVALID', `${operator} takes a JSON value`);
  }
}

/**
 * Validate one subject condition. Closed (thirteen operators, two reference
 * roots), bounded (64 nodes, depth 8, 16 children, 64 list values) and total:
 * every malformed shape raises a named refusal at compile time.
 */
export function validateSubjectCondition(condition: Condition | null | undefined): void {
  if (condition === null || condition === undefined) return;
  validateConditionNode(condition, 0, { nodes: 0 });
}

function subjectConditionHolds(condition: Condition, request: DecisionRequest): boolean {
  return evaluateConditionTree(condition, isSubjectReference, (reference) => resolveReference(reference, request));
}

function ruleMatches(rule: PolicyRule, request: DecisionRequest): boolean {
  if (rule.actionMatch !== request.action) return false;
  const m = rule.subjectMatch;
  if (m.id !== undefined && m.id !== request.subject.id) return false;
  if (m.type !== undefined && m.type !== request.subject.type) return false;
  if (m.tenant !== undefined && m.tenant !== request.subject.tenant) return false;
  return true;
}

export class DecisionEngine {
  /** Content-addressed, frozen compiled policy. Each rule's condition is validated once. */
  compilePolicySet(ps: PolicySet): CompiledPolicySet {
    for (const rule of ps.rules) validateSubjectCondition(rule.subjectCondition);
    const compiled: CompiledPolicySet = {
      id: ps.id,
      tree: Object.freeze([...ps.rules]),
      // XACML 3.0 combining algorithms (listed, not enumerated against a DB).
      algos: Object.freeze([
        'deny-overrides',
        'permit-overrides',
        'first-applicable',
        'only-one-applicable',
        'ordered-deny-overrides',
        'ordered-permit-overrides',
        'deny-unless-permit',
        'permit-unless-deny',
        'ordered-indeterminate-deny',
        'ordered-indeterminate-permit',
      ]),
    };
    return Object.freeze(compiled);
  }

  /** Evaluate a request against a compiled policy with deny-overrides. */
  evaluate(request: DecisionRequest, compiled: CompiledPolicySet): Decision {
    const conditions: string[] = [];
    const matched: PolicyRule[] = [];
    for (const rule of compiled.tree) {
      const conditionResult =
        rule.subjectCondition === undefined
          ? 'none'
          : subjectConditionHolds(rule.subjectCondition, request)
            ? 'true'
            : 'false';
      conditions.push(conditionResult);
      if (conditionResult !== 'false' && ruleMatches(rule, request)) matched.push(rule);
    }
    let effect: Effect = 'deny'; // default-deny when no rule matches
    if (matched.length > 0) {
      if (matched.some((r) => r.effect === 'deny')) effect = 'deny';
      else if (matched.some((r) => r.effect === 'indeterminate')) effect = 'indeterminate';
      else if (matched.some((r) => r.effect === 'permit')) effect = 'permit';
    }
    return {
      decision: effect,
      obligations: Object.freeze([] as string[]),
      advice: Object.freeze([] as string[]),
      policyId: compiled.id,
      requestDigest: digestOf({
        subject: request.subject,
        resource: request.resource,
        action: request.action,
        context: request.context,
        conditions,
      }),
    };
  }

  /** PEP: Indeterminate and deny always fail closed. */
  pepEnforce(decision: Effect, _fulfilled: Record<string, string> = {}): PepVerdict {
    if (decision === 'indeterminate') {
      return { allow: false, reason: 'E_INDETERMINATE_DENY', missing: Object.freeze([] as string[]) };
    }
    if (decision === 'deny') {
      return { allow: false, reason: 'E_POLICY_DENY', missing: Object.freeze([] as string[]) };
    }
    return { allow: true, missing: Object.freeze([] as string[]) };
  }

  /**
   * Compile a frozen plan with no host handles. A required capability that the
   * host did not declare is named, never silently degraded.
   */
  compileDecisionPlan(decision: Decision, options?: PlanOptions): DecisionPlan {
    if (options) {
      const available = new Set(options.available);
      const gap = options.requiredCapabilities.find((c) => !available.has(c));
      if (gap !== undefined) {
        throw new Error(`E_CAPABILITY_GAP: ${gap}`);
      }
    }
    const plan: DecisionPlan = {
      decision: decision.decision,
      digest: decision.requestDigest,
      obligations: Object.freeze([...decision.obligations]),
      policyId: decision.policyId,
    };
    return Object.freeze(plan);
  }
}
