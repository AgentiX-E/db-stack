/**
 * The adapters, against the real components they adapt.
 *
 * The audit store is the package's own in-memory store and the configuration
 * watcher is the package's own watcher: no case describes what those components
 * would do, each one makes them do it and then reads the port.
 */

import { describe, expect, it } from 'vitest';

import { InMemoryAuditStore } from '../../audit/impl/InMemoryAuditStore.js';
import { ConfigWatcher } from '../../configwatcher/impl/ConfigWatcher.js';
import type { IConfigWatcherV2, ReloadResult } from '../../configwatcher/index.js';
import { CONTROL_ERROR_DOCUMENTS, auditStorePort, configWatcherPort, errorCataloguePort } from '../adapters.js';
import { PortRejectionError } from '../server/PortRejection.js';

/** An audit store with `count` entries, the first `tenant` of them for `acme`. */
async function storeOf(count: number, tenant: number): Promise<InMemoryAuditStore> {
  const store = new InMemoryAuditStore('adapter-test');
  for (let index = 0; index < count; index++) {
    await store.write({
      operation: 'write',
      actor: `actor-${String(index)}`,
      resource: `/rows/${String(index)}`,
      result: 'success',
      details: index < tenant ? { tenant: 'acme' } : {},
    });
  }
  return store;
}

describe('the audit adapter', () => {
  it('pages by offset, and stops offering a cursor at the end', async () => {
    const port = auditStorePort(await storeOf(3, 1));

    const first = await port.events!({ limit: 2 });
    expect(first.events.map((event) => event.actor)).toEqual(['actor-0', 'actor-1']);
    expect(first.nextCursor).toBe('2');

    const second = await port.events!({ cursor: first.nextCursor ?? undefined, limit: 2 });
    expect(second.events.map((event) => event.actor)).toEqual(['actor-2']);
    expect(second.nextCursor).toBeNull();

    const past = await port.events!({ cursor: '99' });
    expect(past).toEqual({ events: [], nextCursor: null });
  });

  it('applies the default page size and the hard ceiling', async () => {
    const port = auditStorePort(await storeOf(1_001, 0));

    const page = await port.events!({});
    expect(page.events).toHaveLength(100);
    expect(page.nextCursor).toBe('100');

    const capped = await port.events!({ limit: 10_000 });
    expect(capped.events).toHaveLength(1_000);
    expect(capped.nextCursor).toBe('1000');
  });

  it('filters by tenant and reports the cursor of the filtered list', async () => {
    const port = auditStorePort(await storeOf(5, 3));

    const page = await port.events!({ tenant: 'acme', limit: 2 });
    expect(page.events.map((event) => event.actor)).toEqual(['actor-0', 'actor-1']);
    expect(page.nextCursor).toBe('2');

    const rest = await port.events!({ tenant: 'acme', cursor: '2', limit: 2 });
    expect(rest.events.map((event) => event.actor)).toEqual(['actor-2']);
    expect(rest.nextCursor).toBeNull();

    const none = await port.events!({ tenant: 'nobody' });
    expect(none).toEqual({ events: [], nextCursor: null });
  });

  it('projects an entry onto the wire shape, with a tenant only when one was recorded', async () => {
    const port = auditStorePort(await storeOf(2, 1));

    const page = await port.events!({});
    expect(page.events[0]).toEqual({
      id: expect.any(String),
      at: expect.any(String),
      actor: 'actor-0',
      operation: 'write',
      resource: '/rows/0',
      result: 'success',
      severity: 'info',
      tenant: 'acme',
    });
    expect(page.events[1]?.tenant).toBeNull();
  });

  it('refuses a cursor that is not an offset, rather than silently paging from zero', async () => {
    const port = auditStorePort(await storeOf(1, 0));

    // The refusal is typed. An untyped throw becomes `500 E_HANDLER_FAILED` at the
    // listener, which tells an operator the node broke when the caller mistyped a
    // cursor — and sends every 5xx alert in the building to the wrong place.
    await expect(port.events!({ cursor: 'abc' })).rejects.toBeInstanceOf(PortRejectionError);
    await expect(port.events!({ cursor: 'abc' })).rejects.toThrow(/"abc" is not an offset/);
    await expect(port.events!({ cursor: '-1' })).rejects.toBeInstanceOf(PortRejectionError);
    await expect(port.events!({ cursor: '1.5' })).rejects.toBeInstanceOf(PortRejectionError);
  });
});

