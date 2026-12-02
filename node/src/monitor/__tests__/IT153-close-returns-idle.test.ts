/**
 * IT-153 — closing a connection returns it to the idle pool.
 *
 * docs/monitor/README.md documents the sequence of two opens and one close as
 * producing `{ total: 2, active: 1, idle: 1, waiting: 0 }`. The implementation
 * decremented `active` on close but never incremented `idle`, so the reported
 * total dropped from 2 to 1 and idle stayed at 0 — the pool's real capacity was
 * understated and idle-based exhaustion statistics were wrong.
 */

import { describe, it, expect } from 'vitest';
import { InMemoryConnectionMonitor } from '../impl/InMemoryConnectionMonitor';

describe('IT-153: a closed connection becomes idle', () => {
  it('two opens and one close report one active and one idle', async () => {
    const mon = new InMemoryConnectionMonitor();
    mon.reportConnectionOpened('pool-main');
    mon.reportConnectionOpened('pool-main');
    mon.reportConnectionClosed('pool-main');

    expect(await mon.getPoolUtilization()).toEqual({
      total: 2,
      active: 1,
      idle: 1,
      waiting: 0,
    });
    expect(mon.getPoolStatus()[0]!.status.idle).toBe(1);
  });

  it('CONTROL: closing more than are active never goes negative', async () => {
    const mon = new InMemoryConnectionMonitor();
    mon.reportConnectionOpened('pool');
    mon.reportConnectionClosed('pool');
    mon.reportConnectionClosed('pool');

    const util = await mon.getPoolUtilization();
    expect(util.active).toBe(0);
    expect(util.idle).toBe(1);
  });
});
