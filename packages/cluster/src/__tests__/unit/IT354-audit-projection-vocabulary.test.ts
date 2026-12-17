/**
 * IT-354 — the caller-supplied projection vocabulary (issue #21).
 *
 * The projection used to own one consumer's operation labels and one consumer's
 * numeric field. It now owns no domain label at all: the caller supplies a
 * vocabulary, unknown labels fold into `other`, and the vocabulary identity is part
 * of the projection body and therefore of its digest. These cases pin the custom
 * vocabulary, the neutral default, the digest binding, the numeric selectors and
 * every named refusal.
 */

import { describe, expect, it } from 'vitest';

import { canonicalJson, chainDigest } from '@agentix-e/db-node/audit';
import {
  AUDIT_PROJECTION_DOMAIN,
  AUDIT_PROJECTION_VERSION,
  AUDIT_VOCABULARY_DOMAIN,
  AuditProjectionError,
  DEFAULT_PROJECTION_VOCABULARY,
  normalizeProjectionVocabulary,
  projectAudit,
  projectVocabularyIdentity,
  type AuditProjectionVocabulary,
} from '../../index';
import type { AuditEnvelope } from '../../audit/AuditRegister';
import type { AuditEntry } from '@agentix-e/db-node/core/types';

function envelope(
  lsn: number,
  operation: string,
  options: { result?: AuditEntry['result']; details?: Record<string, unknown>; writer?: string } = {},
): AuditEnvelope {
  const writer = options.writer ?? 'platform';
  const entry: AuditEntry = {
    id: `entry-${lsn}`,
    timestamp: '2026-12-17T00:00:00.000Z',
    operation,
    actor: 'actor-1',
    resource: `record/${lsn}`,
    result: options.result ?? 'success',
    severity: 'info',
    ...(options.details === undefined ? {} : { details: options.details }),
    chain: { writer, seq: lsn, prev: 'a'.repeat(64), hash: String(lsn).repeat(64).slice(0, 64) },
  };
  return { lsn, epoch: 0, idempotencyKey: `key-${lsn}`, causalParentHash: null, entry };
}

function refusal(fn: () => unknown): AuditProjectionError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(AuditProjectionError);
  expect((caught as AuditProjectionError).code).toBe('E_AUDIT_PROJECTION_VOCABULARY');
  expect((caught as AuditProjectionError).reason).toBe('vocabulary');
  return caught as AuditProjectionError;
}

const ENVELOPES = [
  envelope(1, 'order.create', { details: { generation: 2, nested: { depth: 4 } } }),
  envelope(2, 'order.approve', { result: 'denied', details: { generation: 1, skip: 'text' } }),
  envelope(3, 'order.create', { details: { generation: 2, nested: { depth: 1 } } }),
  envelope(4, 'unlisted.operation', { details: { generation: -1 } }),
];

describe('IT-354.1 — default vocabulary owns no domain labels', () => {
  it('declares no operations or numeric fields and keeps the three carrier results', () => {
    expect(DEFAULT_PROJECTION_VOCABULARY).toEqual({
      id: 'default',
      operations: [],
      results: ['success', 'failure', 'denied'],
      numericFields: [],
    });
    const projection = projectAudit(ENVELOPES);
    expect(projection.version).toBe(AUDIT_PROJECTION_VERSION);
    expect(projection.vocabulary.id).toBe('default');
    expect(projection.operations).toEqual({ other: 4 });
    expect(projection.numeric).toEqual([]);
    expect(projection.results).toEqual({ success: 3, failure: 0, denied: 1, other: 0 });
  });
});

