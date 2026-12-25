/**
 * IT-179 — Engine-agnostic extension registry.
 *
 * A slot holds at most two live versions: one `active` version serving calls and
 * one `retiring` version whose references are allowed to drain. Registering a new
 * version over an active one is the hot-reload trigger; `retire` is the commit step
 * that revokes the old version once nothing references it any more.
 *
 * All engine knowledge lives behind callback ports supplied by the host:
 *   - IExtensionConfigSource reports the currently configured version;
 *   - IReferenceGuard reports whether an old version still has live references.
 * The registry keeps no filesystem, database, or runtime dependency of its own.
 */

export type SlotState = 'empty' | 'active' | 'retiring' | 'revoked';

export interface SlotInfo {
  slotId: string;
  version: string;
  state: SlotState;
}

/** Port through which the host reports the configured version of a slot. */
export interface IExtensionConfigSource {
  version(slotId: string): string | undefined;
}

/** Port through which the host reports whether old-version references are live. */
export interface IReferenceGuard {
  inUse(slotId: string, version: string): boolean;
}

export interface RegistrationResult {
  slotId: string;
  fromVersion?: string;
  toVersion: string;
  state: SlotState;
  deferred: boolean;
}

export interface ReloadResult {
  slotId: string;
  reloaded: boolean;
  reason?: string;
}

/**
 * The outcome of swapping the active lease back to the retiring version.
 *
 * A rollback is the same two-version handover in the other direction: the
 * previous version becomes active again and the version being rolled back
 * becomes the retiring lease, so references that already reached the newer
 * version drain through the guard instead of being revoked underneath them.
 */
export interface RollbackResult {
  slotId: string;
  rolledBack: boolean;
  /** The version that was active and is now retiring. */
  fromVersion?: string;
  /** The previous version that is active again. */
  toVersion?: string;
  reason?: string;
}

interface SlotRecord {
  active: SlotInfo;
  retiring?: SlotInfo;
  revoked: SlotInfo[];
}

const snapshot = (info: SlotInfo): SlotInfo => ({ ...info });

export class ExtensionRegistry {
  private readonly slots = new Map<string, SlotRecord>();

  constructor(
    private readonly config?: IExtensionConfigSource,
    private readonly guard?: IReferenceGuard,
  ) {}

  /** Resolve a slot into its two-version lease by registering the target version. */
  register(slotId: string, version: string): RegistrationResult {
    if (this.config === undefined) {
      throw new Error('E_CAPABILITY_GAP: config source is not registered');
    }
    if (!slotId) {
      throw new Error('invalid slotId');
    }
    if (!version) {
      throw new Error('invalid version');
    }

    const record = this.slots.get(slotId);
    const previousVersion = record?.active.version ?? this.config.version(slotId);

    if (record !== undefined && record.active.version === version) {
      return { slotId, toVersion: version, state: 'active', deferred: false };
    }

    // No lease in this process, or the configured version is the one being
    // registered: either way there is nothing to retire. Creating a retiring entry
    // for the same version would list one release twice — once active, once retiring.
    if (previousVersion === undefined || previousVersion === version) {
      this.slots.set(slotId, {
        active: { slotId, version, state: 'active' },
        revoked: [],
      });
      return { slotId, toVersion: version, state: 'active', deferred: false };
    }

    // Registering the version that is currently retiring is the same handover in
    // the other direction, not a third version: swap the two leases. Falling
    // through to the eviction path below would push the target into `revoked`
    // and then make it `active` again, leaving one release listed twice under
    // two states.
    if (record?.retiring?.version === version) {
      const previousActive = record.active.version;
      record.active = { slotId, version, state: 'active' };
      record.retiring = { slotId, version: previousActive, state: 'retiring' };
      return {
        slotId,
        fromVersion: previousActive,
        toVersion: version,
        state: 'active',
        deferred: this.inUse(slotId, previousActive),
      };
    }

    // A third registration evicts the older retiring lease into the history,
    // preserving the two-version limit while keeping revoked state observable.
    if (record?.retiring !== undefined) {
      record.retiring.state = 'revoked';
      record.revoked.push(snapshot(record.retiring));
    }

    const retiring: SlotInfo = { slotId, version: previousVersion, state: 'retiring' };
    if (record !== undefined) {
      record.retiring = retiring;
      record.active = { slotId, version, state: 'active' };
    } else {
      this.slots.set(slotId, {
        active: { slotId, version, state: 'active' },
        retiring,
        revoked: [],
      });
    }

    return {
      slotId,
      fromVersion: previousVersion,
      toVersion: version,
      state: 'active',
      // Only a handover can be deferred. A first registration has no lease in this
      // process, so a guard that says the configured version is in use is describing
      // another process — and reporting `deferred: true` there would tell the host to
      // wait for references that this registry never handed out.
      deferred: record !== undefined && this.inUse(slotId, previousVersion),
    };
  }

