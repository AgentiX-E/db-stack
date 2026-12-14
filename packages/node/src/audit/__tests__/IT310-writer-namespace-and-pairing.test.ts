/**
 * IT-310 — namespaced writer ids and cross-chain pairing (issue #15, ask 4).
 *
 * The hash chain is per writer, and writer ids are not validated. That is what
 * lets a deployment give each tenant its own chain today (`tenant/<id>`, with
 * `platform` for the shared chain) without changing a digest or a domain — and
 * what a future `assertIdentifier` would silently break. This file turns the
 * accident into a stated contract: `/` is legal in a writer id, every namespaced
 * writer gets its own sequence and genesis, and one `verifyTrail` pass verifies
 * the combined trail.
 *
 * The second half is correlation. `traceId` is inside the chain pre-image, so an
 * op id carried there cannot be altered without breaking the link. `verifyPairedTrails`
 * verifies each named chain and reports which ops appear in every chain and which
 * are unpaired — so "the platform's record and the tenant's record agree" is a
 * check, not an assertion.
 */
import { describe, it, expect } from 'vitest';
import { InMemoryAuditStore } from '../impl/InMemoryAuditStore.js';
import { GENESIS_DIGEST, sealEntry, verifyPairedTrails, verifyTrail } from '../impl/auditChain.js';
import type { AuditEntry } from '../../core/types.js';
import type { WriteAuditEntryOptions } from '../interfaces/index.js';

function writeOptions(overrides: Partial<WriteAuditEntryOptions> = {}): WriteAuditEntryOptions {
  return {
    operation: 'write',
    actor: 'alice',
    resource: 'orders',
    result: 'success',
    ...overrides,
  };
}

function entry(overrides: Partial<AuditEntry> = {}): AuditEntry {
  return {
    id: 'e1',
    timestamp: '2026-01-01T00:00:00.000Z',
    operation: 'write',
    actor: 'alice',
    resource: 'orders',
    result: 'success',
    severity: 'info',
    ...overrides,
  };
}

function sealed(
  id: string,
  writer: string,
  seq: number,
  prev: string,
  traceId?: string,
): { entry: AuditEntry; hash: string } {
  const base = entry({ id, traceId });
  const link = sealEntry(base, writer, seq, prev);
  return { entry: { ...base, chain: link }, hash: link.hash };
}

describe('IT-310.5 — a namespaced writer id is a sanctioned chain name', () => {
  it('tenant/<id> and platform each keep their own sequence from the genesis digest', async () => {
    const platform = new InMemoryAuditStore('platform');
    const acme = new InMemoryAuditStore('tenant/acme');
    await platform.write(writeOptions({ traceId: 'op-1' }));
    await acme.write(writeOptions({ traceId: 'op-1', resource: 'orders' }));
    await acme.write(writeOptions({ traceId: 'op-2', resource: 'orders' }));
    await platform.write(writeOptions({ traceId: 'op-2' }));

    const platformEntries = await platform.query({});
    const acmeEntries = await acme.query({});
    expect(platformEntries.map((e) => e.chain?.writer)).toEqual(['platform', 'platform']);
    expect(acmeEntries.map((e) => e.chain?.writer)).toEqual(['tenant/acme', 'tenant/acme']);
    expect(platformEntries.map((e) => e.chain?.seq)).toEqual([1, 2]);
    expect(acmeEntries.map((e) => e.chain?.seq)).toEqual([1, 2]);
    expect(platformEntries[0]!.chain?.prev).toBe(GENESIS_DIGEST);
    expect(acmeEntries[0]!.chain?.prev).toBe(GENESIS_DIGEST);
    // The slash is part of the writer id and therefore part of the pre-image.
    expect(acmeEntries[0]!.chain?.hash).not.toBe(
      sealEntry(entry({ id: acmeEntries[0]!.id, traceId: 'op-1' }), 'tenant', 1, GENESIS_DIGEST).hash,
    );

    const combined = [...platformEntries, ...acmeEntries];
    const verification = verifyTrail(combined);
    expect(verification.ok).toBe(true);
    expect(verification.writers).toBe(2);
    expect(verification.entries).toBe(4);
    expect((await platform.verify()).ok).toBe(true);
    expect((await acme.verify()).ok).toBe(true);
  });

  it('an edited entry in a namespaced chain is still named as content', async () => {
    const acme = new InMemoryAuditStore('tenant/acme');
    await acme.write(writeOptions());
    const entries = await acme.query({});
    const tampered: AuditEntry[] = [{ ...entries[0]!, operation: 'forged' }];
    const verification = verifyTrail(tampered);
    expect(verification.ok).toBe(false);
    expect(verification.firstFailure?.reason).toBe('content');
    expect(verification.firstFailure?.writer).toBe('tenant/acme');
  });

  it('an empty-segment namespaced writer is not rejected by the chain layer', () => {
    // Writer ids are labels, not paths: validation belongs to the host, and a
    // future validator must allow `/` or every tenant chain breaks silently.
    const first = sealed('a', 'tenant/a/b', 1, GENESIS_DIGEST, 'op');
    const second = sealed('b', 'tenant/a/b', 2, first.hash, 'op');
    expect(verifyTrail([first.entry, second.entry]).ok).toBe(true);
  });
});

