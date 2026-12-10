/**
 * The contract catalog — what exists, who declared it, and who implements it.
 *
 * The adjudicator answers "which implementation serves this name *now*". That answer
 * is worth nothing to an operator who cannot also ask the questions around it: which
 * contracts does this deployment know about, which package declared each one, and
 * which registered implementations claim to serve it. Those questions used to have no
 * home, which is why `/control/contracts` could not exist and why a deployment could
 * only be understood by reading four `package.json` files on a disk nobody had.
 *
 * Three properties are deliberate:
 *
 *   - **No clock.** Entries carry an ordinal assigned by the catalog, not a timestamp.
 *     A catalog that stamped `Date.now()` would produce different bytes on two hosts
 *     for the same deployment, and the one thing a cross-host comparison must not have
 *     is a field that always differs.
 *   - **A conflict is a row, not an exception.** Two packages declaring one id at two
 *     versions is a fact about a deployment, and the catalog records it as a warning
 *     naming both, rather than throwing at the first declaration and hiding the second.
 *   - **An implementation without a declaration is visible.** A registration claiming
 *     `db-node.host` in a process where nobody declared it is the single most useful row
 *     this table can print, so it is listed with its declaration fields null rather than
 *     dropped for lacking a parent.
 *
 * Identity comparison is delegated to `contractIdentity` in the adjudicator for the
 * same reason the comparison itself lives there: rule 13 refuses a second owner.
 *
 * @module @agentix-e/db-node/contract
 */

import type { ContractDecl } from '@agentix-e/db-specs';

import { contractIdentity } from './adjudicator.js';

/** Where a declaration's bytes were read from. */
export interface ContractSource {
  /** The package that carries the block, e.g. `@agentix-e/db-cluster`. */
  readonly packageName: string;
  /** The manifest the bytes came out of, or `null` when it was supplied by a caller. */
  readonly manifestPath: string | null;
}

/** One implementation bound to a contract, as the catalog reports it. */
export interface ImplementationRecord {
  /** The interface token it was registered under, e.g. `health.probe`. */
  readonly token: string;
  /** Its stable name within that token. */
  readonly implId: string;
  /** The contract version it implements. */
  readonly contractVersion: string;
  /** The engine family it belongs to, when the host said. */
  readonly engineType: string | null;
  /** The priority it was actually given, after the host's ceiling. */
  readonly effectivePriority: number;
  /** `host-policy`, `config` or `declared-clamped`. */
  readonly prioritySource: string;
  /** Whether `get()` would return this one. */
  readonly selected: boolean;
}

/**
 * One contract, as the catalog holds it.
 *
 * The declaration fields are `null` when only an implementation names the id: the row
 * still exists, and the absence is the finding rather than a reason to hide the row.
 */
export interface ContractEntry {
  readonly contractId: string;
  readonly contractVersion: string | null;
  readonly compatibilityLevel: string | null;
  readonly scope: string | null;
  readonly ownedBy: string | null;
  /** Every package that declared this id, in the order they were recorded. */
  readonly declaredBy: readonly string[];
  readonly sources: readonly ContractSource[];
  /** 1-based, assigned by the catalog; a stable ordering for a reader. */
  readonly ordinal: number;
  readonly implementations: readonly ImplementationRecord[];
}

/** A verdict about one extension, recorded when the host loaded or refused it. */
export interface ExtensionRecord {
  readonly extensionId: string;
  readonly version: string;
  readonly contractId: string | null;
  readonly contractVersion: string | null;
  /** `accepted` or `refused`; there is no third state, because a load has two ends. */
  readonly verdict: 'accepted' | 'refused';
  /** The stable code the refusal carried, or `null` when it was accepted. */
  readonly reason: string | null;
}

/** Something an operator has to act on, and the row that says so. */
export interface ContractWarning {
  readonly code: string;
  readonly subject: string;
  readonly detail: string;
}

/** The outcome of a declaration, so a caller can tell a repeat from a conflict. */
export type DeclarationOutcome = 'declared' | 'already-declared' | 'conflict';

interface DeclaredState {
  /** The identity string; only a second declaration with the same identity is a repeat. */
  readonly identity: string;
  readonly decl: ContractDecl;
  readonly sources: ContractSource[];
  readonly declaredBy: string[];
}

/**
 * The catalog of declarations, implementations and extension verdicts.
 *
 * Insertion-ordered throughout: a reader comparing two catalogues compares them in
 * the order the deployment declared things, which is stable because nothing here
 * sorts by a value the caller does not control.
 */
export class ContractCatalog {
  private readonly declared = new Map<string, DeclaredState>();

  private readonly implementations = new Map<string, ImplementationRecord[]>();

  private readonly extensions = new Map<string, ExtensionRecord>();

