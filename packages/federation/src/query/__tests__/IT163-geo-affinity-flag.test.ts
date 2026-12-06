/**
 * IT-163 — RoutingPolicy.geoAffinity is documented but unused outside the strategy.
 *
 * Contract (docs/query-and-schema.md:62-63): "skipUnhealthy and geoAffinity in
 * the RoutingPolicy narrow the candidate set before the strategy ranks it."
 * FederatedQueryRouter only applied geoAffinity through the 'geo_affinity'
 * strategy; with any other strategy the flag was stored but never read, so
 * setting geoAffinity + preferredRegion did not narrow candidates.
 */

import { describe, it, expect } from 'vitest';
import { FederatedQueryRouter } from '../FederatedQueryRouter.js';
import type { FederatedNode, FederatedQuery } from '../types.js';

function makeNode(id: string, region: string, activeConnections: number): FederatedNode {
  return {
    id,
    host: 'localhost',
    port: 5432,
    role: 'primary',
    health: 'healthy',
    shardIds: ['s1'],
    weight: 0.5,
    capabilities: ['read', 'write'],
    region,
    load: {
      cpuPercent: 1,
      memoryPercent: 1,
      activeConnections,
      pendingQueries: 0,
      avgLatencyMs: 1,
    },
  };
}

const query: FederatedQuery = {
  id: 'q',
  sql: 'x',
  intent: 'read',
  consistency: 'eventual',
  targetShards: ['s1'],
  timeoutMs: 100,
} as FederatedQuery;

describe('IT-163: geoAffinity narrows candidates under any strategy', () => {
  it('excludes a remote node that the strategy would otherwise prefer', () => {
    const router = new FederatedQueryRouter();
    router.setRoutingPolicy({
      strategy: 'least_connections',
      maxRetries: 0,
      geoAffinity: true,
      preferredRegion: 'eu',
    });
    // The us node has the lowest load, so least_connections would pick it if
    // geoAffinity did not narrow candidates to the preferred region first.
    router.registerNode(makeNode('eu-node', 'eu', 10));
    router.registerNode(makeNode('us-node', 'us', 1));

    const plan = router.planQuery(query);

    expect(plan.assignments.map((a) => a.nodeId)).toEqual(['eu-node']);
  });

  it('lets the strategy prefer the remote node when geoAffinity is false (CONTROL)', () => {
    const router = new FederatedQueryRouter();
    router.setRoutingPolicy({
      strategy: 'least_connections',
      maxRetries: 0,
      geoAffinity: false,
    });
    router.registerNode(makeNode('eu-node', 'eu', 10));
    router.registerNode(makeNode('us-node', 'us', 1));

    const plan = router.planQuery(query);

    expect(plan.assignments.map((a) => a.nodeId)).toEqual(['us-node']);
  });
});