describe('the configuration adapter', () => {
  it('reads the live snapshot and maps a rejected patch key by key', async () => {
    const watcher = new ConfigWatcher();
    watcher.registerSchema({ 'listen.port': { type: 'number', required: true } });
    await watcher.set('listen.port', 7_001);
    const port = configWatcherPort(watcher);

    expect(await port.read!()).toEqual({ 'listen.port': 7_001 });

    const rejected = await port.apply!({ 'listen.port': 'nope' }, { dryRun: false });
    expect(rejected.applied).toBe(false);
    expect(rejected.rejected).toEqual([{ key: 'listen.port', reason: expect.stringContaining('listen.port') }]);
    expect(rejected.restartRequired).toEqual([]);
    expect(watcher.get<number>('listen.port')).toBe(7_001);
  });

  it('applies a valid patch, and a dry run leaves the watcher unchanged', async () => {
    const watcher = new ConfigWatcher();
    const port = configWatcherPort(watcher);

    const dry = await port.apply!({ 'listen.port': 7_002 }, { dryRun: true });
    expect(dry.applied).toBe(true);
    expect(watcher.get('listen.port')).toBeUndefined();

    const applied = await port.apply!({ 'listen.port': 7_002 }, { dryRun: false });
    expect(applied.applied).toBe(true);
    expect(watcher.get('listen.port')).toBe(7_002);
  });

  it('names a failed key the watcher reported without a reason', async () => {
    // A second implementation of the published interface, not a substitute for
    // the watcher: the adapter must not assume that every implementation
    // explains why a key failed, and the reason must still be a sentence.
    const silent = {
      snapshot: () => ({}),
      reload: (): ReloadResult => ({
        success: false,
        previousSnapshot: {},
        validationResults: {},
        changedKeys: [],
        failedKeys: ['listen.port'],
        dryRun: false,
      }),
    } as unknown as IConfigWatcherV2;

    const rejected = await configWatcherPort(silent).apply!({ 'listen.port': 1 }, { dryRun: false });
    expect(rejected).toEqual({
      applied: false,
      rejected: [{ key: 'listen.port', reason: 'rejected by the configuration schema' }],
      restartRequired: [],
    });
  });

  it('exposes a schema only when the deployment supplied one', () => {
    const watcher = new ConfigWatcher();
    expect(configWatcherPort(watcher).schema).toBeUndefined();
    expect(configWatcherPort(watcher, { schema: () => ({ type: 'object' }) }).schema).toBeTypeOf('function');
  });

  it('refuses a key the published document does not declare, and names the ones it does', async () => {
    const watcher = new ConfigWatcher();
    watcher.registerSchema({ 'listen.port': { type: 'number' } });
    const port = configWatcherPort(watcher, {
      schema: () => ({ type: 'object', properties: { 'listen.port': { type: 'number' } } }),
    });

    const answer = await port.apply!({ 'listen.port': 7_003, 'listen.prt': 1 }, { dryRun: false });

    expect(answer.applied).toBe(false);
    // The legal half did not land: the refusal happens before the watcher is asked,
    // so there is no applied-then-rolled-back window for a reader to observe.
    expect(watcher.get('listen.prt')).toBeUndefined();
    expect(watcher.get('listen.port')).toBeUndefined();
    expect(answer.rejected).toHaveLength(1);
    expect(answer.rejected[0]!.key).toBe('listen.prt');
    // The list is the answer: an operator who mistyped a key gets the spellings
    // that exist, not an adjective about validity.
    expect(answer.rejected[0]!.reason).toContain('listen.port');
  });

  it('refuses an undeclared key on a dry run too, because the run would be refused', async () => {
    const watcher = new ConfigWatcher();
    const port = configWatcherPort(watcher, {
      schema: () => ({ type: 'object', properties: { 'listen.port': { type: 'number' } } }),
    });

    const answer = await port.apply!({ nope: 1 }, { dryRun: true });
    expect(answer.applied).toBe(false);
    expect(answer.rejected[0]!.reason).toMatch(/nope/);
  });

  it('does not enforce a key set the document does not publish', async () => {
    // A document without `properties` cannot answer "which keys exist". Answering
    // "none" would refuse every patch of a host that publishes a document for
    // another purpose, and the watcher's own rules are the honest fallback.
    const watcher = new ConfigWatcher();
    const port = configWatcherPort(watcher, { schema: () => ({ type: 'object' }) });
    expect((await port.apply!({ anything: 1 }, { dryRun: false })).applied).toBe(true);

    const empty = configWatcherPort(watcher, { schema: () => ({ type: 'object', properties: {} }) });
    const refused = await empty.apply!({ anything: 2 }, { dryRun: false });
    expect(refused.applied).toBe(false);
    expect(refused.rejected[0]!.reason).toMatch(/declares none/);
  });

  it('lets a host opt out, and then the watcher decides', async () => {
    // Staging a key ahead of the module that will read it is a real deployment
    // pattern; a host that means it says so, and the watcher's warning is the only
    // signal — which is exactly what the opt-out is for.
    const watcher = new ConfigWatcher();
    const port = configWatcherPort(watcher, {
      schema: () => ({ type: 'object', properties: { 'listen.port': { type: 'number' } } }),
      rejectUnknownKeys: false,
    });

    expect((await port.apply!({ 'ahead.of.schema': true }, { dryRun: false })).applied).toBe(true);
    expect(watcher.get('ahead.of.schema')).toBe(true);
  });
});

describe('the error catalogue', () => {
  it('ships the ten codes this listener emits, and marks the three a caller may retry', async () => {
    const port = errorCataloguePort();
    const documents = await port.catalogue();

    expect(documents).toHaveLength(CONTROL_ERROR_DOCUMENTS.length);
    expect(documents.map((document) => document.code)).toContain('E_NOT_FOUND');
    // `E_NOT_READY` is retryable and `E_HANDLER_FAILED` is offered as retryable
    // for the same reason: the subsystem may come up, and the cause is named in
    // the detail. A `400`-class refusal is not.
    expect(documents.filter((document) => document.retryable).map((document) => document.code)).toEqual([
      'E_NOT_READY',
      'E_CONFLICT',
      'E_HANDLER_FAILED',
    ]);
  });

  it('appends engine codes, and refuses a duplicate instead of resolving it silently', async () => {
    const port = errorCataloguePort([{ code: 'E_QUORUM_LOST', meaning: 'Quorum was lost.', retryable: true }]);
    expect((await port.catalogue()).at(-1)).toEqual({
      code: 'E_QUORUM_LOST',
      meaning: 'Quorum was lost.',
      retryable: true,
    });

    expect(() => errorCataloguePort([{ code: 'E_NOT_FOUND', meaning: 'again', retryable: false }])).toThrow(
      /declared twice/,
    );
  });
});
