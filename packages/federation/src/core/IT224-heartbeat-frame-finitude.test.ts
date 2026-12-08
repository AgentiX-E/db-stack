/**
 * heartbeatFrame — the numbers JSON can write but not hold.
 *
 * IT-224. The decoder guards every numeric field twice:
 *
 *     typeof body.sentAt !== 'number' || !Number.isFinite(body.sentAt)
 *
 * Every mutant of the *first* clause survives, because `Number.isFinite` already
 * refuses everything that is not a number — `Number.isFinite('now')` is `false`,
 * and it does not coerce. Those survivors are equivalent, and they are argued in
 * `docs/maturity.md` rather than silenced.
 *
 * The mutant that changes the `||` to `&&` is not equivalent, and the suite never
 * noticed because it only ever wrote `Infinity` through `JSON.stringify`, which
 * turns it into `null` — an input the first clause already refuses. JSON *text*
 * can carry an overflow that `JSON.parse` returns as `Infinity`:
 *
 *     {"sentAt":1e999}
 *
 * With the two clauses joined by `&&`, that frame decodes. A send time of
 * `Infinity` is not a cosmetic corruption: the detector's expiry scan compares
 * `now - lastSeen > interval × threshold`, and `now - Infinity` is `-Infinity`,
 * which is not greater than any timeout — so the peer is never declared silent,
 * which is the one thing a heartbeat exists to report. A split-brained
 * datacenter that sends one such frame becomes undetectable until it restarts.
 */

import { describe, expect, it } from 'vitest';
import { decodeHeartbeat } from './heartbeatFrame';

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

/** The numbers of a well-formed frame, as the JSON *text* each would be written as. */
const DEFAULT_NUMBERS: Record<string, string> = {
  seq: '7',
  sentAt: '1700000000123',
  appliedCount: '42',
  wallTime: '1700000000000',
  logical: '4',
};

const TEMPLATE =
  '{"dcId":"dc-a","nodeId":"node-1","seq":@seq@,"sentAt":@sentAt@,"appliedCount":@appliedCount@,' +
  '"hlc":{"wallTime":@wallTime@,"logical":@logical@,"nodeId":"node-1"}}';

/**
 * A complete frame whose numbers are written as JSON text.
 *
 * Text, not `JSON.stringify`, because the values below cannot survive a round
 * trip through JavaScript numbers — which is the whole point of the file.
 */
function frame(overrides: Record<string, string> = {}): Uint8Array {
  const values = { ...DEFAULT_NUMBERS, ...overrides };
  return encode(TEMPLATE.replace(/@(\w+)@/g, (_, key: string) => values[key]!));
}

/** The largest double that is still finite. */
const MAX_DOUBLE = '1.7976931348623157e308';

describe('heartbeatFrame — a number JSON text carries and a double cannot hold', () => {
  it('reads its own reference frame, so a refusal below is about the field and not the text', () => {
    // The control. Without it every row beneath could be passing because the
    // substituted literal broke the whole document rather than the field.
    expect(decodeHeartbeat(frame({ sentAt: '1700000000333' }))).toMatchObject({
      dcId: 'dc-a',
      nodeId: 'node-1',
      seq: 7,
      sentAt: 1700000000333,
      appliedCount: 42,
      hlc: { wallTime: 1700000000000, logical: 4, nodeId: 'node-1' },
    });
  });

  it('refuses a send time that overflowed into infinity', () => {
    // `1e999` is valid JSON text. It is the only way a peer can put an infinity
    // on the wire, and it is what a hand-rolled or non-JavaScript encoder writes
    // for a double that overflowed.
    expect(decodeHeartbeat(frame({ sentAt: '1e999' }))).toBeNull();
    expect(decodeHeartbeat(frame({ sentAt: '-1e999' }))).toBeNull();
  });

  it('refuses an applied count that overflowed into infinity', () => {
    expect(decodeHeartbeat(frame({ appliedCount: '1e999' }))).toBeNull();
    expect(decodeHeartbeat(frame({ appliedCount: '-1e999' }))).toBeNull();
  });

  it('refuses a clock wall time that overflowed into infinity', () => {
    expect(decodeHeartbeat(frame({ wallTime: '1e999' }))).toBeNull();
    expect(decodeHeartbeat(frame({ wallTime: '-1e999' }))).toBeNull();
  });

  it('refuses a sequence that overflowed into infinity', () => {
    // The integer check refuses it too, for a different reason: `1e999` is not
    // an integer. The row is here so the sequence guard cannot be weakened to a
    // finiteness check, or the other way round, without a case that notices.
    expect(decodeHeartbeat(frame({ seq: '1e999' }))).toBeNull();
    expect(decodeHeartbeat(frame({ seq: '-1e999' }))).toBeNull();
  });

  it('accepts the largest finite double, so the refusal is about finiteness and not size', () => {
    // A guard rewritten as a magnitude bound would pass every row above and fail
    // this one: the largest double is one keystroke from the overflow.
    expect(decodeHeartbeat(frame({ appliedCount: MAX_DOUBLE }))?.appliedCount).toBe(Number.MAX_VALUE);
    expect(decodeHeartbeat(frame({ sentAt: MAX_DOUBLE }))?.sentAt).toBe(Number.MAX_VALUE);
    expect(decodeHeartbeat(frame({ wallTime: MAX_DOUBLE }))?.hlc.wallTime).toBe(Number.MAX_VALUE);
  });
});