describe('IT-354.2 — a custom vocabulary counts declared labels and folds the rest', () => {
  it('counts named operations and folds unknown ones into other', () => {
    const vocabulary: AuditProjectionVocabulary = {
      id: 'orders',
      operations: ['order.create', 'order.approve'],
    };
    const projection = projectAudit(ENVELOPES, { vocabulary });
    expect(projection.operations).toEqual({ 'order.create': 2, 'order.approve': 1, other: 1 });
    expect(Object.keys(projection.operations).sort()).toEqual(['order.approve', 'order.create', 'other']);
  });

  it('bounds result keys by the declared result list', () => {
    const projection = projectAudit(ENVELOPES, {
      vocabulary: { id: 'custom-results', results: ['success'] },
    });
    expect(projection.results).toEqual({ success: 3, other: 1 });
  });

  it('summarizes numeric selectors sorted by value and ignores non-numeric values', () => {
    const projection = projectAudit(ENVELOPES, {
      vocabulary: {
        id: 'orders',
        operations: ['order.create'],
        numericFields: [
          { name: 'generation', path: 'details.generation' },
          { name: 'depth', path: 'nested.depth' },
          { name: 'missing', path: 'details.nothing.here' },
        ],
      },
    });
    expect(projection.numeric).toEqual([
      {
        name: 'generation',
        rows: [
          { value: -1, count: 1 },
          { value: 1, count: 1 },
          { value: 2, count: 2 },
        ],
      },
      {
        name: 'depth',
        rows: [
          { value: 1, count: 1 },
          { value: 4, count: 1 },
        ],
      },
      { name: 'missing', rows: [] },
    ]);
  });

  it('treats details-prefixed and unprefixed paths as the same field', () => {
    const withPrefix = projectAudit(ENVELOPES, {
      vocabulary: { id: 'orders', numericFields: [{ name: 'g', path: 'details.generation' }] },
    });
    const withoutPrefix = projectAudit(ENVELOPES, {
      vocabulary: { id: 'orders', numericFields: [{ name: 'g', path: 'generation' }] },
    });
    expect(withPrefix.numeric).toEqual(withoutPrefix.numeric);
    // The declared path is part of the vocabulary definition, so two spellings are
    // two vocabularies with two identities even when they select the same rows.
    expect(withPrefix.vocabulary.digest).not.toBe(withoutPrefix.vocabulary.digest);
    expect(withPrefix.digest).not.toBe(withoutPrefix.digest);
  });

  it('ignores non-finite and non-number values and walks arrays as missing', () => {
    const values: AuditEnvelope[] = [
      envelope(1, 'order.create', { details: { n: Number.NaN } }),
      envelope(2, 'order.create', { details: { n: Number.POSITIVE_INFINITY } }),
      envelope(3, 'order.create', { details: { n: [1] } }),
      envelope(4, 'order.create', { details: { n: { v: 1 } } }),
      envelope(5, 'order.create', { details: undefined }),
    ];
    const projection = projectAudit(values, {
      vocabulary: { id: 'orders', numericFields: [{ name: 'n', path: 'details.n' }] },
    });
    expect(projection.numeric).toEqual([{ name: 'n', rows: [] }]);
  });
});

describe('IT-354.3 — the vocabulary identity binds the digest', () => {
  it('records id and digest and changes the projection digest with either', () => {
    const first = projectAudit(ENVELOPES, { vocabulary: { id: 'v1', operations: ['order.create'] } });
    const renamed = projectAudit(ENVELOPES, { vocabulary: { id: 'v2', operations: ['order.create'] } });
    const relabelled = projectAudit(ENVELOPES, { vocabulary: { id: 'v1', operations: ['order.approve'] } });
    expect(first.vocabulary.id).toBe('v1');
    expect(first.vocabulary.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set([first.digest, renamed.digest, relabelled.digest]).size).toBe(3);
  });

  it('derives the identity digest from the canonical normalized vocabulary', () => {
    const normalized = normalizeProjectionVocabulary({ id: 'v1', operations: ['order.create'] });
    const identity = projectVocabularyIdentity(normalized);
    expect(identity.digest).toBe(chainDigest(`${AUDIT_VOCABULARY_DOMAIN}\n${canonicalJson(normalized)}`));
    const projection = projectAudit(ENVELOPES, { vocabulary: { id: 'v1', operations: ['order.create'] } });
    expect(projection.vocabulary).toEqual(identity);
    const { digest, ...body } = projection;
    expect(digest).toBe(chainDigest(`${AUDIT_PROJECTION_DOMAIN}\n${canonicalJson(body)}`));
  });

  it('is deterministic for the same vocabulary declared in separate objects', () => {
    const one = projectAudit(ENVELOPES, {
      vocabulary: { id: 'v', operations: ['a', 'b'], numericFields: [{ name: 'n', path: 'n' }] },
    });
    const two = projectAudit(ENVELOPES, {
      vocabulary: { id: 'v', operations: ['a', 'b'], numericFields: [{ name: 'n', path: 'n' }] },
    });
    expect(two).toEqual(one);
  });
});

