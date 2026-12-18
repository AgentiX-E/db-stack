/**
 * CallbackFederationConsumer — the engine-neutral way to receive replicated data.
 *
 * A federation has no opinion about how an engine stores a replicated entry: a
 * SQL engine proposes it into a Raft group, a graph engine rewrites an edge, an
 * in-memory test double pushes it into a map. `IFederationConsumer` is that
 * seam, and this class is its callback-driven implementation: the host supplies
 * `onReplicated` and `onConflict`, receives the structured `ReplicatedEntry` /
 * `ConflictEntry` unchanged, and decides the payload shape its own engine needs.
 *
 * Two details are deliberate:
 *
 *   - **The entry is handed over as-is.** The earlier engine-specific adapters
 *     serialised a fixed `__federation` JSON envelope around each entry, which
 *     baked one engine's wire shape into the middleware. A callback consumer
 *     passes the entry object through, so a host that wants an envelope builds
 *     the one its engine understands.
 *   - **The optional `hlc` observes first.** When a host supplies its HLC, the
 *     remote timestamp is recorded before `onReplicated` runs, so causal order
 *     is established even if the callback throws afterwards. A rejected callback
 *     rejects `proposeReplicated` / `onConflict` verbatim; the manager awaits
 *     both and fails the write rather than losing the notification.
 *
 * @module integration/CallbackFederationConsumer
 */

import type { ConflictEntry, IFederationConsumer, ReplicatedEntry } from '../core/FederationManager';
import type { HLC } from '../hlc/HLC';

/** The host callbacks and optional clock a `CallbackFederationConsumer` drives. */
export interface CallbackFederationConsumerConfig {
  /**
   * Apply one replicated entry to the local engine. The entry is the object the
   * manager constructed; nothing in this class serialises or rewrites it.
   */
  readonly onReplicated: (entry: ReplicatedEntry) => void | Promise<void>;
  /**
   * Resolve or record one conflict the federation layer reported. Called with
   * the `ConflictEntry` unchanged.
   */
  readonly onConflict: (conflict: ConflictEntry) => void | Promise<void>;
  /**
   * Optional local clock. When supplied, every replicated entry's timestamp is
   * observed before `onReplicated` runs. Only `observe` is required, so a host
   * can pass its own clock adapter without depending on this class.
   */
  readonly hlc?: Pick<HLC, 'observe'>;
}

/**
 * An `IFederationConsumer` that forwards every call to host callbacks.
 *
 * Synchronous callbacks are awaited as well as asynchronous ones: `await` on a
 * non-promise resolves on the next microtask, so the manager's await semantics
 * do not depend on how the host wrote its callback.
 */
export class CallbackFederationConsumer implements IFederationConsumer {
  readonly #config: CallbackFederationConsumerConfig;

  constructor(config: CallbackFederationConsumerConfig) {
    this.#config = config;
  }

  async proposeReplicated(entry: ReplicatedEntry): Promise<void> {
    this.#config.hlc?.observe(entry.hlcTimestamp);
    await this.#config.onReplicated(entry);
  }

  async onConflict(conflict: ConflictEntry): Promise<void> {
    await this.#config.onConflict(conflict);
  }
}
