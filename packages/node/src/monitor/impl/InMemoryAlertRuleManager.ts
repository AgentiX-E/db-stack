/**
 * InMemoryAlertRuleManager — IAlertRuleManager implementation.
 *
 * Manages alert rules in memory. The surface is exactly the published
 * `IAlertRuleManager` contract: create, update, delete, silence and evaluate.
 * {@link evaluateSnapshot} checks enabled rules against a provided snapshot;
 * the interface now says so, and the class declares that it implements it, so
 * the compiler checks the claim instead of trusting the comment.
 *
 * @module @agentix-e/db-node/monitor/impl
 */

import type { AlertRule, IAlertRuleManager, TriggeredAlert } from '../interfaces/index.js';
import { createMonotonicClock, type MonotonicClock } from '../../core/index.js';

interface RuleEntry {
  rule: AlertRule;
  enabled: boolean;
}

/**
 * In-memory alert rule manager.
 */
export class InMemoryAlertRuleManager implements IAlertRuleManager {
  private readonly _rules = new Map<string, RuleEntry>();
  private readonly _silencedUntil = new Map<string, number>();
  private readonly _clock: MonotonicClock;

  constructor(clock?: MonotonicClock) {
    this._clock = createMonotonicClock(() => (clock ?? { now: Date.now }).now());
  }

  /**
   * Create a new alert rule.
   */
  createRule(rule: AlertRule): Promise<string> {
    const id = rule.id ?? `rule-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this._rules.set(id, {
      rule: { ...rule, id },
      enabled: rule.enabled !== false,
    });
    return Promise.resolve(id);
  }

  /**
   * Update an existing alert rule.
   */
  updateRule(id: string, rule: Partial<AlertRule>): Promise<void> {
    const existing = this._rules.get(id);
    if (!existing) {
      return Promise.reject(new Error(`Rule not found: ${id}`));
    }
    existing.rule = { ...existing.rule, ...rule, id };
    if (rule.enabled !== undefined) {
      existing.enabled = rule.enabled;
    }
    return Promise.resolve();
  }

  /**
   * Delete an alert rule.
   */
  deleteRule(id: string): Promise<void> {
    this._rules.delete(id);
    this._silencedUntil.delete(id);
    return Promise.resolve();
  }

  /**
   * Silence a rule for a specified duration.
   */
  silenceRule(id: string, durationMs: number): Promise<void> {
    this._silencedUntil.set(id, this._clock.now() + durationMs);
    return Promise.resolve();
  }

  /**
   * Evaluate rules against a snapshot of values.
   * @param snapshot — Record of metric name → current value
   */
  evaluateSnapshot(snapshot: Record<string, number>): TriggeredAlert[] {
    const triggered: TriggeredAlert[] = [];
    const now = new Date();

    for (const [id, entry] of this._rules) {
      if (!entry.enabled) continue;

      // Check silence
      const silencedUntil = this._silencedUntil.get(id);
      if (silencedUntil && this._clock.now() < silencedUntil) continue;

      const rule = entry.rule;
      const currentValue = snapshot[rule.metric];

      // Every comparison below answers false for undefined, so this guard
      // only narrows the type for noUncheckedIndexedAccess.
      // Stryker disable next-line ConditionalExpression -- dropping the guard leaves the same refusal for a missing metric.
      if (currentValue === undefined) continue;

      let isTriggered: boolean;
      switch (rule.condition) {
        case 'gt':
          isTriggered = currentValue > rule.threshold;
          break;
        case 'lt':
          isTriggered = currentValue < rule.threshold;
          break;
        case 'eq':
          isTriggered = currentValue === rule.threshold;
          break;
        case 'lte':
          isTriggered = currentValue <= rule.threshold;
          break;
        default:
          isTriggered = currentValue >= rule.threshold;
      }

      if (isTriggered) {
        triggered.push({
          ruleId: id,
          ruleName: rule.name,
          severity: rule.severity,
          value: currentValue,
          threshold: rule.threshold,
          triggeredAt: now,
          message: `${rule.name}: ${currentValue} ${rule.condition} ${rule.threshold}`,
        });
      }
    }

    return triggered;
  }
}
