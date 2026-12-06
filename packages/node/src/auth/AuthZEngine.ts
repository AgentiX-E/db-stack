export interface AuthZPrincipal {
  id: string;
  roles: string[];
}

export interface AuthZResource {
  kind: string;
  id: string;
  attributes?: Record<string, string>;
}

export type AuthZDecision = 'allow' | 'deny';

export interface AuthZRule {
  role: string;
  action: string;
  resourceKind: string;
  decision: AuthZDecision;
  requiresContext?: string[];
}

export interface IAuthZRuleSource {
  rules(principal: AuthZPrincipal, action: string, resource: AuthZResource): AuthZRule[] | undefined;
}

export interface IAuthZContextSource {
  get(key: string): string | undefined;
}

export interface AuthZVerdict {
  allowed: boolean;
  reason: 'E_NO_IDENTITY' | 'E_CONTEXT_MISSING' | 'E_POLICY_DENY' | 'E_NO_POLICY' | 'E_EMPTY_ROLE' | 'ALLOWED';
  matchedRule?: AuthZRule;
}

/**
 * Pure, opt-in authorization decision engine. It performs no I/O and owns no
 * state beyond the host-injected callback ports; all facts arrive through them.
 */
export class AuthZEngine {
  constructor(
    private readonly rules?: IAuthZRuleSource,
    private readonly context?: IAuthZContextSource,
  ) {}

  evaluate(principal: AuthZPrincipal, action: string, resource: AuthZResource): AuthZVerdict {
    if (!principal || !principal.id) {
      return { allowed: false, reason: 'E_NO_IDENTITY' };
    }
    if (!principal.roles || principal.roles.length === 0) {
      return { allowed: false, reason: 'E_EMPTY_ROLE' };
    }
    if (!this.rules) {
      return { allowed: false, reason: 'E_NO_POLICY' };
    }

    const candidates = this.rules.rules(principal, action, resource);
    if (!candidates) {
      return { allowed: false, reason: 'E_NO_POLICY' };
    }

    const matching = candidates.filter(
      (rule) => principal.roles.includes(rule.role) && rule.action === action && rule.resourceKind === resource.kind,
    );

    if (matching.some((rule) => rule.decision === 'deny')) {
      return { allowed: false, reason: 'E_POLICY_DENY' };
    }

    const eligible = matching.find((rule) => this.contextSatisfied(rule));
    if (!eligible) {
      return matching.length > 0
        ? { allowed: false, reason: 'E_CONTEXT_MISSING' }
        : { allowed: false, reason: 'E_NO_POLICY' };
    }

    return { allowed: true, reason: 'ALLOWED', matchedRule: eligible };
  }

  private contextSatisfied(rule: AuthZRule): boolean {
    const keys = rule.requiresContext;
    if (!keys || keys.length === 0) {
      return true;
    }
    if (!this.context) {
      return false;
    }
    return keys.every((key) => {
      const value = this.context!.get(key);
      return value !== undefined && value !== '';
    });
  }
}