describe('IT-310.6 — pairing two chains by op id', () => {
  const chain = (writer: string, ids: Array<string | undefined>): AuditEntry[] => {
    const out: AuditEntry[] = [];
    let prev = GENESIS_DIGEST;
    ids.forEach((traceId, index) => {
      const next = sealed(`${writer}-${index}`, writer, index + 1, prev, traceId);
      out.push(next.entry);
      prev = next.hash;
    });
    return out;
  };

  it('passes when both chains verify and every op appears in both', () => {
    const platform = chain('platform', ['op-1', 'op-2']);
    const tenant = chain('tenant/acme', ['op-2', 'op-1']);
    const report = verifyPairedTrails({ platform, 'tenant/acme': tenant });
    expect(report.ok).toBe(true);
    expect(report.paired).toEqual(['op-1', 'op-2']);
    expect(report.unpaired).toEqual([]);
    expect(report.untagged).toBe(0);
    expect(report.chains.map((c) => c.name)).toEqual(['platform', 'tenant/acme']);
    expect(report.chains.every((c) => c.verification.ok)).toBe(true);
  });

  it('names unpaired ops with where they appear and where they are missing', () => {
    const platform = chain('platform', ['op-1', 'op-only-platform']);
    const tenant = chain('tenant/acme', ['op-1', 'op-only-tenant']);
    const report = verifyPairedTrails({ platform, 'tenant/acme': tenant });
    expect(report.ok).toBe(false);
    expect(report.paired).toEqual(['op-1']);
    expect(report.unpaired).toEqual([
      { opId: 'op-only-platform', presentIn: ['platform'], missingFrom: ['tenant/acme'] },
      { opId: 'op-only-tenant', presentIn: ['tenant/acme'], missingFrom: ['platform'] },
    ]);
  });

  it('requires an op in every named chain when more than two are paired', () => {
    const platform = chain('platform', ['op-1', 'op-2']);
    const acme = chain('tenant/acme', ['op-1', 'op-2']);
    const beta = chain('tenant/beta', ['op-1']);
    const report = verifyPairedTrails({
      'tenant/beta': beta,
      platform,
      'tenant/acme': acme,
    });
    expect(report.ok).toBe(false);
    expect(report.chains.map((c) => c.name)).toEqual(['platform', 'tenant/acme', 'tenant/beta']);
    expect(report.paired).toEqual(['op-1']);
    expect(report.unpaired).toEqual([
      { opId: 'op-2', presentIn: ['platform', 'tenant/acme'], missingFrom: ['tenant/beta'] },
    ]);
  });

  it('fails when either chain does not verify, even if every op is paired', () => {
    const platform = chain('platform', ['op-1']);
    const tenant = chain('tenant/acme', ['op-1']);
    const broken = [{ ...tenant[0]!, operation: 'forged' }];
    const report = verifyPairedTrails({ platform, 'tenant/acme': broken });
    expect(report.ok).toBe(false);
    expect(report.paired).toEqual(['op-1']);
    expect(report.unpaired).toEqual([]);
    expect(report.chains.find((c) => c.name === 'tenant/acme')?.verification.ok).toBe(false);
  });

  it('counts entries without a traceId as untagged and does not treat them as paired ops', () => {
    const platform = chain('platform', ['op-1', undefined]);
    const tenant = chain('tenant/acme', ['op-1', '', undefined]);
    const report = verifyPairedTrails({ platform, 'tenant/acme': tenant });
    expect(report.ok).toBe(true);
    expect(report.paired).toEqual(['op-1']);
    expect(report.untagged).toBe(3);
  });

  it('an op repeated within a chain is still one op', () => {
    const platform = chain('platform', ['op-1', 'op-1']);
    const tenant = chain('tenant/acme', ['op-1']);
    const report = verifyPairedTrails({ platform, 'tenant/acme': tenant });
    expect(report.ok).toBe(true);
    expect(report.paired).toEqual(['op-1']);
  });

  it('reports an empty chain as verified with every other op unpaired', () => {
    const platform: AuditEntry[] = [];
    const tenant = chain('tenant/acme', ['op-1']);
    const report = verifyPairedTrails({ platform, 'tenant/acme': tenant });
    expect(report.ok).toBe(false);
    expect(report.paired).toEqual([]);
    expect(report.unpaired).toEqual([{ opId: 'op-1', presentIn: ['tenant/acme'], missingFrom: ['platform'] }]);
  });
});
