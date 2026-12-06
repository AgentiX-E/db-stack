/**
 * IT-161 — a thrown executor keeps the failing node's identity.
 *
 * Contract (docs/query-and-schema.md:52): "getFailoverHistory(): Every node that
 * was skipped or failed over, with the reason." When executor() rejected, the
 * allSettled fallback recorded nodeId 'unknown', so the history lost attribution
 * and the node was never marked degraded — an operator could not tell which peer
 * threw.
 */

import { describe, it, expect } from 'vitest';
import { FederatedQueryRouter } from '../FederatedQueryRouter.js';
import type { FederatedNode, FederatedQuery, NodeExecutor } from '../types.js';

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

const makeQuery = (): FederatedQuery =>
  ({
    id: 'q',
    sql: 'x',
    intent: 'read',
    consistency: 'eventual',
    targetShards: ['s1'],
    timeoutMs: 100,
  }) as FederatedQuery;

describe('IT-161: thrown executor retains node attribution', () => {
  it('attributes a rejected executor to its node', async () => {
    const router = new FederatedQueryRouter();
    router.setRoutingPolicy({ strategy: 'round_robin', fallbackStrategy: 'round_robin', maxRetries: 0 });
    router.registerNode(makeNode('n1'));

    const throwing: NodeExecutor = async () => {
      throw new Error('boom');
    };
    await router.executeQuery(makeQuery(), throwing);

    const event = router.getFailoverHistory()[0]!;
    expect(event.failedNodeId).toBe('n1');
    expect(event.error).toContain('boom');
  });

  it('a returning-failure executor still attributes correctly (CONTROL)', async () => {
    const router = new FederatedQueryRouter();
    router.setRoutingPolicy({ strategy: 'round_robin', fallbackStrategy: 'round_robin', maxRetries: 0 });
    router.registerNode(makeNode('n1'));

    const returning: NodeExecutor = async (node) => ({
      nodeId: node.id,
      shardIds: ['s1'],
      rows: [],
      rowCount: 0,
      durationMs: 1,
      success: false,
      error: 'ECONNRESET',
    });
    await router.executeQuery(makeQuery(), returning);

    expect(router.getFailoverHistory()[0]!.failedNodeId).toBe('n1');
  });
});
