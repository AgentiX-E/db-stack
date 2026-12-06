/**
 * IT-161 — unknown node ids inside config.groups are refused at translation.
 *
 * Contract (docs/assemblers.md:214-215): "Unknown targets are refused. A fault
 * aimed at a node the group does not have is a typo that would otherwise report
 * 'injected' and change nothing." translate() only validated fault.targets;
 * partition() used config.groups ids verbatim, producing an isolate instruction
 * for a node that does not exist — reported as injected until apply failed.
 */

import { describe, expect, it } from 'vitest';
import type { ChaosFaultV2 } from '@agentix-e/db-node/chaosengine';
import type { ClusterMember } from '../../interfaces/index.js';
import { RaftFaultTranslator } from '../RaftFaultTranslator.js';

const translator = new RaftFaultTranslator();
const members: ClusterMember[] = [
  { id: 'n1', role: 'leader' },
  { id: 'n2', role: 'follower' },
  { id: 'n3', role: 'follower' },
];

const fault = (type: ChaosFaultV2['type'], targets: string[], config: Record<string, unknown> = {}): ChaosFaultV2 => ({
  type,
  targets,
  durationMs: 1_000,
  config,
});

describe('IT-161: partition groups refuse unknown member ids', () => {
  it('refuses an unknown id in config.groups at translation time', () => {
    const result = translator.translate(fault('network-partition', ['n1'], { groups: [['n1'], ['n9']] }), members);

    expect(result.refusal).toBe('no member matches target(s) n9');
    expect(result.unknownTargets).toEqual(['n9']);
    expect(result.instructions).toEqual([]);
  });

  it('a group of known members still translates (CONTROL)', () => {
    const result = translator.translate(
      fault('network-partition', ['n1'], { groups: [['n1'], ['n2', 'n3']] }),
      members,
    );

    expect(result.refusal).toBeNull();
    expect(result.instructions.length).toBeGreaterThan(0);
  });
});
