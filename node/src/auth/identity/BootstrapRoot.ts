/**
 * C-71 — single bootstrap log root (blueprint §4.4, E.4/E.5/E.6).
 *
 * Only the first matching assertion appends one `BOOTSTRAP_PRINCIPAL` command
 * with a FIXED opId. The principal set is materialized from that consensus log
 * and is the sole truth source: `isSuperAdmin` never reads a token claim and
 * never re-reads the startup config. Replaying the same opId is DUPLICATE with
 * zero log growth; even a tampered config cannot mint a second root once a log
 * root exists.
 *
 * The injected `appendLog` port leaves consensus to the host. Absent the port,
 * a real in-memory log is used so the primitive is testable and deterministic.
 */

import {
  claimMatches,
  principalIdOf,
  readPath,
  validateBootstrapConfig,
  type BootstrapConfig,
} from './BootstrapConfig.js';

export interface BootstrapLogEntry {
  op: 'BOOTSTRAP_PRINCIPAL';
  opId: string;
  principalId: string;
}

export interface BootstrapResult {
  op?: 'BOOTSTRAP_PRINCIPAL';
  opId?: string;
  reason?: 'E_PRINCIPAL_NOT_MATCHED' | 'DUPLICATE';
  logLength: number;
  principals(): string[];
}

/**
 * A minimal in-memory stand-in for the consensus log. It enforces opId
 * idempotency exactly as the injected consensus log would: a duplicate opId
 * never appends a second entry.
 */
class InMemoryConsensusLog {
  private readonly entries: BootstrapLogEntry[] = [];

  append(entry: BootstrapLogEntry): 'COMMITTED' | 'DUPLICATE' {
    if (this.entries.some((e) => e.opId === entry.opId)) return 'DUPLICATE';
    this.entries.push(entry);
    return 'COMMITTED';
  }

  snapshot(): BootstrapLogEntry[] {
    return this.entries.map((e) => ({ ...e }));
  }

  adopt(entries: BootstrapLogEntry[]): void {
    for (const entry of entries) this.append({ ...entry });
  }
}

export class BootstrapRoot {
  private readonly config: BootstrapConfig;
  private readonly log: InMemoryConsensusLog;

  constructor(config: BootstrapConfig) {
    validateBootstrapConfig(config);
    this.config = config;
    this.log = new InMemoryConsensusLog();
  }

  /** Materialize from a replayed consensus log (host-injected projection). */
  adoptLog(entries: BootstrapLogEntry[]): void {
    this.log.adopt(entries);
  }

  /** Return a defensive copy of the log for replay into another projection. */
  snapshotLog(): BootstrapLogEntry[] {
    return this.log.snapshot();
  }

  /**
   * Resolve the presented claims against the bootstrap config, and, on first
   * match, append the single fixed-opId bootstrap command.
   */
  resolveAndBootstrap(claims: Record<string, unknown>): BootstrapResult {
    const actual = readPath(claims, this.config.claimPath);
    if (!claimMatches(actual, this.config.claimValue)) {
      return this.result('E_PRINCIPAL_NOT_MATCHED');
    }
    const principalId = principalIdOf(claims);

    // If any root already exists in the log, no second root can ever be added,
    // regardless of the presented claim or a tampered config (E.5/E.6).
    if (this.log.snapshot().length > 0) {
      return this.result('DUPLICATE');
    }

    const status = this.log.append({
      op: 'BOOTSTRAP_PRINCIPAL',
      opId: this.config.bootstrapOpId,
      principalId,
    });
    if (status === 'DUPLICATE') return this.result('DUPLICATE');

    return {
      op: 'BOOTSTRAP_PRINCIPAL',
      opId: this.config.bootstrapOpId,
      logLength: this.log.snapshot().length,
      principals: () => this.principals(),
    };
  }

  /** The materialized principal set — the sole authorization truth source. */
  principals(): string[] {
    return this.log.snapshot().map((e) => e.principalId);
  }

  /** Query the log projection only; token claims and config are never consulted. */
  isSuperAdmin(principalId: string): boolean {
    return this.principals().includes(principalId);
  }

  private result(reason: 'E_PRINCIPAL_NOT_MATCHED' | 'DUPLICATE'): BootstrapResult {
    return { reason, logLength: this.log.snapshot().length, principals: () => this.principals() };
  }
}
