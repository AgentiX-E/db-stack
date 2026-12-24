/**
 * IT-392 — the exact refusal sentences and numeric/list boundaries of the
 * caller-supplied audit projection vocabulary.
 *
 * The projection's vocabulary is a wire contract between nodes: every malformed
 * list, path and selector is refused with a named code and a sentence an operator
 * can act on. These cases pin each sentence and the boundary that decides whether
 * a value enters the summary.
 */

import { describe, expect, it } from 'vitest';

import { AuditProjectionError, normalizeProjectionVocabulary, projectAudit } from '../../index';
import type { AuditEnvelope } from '../../audit/AuditRegister';

function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AuditProjectionError);
    expect((error as AuditProjectionError).code).toBe('E_AUDIT_PROJECTION_VOCABULARY');
    return (error as Error).message;
  }
  return '<accepted>';
}

function envelope(lsn: number, details: Record<string, unknown>): AuditEnvelope {
  return {
    lsn,
    epoch: 0,
    idempotencyKey: `key-${lsn}`,
    causalParentHash: null,
    entry: {
      id: `entry-${lsn}`,
      timestamp: '2026-12-17T00:00:00.000Z',
      operation: 'op',
      actor: 'actor',
      resource: 'record',
      result: 'success',
      severity: 'info',
      details,
      chain: { writer: 'w', seq: lsn, prev: 'a'.repeat(64), hash: 'b'.repeat(64) },
    },
  } as unknown as AuditEnvelope;
}

describe('IT-392 audit projection vocabulary messages', () => {
  it('keeps every label-list refusal sentence', () => {
    const list = (label: string) => `audit projection vocabulary ${label}`;
    expect(messageOf(() => normalizeProjectionVocabulary({ id: 'x', operations: 7 as never }))).toBe(
      `${list('operations')} must be an array`,
    );
    expect(messageOf(() => normalizeProjectionVocabulary({ id: 'x', operations: 'one' as never }))).toBe(
      `${list('operations')} must be an array`,
    );
    expect(messageOf(() => normalizeProjectionVocabulary({ id: 'x', operations: { 0: 'a' } as never }))).toBe(
      `${list('operations')} must be an array`,
    );
    expect(messageOf(() => normalizeProjectionVocabulary({ id: 'x', results: 7 as never }))).toBe(
      `${list('results')} must be an array`,
    );
    for (const bad of [1, null, '']) {
      expect(messageOf(() => normalizeProjectionVocabulary({ id: 'x', operations: [bad as never] }))).toBe(
        `${list('operations')} entries must be non-empty strings`,
      );
    }
    expect(messageOf(() => normalizeProjectionVocabulary({ id: 'x', operations: ['other'] }))).toBe(
      `${list('operations')} must not declare the reserved label 'other'`,
    );
    expect(messageOf(() => normalizeProjectionVocabulary({ id: 'x', results: ['other'] }))).toBe(
      `${list('results')} must not declare the reserved label 'other'`,
    );
    expect(messageOf(() => normalizeProjectionVocabulary({ id: 'x', operations: ['a', 'a'] }))).toBe(
      `${list('operations')} repeats a`,
    );
    expect(messageOf(() => normalizeProjectionVocabulary({ id: 'x', results: ['success', 'success'] }))).toBe(
      `${list('results')} repeats success`,
    );
  });

  it('defaults omitted operations to an empty label list', () => {
    const normalized = normalizeProjectionVocabulary({ id: 'omitted' });
    expect(normalized.operations).toEqual([]);
    expect(normalized.results).toEqual(['success', 'failure', 'denied']);
    expect(normalized.numericFields).toEqual([]);
    const projection = projectAudit([envelope(1, {})], { vocabulary: { id: 'omitted' } });
    expect(projection.operations).toEqual({ other: 1 });
    expect(Object.keys(projection.operations)).not.toContain('Stryker was here');
  });

  it('keeps every object, id and numeric-list refusal sentence', () => {
    for (const bad of [null, [], 5, 'x', true]) {
      expect(messageOf(() => normalizeProjectionVocabulary(bad as never))).toBe(
        'audit projection vocabulary must be an object',
      );
    }
    for (const bad of ['', 7, null, undefined]) {
      expect(messageOf(() => normalizeProjectionVocabulary({ id: bad as unknown as string } as never))).toBe(
        'audit projection vocabulary id must be a non-empty string',
      );
    }
    for (const bad of ['n', 5, {}, true]) {
      expect(messageOf(() => normalizeProjectionVocabulary({ id: 'x', numericFields: bad as never }))).toBe(
        'audit projection vocabulary numericFields must be an array',
      );
    }
    for (const bad of [null, [], 5, 'n', true]) {
      expect(messageOf(() => normalizeProjectionVocabulary({ id: 'x', numericFields: [bad as never] }))).toBe(
        'audit projection vocabulary numericFields entries must be objects',
      );
    }
    for (const bad of ['', 7, null, undefined]) {
      expect(
        messageOf(() => normalizeProjectionVocabulary({ id: 'x', numericFields: [{ name: bad as never, path: 'n' }] })),
      ).toBe('audit projection vocabulary numeric field name must be a non-empty string');
    }
    expect(
      messageOf(() => normalizeProjectionVocabulary({ id: 'x', numericFields: [{ name: 'other', path: 'n' }] })),
    ).toBe("audit projection vocabulary numeric field must not use the reserved name 'other'");
    expect(
      messageOf(() =>
        normalizeProjectionVocabulary({
          id: 'x',
          numericFields: [
            { name: 'n', path: 'a' },
            { name: 'n', path: 'b' },
          ],
        }),
      ),
    ).toBe('audit projection vocabulary repeats numeric field n');
  });

  it('keeps every numeric path refusal sentence', () => {
    const select = (path: unknown) =>
      messageOf(() => normalizeProjectionVocabulary({ id: 'x', numericFields: [{ name: 'n', path: path as string }] }));
    for (const bad of ['', 7, null, undefined, []]) {
      expect(select(bad)).toBe('audit projection vocabulary numeric field path must be a non-empty string');
    }
    for (const bad of ['a..b', 'a-b', '.a', 'a.', 'a b', 'a.b-c']) {
      expect(select(bad)).toBe(`audit projection vocabulary numeric field path ${bad} is not a plain dot path`);
    }
    for (const bad of ['__proto__.x', 'constructor.x', 'prototype.x', 'a.__proto__']) {
      expect(select(bad)).toBe(`audit projection vocabulary numeric field path ${bad} is not a plain dot path`);
    }
    expect(select('details')).toBe('audit projection vocabulary numeric field path details names no field');
  });

  it('walks only plain objects for a numeric path and counts only finite numbers', () => {
    const envelopes = [
      envelope(1, { a: null }),
      envelope(2, { a: [] }),
      envelope(3, { a: 5 }),
      envelope(4, { a: { b: 2 } }),
      envelope(5, { a: { b: Infinity } }),
      envelope(6, { a: { b: NaN } }),
      envelope(7, { a: { b: '3' } }),
      envelope(8, { a: { b: 2 } }),
    ];
    const projection = projectAudit(envelopes, {
      vocabulary: { id: 'edges', numericFields: [{ name: 'n', path: 'details.a.b' }] },
    });
    expect(projection.numeric).toEqual([{ name: 'n', rows: [{ value: 2, count: 2 }] }]);
  });
});