describe('IT-354.4 — malformed vocabularies are refused by name', () => {
  it('refuses a non-object, missing id or non-array lists', () => {
    refusal(() => normalizeProjectionVocabulary(null as unknown as AuditProjectionVocabulary));
    refusal(() => normalizeProjectionVocabulary([] as unknown as AuditProjectionVocabulary));
    refusal(() => normalizeProjectionVocabulary({ id: '' }));
    refusal(() => normalizeProjectionVocabulary({ id: 7 as unknown as string }));
    refusal(() => normalizeProjectionVocabulary({ id: 'x', operations: 'one' as unknown as readonly string[] }));
    refusal(() =>
      normalizeProjectionVocabulary({
        id: 'x',
        numericFields: 'n' as unknown as readonly { name: string; path: string }[],
      }),
    );
  });

  it('refuses empty, duplicate and reserved labels', () => {
    refusal(() => normalizeProjectionVocabulary({ id: 'x', operations: [''] }));
    refusal(() => normalizeProjectionVocabulary({ id: 'x', operations: [1 as unknown as string] }));
    refusal(() => normalizeProjectionVocabulary({ id: 'x', operations: ['a', 'a'] }));
    refusal(() => normalizeProjectionVocabulary({ id: 'x', operations: ['other'] }));
    refusal(() => normalizeProjectionVocabulary({ id: 'x', results: ['other'] }));
    refusal(() => normalizeProjectionVocabulary({ id: 'x', results: ['success', 'success'] }));
  });

  it('refuses malformed numeric selectors and unsafe paths', () => {
    refusal(() =>
      normalizeProjectionVocabulary({ id: 'x', numericFields: [null as unknown as { name: string; path: string }] }),
    );
    refusal(() => normalizeProjectionVocabulary({ id: 'x', numericFields: [{ name: '', path: 'n' }] }));
    refusal(() => normalizeProjectionVocabulary({ id: 'x', numericFields: [{ name: 'other', path: 'n' }] }));
    refusal(() =>
      normalizeProjectionVocabulary({
        id: 'x',
        numericFields: [
          { name: 'n', path: 'a' },
          { name: 'n', path: 'b' },
        ],
      }),
    );
    refusal(() => normalizeProjectionVocabulary({ id: 'x', numericFields: [{ name: 'n', path: '' }] }));
    refusal(() => normalizeProjectionVocabulary({ id: 'x', numericFields: [{ name: 'n', path: 'a..b' }] }));
    refusal(() => normalizeProjectionVocabulary({ id: 'x', numericFields: [{ name: 'n', path: 'a-b' }] }));
    refusal(() => normalizeProjectionVocabulary({ id: 'x', numericFields: [{ name: 'n', path: 'details' }] }));
    refusal(() =>
      normalizeProjectionVocabulary({ id: 'x', numericFields: [{ name: 'n', path: 'details.__proto__.x' }] }),
    );
    refusal(() => normalizeProjectionVocabulary({ id: 'x', numericFields: [{ name: 'n', path: 'constructor.x' }] }));
  });

  it('validates the vocabulary before looking at the trail', () => {
    const error = refusal(() => projectAudit([], { vocabulary: { id: '' }, upTo: -5 }));
    expect(error.message).toContain('vocabulary id');
  });
});
