/**
 * IT-153 — a failover event carries the real error that caused the failure.
 *
 * types.ts documents FailoverEvent.error as "Error that caused the failure",
 * and docs/query-and-schema.md describes getFailoverHistory() as "Every node
 * that was skipped or failed over, with the reason". _failover() wrote a
 * hardcoded "Node X failed during query Y" and discarded the real
 * NodeResult.error the executor reported, so an operator reading the history
 * could not attribute a ECONNRESET from a timeout — the one thing the reason
 * field exists for.
 */

import { describe, it, expect } from 'vitest';
import { FederatedQueryRouter } from '../FederatedQueryRouter.js';
import type { FederatedNode, FederatedQuery, NodeResult } from '../types.js';

function makeNode(id: string): FederatedNode {
  return {
    id,
    host: 'localhost',
    port: 5432,
    role: 'primary',
    health: 'healthy',
    shardIds: ['s1'],
    weight: 0.5,
    capabilities: ['read', 'write'],
    region: 'us-east-1',
    load: {
      cpuPercent: 30,
      memoryPercent: 40,
      activeConnections: 10,
      pendingQueries: 2,
      avgLatencyMs: 5,
    },
  };
}

function makeQuery(): FederatedQuery {
  return {
    id: 'q',
    sql: 'x',
    intent: 'read',
    consistency: 'eventual',
    targetShards: ['s1'],
    timeoutMs: 100,
  } as FederatedQuery;
}

const failing =
  (error: string) =>
  async (node: FederatedNode): Promise<NodeResult> => ({
    nodeId: node.id,
    shardIds: ['s1'],
    rows: [],
    rowCount: 0,
    durationMs: 1,
    success: false,
    error,
  });

describe('IT-153: failover events carry the real error', () => {
  it('records the executor error in the failover reason', async () => {
    const router = new FederatedQueryRouter();
    router.setRoutingPolicy({ strategy: 'round_robin', fallbackStrategy: 'round_robin', maxRetries: 0 });
    router.registerNode(makeNode('only'));

    await router.executeQuery(makeQuery(), failing('ECONNRESET'));

    const event = router.getFailoverHistory()[0]!;
    expect(event.error).toContain('ECONNRESET');
  });
});