  /**
   * Whether the host still holds live references to a version of a slot.
   *
   * A registry built without a guard reports `false`: the host chose not to
   * observe liveness, so there is nothing this registry can wait on.
   */
  inUse(slotId: string, version: string): boolean {
    return this.guard !== undefined && this.guard.inUse(slotId, version);
  }

  /** The version the host's configuration names for a slot, if it names one. */
  configuredVersion(slotId: string): string | undefined {
    return this.config?.version(slotId);
  }

  /** Return the current active lease for a slot, if one has been registered. */
  resolve(slotId: string): SlotInfo | undefined {
    const record = this.slots.get(slotId);
    return record === undefined ? undefined : snapshot(record.active);
  }

  /** Attempt to finalize the retiring lease once its references have drained. */
  retire(slotId: string): ReloadResult {
    const record = this.slots.get(slotId);
    if (record === undefined) {
      return { slotId, reloaded: false, reason: 'no-retiring-version' };
    }
    const retiring = record.retiring;
    if (retiring === undefined) {
      return { slotId, reloaded: false, reason: 'no-retiring-version' };
    }

    if (this.inUse(slotId, retiring.version)) {
      return { slotId, reloaded: false, reason: 'E_REFERENCES_LIVE' };
    }

    retiring.state = 'revoked';
    record.revoked.push(snapshot(retiring));
    delete record.retiring;
    return { slotId, reloaded: true };
  }

  /**
   * Swap the active lease back to the retiring version.
   *
   * Used when a newly registered version failed to load or has to be withdrawn
   * after traffic moved to it. The two-version limit is preserved: the version
   * being rolled back stays as `retiring` so its live references can drain, and
   * a later `retire` revokes it once the guard agrees.
   */
  rollback(slotId: string): RollbackResult {
    const record = this.slots.get(slotId);
    if (record === undefined) {
      return { slotId, rolledBack: false, reason: 'no-retiring-version' };
    }
    const retiring = record.retiring;
    if (retiring === undefined) {
      return { slotId, rolledBack: false, reason: 'no-retiring-version' };
    }

    const aborted = record.active.version;
    const restored = retiring.version;
    record.active = { slotId, version: restored, state: 'active' };
    record.retiring = { slotId, version: aborted, state: 'retiring' };
    return { slotId, rolledBack: true, fromVersion: aborted, toVersion: restored };
  }

  /** List every known lease, ordered by slotId and then oldest version first. */
  list(): SlotInfo[] {
    const infos: SlotInfo[] = [];
    // Sort the slot ids rather than the rows: default string order is
    // locale-independent, and a per-slot row list keeps oldest-first order.
    for (const slotId of [...this.slots.keys()].sort()) {
      const record = this.slots.get(slotId)!;
      for (const revoked of record.revoked) {
        infos.push(snapshot(revoked));
      }
      if (record.retiring !== undefined) {
        infos.push(snapshot(record.retiring));
      }
      infos.push(snapshot(record.active));
    }
    return infos;
  }
}
