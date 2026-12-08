/**
 * The adapters' edges: what a tenant is, where a page ends, who is to blame.
 *
 * IT-216 found twelve comparisons here that no case objected to — including the
 * one that decides whether a refusal is a `400` the caller can fix or a `500`
 * somebody has to be woken for. Each case below changes the answer the adapter
 * gives, not just the path it takes.
 */

import { describe, expect, it } from 'vitest';

import { InMemoryAuditStore } from '../../audit/impl/InMemoryAuditStore.js';
import type { IConfigWatcherV2, ReloadResult, ValidationError } from '../../configwatcher/index.js';
import { GovernanceError } from '../../governance/errors.js';
import type { GovernanceStore, QuotaLimits } from '../../governance/interfaces/types.js';
import { QuotaTree } from '../../governance/impl/QuotaTree.js';
import { ExperimentError } from '../../experiment/errors.js';
import type { IExperimentRunner } from '../../experiment/interfaces/index.js';
import { auditStorePort, configWatcherPort, experimentRunsPort, quotaScopesPort } from '../adapters.js';
import { PortRejectionError } from '../server/PortRejection.js';

/** A reload result the case describes in the fields it cares about. */
function reloaded(overrides: Partial<ReloadResult> = {}): ReloadResult {
  return {
    success: true,
    previousSnapshot: {},
    validationResults: {},
    changedKeys: [],
    failedKeys: [],
    dryRun: false,
    ...overrides,
  };
}

/** One schema error, in the shape the watcher produces. */
function schemaError(key: string, message: string): ValidationError {
  return { key, message, expected: 'a number', actual: '-1' };
}

/** A watcher whose reload result the case decides. */
function watcher(result: ReloadResult = reloaded()): IConfigWatcherV2 & { reloads: Record<string, unknown>[] } {
  const reloads: Record<string, unknown>[] = [];
  return {
    reloads,
    snapshot: () => ({ values: {}, version: 1 }),
    reload(patch: Record<string, unknown>) {
      reloads.push(patch);
      return result;
    },
  } as unknown as IConfigWatcherV2 & { reloads: Record<string, unknown>[] };
}

describe('the tenant on an audit entry', () => {
  it('AC-G158: is null when the writer recorded details without one', async () => {
    const store = new InMemoryAuditStore('it216');
    // No `details` at all, a non-string tenant, and an empty string: the three
    // shapes a store can produce that are not a tenant.
    for (const details of [undefined, { tenant: 7 }, { tenant: '' }]) {
      await store.write({
        operation: 'write',
        actor: 'actor',
        resource: '/rows/1',
        result: 'success',
        ...(details === undefined ? {} : { details }),
      });
    }

    const page = await auditStorePort(store).events!({});
    expect(page.events.map((event) => event.tenant)).toEqual([null, null, null]);
  });

  it('AC-G159: is the string the writer recorded, unchanged', async () => {
    const store = new InMemoryAuditStore('it216');
    await store.write({
      operation: 'write',
      actor: 'actor',
      resource: '/rows/1',
      result: 'success',
      details: { tenant: 'acme' },
    });

    const page = await auditStorePort(store).events!({});
    expect(page.events[0]?.tenant).toBe('acme');
  });

  it('AC-G160: a filtered page that ends exactly at the limit offers no cursor', async () => {
    const store = new InMemoryAuditStore('it216');
    for (let index = 0; index < 4; index++) {
      await store.write({
        operation: 'write',
        actor: `actor-${String(index)}`,
        resource: `/rows/${String(index)}`,
        result: 'success',
        details: { tenant: 'acme' },
      });
    }

    const first = await auditStorePort(store).events!({ tenant: 'acme', limit: 2 });
    expect(first.nextCursor).toBe('2');

    // Four matching entries, offset 2, limit 2: the page is the last one, and a
    // cursor here would send the caller looking for an empty fifth page.
    const second = await auditStorePort(store).events!({ tenant: 'acme', cursor: '2', limit: 2 });
    expect(second.events).toHaveLength(2);
    expect(second.nextCursor).toBeNull();
  });
});

