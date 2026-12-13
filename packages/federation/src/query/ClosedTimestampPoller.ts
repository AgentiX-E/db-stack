/**
 * The cadence that fills the ledger, and the handle that ends it.
 *
 * `ClosedTimestampLedger` answers a synchronous question from facts that arrive from a
 * socket, and its own docstring says what it does not do: "it does not poll, schedule,
 * retry or own a timer". That was the right boundary — a router with a background task a
 * host cannot stop is a router that outlives its deployment — but it left every host to
 * write the same loop, and a host that skipped it could not serve `bounded_stale` at all.
 * This file is that loop, with the handle.
 *
 * **What it is not.** It is not a retry policy and it is not a health check. One round
 * reads each node once, `Ledger.refresh` already turns one node's refusal into a named
 * entry, and the next round is one interval away — which is the same retry, expressed as a
 * cadence the operator chose. Nothing here decides when a fact is stale: the ledger holds
 * the newest instant it has seen and the gate compares it against the query's own clock.
 *
 * **Why `stop()` returns a promise.** Stopping a timer is synchronous; stopping a *round*
 * is not. A host that closes its sockets the moment `stop()` is called would cut a read in
 * half and turn a shutdown into a reported transport failure, so `stop()` clears the timer
 * first — no later round can start — and then waits for the round in flight, if any. After
 * it resolves, the poller is inert: no timer, no read, and every counter final.
 *
 * Engine-agnostic by construction: the poller knows a node id, a reader callback and a
 * membership callback, and nothing about what protocol or store stands behind them.
 *
 * @module @agentix-e/db-federation/impl
 */

import type { ClosedTimestampLedger, ClosedTimestampReader, RefreshReport } from './ClosedTimestampLedger.js';

/** Everything the cadence needs, and nothing it could infer instead. */
export interface ClosedTimestampPollOptions {
  /** Where the facts land. One ledger per deployment, shared with the router's gate. */
  readonly ledger: ClosedTimestampLedger;
  /**
   * The nodes to read, asked once per round.
   *
   * A function rather than a list: membership moves, and a list captured at start would
   * keep reading a node that left and never read one that joined. It may throw — a host
   * whose membership is not readable yet — and that costs one round rather than the
   * cadence, which is the same reading `refresh` gives one unreachable node.
   */
  readonly nodes: () => readonly string[];
  /** How a node's fact is obtained. The host's transport, in the host's terms. */
  readonly reader: ClosedTimestampReader;
  /** Milliseconds between rounds. Must be finite and positive. */
  readonly intervalMs: number;
  /**
   * Told every round's report, for a status page or a metric.
   *
   * A throw here is the observer's problem and does not stop the cadence: a poller that
   * died because a dashboard callback threw would be a monitoring outage causing a
   * correctness outage. The same rule holds for a rejection: the callback is invited to do
   * I/O (a status page, a metric), `async` is the only way to write that, and a returned
   * promise used to be an unhandled rejection — which Node answers by ending the process.
   *
   * The return type is `unknown` rather than `void | Promise<void>` on purpose: the value is
   * ignored whatever it is, and `void` return position accepts any callback while a union of
   * `void` and `Promise<void>` would refuse an observer that returns what `push` returns.
   * Narrowing an option's type is not a fix for a call that never reads it.
   */
  readonly onRound?: (report: RefreshReport) => unknown;
}

/**
 * A `setInterval` around one ledger, with the three counters an operator needs.
 *
 * The counters are the reason this is a class rather than a closure: "the cadence is
 * running, it is keeping up, and the nodes are answering" is three numbers, and a host
 * that cannot see them is a host that finds out from a refused query.
 */
export class ClosedTimestampPoller {
  private readonly options: ClosedTimestampPollOptions;
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<void> | undefined;
  private stopping: Promise<void> | undefined;
  private completed = 0;
  private skippedTicks = 0;
  private lostRounds = 0;

