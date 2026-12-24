/**
 * The outbox carrier for audit envelopes and artifacts across datacenters.
 *
 * A home datacenter publishes a carried record: one outbox entry per target
 * peer, in the same crash-safe shape `MultiLeaderReplication` uses. A pump sends
 * pending entries over the deployment's transport — mutual TLS over TCP in the
 * acceptance suite — and waits for the peer's acknowledgement. An acknowledgement
 * is the peer's answer about its mirror: applied, duplicate, or a named refusal.
 *
 * The receiver side decodes the frame, offers the record to `CarriageInbox`, and
 * acknowledges with the same frame format the CDC pipeline uses, carrying the
 * refusal message when one was raised. The sender records the refusal against
 * the outbox entry (charging the retry budget) and returns the verdict to its
 * caller, so an operator learns *why* a record did not cross the datacenter
 * rather than seeing a timeout.
 *
 * Publishing stamps the record with the relay's current home and epoch. Moving
 * home is two explicit calls in a deployment: `setHome` on the publishing relay
 * and `promote` on the receiving mirror. The fence is what refuses the old home
 * if only one of them moved.
 *
 * @module carriage/CarriageRelay
 */

import { randomUUID } from 'node:crypto';

import { buildAckFrame, CDC_ACK_TYPE, parseAck, type CdcAckVerdict } from '../replication/cdcAck';
import type { IHLCTimestamp } from '../interfaces/hlc/IHLCTimestamp';
import type { IOutboxStore } from '../interfaces/outbox/IOutboxStore';
import type { InboundMessage } from '../interfaces/transport/InboundMessage';
import type { ITransport } from '../interfaces/transport/ITransport';
import type { TransportMessage } from '../interfaces/transport/TransportMessage';

import {
  CARRIAGE_ENTRY_TYPE,
  decodeCarriedRecord,
  encodeCarriedRecord,
  type CarriedPayload,
  type CarriedRecord,
} from './CarriedRecord';
import type { CarriageInbox, CarriageInboxState } from './CarriageInbox';

/** The refusal code for a frame the transport would not put on the wire. */
export const CARRIAGE_DELIVERY_REFUSED = 'E_CARRIAGE_DELIVERY_REFUSED';

/** The refusal code for a peer that did not acknowledge within the deadline. */
export const CARRIAGE_ACK_TIMEOUT = 'E_CARRIAGE_ACK_TIMEOUT';

/** What the peer answered about one frame. */
export type CarriageVerdict = { readonly ok: true } | { readonly ok: false; readonly error: string };

/** Narrow the generic ack verdict; a refusal from `parseAck` always names its reason. */
function toCarriageVerdict(raw: CdcAckVerdict): CarriageVerdict {
  return raw.ok ? { ok: true } : { ok: false, error: raw.error as string };
}

/** What `publish` reports back: the batch id and one verdict per target. */
export interface CarriagePublishResult {
  readonly msgId: string;
  readonly verdicts: Readonly<Record<string, CarriageVerdict>>;
}

/** The carrier's observable state. */
export interface CarriageRelayStatus {
  readonly nodeId: string;
  readonly home: string;
  readonly epoch: number;
  readonly published: number;
  readonly delivered: number;
  readonly refused: number;
  readonly received: number;
  readonly pending: number;
  readonly lastError: string | null;
  readonly connectedPeers: readonly string[];
  readonly inbox: CarriageInboxState;
}

export interface CarriageRelayOptions {
  readonly transport: ITransport;
  readonly outbox: IOutboxStore;
  readonly nodeId: string;
  readonly targets: readonly string[];
  readonly inbox: CarriageInbox;
  readonly hlc: { now(): IHLCTimestamp };
  readonly home: string;
  readonly epoch: number;
  readonly tickMs?: number;
  readonly ackTimeoutMs?: number;
  readonly batchSize?: number;
}

/** Turn a refusal into one line: the code when there is one, the message either way. */
function describeRefusal(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? `${code}: ${error.message}` : error.message;
  }
  return String(error);
}