  private readonly warnings: ContractWarning[] = [];

  /** First-seen order of contract ids, whichever of the two maps introduced it. */
  private readonly order: string[] = [];

  private readonly ordinals = new Map<string, number>();

  /**
   * Record one declaration.
   *
   * The first declaration of an id creates the entry. A second declaration with the
   * same identity adds a source and reports `already-declared`: two packages agreeing
   * is not an event. A second with a *different* identity is a conflict, recorded as a
   * warning that names both — a deployment that cannot decide which contract it is
   * running should be told that once, in a place a reader finds it, rather than have
   * one declaration silently win.
   */
  declare(decl: ContractDecl, source: ContractSource): DeclarationOutcome {
    this.touch(decl.contractId);
    const identity = contractIdentity(decl);
    const existing = this.declared.get(decl.contractId);

    if (existing === undefined) {
      this.declared.set(decl.contractId, {
        identity,
        decl,
        sources: [source],
        declaredBy: [source.packageName],
      });
      return 'declared';
    }

    if (existing.identity === identity) {
      if (!existing.declaredBy.includes(source.packageName)) {
        existing.declaredBy.push(source.packageName);
        existing.sources.push(source);
      }
      return 'already-declared';
    }

    this.warnings.push({
      code: 'E_CONTRACT_DECLARATION_CONFLICT',
      subject: decl.contractId,
      detail:
        `${source.packageName} declares ${decl.contractId} as ${decl.contractVersion} ` +
        `(${decl.compatibilityLevel}, ${decl.scope}), while ${existing.declaredBy.join(', ')} ` +
        `declared it as ${existing.decl.contractVersion} — one id cannot be two contracts`,
    });
    return 'conflict';
  }

  /**
   * Bind one implementation to a contract id.
   *
   * Upsert, keyed by token and id: a registry publishes the same implementation on
   * every lookup, and a catalog that appended would grow a row per request until the
   * page describing a deployment was a page describing its traffic. Unknown contract
   * ids are recorded too — an implementation claiming a contract nobody declared is
   * exactly the row an operator needs to see.
   */
  implement(contractId: string, record: ImplementationRecord): void {
    this.touch(contractId);
    const rows = this.implementations.get(contractId) ?? [];
    const index = rows.findIndex((row) => row.token === record.token && row.implId === record.implId);
    this.implementations.set(
      contractId,
      index === -1 ? [...rows, record] : rows.map((row, position) => (position === index ? record : row)),
    );
  }

  /** Record an extension's verdict, replacing any earlier verdict for the same id. */
  recordExtension(record: ExtensionRecord): void {
    this.extensions.set(record.extensionId, record);
  }

  /** Every contract this deployment has seen, in the order it was first seen. */
  list(): readonly ContractEntry[] {
    return this.order.map((contractId) => this.entryOf(contractId));
  }

  /** One contract, or `null` when neither a declaration nor an implementation names it. */
  describe(contractId: string): ContractEntry | null {
    if (!this.ordinals.has(contractId)) return null;
    return this.entryOf(contractId);
  }

  /** Every extension the host has loaded or refused, in load order. */
  loadedExtensions(): readonly ExtensionRecord[] {
    return [...this.extensions.values()];
  }

  /** Every warning the catalog has accumulated, oldest first. */
  contractWarnings(): readonly ContractWarning[] {
    return [...this.warnings];
  }

  /** How many contracts, extensions and warnings are held. */
  get size(): { readonly contracts: number; readonly extensions: number; readonly warnings: number } {
    return {
      contracts: this.order.length,
      extensions: this.extensions.size,
      warnings: this.warnings.length,
    };
  }

  /** Drop everything. Used by a host that re-boots its module graph in place. */
  clear(): void {
    this.declared.clear();
    this.implementations.clear();
    this.extensions.clear();
    this.warnings.length = 0;
    this.order.length = 0;
    this.ordinals.clear();
  }

  /** Give a contract id an ordinal the first time it is seen. */
  private touch(contractId: string): void {
    if (this.ordinals.has(contractId)) return;
    this.order.push(contractId);
    this.ordinals.set(contractId, this.order.length);
  }

  private entryOf(contractId: string): ContractEntry {
    const state = this.declared.get(contractId);
    return {
      contractId,
      contractVersion: state?.decl.contractVersion ?? null,
      compatibilityLevel: state?.decl.compatibilityLevel ?? null,
      scope: state?.decl.scope ?? null,
      ownedBy: state?.decl.ownedBy ?? null,
      declaredBy: state === undefined ? [] : [...state.declaredBy],
      sources: state === undefined ? [] : [...state.sources],
      ordinal: this.ordinals.get(contractId) ?? 0,
      implementations: this.implementations.get(contractId) ?? [],
    };
  }
}
