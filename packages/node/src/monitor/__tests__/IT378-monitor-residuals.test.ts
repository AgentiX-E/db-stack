/**
 * IT-378 — residual cases for the alert rule manager and the quota manager.
 *
 * The two files decide whether an alert is suppressed and whether a role's
 * work is refused. Each case pins a value an operator would notice: the exact
 * refusal a quota returns, the boundary a silence expires on, the payload an
 * alert carries, and the copies handed out so a caller cannot edit stored state.
 */

import { describe, it, expect, vi } from 'vitest';
import { InMemoryAlertRuleManager } from '../impl/InMemoryAlertRuleManager.js';
import { InMemoryResourceQuotaManager } from '../impl/InMemoryResourceQuotaManager.js';
import { createMonotonicClock } from '../../core/index.js';
import type { AlertRule, IResourceQuota } from '../interfaces/index.js';

function rule(over: Partial<AlertRule> = {}): AlertRule {
  return {
    id: 'r1',
    name: 'High CPU',
    metric: 'cpu',
    condition: 'gt',
    threshold: 90,
    durationMs: 60_000,
    severity: 'critical',
    enabled: true,
    ...over,
  };
}

function quota(over: Partial<IResourceQuota> = {}): IResourceQuota {
  return {
    cpuLimit: 4,
    memoryLimitMB: 8,
    connectionLimit: 3,
    queryRateLimit: 2,
    ...over,
  };
}

describe('InMemoryAlertRuleManager residuals', () => {
  it('returns the full triggered payload with the documented message', async () => {
    const manager = new InMemoryAlertRuleManager();
    await manager.createRule(rule());
    const triggered = manager.evaluateSnapshot({ cpu: 95 });
    expect(triggered).toHaveLength(1);
    const alert = triggered[0]!;
    expect(alert.ruleId).toBe('r1');
    expect(alert.ruleName).toBe('High CPU');
    expect(alert.severity).toBe('critical');
    expect(alert.value).toBe(95);
    expect(alert.threshold).toBe(90);
    expect(alert.triggeredAt).toBeInstanceOf(Date);
    expect(alert.message).toBe('High CPU: 95 gt 90');
  });

  it('keeps a copy of the rule it was handed', async () => {
    const manager = new InMemoryAlertRuleManager();
    const input = rule();
    await manager.createRule(input);
    input.threshold = 1;
    input.name = 'Changed';
    expect(manager.evaluateSnapshot({ cpu: 50 })).toHaveLength(0);
    const triggered = manager.evaluateSnapshot({ cpu: 95 });
    expect(triggered).toHaveLength(1);
    expect(triggered[0]!.ruleName).toBe('High CPU');
    expect(triggered[0]!.threshold).toBe(90);
  });

  it('defaults a rule to enabled when the field is absent', async () => {
    const manager = new InMemoryAlertRuleManager();
    const withoutEnabled = {
      name: 'Implicit',
      metric: 'cpu',
      condition: 'gt',
      threshold: 10,
      durationMs: 1000,
      severity: 'info',
    } as unknown as AlertRule;
    await manager.createRule(withoutEnabled);
    expect(manager.evaluateSnapshot({ cpu: 11 })).toHaveLength(1);
  });

  it('updateRule keeps the id and leaves enabled untouched when absent from the patch', async () => {
    const manager = new InMemoryAlertRuleManager();
    await manager.createRule(rule());
    await manager.updateRule('r1', { enabled: false, threshold: 95 });
    await manager.updateRule('r1', { threshold: 80 });
    expect(manager.evaluateSnapshot({ cpu: 99 })).toHaveLength(0);

    await manager.updateRule('r1', { enabled: true, id: 'other' } as Partial<AlertRule>);
    const triggered = manager.evaluateSnapshot({ cpu: 99 });
    expect(triggered).toHaveLength(1);
    expect(triggered[0]!.ruleId).toBe('r1');
    expect(triggered[0]!.threshold).toBe(80);
  });

  it('suppresses until the exact silence boundary and fires on it', async () => {
    let t = 1_000_000;
    const clock = createMonotonicClock(() => t);
    const manager = new InMemoryAlertRuleManager(clock);
    await manager.createRule(rule());
    await manager.silenceRule('r1', 1000);

    t = 1_000_999;
    expect(manager.evaluateSnapshot({ cpu: 95 })).toHaveLength(0);
    t = 1_001_000;
    expect(manager.evaluateSnapshot({ cpu: 95 })).toHaveLength(1);
  });

  it('deleteRule clears the silence so a re-created rule fires immediately', async () => {
    const manager = new InMemoryAlertRuleManager();
    await manager.createRule(rule());
    await manager.silenceRule('r1', 60_000);
    await manager.deleteRule('r1');
    await manager.createRule(rule());
    expect(manager.evaluateSnapshot({ cpu: 95 })).toHaveLength(1);
  });

  it('generates an id from the timestamp and a six-character suffix', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.123456789);
    try {
      const manager = new InMemoryAlertRuleManager();
      const id = await manager.createRule(rule({ id: undefined }));
      const suffix = (0.123456789).toString(36).slice(2, 8);
      expect(suffix).toHaveLength(6);
      expect(id).toBe(`rule-1700000000000-${suffix}`);
    } finally {
      nowSpy.mockRestore();
      randomSpy.mockRestore();
    }
  });

  it('does not fire eq for a value below the threshold', async () => {
    const manager = new InMemoryAlertRuleManager();
    await manager.createRule(rule({ id: 'r-eq', condition: 'eq', threshold: 10 }));
    expect(manager.evaluateSnapshot({ cpu: 10 })).toHaveLength(1);
    expect(manager.evaluateSnapshot({ cpu: 9 })).toHaveLength(0);
    expect(manager.evaluateSnapshot({ cpu: 11 })).toHaveLength(0);
  });

  it('reads an unknown condition as gte at the equality boundary', async () => {
    const manager = new InMemoryAlertRuleManager();
    await manager.createRule(
      rule({ id: 'r2', condition: 'unknown' as unknown as AlertRule['condition'], threshold: 10 }),
    );
    expect(manager.evaluateSnapshot({ cpu: 10 })).toHaveLength(1);
    expect(manager.evaluateSnapshot({ cpu: 9 })).toHaveLength(0);
  });
});