export class CarriageRelay {
  readonly #transport: ITransport;
  readonly #outbox: IOutboxStore;
  readonly #nodeId: string;
  readonly #targets: ReadonlySet<string>;
  readonly #inbox: CarriageInbox;
  readonly #hlc: { now(): IHLCTimestamp };
  readonly #tickMs: number;
  readonly #ackTimeoutMs: number;
  readonly #batchSize: number;
  #home: string;
  #epoch: number;
  #published = 0;
  #delivered = 0;
  #refused = 0;
  #received = 0;
  #lastError: string | null = null;
  #pumping = false;
  #timer: ReturnType<typeof setInterval> | undefined;
  #unsubscribe: (() => void) | undefined;
  readonly #acked = new Map<string, (verdict: CarriageVerdict) => void>();
  readonly #deliveries = new Map<string, (verdict: CarriageVerdict) => void>();

  constructor(options: CarriageRelayOptions) {
    this.#transport = options.transport;
    this.#outbox = options.outbox;
    this.#nodeId = options.nodeId;
    this.#targets = new Set(options.targets);
    this.#inbox = options.inbox;
    this.#hlc = options.hlc;
    this.#home = options.home;
    this.#epoch = options.epoch;
    this.#tickMs = options.tickMs ?? 20;
    this.#ackTimeoutMs = options.ackTimeoutMs ?? 3_000;
    this.#batchSize = options.batchSize ?? 50;
  }

  /** Subscribe to the transport and start the delivery pump. */
  start(): void {
    this.#unsubscribe = this.#transport.onMessage((message) => this.#handleMessage(message));
    this.#timer = setInterval(() => this.#pumpInBackground(), this.#tickMs);
    this.#timer.unref();
  }

  /** Stop the pump and unsubscribe from the transport. */
  stop(): void {
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
  }

  /** Move the publishing stamp to a new home and epoch. */
  setHome(home: string, epoch: number): void {
    this.#home = home;
    this.#epoch = epoch;
  }