  private constructor(options: ClosedTimestampPollOptions) {
    if (!Number.isFinite(options.intervalMs) || options.intervalMs <= 0) {
      throw new RangeError(
        `intervalMs must be a finite number of milliseconds greater than zero, received ${String(options.intervalMs)}`,
      );
    }
    this.options = options;
  }

  /**
   * Start the cadence, with the first round now rather than one interval from now.
   *
   * A ledger that is filled one interval late is a deployment where `bounded_stale` is
   * refused for the first interval after every restart, and the interval is an operator's
   * choice that can be minutes. The cost of reading immediately is one round per start.
   */
  static start(options: ClosedTimestampPollOptions): ClosedTimestampPoller {
    const poller = new ClosedTimestampPoller(options);
    poller.timer = setInterval(() => poller.tick(), options.intervalMs);
    // A library that holds an interval is a library that keeps a host alive: `unref` means
    // a process that has nothing else to do can still exit, and a host that wants the
    // cadence to keep it alive holds something else as well.
    poller.timer.unref();
    poller.tick();
    return poller;
  }

  /** Whether new rounds can still start. False once `stop()` has been called. */
  get running(): boolean {
    return this.stopping === undefined;
  }

  /** Rounds that produced a report. A round that could not read the membership is not one. */
  get rounds(): number {
    return this.completed;
  }

  /** Ticks that found a round still in flight. A rising number is a cadence that is too fast. */
  get skipped(): number {
    return this.skippedTicks;
  }

  /** Rounds lost because the membership function threw: a host bug, counted rather than hidden. */
  get roundFailures(): number {
    return this.lostRounds;
  }

  /**
   * End the cadence and wait for the round in flight.
   *
   * Idempotent, and the second call joins the first rather than starting a second stop:
   * a host that stops twice — a signal handler and a test teardown, say — must not wait
   * for two different things.
   */
  async stop(): Promise<void> {
    if (this.stopping === undefined) {
      if (this.timer !== undefined) {
        clearInterval(this.timer);
        this.timer = undefined;
      }
      // Assigned before the await, so a tick that is already queued in the event loop
      // sees a stop in progress and does not start a round that nobody will wait for.
      this.stopping = this.settle();
    }
    await this.stopping;
  }

  private async settle(): Promise<void> {
    const inFlight = this.inFlight;
    if (inFlight !== undefined) await inFlight;
  }

  private tick(): void {
    if (this.stopping !== undefined) return;
    if (this.inFlight !== undefined) {
      this.skippedTicks += 1;
      return;
    }
    // `round` answers rather than throws, so the chain that clears the flag cannot become
    // an unhandled rejection — the failure mode of `async` in a timer callback.
    this.inFlight = this.round().finally(() => {
      this.inFlight = undefined;
    });
  }

  private async round(): Promise<void> {
    let nodes: readonly string[];
    try {
      nodes = this.options.nodes();
    } catch {
      this.lostRounds += 1;
      return;
    }

    // `refresh` already turns a rejected reader into a named node in the report, so the
    // only thing left to guard is the observer.
    const report = await this.options.ledger.refresh(nodes, this.options.reader);
    this.completed += 1;
    try {
      const outcome: unknown = this.options.onRound?.(report);
      // A returned promise is not a throw, and `try/catch` cannot see its rejection: Node's
      // default for an unhandled rejection is to end the process, which is the monitoring
      // outage this guard exists to prevent, arriving one round later. Only the rejection is
      // claimed — the promise is not awaited, because a slow dashboard must not hold the
      // cadence any more than a broken one may end it.
      if (typeof (outcome as PromiseLike<unknown> | undefined)?.then === 'function') {
        void (outcome as PromiseLike<unknown>).then(undefined, () => {
          // Documented above: the observer's failure is the observer's.
        });
      }
    } catch {
      // Documented above: a broken observer must not take the cadence with it.
    }
  }
}
