/**
 * The home epoch fence across datacenters.
 *
 * A datacenter that owns the audit trail and artifacts is the *home* of that
 * data. When the home is promoted to another datacenter, the new home takes a
 * strictly higher epoch and the old home must be refused — both because its
 * writes are no longer ordered by the home and because an old epoch carrying the
 * new home's name is a stale incumbent trying to write back.
 *
 * The fence answers three named refusals instead of one:
 *
 *   - another home wrote the record (`E_CARRIAGE_NOT_HOME`);
 *   - the record's epoch is below the current epoch (`E_CARRIAGE_EPOCH_STALE`);
 *   - the record claims an epoch this receiver has not been promoted to
 *     (`E_CARRIAGE_EPOCH_UNLEASED`).
 *
 * A promotion that does not strictly raise the epoch is refused by name as well:
 * moving home without a new epoch would let a record from before the move pass
 * the fence after it.
 *
 * @module carriage/CarriageFence
 */

/** The refusal code for a record from a home other than the current one. */
export const CARRIAGE_NOT_HOME = 'E_CARRIAGE_NOT_HOME';

/** The refusal code for a record whose epoch is below the current epoch. */
export const CARRIAGE_EPOCH_STALE = 'E_CARRIAGE_EPOCH_STALE';

/** The refusal code for a record whose epoch this receiver has not been promoted to. */
export const CARRIAGE_EPOCH_UNLEASED = 'E_CARRIAGE_EPOCH_UNLEASED';

/** The refusal code for a promotion that does not move to a higher epoch. */
export const CARRIAGE_PROMOTION = 'E_CARRIAGE_PROMOTION';

/** A record stamped by a datacenter that is not the home. */
export class CarriageNotHomeError extends Error {
  readonly code = CARRIAGE_NOT_HOME;

  constructor(
    readonly home: string,
    readonly currentHome: string,
  ) {
    super(`carriage record is from home '${home}', but the current home is '${currentHome}'`);
    this.name = 'CarriageNotHomeError';
  }
}

/** A record stamped with an epoch older than the current epoch. */
export class CarriageEpochStaleError extends Error {
  readonly code = CARRIAGE_EPOCH_STALE;

  constructor(
    readonly epoch: number,
    readonly currentEpoch: number,
  ) {
    super(`carriage record epoch ${epoch} is stale; the current epoch is ${currentEpoch}`);
    this.name = 'CarriageEpochStaleError';
  }
}

/** A record stamped with an epoch this receiver has not been promoted to. */
export class CarriageEpochUnleasedError extends Error {
  readonly code = CARRIAGE_EPOCH_UNLEASED;

  constructor(
    readonly epoch: number,
    readonly currentEpoch: number,
  ) {
    super(`carriage record epoch ${epoch} is not leased here; the current epoch is ${currentEpoch}`);
    this.name = 'CarriageEpochUnleasedError';
  }
}

/** A promotion that does not strictly raise the epoch or names no home. */
export class CarriagePromotionError extends Error {
  readonly code = CARRIAGE_PROMOTION;

  constructor(
    readonly home: string,
    readonly epoch: number,
    readonly currentHome: string,
    readonly currentEpoch: number,
  ) {
    super(
      `carriage promotion to home '${home}' at epoch ${epoch} is refused; ` +
        `current home is '${currentHome}' at epoch ${currentEpoch} and the epoch must strictly increase`,
    );
    this.name = 'CarriagePromotionError';
  }
}

/** What the fence admits and what it has seen. */
export interface CarriageFenceState {
  readonly home: string;
  readonly epoch: number;
  readonly promotions: number;
}

/** The receiver's memory of which home may write and under which epoch. */
export class CarriageFence {
  #home: string;
  #epoch: number;
  #promotions = 0;

  constructor(home: string, epoch: number) {
    if (home.length === 0) throw new CarriagePromotionError(home, epoch, home, epoch);
    if (!Number.isInteger(epoch) || epoch < 0) throw new CarriagePromotionError(home, epoch, home, epoch);
    this.#home = home;
    this.#epoch = epoch;
  }

  /** The current home. */
  get home(): string {
    return this.#home;
  }

  /** The current epoch. */
  get epoch(): number {
    return this.#epoch;
  }

  /** Refuse a record that is not from the current home at the current epoch. */
  admits(stamped: { readonly home: string; readonly epoch: number }): void {
    if (stamped.home !== this.#home) throw new CarriageNotHomeError(stamped.home, this.#home);
    if (stamped.epoch < this.#epoch) throw new CarriageEpochStaleError(stamped.epoch, this.#epoch);
    if (stamped.epoch > this.#epoch) throw new CarriageEpochUnleasedError(stamped.epoch, this.#epoch);
  }

  /** Move home, refusing an empty home or an epoch that does not strictly increase. */
  promote(home: string, epoch: number): void {
    if (home.length === 0 || epoch <= this.#epoch) {
      throw new CarriagePromotionError(home, epoch, this.#home, this.#epoch);
    }
    this.#home = home;
    this.#epoch = epoch;
    this.#promotions += 1;
  }

  /** A copy of what the fence holds. */
  state(): CarriageFenceState {
    return { home: this.#home, epoch: this.#epoch, promotions: this.#promotions };
  }
}