  /**
   * Publish one record to the targets and wait for every verdict.
   *
   * Each entry is written to the outbox before anything is sent, so a crash
   * between the two leaves the record queued rather than lost.
   */
  async publish(
    payload: CarriedPayload,
    options?: { readonly targets?: readonly string[] },
  ): Promise<CarriagePublishResult> {
    const record: CarriedRecord =
      payload.kind === 'audit'
        ? { kind: 'audit', home: this.#home, epoch: this.#epoch, envelope: payload.envelope }
        : { kind: 'artifact', home: this.#home, epoch: this.#epoch, artifact: payload.artifact };
    const encoded = new TextEncoder().encode(encodeCarriedRecord(record));
    const targets = options?.targets ?? [...this.#targets];
    const msgId = `carriage:${randomUUID()}`;
    const verdicts: Record<string, CarriageVerdict> = {};
    const deliveries = new Map<string, Promise<void>>();

    for (const target of targets) {
      const wireId = `${msgId}@${target}`;
      const delivery = this.#waitDelivery(wireId);
      try {
        await this.#outbox.add({
          msgId: wireId,
          targetPeerIds: [target],
          payload: encoded,
          timestamp: this.#hlc.now(),
          type: CARRIAGE_ENTRY_TYPE,
        });
      } catch (error) {
        this.#deliveries.delete(wireId);
        throw error;
      }
      this.#published += 1;
      deliveries.set(
        target,
        delivery.then((verdict) => {
          verdicts[target] = verdict;
        }),
      );
    }

    this.#pumpInBackground();
    await Promise.all(deliveries.values());
    return { msgId, verdicts };
  }

  /** The carrier's counters, the transport's peer view and the mirror's state. */
  status(): CarriageRelayStatus {
    return {
      nodeId: this.#nodeId,
      home: this.#home,
      epoch: this.#epoch,
      published: this.#published,
      delivered: this.#delivered,
      refused: this.#refused,
      received: this.#received,
      pending: this.#acked.size + this.#deliveries.size,
      lastError: this.#lastError,
      connectedPeers: this.#transport.getConnectedPeers().map((peer) => peer.peerId),
      inbox: this.#inbox.state(),
    };
  }

  /** Register a publish waiter that the pump settles once the frame is delivered or refused. */
  #waitDelivery(messageId: string): Promise<CarriageVerdict> {
    let resolve!: (verdict: CarriageVerdict) => void;
    const promise = new Promise<CarriageVerdict>((settled) => {
      resolve = settled;
    });
    this.#deliveries.set(messageId, (verdict) => {
      this.#deliveries.delete(messageId);
      resolve(verdict);
    });
    return promise;
  }

  /** Pump without letting a failure disappear as an unhandled rejection. */
  #pumpInBackground(): void {
    void this.#pump().catch((error: unknown) => {
      this.#lastError = describeRefusal(error);
    });
  }

  /** Settle the publish waiter for a frame, when one is waiting. */
  #settleDelivery(messageId: string, verdict: CarriageVerdict): void {
    this.#deliveries.get(messageId)?.(verdict);
  }

  /** Register a waiter for an acknowledgement, with an unref'd deadline. */
  #expectAck(messageId: string): {
    readonly promise: Promise<CarriageVerdict>;
    settle(verdict: CarriageVerdict): void;
  } {
    let resolve!: (verdict: CarriageVerdict) => void;
    const promise = new Promise<CarriageVerdict>((settled) => {
      resolve = settled;
    });
    const timer = setTimeout(() => {
      this.#acked.delete(messageId);
      resolve({
        ok: false,
        error: `${CARRIAGE_ACK_TIMEOUT}: peer did not acknowledge ${messageId} within ${this.#ackTimeoutMs}ms`,
      });
    }, this.#ackTimeoutMs);
    timer.unref();
    const settle = (verdict: CarriageVerdict): void => {
      clearTimeout(timer);
      this.#acked.delete(messageId);
      resolve(verdict);
    };
    this.#acked.set(messageId, settle);
    return { promise, settle };
  }

  #handleMessage(message: InboundMessage): void {
    if (message.type === CDC_ACK_TYPE) {
      const settle = this.#acked.get(message.messageId);
      if (settle !== undefined) settle(toCarriageVerdict(parseAck(message.payload, message.messageId)));
      return;
    }
    if (message.type !== CARRIAGE_ENTRY_TYPE) return;
    this.#received += 1;
    void this.#receive(message);
  }

  async #receive(message: InboundMessage): Promise<void> {
    let refusal: string | undefined;
    try {
      const record = decodeCarriedRecord(new TextDecoder().decode(message.payload));
      await this.#inbox.receive(record);
    } catch (error) {
      refusal = describeRefusal(error);
      this.#lastError = refusal;
    }
    const ack = buildAckFrame(message, this.#nodeId, this.#hlc.now(), refusal);
    await this.#transport.send(ack);
  }

  async #pump(): Promise<void> {
    if (this.#pumping) return;
    this.#pumping = true;
    try {
      const pending = await this.#outbox.fetchOldestPending(this.#batchSize);
      for (const entry of pending) {
        if (entry.type !== CARRIAGE_ENTRY_TYPE) continue;
        if (typeof entry.nextAttemptAt === 'number' && entry.nextAttemptAt > Date.now()) continue;
        const target = entry.targetPeerIds.find((peer) => this.#targets.has(peer));
        if (target === undefined) continue;
        const messageId = entry.msgId ?? entry.id;
        const ack = this.#expectAck(messageId);
        const message: TransportMessage = {
          messageId,
          sourcePeerId: this.#nodeId,
          targetPeerId: target,
          payload: entry.payload,
          timestamp: entry.timestamp,
          createdAt: entry.createdAt,
          type: entry.type,
        };
        let transportError: unknown;
        const sent = await this.#transport.send(message).catch((error: unknown) => {
          transportError = error;
          return false;
        });
        if (!sent) {
          const cause = transportError instanceof Error ? `: ${transportError.message}` : '';
          const error = `${CARRIAGE_DELIVERY_REFUSED}: transport refused carriage frame to ${target}${cause}`;
          this.#outbox.markFailed(entry.id, error);
          this.#refused += 1;
          this.#lastError = error;
          const verdict: CarriageVerdict = { ok: false, error };
          ack.settle(verdict);
          this.#settleDelivery(messageId, verdict);
          continue;
        }
        const verdict = await ack.promise;
        if (verdict.ok) {
          await this.#outbox.markDelivered(entry.id);
          this.#delivered += 1;
        } else {
          this.#outbox.markFailed(entry.id, verdict.error);
          this.#refused += 1;
          this.#lastError = verdict.error;
        }
        this.#settleDelivery(messageId, verdict);
      }
    } finally {
      this.#pumping = false;
    }
  }
}
