/**
 * createCDCPipeline — the refusal, read as an object rather than as a sentence.
 *
 * IT-227. The existing suite asked the right question and accepted a weaker
 * answer than it thought: `/ExactlyOnceCDCPipeline/` and `/CDCEngine/` are both
 * satisfied by text that is *not* the field under test. The component name is
 * hard-coded once more inside the message template, and the advice sentence
 * contains the word `ICDCEngine`, which ends in `CDCEngine`. So mutating
 * `component` to `''`, or `nameOf(undefined)` to `''`, changed nothing the suite
 * could see.
 *
 * A refusal is an object a caller catches and a log records. Its four fields —
 * `name`, `component`, `engineName`, `message` — are each a separate promise, and
 * a suite that reads only the concatenation has tested one of them.
 *
 * The last two cases are about the predicate the refusal rests on: a *function*
 * that carries the simulator hook is a simulator, and `typeof engine !== 'object'
 * && typeof engine !== 'function'` is the sentence that says so.
 */

import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCDCPipeline, isSimulatedCapability, SimulatedEngineError } from './createCDCPipeline';
import type { ITransport } from '../interfaces/transport/ITransport';
import type { CDCChangeEvent } from '../interfaces/replication/ICDCManager';

function makeDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function baseConfig(dir: string) {
  return {
    nodeId: 'n1',
    cdcConfig: { nodeId: 'n1' },
    outboxConfig: { dataDir: join(dir, 'outbox') },
    checkpointDir: join(dir, 'outbox'),
  };
}

function noopTransport(): ITransport {
  return {
    async send() {
      return true;
    },
    async broadcast() {
      return 0;
    },
    onMessage() {
      return () => undefined;
    },
    getConnectedPeers() {
      return [];
    },
    getStats() {
      return {
        peersConnected: 0,
        messagesSent: 0,
        messagesReceived: 0,
        bytesSent: 0,
        bytesReceived: 0,
        uptimeMs: 0,
      } as never;
    },
  };
}

/** Catch whatever `createCDCPipeline` threw, so the error can be read field by field. */
function refusal(config: Parameters<typeof createCDCPipeline>[0]): SimulatedEngineError {
  try {
    createCDCPipeline(config);
  } catch (err) {
    expect(err).toBeInstanceOf(SimulatedEngineError);
    return err as SimulatedEngineError;
  }
  throw new Error('createCDCPipeline accepted a simulated engine');
}

const ADVICE =
  'ExactlyOnceCDCPipeline: a simulated change source (CDCEngine) cannot be used at the composition root; ' +
  'pass a real ICDCEngine or set allowSimulated: true if this node is receive-only';

describe('createCDCPipeline — the refusal is four fields, not one sentence', () => {
  it('names the component, the class and the engine separately', () => {
    const dir = makeDir('db-fed-composition-fields-');
    try {
      const err = refusal(baseConfig(dir));

      // Each of these is read by a different caller: `name` by a logger that
      // groups by error type, `component` by an operator looking for the
      // subsystem, `engineName` by the one deciding what to replace. Asserting
      // the concatenation leaves all three free to be empty.
      expect(err.name).toBe('SimulatedEngineError');
      expect(err.component).toBe('ExactlyOnceCDCPipeline');
      expect(err.engineName).toBe('CDCEngine');

      // And the sentence itself, exactly: `/CDCEngine/` is satisfied by the word
      // `ICDCEngine` in the advice, so the old assertion could not see this
      // string change at all.
      expect(err.message).toBe(ADVICE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names a foreign engine that carries the hook by its constructor', () => {
    const dir = makeDir('db-fed-composition-foreign-name-');
    try {
      class ReplayEngine {
        async start(): Promise<void> {}
        async stop(): Promise<void> {}
        watchTable(): void {}
        unwatchTable(): void {}
        getWatchedTables(): string[] {
          return [];
        }
        onChange(): () => void {
          return () => undefined;
        }
        appendChange(_event: CDCChangeEvent): void {
          throw new Error('not used');
        }
      }

      const err = refusal({ ...baseConfig(dir), engine: new ReplayEngine() });
      // Not `CDCEngine`, which is the built-in simulator's name: the operator has
      // to know which engine in *their* process was refused.
      expect(err.engineName).toBe('ReplayEngine');
      expect(err.message).toContain('(ReplayEngine)');
      expect(err.component).toBe('ExactlyOnceCDCPipeline');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('createCDCPipeline — a function is a capability too', () => {
  it('flags a function that carries the simulator hook', () => {
    // An engine supplied as a callable factory — `new`-less, hook attached — is a
    // simulator by the only definition this guard has, which is the capability.
    const factory = Object.assign(() => undefined, { appendChange: () => undefined });
    expect(isSimulatedCapability(factory)).toBe(true);
  });

  it('clears a function that does not carry the hook', () => {
    // The other half of the same sentence: `typeof engine !== 'function'` as `''`
    // refuses every value, and a predicate that refuses everything admits nothing
    // — including the real engine it exists to let through.
    expect(isSimulatedCapability(() => undefined)).toBe(false);
  });

  it('refuses a callable engine at the composition root', () => {
    const dir = makeDir('db-fed-composition-callable-');
    try {
      const callable = Object.assign(() => undefined, { appendChange: () => undefined });
      const err = refusal({ ...baseConfig(dir), engine: callable as never });
      expect(err.component).toBe('ExactlyOnceCDCPipeline');
      // A function's constructor is `Function`, which is the honest answer for a
      // source that never named itself.
      expect(err.engineName).toBe('Function');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
