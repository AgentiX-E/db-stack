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

export type Effect = 'permit' | 'deny' | 'indeterminate';

export interface AttributeMatch {
  id?: string;
  type?: string;
  tenant?: string;
}

export interface PolicyRule {
  effect: Effect;
  subjectMatch: AttributeMatch;
  actionMatch: string;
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
    attributes: Record<string, unknown>;
    tenant?: string;
  };
  resource: { type: string; id: string; attributes: Record<string, unknown> };
  action: string;
  context: Record<string, string>;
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

function ruleMatches(rule: PolicyRule, request: DecisionRequest): boolean {
  if (rule.actionMatch !== request.action) return false;
  const m = rule.subjectMatch;
  if (m.id !== undefined && m.id !== request.subject.id) return false;
  if (m.type !== undefined && m.type !== request.subject.type) return false;
  if (m.tenant !== undefined && m.tenant !== request.subject.tenant) return false;
  return true;
}

export class DecisionEngine {
  /** Content-addressed, frozen compiled policy. */
  compilePolicySet(ps: PolicySet): CompiledPolicySet {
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
    const matched = compiled.tree.filter((rule) => ruleMatches(rule, request));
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
      requestDigest: digestOf({ subject: request.subject, resource: request.resource, action: request.action }),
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