describe('a configuration patch', () => {
  const schema =
    (properties: Record<string, unknown> | undefined): (() => Record<string, unknown>) =>
    () =>
      properties === undefined ? { type: 'object' } : { type: 'object', properties };

  it('AC-G161: names the schema when a rejected key had no message of its own', async () => {
    const port = configWatcherPort(watcher(reloaded({ success: false, failedKeys: ['edge.port'] })));
    const applied = await port.apply!({ 'edge.port': 1 }, { dryRun: false });

    expect(applied).toEqual({
      applied: false,
      rejected: [{ key: 'edge.port', reason: 'rejected by the configuration schema' }],
      restartRequired: [],
    });
  });

  it('AC-G162: joins every message a rejected key produced', async () => {
    const port = configWatcherPort(
      watcher(
        reloaded({
          success: false,
          failedKeys: ['edge.port'],
          validationResults: {
            'edge.port': {
              valid: false,
              warnings: [],
              errors: [schemaError('edge.port', 'must be a number'), schemaError('edge.port', 'must be positive')],
            },
          },
        }),
      ),
    );
    const applied = await port.apply!({ 'edge.port': -1 }, { dryRun: false });

    expect(applied.rejected).toEqual([{ key: 'edge.port', reason: 'must be a number; must be positive' }]);
  });

  it('AC-G163: refuses an undeclared key before the watcher sees the patch, naming what it declares', async () => {
    const target = watcher();
    const port = configWatcherPort(target, { schema: schema({ 'edge.port': {}, 'edge.host': {} }) });

    const applied = await port.apply!({ 'edge.upstreamnPort': 1 }, { dryRun: false });

    expect(applied).toEqual({
      applied: false,
      rejected: [
        {
          key: 'edge.upstreamnPort',
          reason:
            '"edge.upstreamnPort" is not a configuration key of this node; the published schema declares edge.port, edge.host',
        },
      ],
      restartRequired: [],
    });
    expect(target.reloads).toEqual([]);
  });

  it('AC-G164: says the schema declares none, rather than listing nothing', async () => {
    const port = configWatcherPort(watcher(), { schema: schema({}) });
    const applied = await port.apply!({ 'edge.port': 1 }, { dryRun: false });

    expect(applied.rejected).toEqual([
      {
        key: 'edge.port',
        reason: '"edge.port" is not a configuration key of this node, and its published schema declares none',
      },
    ]);
  });

  it('AC-G165: a schema with no key set cannot answer the question, so nothing is refused', async () => {
    const target = watcher();
    const port = configWatcherPort(target, { schema: schema(undefined) });

    const applied = await port.apply!({ anything: 1 }, { dryRun: false });

    expect(applied.applied).toBe(true);
    expect(target.reloads).toEqual([{ anything: 1 }]);
  });

  it('AC-G165b: a document whose properties field is null has no key set either', async () => {
    // `typeof null` is `'object'`, so the null check is the only thing standing
    // between this document and `Object.keys(null)` — which would be a 500 from a
    // schema a host published, not a refusal.
    const target = watcher();
    const port = configWatcherPort(target, { schema: () => ({ type: 'object', properties: null }) });

    const applied = await port.apply!({ anything: 1 }, { dryRun: false });

    expect(applied.applied).toBe(true);
    expect(target.reloads).toEqual([{ anything: 1 }]);
  });

  it('AC-G166: a patch of declared keys reaches the watcher untouched', async () => {
    const target = watcher();
    const port = configWatcherPort(target, { schema: schema({ 'edge.port': {} }) });

    await port.apply!({ 'edge.port': 9 }, { dryRun: true });

    expect(target.reloads).toEqual([{ 'edge.port': 9 }]);
  });

  it('AC-G167: a host that stages keys ahead of its schema keeps that right', async () => {
    const target = watcher();
    const port = configWatcherPort(target, { schema: schema({ 'edge.port': {} }), rejectUnknownKeys: false });

    const applied = await port.apply!({ 'edge.future': 1 }, { dryRun: false });

    expect(applied.applied).toBe(true);
    expect(target.reloads).toEqual([{ 'edge.future': 1 }]);
  });

  it('AC-G168: reports the keys a change cannot apply without a restart', async () => {
    const target = watcher(reloaded({ changedKeys: ['cluster.id'] }));
    const port = configWatcherPort(target, { restartRequired: (keys) => keys.map((key) => `${key} (restart)`) });

    const applied = await port.apply!({ 'cluster.id': 'b' }, { dryRun: false });

    expect(applied.restartRequired).toEqual(['cluster.id (restart)']);
  });

  it('AC-G169: publishes the schema it was given, and no schema when it was given none', () => {
    const withSchema = configWatcherPort(watcher(), { schema: schema({ 'edge.port': {} }) });
    const without = configWatcherPort(watcher());

    expect(withSchema.schema?.()).toEqual({ type: 'object', properties: { 'edge.port': {} } });
    expect(without.schema).toBeUndefined();
  });
});

describe('who a refusal blames', () => {
  it('AC-G170: a governance refusal is re-thrown as a caller error', async () => {
    const tree = new QuotaTree();
    const port = quotaScopesPort(tree);

    await expect(port.put!('t/a', { concurrency: -1, rows: 1, bytes: 1 })).rejects.toBeInstanceOf(PortRejectionError);
  });

  it('AC-G171: an experiment refusal is re-thrown as a caller error', async () => {
    const runner: IExperimentRunner = {
      define: () => undefined,
      start: () => Promise.reject(new ExperimentError('no experiment suite is registered as "x"')),
      get: () => null,
    };
    await expect(experimentRunsPort(runner).start!({ suite: 'x' })).rejects.toBeInstanceOf(PortRejectionError);
  });

  it('AC-G172: any other failure is left alone, so it becomes a 500 and pages somebody', async () => {
    const store: GovernanceStore<{ scope: string; limits: QuotaLimits }> = {
      load: () => Promise.resolve(null),
      save: () => Promise.reject(new Error('the disk is full')),
    };
    const port = quotaScopesPort(new QuotaTree({ store }));

    const error = await Promise.resolve(port.put!('t/a', { concurrency: 1, rows: 1, bytes: 1 })).then(
      () => null,
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PortRejectionError);
    expect((error as Error).message).toBe('the disk is full');
  });

  it("AC-G173: a governance error keeps its message, because that is the operator's instruction", async () => {
    const tree = new QuotaTree();
    const port = quotaScopesPort(tree);

    const error = await Promise.resolve(port.put!('t//a', { concurrency: 1, rows: 1, bytes: 1 })).then(
      () => null,
      (reason: unknown) => reason,
    );

    expect((error as Error).message).toBe('scope "t//a" has a segment must be a non-empty string');
    expect((error as Error).message).not.toBe(new GovernanceError('').message);
  });
});
