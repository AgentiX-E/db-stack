/**
 * C-77 — SuperAdmin-only gate (blueprint §4.2/§4.4, E_SUPERADMIN_REQUIRED).
 *
 * Protected control operations (role definition, endpoint administration,
 * etc.) are allowed only for a principal materialized in the consensus-log
 * principal set. The gate consults the log projection via the injected
 * `isSuperAdmin` view — never a token claim and never the startup config.
 * Host-injected, opt-in, no I/O.
 */

/** Minimal view over the log-materialized principal set. */
export interface IPrincipalProjection {
  isSuperAdmin(principalId: string): boolean;
}

export interface GateVerdict {
  allowed: boolean;
  reason?: 'E_SUPERADMIN_REQUIRED';
  operation: string;
}

export class SuperAdminGate {
  constructor(private readonly principals: IPrincipalProjection) {}

  requireSuperAdmin(principalId: string, operation: string): GateVerdict {
    if (!this.principals.isSuperAdmin(principalId)) {
      return { allowed: false, reason: 'E_SUPERADMIN_REQUIRED', operation };
    }
    return { allowed: true, operation };
  }
}
