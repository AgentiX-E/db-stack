/**
 * IT-334 — paired audit operations are reported in op-id order, not insertion order.
 *
 * `verifyPairedTrails` states that results are ordered by name and by op id,
 * independent of the input map's insertion order. The chains are walked in name order,
 * so the occurrence map's insertion order is the order entries happen to appear inside
 * the first chain that mentions them. A trail whose first chain records a later op id
 * first would put `paired` and `unpaired` in that order without the sort, and an
 * operator comparing two reports would see them differ for no reason.
 */

import { describe, expect, it } from 'vitest';

import { GENESIS_DIGEST, sealEntry, verifyPairedTrails } from '../impl/auditChain.js';
import type { AuditEntry } from '../../core/types.js';

function chain(writer: string, ids: string[]): AuditEntry[] {
  const out: AuditEntry[] = [];
  let prev = GENESIS_DIGEST;
  ids.forEach((traceId, index) => {
    const base: AuditEntry = {
      id: `${writer}-${index}`,
      timestamp: '2026-01-01T00:00:00.000Z',
      operation: 'write',
      actor: 'alice',
      resource: 'orders',
      result: 'success',
      severity: 'info',
      ...(traceId === '' ? {} : { traceId }),
    };
    const link = sealEntry(base, writer, index + 1, prev);
    out.push({ ...base, chain: link });
    prev = link.hash;
  });
  return out;
}

describe('IT-334 — pairing reports follow op id order, not encounter order', () => {
  it('orders paired ops by op id when the first chain names them in reverse order', () => {
    const platform = chain('platform', ['op-z', 'op-a']);
    const tenant = chain('tenant/acme', ['op-a', 'op-z']);
    const report = verifyPairedTrails({ platform, 'tenant/acme': tenant });

    expect(report.ok).toBe(true);
    expect(report.paired).toEqual(['op-a', 'op-z']);
  });

  it('orders unpaired ops by op id when the first chain names them in reverse order', () => {
    const platform = chain('platform', ['op-z', 'op-a']);
    const tenant = chain('tenant/acme', ['op-m']);
    const report = verifyPairedTrails({ platform, 'tenant/acme': tenant });

    expect(report.ok).toBe(false);
    expect(report.unpaired.map((entry) => entry.opId)).toEqual(['op-a', 'op-m', 'op-z']);
  });
});