describe('InMemoryResourceQuotaManager residuals', () => {
  it('reports the default configuration and returns a copy of it', () => {
    const manager = new InMemoryResourceQuotaManager();
    expect(manager.getConfig()).toEqual({
      maxMemoryMB: 8192,
      maxQueriesPerSec: 1000,
      maxConnections: 200,
    });
    manager.updateConfig({ maxConnections: 10 });
    expect(manager.getConfig()).toEqual({
      maxMemoryMB: 8192,
      maxQueriesPerSec: 1000,
      maxConnections: 10,
    });
    const config = manager.getConfig();
    config.maxMemoryMB = 1;
    expect(manager.getConfig().maxMemoryMB).toBe(8192);
  });

  it('allows usage exactly on every global limit and refuses in a fixed order', () => {
    const manager = new InMemoryResourceQuotaManager();
    manager.updateConfig({ maxMemoryMB: 10, maxQueriesPerSec: 20, maxConnections: 30 });
    expect(manager.checkResource({ memoryMB: 10, queriesPerSec: 20, connections: 30 })).toEqual({
      allowed: true,
    });
    expect(manager.checkResource({ memoryMB: 11, queriesPerSec: 21, connections: 31 })).toEqual({
      allowed: false,
      reason: 'memory',
    });
    expect(manager.checkResource({ memoryMB: 10, queriesPerSec: 21, connections: 31 })).toEqual({
      allowed: false,
      reason: 'qps',
    });
    expect(manager.checkResource({ memoryMB: 10, queriesPerSec: 20, connections: 31 })).toEqual({
      allowed: false,
      reason: 'connections',
    });
  });

  it('replaces a quota and resets that role usage to zero', async () => {
    const manager = new InMemoryResourceQuotaManager();
    await manager.setQuota('user', quota());
    manager.setRoleUsage('user', { cpu: 4, memoryMB: 8, connections: 3, queryRate: 2 });
    await manager.setQuota('user', quota({ cpuLimit: 10 }));
    expect(await manager.getUsage('user')).toEqual({
      cpu: 0,
      memoryMB: 0,
      connections: 0,
      queryRate: 0,
    });
    expect(await manager.getQuota('user')).toEqual(quota({ cpuLimit: 10 }));
    expect(await manager.checkQuota('user')).toEqual({ allowed: true });
  });

  it('hands out copies from getQuota and getUsage', async () => {
    const manager = new InMemoryResourceQuotaManager();
    await manager.setQuota('user', quota());
    const returnedQuota = (await manager.getQuota('user'))!;
    returnedQuota.cpuLimit = 999;
    expect((await manager.getQuota('user'))!.cpuLimit).toBe(4);

    manager.setRoleUsage('user', { cpu: 2 });
    const returnedUsage = await manager.getUsage('user');
    returnedUsage.cpu = 99;
    expect((await manager.getUsage('user')).cpu).toBe(2);
  });

  it('refuses each role limit with the exact message and allows on the boundary', async () => {
    const manager = new InMemoryResourceQuotaManager();
    await manager.setQuota('user', quota());
    manager.setRoleUsage('user', { cpu: 4, memoryMB: 8, connections: 3, queryRate: 2 });
    expect(await manager.checkQuota('user')).toEqual({ allowed: true });

    manager.setRoleUsage('user', { cpu: 5, memoryMB: 9, connections: 4, queryRate: 3 });
    expect(await manager.checkQuota('user')).toEqual({
      allowed: false,
      reason: 'CPU limit exceeded: 5 > 4',
    });

    manager.setRoleUsage('user', { cpu: 4 });
    expect(await manager.checkQuota('user')).toEqual({
      allowed: false,
      reason: 'Memory limit exceeded: 9 > 8',
    });

    manager.setRoleUsage('user', { memoryMB: 8 });
    expect(await manager.checkQuota('user')).toEqual({
      allowed: false,
      reason: 'Connection limit exceeded: 4 > 3',
    });

    manager.setRoleUsage('user', { connections: 3 });
    expect(await manager.checkQuota('user')).toEqual({
      allowed: false,
      reason: 'Query rate limit exceeded: 3 > 2',
    });

    manager.setRoleUsage('user', { queryRate: 2 });
    expect(await manager.checkQuota('user')).toEqual({ allowed: true });
  });

  it('updates each role usage field independently and ignores unknown roles', async () => {
    const manager = new InMemoryResourceQuotaManager();
    await manager.setQuota('user', quota());
    manager.setRoleUsage('user', { cpu: 1, memoryMB: 2, connections: 3, queryRate: 4 });
    manager.setRoleUsage('user', { cpu: 5 });
    manager.setRoleUsage('user', { memoryMB: 6 });
    manager.setRoleUsage('user', { connections: 7 });
    manager.setRoleUsage('user', { queryRate: 8 });
    expect(await manager.getUsage('user')).toEqual({
      cpu: 5,
      memoryMB: 6,
      connections: 7,
      queryRate: 8,
    });
    manager.setRoleUsage('missing', { cpu: 1 });
    expect(await manager.getUsage('missing')).toEqual({
      cpu: 0,
      memoryMB: 0,
      connections: 0,
      queryRate: 0,
    });
  });

  it('starts from a zero utilization snapshot before any usage is reported', () => {
    const manager = new InMemoryResourceQuotaManager();
    expect(manager.getUtilization()).toEqual({
      memoryBytes: 0,
      memoryLimitBytes: 8192 * 1024 * 1024,
      memoryUtilization: 0,
      queriesPerSec: 0,
      maxQueriesPerSec: 1000,
      cpuPercent: 0,
      connectionPool: { total: 0, active: 0, idle: 0, waiting: 0, maxSize: 200, utilization: 0 },
      diskUsedBytes: 0,
      diskFreeBytes: 0,
    });
  });

  it('leaves unnamed global limits untouched on updateConfig', () => {
    const manager = new InMemoryResourceQuotaManager();
    manager.updateConfig({ maxConnections: 10 });
    manager.updateConfig({ maxMemoryMB: 16 });
    expect(manager.getConfig()).toEqual({
      maxMemoryMB: 16,
      maxQueriesPerSec: 1000,
      maxConnections: 10,
    });
  });

  it('renders the full utilization snapshot and resets usage on clear while keeping limits', async () => {
    const manager = new InMemoryResourceQuotaManager();
    await manager.setQuota('user', quota());
    manager.updateConfig({ maxMemoryMB: 8, maxQueriesPerSec: 40, maxConnections: 10 });
    manager.setUsage({ memoryMB: 2, queriesPerSec: 15, connections: 4 });
    expect(manager.getUtilization()).toEqual({
      memoryBytes: 2 * 1024 * 1024,
      memoryLimitBytes: 8 * 1024 * 1024,
      memoryUtilization: 0.25,
      queriesPerSec: 15,
      maxQueriesPerSec: 40,
      cpuPercent: 0,
      connectionPool: { total: 4, active: 4, idle: 0, waiting: 0, maxSize: 10, utilization: 0.4 },
      diskUsedBytes: 0,
      diskFreeBytes: 0,
    });

    manager.setUsage({ connections: undefined });
    expect(manager.getUtilization().connectionPool.total).toBe(4);

    manager.clear();
    const after = manager.getUtilization();
    expect(after.memoryBytes).toBe(0);
    expect(after.queriesPerSec).toBe(0);
    expect(after.connectionPool.total).toBe(0);
    expect(manager.getConfig().maxMemoryMB).toBe(8);
    expect(await manager.getQuota('user')).toBeNull();
  });

  it('updates only the global usage fields that are named', () => {
    const manager = new InMemoryResourceQuotaManager();
    manager.setUsage({ memoryMB: 1, queriesPerSec: 2, connections: 3 });
    manager.setUsage({ memoryMB: 4 });
    expect(manager.getUtilization().queriesPerSec).toBe(2);
    expect(manager.getUtilization().connectionPool.total).toBe(3);
    expect(manager.getUtilization().memoryBytes).toBe(4 * 1024 * 1024);
  });
});
