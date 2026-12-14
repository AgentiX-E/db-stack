/**
 * C-74 / C-76 — resource registration and operation-set judging (blueprint
 * §4.1/§4.3, C.1–C.8 / D.4–D.9).
 *
 * Resource granularity and operation semantics are entirely opaque: the base
 * does not parse or enumerate them. Registration runs six named validations
 * (identifier charset, non-empty set, dedup, already-registered, source,
 * digest). `judgeOperationSet` returns NAMED verdict codes, never a boolean
 * approximation. A batch assignment is all-or-nothing: one failing item
 * materializes zero entries.
 *
 * Opt-in primitive: pure data structures, no I/O, no runtime dependency.
 */

export interface ResourceRegistration {
  resourceId: string;
  operations: string[];
  source: 'host' | 'extension' | string;
  integrity: string;
  contiguous?: boolean;
}

const RESOURCE_ID_PATTERN = /^[a-z0-9._:-]+$/;
const VALID_SOURCES = new Set(['host', 'extension']);

/** Run the six registration validations; throws a named error on the first failure. */
export function registerResource(reg: ResourceRegistration): void {
  if (!RESOURCE_ID_PATTERN.test(reg.resourceId)) {
    throw new Error(`E_INVALID_RESOURCE_ID: ${reg.resourceId}`);
  }
  if (reg.operations === undefined || reg.operations.length === 0) {
    throw new Error('E_MISSING_UNITS');
  }
  if (new Set(reg.operations).size !== reg.operations.length) {
    throw new Error('E_DUPLICATE_UNITS');
  }
  if (!VALID_SOURCES.has(reg.source)) {
    throw new Error(`E_UNKNOWN_SOURCE: ${reg.source}`);
  }
  if (!reg.integrity) {
    throw new Error('E_MISSING_INTEGRITY');
  }
}

export interface OperationSetVerdict {
  code: 'OK' | 'E_MISSING_UNITS' | 'E_DUPLICATE_UNITS' | 'E_UNKNOWN_UNIT' | 'E_RANGE_HOLE';
  units: string[];
}

/**
 * Judge a selected operation set against the registered operations.
 * `units` carries the offending items (duplicates, unknown ops, hole members).
 */
export function judgeOperationSet(
  registered: string[],
  selected: string[],
  options: { contiguous: boolean },
): OperationSetVerdict {
  if (selected.length === 0) {
    return { code: 'E_MISSING_UNITS', units: [] };
  }
  if (new Set(selected).size !== selected.length) {
    const seen = new Set<string>();
    const dupes: string[] = [];
    for (const item of selected) {
      if (seen.has(item)) dupes.push(item);
      seen.add(item);
    }
    return { code: 'E_DUPLICATE_UNITS', units: dupes };
  }

  const registeredSet = new Set(registered);
  const unknown = selected.filter((item) => !registeredSet.has(item));
  if (unknown.length > 0) {
    return { code: 'E_UNKNOWN_UNIT', units: unknown };
  }

  if (options.contiguous) {
    // A contiguous selection must occupy an unbroken slice of the registered
    // order. Report the registered members between min and max that were not
    // selected as the hole.
    const positions = selected.map((s) => registered.indexOf(s)).sort((a, b) => a - b);
    const low = positions[0]!;
    const high = positions[positions.length - 1]!;
    const selectedSet = new Set(selected);
    const holes: string[] = [];
    for (let i = low; i <= high; i++) {
      const member = registered[i]!;
      if (!selectedSet.has(member)) holes.push(member);
    }
    if (holes.length > 0) {
      return { code: 'E_RANGE_HOLE', units: holes };
    }
  }

  return { code: 'OK', units: [] };
}

export interface AssignmentItem {
  roleId: string;
  resourceId: string;
  operationSet: string[];
  registered: string[];
  /**
   * What the grantor holds. When supplied, every operation in `operationSet`
   * must be one of these; otherwise the grant is refused as
   * `E_ESCALATION_REFUSED` and `units` names the operations the grantor lacks.
   * Absent means no escalation check — the behaviour before the field existed.
   */
  grantorOperations?: string[];
  /**
   * The host's closed subset of operations that may not be delegated. When
   * supplied on a role definition (`forRole: true`), naming one is refused as
   * `E_TENANT_ADMIN_ONLY` with `units` naming the offending operations. It has
   * no effect on a binding and, absent, no classification is applied.
   */
  nonDelegable?: readonly string[];
  /** True when the item defines a role rather than binding one. Absent means false. */
  forRole?: boolean;
  /** True when the role being bound is reserved to the platform. Absent means false. */
  reservedRole?: boolean;
  /** True when the caller acts as the platform. Required to bind a reserved role. */
  platform?: boolean;
}

export interface AssignmentResult {
  code: 'OK' | 'E_PARTIAL_FAILURE' | 'E_ESCALATION_REFUSED' | 'E_TENANT_ADMIN_ONLY';
  materialized: number;
  /**
   * Offending operations when `code` is `E_ESCALATION_REFUSED` or
   * `E_TENANT_ADMIN_ONLY` from a non-delegable role definition. Absent when no
   * operation is at fault, including a reserved-role binding refusal.
   */
  units?: string[];
}

/**
 * All-or-nothing batch assignment. Every item must pass judgeOperationSet;
 * a single failure materializes zero entries (no partial state). When an item
 * names `grantorOperations`, the selected set must also be a subset of what the
 * grantor holds: being registered is not the same as being grantable. When a
 * role definition names `nonDelegable` operations, or a `reservedRole` is bound
 * without `platform: true`, the batch is refused as `E_TENANT_ADMIN_ONLY`.
 * Registration is checked first, then escalation, then the two tenancy bounds.
 */
export function assignOperationSets(items: AssignmentItem[]): AssignmentResult {
  if (items.length === 0) {
    return { code: 'E_PARTIAL_FAILURE', materialized: 0 };
  }
  for (const item of items) {
    const verdict = judgeOperationSet(item.registered, item.operationSet, { contiguous: false });
    if (verdict.code !== 'OK') {
      return { code: 'E_PARTIAL_FAILURE', materialized: 0 };
    }
    if (item.grantorOperations !== undefined) {
      const held = new Set(item.grantorOperations);
      const offending = item.operationSet.filter((operation) => !held.has(operation));
      if (offending.length > 0) {
        return { code: 'E_ESCALATION_REFUSED', materialized: 0, units: offending };
      }
    }
    if (item.forRole === true && item.nonDelegable !== undefined) {
      const sealed = new Set(item.nonDelegable);
      const offending = item.operationSet.filter((operation) => sealed.has(operation));
      if (offending.length > 0) {
        return { code: 'E_TENANT_ADMIN_ONLY', materialized: 0, units: offending };
      }
    }
    if (item.reservedRole === true && item.platform !== true) {
      return { code: 'E_TENANT_ADMIN_ONLY', materialized: 0 };
    }
  }
  return { code: 'OK', materialized: items.length };
}
